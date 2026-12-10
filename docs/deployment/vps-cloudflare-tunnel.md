# VPS production behind Cloudflare Tunnel

Prepare a clean VPS checkout once, then deploy every new `main` commit with one command.

## Boundary

- Production runs from `main`; the checkout must equal `origin/main` and be clean.
- Cloudflare Tunnel is outbound-only. Keep the host firewall closed except for SSH; do not open 80, 443, 3000, 3100, or 5432.
- Cloudflare Zero Trust maps the chosen public hostname to service type `HTTP`, URL `caddy:8080`.
- HachiSky's login is the only user-facing gate; no Cloudflare Access policy is configured.
- Never commit `production.env`, the tunnel token, generated passwords, or the initial administrator password.

## Host requirements

- Linux with Git, curl, jq, OpenSSL, util-linux (`flock`), Docker Engine with the Buildx plugin, and Docker Compose 2.24.4 or newer.
- At least 8 GiB free disk and 2 GiB RAM.
- DNS zone `ilasesorias.com` and a remotely managed Cloudflare Tunnel.

## Create the environment file

```bash
apps/web/scripts/deploy/setup-env.sh \
  --output apps/web/production.env \
  --origin https://hachisky.ilasesorias.com
```

The script writes mode `0600`, generates `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET`, and never prints their values. It leaves these keys for the owner to fill:

- `CLOUDFLARE_TUNNEL_TOKEN` (required)
- `DEPLOY_GITHUB_TOKEN` (optional; useful for authenticated GitHub API limits)

The complete key list is in `apps/web/production.env.example`. The setup command refuses to overwrite an existing file unless `--force` is explicit.

## Read-only preflight

```bash
apps/web/scripts/deploy/preflight.sh \
  --env-file apps/web/production.env \
  --repo-root "$PWD"
```

The preflight validates permissions and required keys without sourcing the file, validates the HTTPS origin, checks the Git state and host capacity, renders the base plus tunnel Compose files, runs the no-published-port guard, and confirms the named volume is `hachisky_pgdata`. It refuses a volume attached to an unexpected Compose project. It starts no service and changes no Docker state.

## Deploy

From the repository root of the clean `main` checkout:

```bash
apps/web/scripts/deploy/deploy.sh \
  --env-file apps/web/production.env \
  --repo-root "$PWD"
```

The script runs these steps in order and stops at the first failure:

1. Takes an exclusive lock (`deploy-receipts/.deploy.lock`); a second concurrent run is refused.
2. Fetches `origin/main` and requires the GitHub check run `Verify on Node 26 (Docker)` from GitHub Actions to be completed and successful for that exact commit. Only then does it fast-forward `main` to that commit (`git merge --ff-only`); the checkout never moves to an unverified commit. `DEPLOY_GITHUB_TOKEN`, when set, is sent only to the GitHub API.
3. Runs the read-only preflight.
4. Refuses heavy work without headroom or Buildx: it needs at least 8 GiB free on the Docker data directory and a working `docker buildx`. A refusal here (or in the preflight) happens after the checkout has already fast-forwarded to the verified commit, but before any image, service, volume or database is changed; the message names the commit the checkout is at. `apps/web/secrets` must be owned by uid 1000 (the container user): `sudo chown 1000 apps/web/secrets`.
5. Builds `hachisky-web:sha-<12 hex>` on the VPS, labelled `com.hachisky.app=web`, in an ephemeral Buildx `docker-container` builder created for this run only (`hachisky-deploy-<sha>-<pid>-<epoch>-<random>`). The image is loaded into Docker, and that exact builder, including its own BuildKit state and cache, is removed right after the build and again on any exit (success, failure or interrupt). The shared host build cache is not used or grown, and no pre-existing builder is ever touched. The `moby/buildkit` image the builder runs is pulled once and kept. An existing image for the same commit is reused and no builder is created.
6. Starts `db`, stops `web`, `caddy` and `cloudflared` so nothing writes during the backup, and records the applied-migration count.
7. **Empty database (first run):** no tables exist, so there is nothing to back up; it says so and continues. **Existing database:** checks the backup directory has the database size plus 1 GiB free, writes a `pg_dump -Fc` backup (`apps/web/backups/<UTC>-pre-<sha>.dump`, mode 0600, directory 0700), and verifies it with `pg_restore --list` before any migration.
8. Runs `migrate`, then `init-admin` (on the first run it writes `apps/web/secrets/initial-admin-password`; the deploy prints only the path).
9. Starts `web`, `caddy` and `cloudflared` with `--wait`. `--wait` returns only when this run's containers are healthy, and cloudflared's healthcheck (`cloudflared tunnel ready`) passes only while the current container holds a tunnel connection. That is the registration proof; logs are not read. It then smoke-checks health through Caddy inside the stack, public `https://<host>/api/health` (`status` and `database` both `ok`), the HSTS and `nosniff` headers, and the zero-published-port guard.
10. Applies bounded retention and writes a receipt.

Operator environment variables never reach Compose: it runs with only `PATH`, `HOME` and Docker connection variables, plus the env file.

### Receipts

Every run that reaches the build writes `apps/web/deploy-receipts/<UTC>-<sha>-<status>.json` (mode 0600): commit, image and image id, whether it was built, previous image, first-run flag, backup path, migration counts before and after, rollback outcome, removed images, and timestamp. Receipts never contain secrets. Runs refused earlier write no receipt and print the reason instead. A CI or Git-state refusal leaves the checkout where it was. A preflight, disk or Buildx refusal leaves it fast-forwarded to the verified commit, with no image, service, volume or database changed.

### Rollback

Rollback only ever changes the app image; volumes and data are never touched.

| Failure point | Result |
| --- | --- |
| Before serving stopped (for example the build) | No service, volume or database changed; the running version keeps serving and the run's builder is removed. Receipt `rollback: not-needed`. |
| After serving stopped, applied-migration count unchanged | The previous image is restarted with `--wait`. Receipt `rollback: restored` (or `failed`). On a first deployment there is no previous image: serving stays stopped (`unavailable`). |
| Applied-migration count changed (or unreadable) | Serving stays stopped and automatic rollback is refused, because the old code must not run against the new schema. Receipt `rollback: forbidden`. Restore manually from the backup named in the receipt, or fix forward through a new `main` commit. |

Manual image rollback when no migration was involved (use an image listed in a receipt):

```bash
HACHISKY_WEB_IMAGE=hachisky-web:sha-<previous> docker compose \
  --env-file apps/web/production.env -p hachisky \
  -f apps/web/compose.yaml -f apps/web/compose.tunnel.yaml \
  up -d --wait --no-deps web caddy cloudflared
```

Manual database restore from a verified backup (stop serving first; this replaces the current data):

```bash
docker compose --env-file apps/web/production.env -p hachisky \
  -f apps/web/compose.yaml -f apps/web/compose.tunnel.yaml stop web caddy cloudflared
docker compose --env-file apps/web/production.env -p hachisky \
  -f apps/web/compose.yaml -f apps/web/compose.tunnel.yaml \
  exec -T db sh -ec 'PGPASSWORD="$POSTGRES_PASSWORD" pg_restore --clean --if-exists -U hachisky -d hachisky' \
  < apps/web/backups/<UTC>-pre-<sha>.dump
```

Then redeploy the image that matches that schema.

### Disk retention

After a successful deploy only, and only for artifacts the workflow owns:

- Images: keeps the newest 3 `hachisky-web:sha-*` images labelled `com.hachisky.app=web` (`--keep-images N`, minimum 2), and always the running and the rollback image. Removal never uses `--force`, so Docker refuses an image any container still uses. Dangling images with the same label are removed too. Other images, including `hachisky-web:local`, are never touched.
- Backups: keeps the newest 7 `*-pre-*.dump` files (`--keep-backups N`, minimum 1), always including the one just written. Other files in the directory are left alone.
- Receipts: keeps the newest 30 (`--keep-receipts N`, minimum 1).

- Builder: the run's own ephemeral Buildx builder is removed with `docker buildx rm <that name>` after the build and on every exit, success or failure. If removal fails, the deploy prints the exact command to remove it.

The workflow never runs `docker system prune`, `docker builder prune`, `docker buildx prune`, `docker volume prune`, `docker volume rm` or `down -v`. The only builder state it deletes is that of the builder it created; data volumes such as `hachisky_pgdata` are never removed. If the disk check refuses a deploy, review `docker system df` and free space deliberately. Never run `docker compose down -v`.
