# VPS preparation for Cloudflare Tunnel production

This phase prepares a clean VPS checkout. It does not deploy services.

## Boundary

- Production runs from `main`; the checkout must equal `origin/main` and be clean.
- Cloudflare Tunnel is outbound-only. Keep the host firewall closed except for SSH; do not open 80, 443, 3000, 3100, or 5432.
- Cloudflare Zero Trust maps the chosen public hostname to service type `HTTP`, URL `caddy:8080`.
- HachiSky's login is the only user-facing gate; no Cloudflare Access policy is configured.
- Never commit `production.env`, the tunnel token, generated passwords, or the initial administrator password.

## Host requirements

- Linux with Git, curl, jq, OpenSSL, Docker Engine, and Docker Compose 2.24.4 or newer.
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

Deployment, backup, migrations, health checks, image retention, and rollback belong to the next delivery unit. Do not run `docker compose down -v`.
