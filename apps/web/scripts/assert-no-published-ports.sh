#!/bin/sh
# Refuses a compose configuration that publishes any host port.
#
# Usage (arguments are docker compose global options):
#   apps/web/scripts/assert-no-published-ports.sh \
#     -p <project> --project-directory apps/web \
#     -f apps/web/compose.yaml -f apps/web/compose.tunnel.yaml
#
# With no arguments it checks the tunnel pair next to this script.
#
# Renders the merged configuration (every profile) as JSON and exits:
#   0  no service publishes a port or uses the host network
#   1  some service does; each one is named on stderr
#   2  the configuration could not be rendered or read
#
# The rendered configuration holds interpolated secrets (tunnel token,
# database password). It is kept in a shell variable and only service names
# are ever printed. Compose's own errors (for example a missing required
# variable) name the variable, never a value.
set -eu

if [ "$#" -eq 0 ]; then
  dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
  set -- --project-directory "$dir" \
    -f "$dir/compose.yaml" -f "$dir/compose.tunnel.yaml"
fi

if ! rendered=$(docker compose "$@" --profile '*' config --format json); then
  echo "assert-no-published-ports: could not render the compose configuration" >&2
  exit 2
fi

# `docker compose config --format json` prints two-space indented JSON:
# services at 4 spaces, their attributes at 6. Only attribute names are
# matched, at exactly that depth, so values (environment, commands) never
# matter and are never printed. Anything unexpected fails closed.
verdict=$(printf '%s\n' "$rendered" | awk '
  /^  "services": \{$/ { in_services = 1; seen = 1; next }
  in_services && /^  [}]/ { in_services = 0; next }
  in_services && /^    "[^"]+": \{$/ {
    service = $0
    sub(/^    "/, "", service); sub(/": \{$/, "", service)
    services++
    next
  }
  in_services && /^      "ports": \[$/ { print "PORTS " service; next }
  in_services && /^      "network_mode": "host",?$/ { print "HOST " service; next }
  END {
    if (!seen || services == 0) print "UNREADABLE"
  }
')

case "$verdict" in
  *UNREADABLE*)
    echo "assert-no-published-ports: rendered configuration has no services" >&2
    exit 2
    ;;
  "")
    echo "assert-no-published-ports: OK, no service publishes a host port"
    exit 0
    ;;
esac

printf '%s\n' "$verdict" | while read -r kind service; do
  case "$kind" in
    PORTS) echo "assert-no-published-ports: service '$service' publishes ports" >&2 ;;
    HOST) echo "assert-no-published-ports: service '$service' uses the host network" >&2 ;;
  esac
done
exit 1
