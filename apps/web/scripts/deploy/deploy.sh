#!/usr/bin/env bash
# Production deploy for the VPS (Cloudflare Tunnel mode). Run from a clean
# `main` checkout; see docs/deployment/vps-cloudflare-tunnel.md.
#
# Order: lock -> green CI for origin/main -> fast-forward to that exact commit
# -> preflight -> disk headroom and Buildx -> build in an ephemeral builder
# (or reuse) the commit image -> db ->
# stop serving -> verified backup (skipped on an empty database) -> migrate ->
# init-admin -> start -> smoke checks -> bounded retention -> receipt.
#
# It never prunes globally and never removes data volumes. It only removes
# `hachisky-web:sha-*` images labelled com.hachisky.app=web, its own backups,
# its own receipts, and the one Buildx builder it created for this run (with
# that builder's BuildKit state), always keeping the running and rollback image.
set -Eeuo pipefail
umask 077

usage() {
  echo "usage: $0 --env-file PATH --repo-root PATH [--backup-dir PATH] [--receipt-dir PATH]" \
    "[--keep-images N>=2] [--keep-backups N>=1] [--keep-receipts N>=1]" >&2
  exit 2
}
env_file=
repo_root=
backup_dir=
receipt_dir=
keep_images=3
keep_backups=7
keep_receipts=30
while (($#)); do
  case "$1" in
    --env-file) (($# >= 2)) || usage; env_file=$2; shift 2 ;;
    --repo-root) (($# >= 2)) || usage; repo_root=$2; shift 2 ;;
    --backup-dir) (($# >= 2)) || usage; backup_dir=$2; shift 2 ;;
    --receipt-dir) (($# >= 2)) || usage; receipt_dir=$2; shift 2 ;;
    --keep-images) (($# >= 2)) || usage; keep_images=$2; shift 2 ;;
    --keep-backups) (($# >= 2)) || usage; keep_backups=$2; shift 2 ;;
    --keep-receipts) (($# >= 2)) || usage; keep_receipts=$2; shift 2 ;;
    *) usage ;;
  esac
done
[[ -n $env_file && -n $repo_root ]] || usage
[[ $keep_images =~ ^[0-9]+$ ]] && ((keep_images >= 2)) || usage
[[ $keep_backups =~ ^[0-9]+$ ]] && ((keep_backups >= 1)) || usage
[[ $keep_receipts =~ ^[0-9]+$ ]] && ((keep_receipts >= 1)) || usage

fail() { echo "deploy: $*" >&2; exit 1; }
for command in git curl jq docker awk grep sort stat df mktemp date flock id; do
  command -v "$command" >/dev/null 2>&1 || fail "$command is required"
done
[[ -f $env_file ]] || fail "environment file does not exist"
[[ $(stat -c %a "$env_file") == 600 ]] || fail "environment file mode must be 600"
repo_root=$(cd "$repo_root" && pwd)
app_dir=$repo_root/apps/web
env_file=$(cd "$(dirname "$env_file")" && pwd)/$(basename "$env_file")
backup_dir=${backup_dir:-$app_dir/backups}
receipt_dir=${receipt_dir:-$app_dir/deploy-receipts}
readonly min_docker_free_kb=8388608    # 8 GiB on the Docker data directory
readonly backup_margin_kb=1048576      # backup needs database size + 1 GiB
readonly ci_check="Verify on Node 26 (Docker)"
readonly repo_slug=sebasttiant/HachiSky
secrets_uid=${HACHISKY_SECRETS_UID:-1000}
[[ $secrets_uid =~ ^[0-9]+$ ]] || fail "HACHISKY_SECRETS_UID must be numeric"

value_of() {
  local key=$1 count
  count=$(awk -F= -v key="$key" '$1 == key {count++} END {print count+0}' "$env_file")
  [[ $count == 1 ]] || fail "$key must appear exactly once"
  awk -v key="$key" 'index($0,key "=")==1 {print substr($0,length(key)+2); exit}' "$env_file"
}
free_kb() { df -Pk "$1" | awk 'NR==2 {print $4}'; }

# One deployment at a time.
mkdir -p "$receipt_dir"
chmod 700 "$receipt_dir"
exec 9>"$receipt_dir/.deploy.lock"
flock -n 9 || fail "another deployment is running"

# Temporary files and the ephemeral builder owned by this run; removed on
# every exit. A builder is removed only if this run created it.
gh_config=
backup_partial=
builder=
builder_owned=false
deploy_active=false
remove_builder() {
  [[ $builder_owned == true ]] || return 0
  if docker buildx rm "$builder" >/dev/null 2>&1; then
    builder_owned=false
  else
    echo "deploy: warning: could not remove builder $builder; remove it with: docker buildx rm $builder" >&2
  fi
}
cleanup_tmp() {
  rm -f -- "$gh_config" ${backup_partial:+"$backup_partial"}
  remove_builder
}
trap 'cleanup_tmp' EXIT
trap 'exit 130' INT TERM

# 1. Source: required CI must be green for origin/main before the checkout moves.
cd "$repo_root"
[[ $(git symbolic-ref --quiet --short HEAD 2>/dev/null) == main ]] || fail "branch must be main"
[[ -z $(git status --porcelain) ]] || fail "worktree must be clean"
git fetch --quiet origin main
target=$(git rev-parse refs/remotes/origin/main)
[[ $target =~ ^[0-9a-f]{40}$ ]] || fail "cannot resolve origin/main"

gh_config=$(mktemp)
chmod 600 "$gh_config"
cat >"$gh_config" <<'EOF'
silent
show-error
fail
location
max-time = 30
header = "Accept: application/vnd.github+json"
header = "X-GitHub-Api-Version: 2022-11-28"
EOF
token=$(value_of DEPLOY_GITHUB_TOKEN)
if [[ -n $token ]]; then
  printf 'header = "Authorization: Bearer %s"\n' "$token" >>"$gh_config"
fi
unset token
checks=$(curl --config "$gh_config" \
  "https://api.github.com/repos/$repo_slug/commits/$target/check-runs?filter=latest&per_page=100") \
  || fail "GitHub check lookup failed"
jq -e --arg name "$ci_check" \
  'any(.check_runs[]; .name == $name and .status == "completed" and .conclusion == "success" and .app.slug == "github-actions")' \
  >/dev/null <<<"$checks" || fail "required CI \"$ci_check\" is not successful for $target"
unset checks
rm -f -- "$gh_config"

git merge --ff-only --quiet "$target" || fail "main cannot fast-forward to origin/main"
sha=$(git rev-parse HEAD)
[[ $sha == "$target" ]] || fail "HEAD does not match the verified commit"
short=${sha:0:12}
image="hachisky-web:sha-$short"
origin=$(value_of HACHISKY_PUBLIC_ORIGIN)

# 2. Read-only checks, then refuse heavy work without disk headroom.
"$app_dir/scripts/deploy/preflight.sh" --env-file "$env_file" --repo-root "$repo_root"
docker_root=$(docker info --format '{{.DockerRootDir}}') || fail "cannot determine Docker data directory"
docker_free=$(free_kb "$docker_root")
((${docker_free:-0} >= min_docker_free_kb)) \
  || fail "unsafe disk headroom: $((${docker_free:-0} / 1048576)) GiB free for Docker, 8 GiB required; no image, service, volume or database was changed (checkout is at $short)"
docker buildx version >/dev/null 2>&1 \
  || fail "docker buildx is required; no image, service, volume or database was changed (checkout is at $short)"
mkdir -p "$app_dir/secrets"
chmod 700 "$app_dir/secrets"
[[ $(stat -c %u "$app_dir/secrets") == "$secrets_uid" ]] \
  || fail "apps/web/secrets must be owned by uid $secrets_uid (the container user); run: sudo chown $secrets_uid apps/web/secrets"

# Compose sees only the env file, never the operator's shell variables.
clean_env=(PATH="$PATH" HOME="${HOME:-/tmp}")
for name in DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG XDG_RUNTIME_DIR; do
  [[ -z ${!name:-} ]] || clean_env+=("$name=${!name}")
done
compose_image=$image
compose() {
  env -i "${clean_env[@]}" HACHISKY_WEB_IMAGE="$compose_image" \
    docker compose --env-file "$env_file" -p hachisky \
    -f "$app_dir/compose.yaml" -f "$app_dir/compose.tunnel.yaml" "$@"
}
db_sql() {
  compose exec -T db sh -ec 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -XAtq -v ON_ERROR_STOP=1 -U hachisky -d hachisky'
}
migration_count() {
  db_sql <<'SQL'
select to_regclass('drizzle.__drizzle_migrations') is not null as present \gset
\if :present
select count(*) from drizzle.__drizzle_migrations;
\else
select 0;
\endif
SQL
}

previous_image=
previous_container=$(compose ps -q web 2>/dev/null || true)
if [[ -n $previous_container ]]; then
  previous_image=$(docker inspect --format '{{.Config.Image}}' "$previous_container" 2>/dev/null || true)
fi
first_run=false
built=false
serving_stopped=false
migration_started=false
migration_before=unknown
migration_after=unknown
backup_path=
rollback=none
removed_images=()

write_receipt() {
  local status=$1 file
  file=$receipt_dir/$(date -u +%Y%m%dT%H%M%SZ)-$short-$status.json
  jq -n \
    --arg status "$status" --arg sha "$sha" --arg image "$image" \
    --arg image_id "$(docker image inspect "$image" --format '{{.Id}}' 2>/dev/null || true)" \
    --arg previous_image "$previous_image" --arg backup "$backup_path" \
    --arg migration_before "$migration_before" --arg migration_after "$migration_after" \
    --arg rollback "$rollback" --arg ci_check "$ci_check" \
    --argjson first_run "$first_run" --argjson built "$built" \
    --arg removed "${removed_images[*]:-}" \
    --arg timestamp "$(date -u +%FT%TZ)" \
    '{status:$status,sha:$sha,image:$image,image_id:$image_id,built:$built,
      previous_image:$previous_image,first_run:$first_run,backup:$backup,
      migrations:{before:$migration_before,after:$migration_after},
      rollback:$rollback,ci_check:$ci_check,
      removed_images:($removed | split(" ") | map(select(length > 0))),
      timestamp:$timestamp}' >"$file"
  chmod 600 "$file"
  echo "Deployment receipt: $file"
}

# Rollback: only the app image changes; volumes and data are never touched.
# The previous image is restored only when no migration changed the schema.
roll_back() {
  if [[ $serving_stopped != true ]]; then
    rollback=not-needed
    echo "deploy: failed before serving changed; the running version was left untouched." >&2
    return
  fi
  if [[ $migration_started == true ]]; then
    migration_after=$(migration_count 2>/dev/null) || migration_after=unknown
    if [[ $migration_after == unknown || $migration_after != "$migration_before" ]]; then
      compose stop web caddy cloudflared >/dev/null 2>&1 || true
      rollback=forbidden
      echo "deploy: migrations changed; serving is stopped and automatic rollback is forbidden. Inspect the backup${backup_path:+ $backup_path} and restore manually." >&2
      return
    fi
  fi
  if [[ -n $previous_image ]] && docker image inspect "$previous_image" >/dev/null 2>&1; then
    compose_image=$previous_image
    if compose up -d --wait --no-deps web caddy cloudflared >/dev/null 2>&1; then
      rollback=restored
      echo "deploy: no migration changed; restored previous image $previous_image." >&2
    else
      rollback=failed
      echo "deploy: restoring $previous_image failed; inspect the stack manually." >&2
    fi
    compose_image=$image
  else
    compose stop web caddy cloudflared >/dev/null 2>&1 || true
    rollback=unavailable
    echo "deploy: no previous image to restore (first deployment); serving is stopped." >&2
  fi
}
on_exit() {
  local code=$?
  set +e
  if ((code != 0)) && [[ $deploy_active == true ]]; then
    deploy_active=false
    roll_back
    write_receipt failed
  fi
  cleanup_tmp
  exit "$code"
}
trap on_exit EXIT
deploy_active=true

# 3. Image: one per commit; an existing image for this commit is reused.
if docker image inspect "$image" >/dev/null 2>&1 \
  && [[ $(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}') == "$sha" ]]; then
  echo "Reusing existing image $image"
else
  # A throwaway docker-container builder keeps BuildKit cache out of the
  # shared host cache; removing it frees that cache without any global prune.
  builder=hachisky-deploy-$short-$$-$(date -u +%s)-$RANDOM
  ! docker buildx inspect "$builder" >/dev/null 2>&1 || fail "builder $builder already exists; it was not touched"
  docker buildx create --name "$builder" --driver docker-container >/dev/null
  builder_owned=true
  echo "Building application image for $sha with ephemeral builder $builder"
  docker buildx build --builder "$builder" --load --target runtime \
    --label org.opencontainers.image.revision="$sha" \
    --label com.hachisky.app=web -t "$image" "$app_dir"
  built=true
  remove_builder
fi

# 4. Database, consistent backup with serving stopped, then migrations.
compose up -d --wait db
compose stop web caddy cloudflared >/dev/null 2>&1 || true
serving_stopped=true
migration_before=$(migration_count)
[[ $migration_before =~ ^[0-9]+$ ]] || fail "cannot read the applied-migration count"
data_tables=$(db_sql <<<"select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')")
[[ $data_tables =~ ^[0-9]+$ ]] || fail "cannot inspect the database tables"
if ((data_tables > 0)); then
  mkdir -p "$backup_dir"
  chmod 700 "$backup_dir"
  db_bytes=$(db_sql <<<"select pg_database_size(current_database())")
  [[ $db_bytes =~ ^[0-9]+$ ]] || fail "cannot determine the database size"
  db_kb=$((db_bytes / 1024))
  backup_free=$(free_kb "$backup_dir")
  ((${backup_free:-0} >= db_kb + backup_margin_kb)) \
    || fail "unsafe disk headroom for the backup in $backup_dir; no migration was run"
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  backup_partial=$backup_dir/.$stamp-pre-$short.dump.partial
  compose exec -T db sh -ec 'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump -U hachisky -d hachisky -Fc' >"$backup_partial"
  [[ -s $backup_partial ]] || fail "database backup is empty"
  compose exec -T db pg_restore --list <"$backup_partial" >/dev/null
  backup_path=$backup_dir/$stamp-pre-$short.dump
  mv -- "$backup_partial" "$backup_path"
  backup_partial=
  echo "Verified database backup: $backup_path"
else
  first_run=true
  echo "First-run database detected; no pre-migration data exists to back up."
fi
migration_started=true
compose run --rm --no-deps migrate
migration_after=$(migration_count)
echo "Migrations applied: $migration_before -> $migration_after"
compose run --rm --no-deps init-admin

# 5. Serve and verify. `--wait` returns only when every container of this run
# is healthy; cloudflared's healthcheck (`cloudflared tunnel ready`) passes
# only while this container holds a tunnel connection, so it is the
# current-run registration proof (no log scraping). Then: inside the stack,
# then the public origin through Cloudflare.
compose up -d --wait --no-deps web caddy cloudflared
compose exec -T caddy wget -qO- http://127.0.0.1:8080/api/health \
  | jq -e '.status == "ok" and .database == "ok"' >/dev/null || fail "internal health check failed"
public=(curl --silent --show-error --fail --max-time 15 --retry 10 --retry-delay 3 --retry-all-errors)
"${public[@]}" "$origin/api/health" \
  | jq -e '.status == "ok" and .database == "ok"' >/dev/null || fail "public health check failed"
headers=$("${public[@]}" --dump-header - --output /dev/null "$origin/api/health") || fail "public header check failed"
grep -qi '^strict-transport-security:' <<<"$headers" || fail "public response lacks HSTS"
grep -qi '^x-content-type-options: nosniff' <<<"$headers" || fail "public response lacks nosniff"
env -i "${clean_env[@]}" HACHISKY_WEB_IMAGE="$image" \
  "$app_dir/scripts/assert-no-published-ports.sh" --env-file "$env_file" -p hachisky \
  -f "$app_dir/compose.yaml" -f "$app_dir/compose.tunnel.yaml" || fail "published-port guard failed"
deploy_active=false

# 6. Bounded retention of workflow-owned artifacts only. Never fails the deploy.
retain_images() {
  local ref created candidates
  candidates=$(
    docker image ls --filter label=com.hachisky.app=web --format '{{.Repository}}:{{.Tag}}' \
      | grep -E '^hachisky-web:sha-[0-9a-f]{12}$' | sort -u \
      | while IFS= read -r ref; do
          created=$(docker image inspect --format '{{.Created}}' "$ref") || continue
          printf '%s %s\n' "$created" "$ref"
        done | sort -r | awk -v keep="$keep_images" 'NR > keep {print $2}'
  )
  for ref in $candidates; do
    [[ $ref != "$image" && $ref != "$previous_image" ]] || continue
    # No --force: Docker refuses an image that any container still uses.
    if docker image rm "$ref" >/dev/null 2>&1; then removed_images+=("$ref"); fi
  done
  for ref in $(docker image ls -q --filter dangling=true --filter label=com.hachisky.app=web); do
    docker image rm "$ref" >/dev/null 2>&1 || true
  done
}
retain_files() {
  local dir=$1 pattern=$2 keep=$3 protect=$4 name
  [[ -d $dir ]] || return 0
  find "$dir" -maxdepth 1 -type f -name "$pattern" -printf '%f\n' | sort -r \
    | awk -v keep="$keep" 'NR > keep' | while IFS= read -r name; do
        [[ $dir/$name == "$protect" ]] || rm -f -- "${dir:?}/$name"
      done
}
retain_images || echo "deploy: warning: image retention did not complete" >&2
retain_files "$backup_dir" '*-pre-*.dump' "$keep_backups" "$backup_path" \
  || echo "deploy: warning: backup retention did not complete" >&2
rollback=none
write_receipt success
retain_files "$receipt_dir" '*.json' "$keep_receipts" "" \
  || echo "deploy: warning: receipt retention did not complete" >&2

echo "Deployment succeeded for $sha."
if [[ -f $app_dir/secrets/initial-admin-password ]]; then
  echo "Initial administrator password file: apps/web/secrets/initial-admin-password"
fi
echo "Kept the newest $keep_images commit images (including $image${previous_image:+ and rollback image $previous_image}); removed: ${removed_images[*]:-none}."
