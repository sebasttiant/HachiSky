#!/bin/sh
set -eu

usage() {
  echo "usage: $0 --output PATH --origin https://subdomain.ilasesorias.com [--force]" >&2
  exit 2
}

output=
origin=
force=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) [ "$#" -ge 2 ] || usage; output=$2; shift 2 ;;
    --origin) [ "$#" -ge 2 ] || usage; origin=$2; shift 2 ;;
    --force) force=true; shift ;;
    *) usage ;;
  esac
done
[ -n "$output" ] && [ -n "$origin" ] || usage
case "$origin" in
  *[[:space:]]*) echo "setup-env: --origin must not contain whitespace" >&2; exit 2 ;;
  https://*.ilasesorias.com) ;;
  *) echo "setup-env: --origin must be an https subdomain of ilasesorias.com" >&2; exit 2 ;;
esac
host=${origin#https://}
case "$host" in *[/:?#@]*) echo "setup-env: --origin must contain only one hostname" >&2; exit 2 ;; esac
printf '%s\n' "$host" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?[.]ilasesorias[.]com$' || {
  echo "setup-env: invalid hostname" >&2; exit 2;
}
[ ! -d "$output" ] || { echo "setup-env: destination must be a file path" >&2; exit 2; }
if [ -e "$output" ] && [ "$force" != true ]; then
  echo "setup-env: destination already exists; use --force to replace it" >&2
  exit 1
fi
command -v openssl >/dev/null 2>&1 || { echo "setup-env: openssl is required" >&2; exit 1; }
parent=$(dirname "$output")
mkdir -p "$parent"
tmp=$(mktemp "$parent/.hachisky-env.XXXXXX")
trap 'rm -f "$tmp"' EXIT HUP INT TERM
chmod 600 "$tmp"
postgres_password=$(openssl rand -hex 32)
auth_secret=$(openssl rand -hex 32)
cat >"$tmp" <<EOF
POSTGRES_PASSWORD=$postgres_password
BETTER_AUTH_SECRET=$auth_secret
HACHISKY_PUBLIC_ORIGIN=$origin
HACHISKY_APP_ENV=production
CLOUDFLARE_TUNNEL_TOKEN=
DEPLOY_GITHUB_TOKEN=
EOF
mv -f "$tmp" "$output"
chmod 600 "$output"
trap - EXIT HUP INT TERM
printf 'Created %s with mode 600.\n' "$output"
printf 'Fill CLOUDFLARE_TUNNEL_TOKEN and, optionally, DEPLOY_GITHUB_TOKEN. Secret values were not printed.\n'
