#!/bin/sh
set -eu

usage() {
  echo "usage: $0 --env-file PATH --repo-root PATH" >&2
  exit 2
}
env_file=
repo_root=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --env-file) [ "$#" -ge 2 ] || usage; env_file=$2; shift 2 ;;
    --repo-root) [ "$#" -ge 2 ] || usage; repo_root=$2; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$env_file" ] && [ -n "$repo_root" ] || usage
fail() { echo "preflight: $*" >&2; exit 1; }
for cmd in uname git curl jq docker awk sed grep stat df free mktemp; do
  command -v "$cmd" >/dev/null 2>&1 || fail "$cmd is required"
done
[ "$(uname -s)" = Linux ] || fail "Linux is required"
repo_root=$(cd "$repo_root" && pwd)
app_dir=$repo_root/apps/web
[ -f "$app_dir/compose.yaml" ] || fail "repository does not contain apps/web/compose.yaml"
[ "$(git -C "$repo_root" rev-parse --show-toplevel)" = "$repo_root" ] || fail "--repo-root is not the Git root"
branch=$(git -C "$repo_root" symbolic-ref --quiet --short HEAD 2>/dev/null) || fail "detached HEAD is not deployable"
[ "$branch" = main ] || fail "branch must be main"
[ -z "$(git -C "$repo_root" status --porcelain)" ] || fail "worktree must be clean"
git -C "$repo_root" fetch --quiet origin main || fail "cannot refresh origin/main"
head=$(git -C "$repo_root" rev-parse HEAD)
remote=$(git -C "$repo_root" rev-parse refs/remotes/origin/main 2>/dev/null) || fail "origin/main is unavailable"
[ "$head" = "$remote" ] || fail "HEAD must equal origin/main"

compose_version=$(docker compose version --short 2>/dev/null) || fail "Docker Compose is required"
compose_version=${compose_version#v}
compose_major=${compose_version%%.*}
compose_rest=${compose_version#*.}
compose_minor=${compose_rest%%.*}
compose_patch=${compose_rest#*.}
compose_patch=${compose_patch%%[-+]*}
case "$compose_major:$compose_minor:$compose_patch" in *[!0-9:]*) fail "cannot parse Docker Compose version" ;; esac
if [ "$compose_major" -lt 2 ] || { [ "$compose_major" -eq 2 ] && [ "$compose_minor" -lt 24 ]; } || { [ "$compose_major" -eq 2 ] && [ "$compose_minor" -eq 24 ] && [ "$compose_patch" -lt 4 ]; }; then
  fail "Docker Compose 2.24.4 or newer is required"
fi

docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null) || fail "cannot determine Docker data directory"
[ -d "$docker_root" ] || fail "Docker data directory is unavailable"
disk_kb=$(df -Pk "$docker_root" | awk 'NR==2 {print $4}')
[ "${disk_kb:-0}" -ge 8388608 ] || fail "at least 8 GiB of free disk is required"
mem_bytes=$(free -b | awk '/^Mem:/ {print $2}')
[ "${mem_bytes:-0}" -ge 2147483648 ] || fail "at least 2 GiB of RAM is required"

[ -f "$env_file" ] || fail "environment file does not exist"
env_file=$(cd "$(dirname "$env_file")" && pwd)/$(basename "$env_file")
[ "$(stat -c %a "$env_file")" = 600 ] || fail "environment file mode must be 600"
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*) continue ;; esac
  case "$line" in *=*) ;; *) fail "environment file contains an invalid line" ;; esac
  key=${line%%=*}
  value=${line#*=}
  printf '%s\n' "$key" | grep -Eq '^[A-Z][A-Z0-9_]*$' || fail "environment file contains an invalid key"
  case "$key" in POSTGRES_PASSWORD|BETTER_AUTH_SECRET|HACHISKY_PUBLIC_ORIGIN|HACHISKY_APP_ENV|CLOUDFLARE_TUNNEL_TOKEN|DEPLOY_GITHUB_TOKEN) ;; *) fail "environment file contains an unknown key" ;; esac
  case "$value" in *[[:space:]\"\'\\]*) fail "$key contains unsupported quoting or whitespace" ;; esac
done <"$env_file"
value_of() {
  key=$1
  count=$(awk -F= -v key="$key" '$1 == key {count++} END {print count+0}' "$env_file")
  [ "$count" -eq 1 ] || fail "$key must appear exactly once"
  awk -v key="$key" 'index($0,key "=")==1 {print substr($0,length(key)+2); exit}' "$env_file"
}
for key in POSTGRES_PASSWORD BETTER_AUTH_SECRET HACHISKY_PUBLIC_ORIGIN HACHISKY_APP_ENV CLOUDFLARE_TUNNEL_TOKEN; do
  value=$(value_of "$key")
  [ -n "$value" ] || fail "$key is required"
done
app_env=$(value_of HACHISKY_APP_ENV)
[ "$app_env" = production ] || fail "HACHISKY_APP_ENV must be production"
origin=$(value_of HACHISKY_PUBLIC_ORIGIN)
case "$origin" in https://*.ilasesorias.com) ;; *) fail "HACHISKY_PUBLIC_ORIGIN must be an https subdomain of ilasesorias.com" ;; esac
host=${origin#https://}
case "$host" in *[/:?#@]*|*[[:space:]]*) fail "HACHISKY_PUBLIC_ORIGIN must contain one valid hostname" ;; esac
printf '%s\n' "$host" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?[.]ilasesorias[.]com$' || fail "HACHISKY_PUBLIC_ORIGIN hostname is invalid"

config=$(mktemp)
trap 'rm -f "$config"' EXIT HUP INT TERM
chmod 600 "$config"
(
  cd "$app_dir"
  env -i PATH="$PATH" HOME="${HOME:-/tmp}" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" DOCKER_HOST="${DOCKER_HOST:-}" \
    docker compose --env-file "$env_file" -f compose.yaml -f compose.tunnel.yaml --profile '*' config --format json >"$config"
) || fail "Compose rendering failed"
[ "$(jq -r '.name' "$config")" = hachisky ] || fail "Compose project must be hachisky"
[ "$(jq -r '.volumes.pgdata.name' "$config")" = hachisky_pgdata ] || fail "Compose volume must be hachisky_pgdata"
jq -e --arg origin "$origin" '
  .services.web.environment.BETTER_AUTH_URL == $origin and
  .services.web.environment.APP_ENV == "production" and
  (.services.web.environment.BETTER_AUTH_SECRET | length > 0) and
  (.services.db.environment.POSTGRES_PASSWORD | length > 0)
' "$config" >/dev/null || fail "rendered production environment is inconsistent"
(
  cd "$app_dir"
  env -i PATH="$PATH" HOME="${HOME:-/tmp}" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" DOCKER_HOST="${DOCKER_HOST:-}" \
    ./scripts/assert-no-published-ports.sh --env-file "$env_file" -f compose.yaml -f compose.tunnel.yaml
) || fail "published-port guard failed"
if docker volume inspect hachisky_pgdata >/dev/null 2>&1; then
  volume_project=$(docker volume inspect hachisky_pgdata --format '{{index .Labels "com.docker.compose.project"}}')
  [ "$volume_project" = hachisky ] || fail "hachisky_pgdata is not owned by the hachisky Compose project"
fi
users=$(docker ps -a --filter volume=hachisky_pgdata --format '{{.Label "com.docker.compose.project"}}|{{.Names}}')
if [ -n "$users" ]; then
  unexpected=$(printf '%s\n' "$users" | awk -F'|' '$1 != "hachisky" {print $2}')
  [ -z "$unexpected" ] || fail "hachisky_pgdata is used outside the hachisky Compose project"
fi
printf 'Preflight OK for commit %s. No services were started.\n' "$head"
