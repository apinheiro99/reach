#!/usr/bin/env bash
# One-command Server install (direct access, no tunnel). Reuses the private directory when it exists, creates it when it does not.
set -euo pipefail
cd "$(dirname "$0")"

private="${REACH_PRIVATE_PATH:-}"
if [ -z "$private" ]; then
  for dir in /projects/reach-private /srv/reach-private; do
    [ -d "$dir" ] && private="$dir" && break
  done
  private="${private:-/srv/reach-private}"
fi
state="${REACH_STATE_PATH:-}"
if [ -z "$state" ]; then
  if [ -d /srv/reach-deploy/state ]; then state=/srv/reach-deploy/state; else state="$HOME/.local/state/reach-deploy"; fi
fi
# The Admin plane has no login. By default it is published on this host's loopback only, so the publication is the limit;
# publishing it anywhere else needs an explicit list of who may reach it.
admin_bind="${REACH_ADMIN_BIND:-127.0.0.1}"
admin_allow="${REACH_ADMIN_ALLOW_FROM:-}"
if [ -z "$admin_allow" ]; then
  [ "$admin_bind" = 127.0.0.1 ] || { echo "set REACH_ADMIN_ALLOW_FROM: the Admin plane has no login" >&2; exit 1; }
  admin_allow=0.0.0.0/0
fi

npm ci --no-audit --no-fund
release="$(mktemp -d)"
trap 'rm -rf "$release"' EXIT
node scripts/release.ts build --build-id local --repository-commit "$(git rev-parse HEAD)" --out "$release"
node scripts/release.ts verify --out "$release"

if [ ! -d "$private" ]; then
  sudo mkdir -p "$(dirname "$private")"
  sudo "$(command -v node)" deploy/prod/deploy.ts bootstrap --private-path "$private" --deployer-gid "$(id -g)"
fi
mkdir -p "$state"
node deploy/prod/deploy.ts deploy --release "$release" --state "$state" --private-path "$private" \
  --admin-bind "$admin_bind" --admin-allow-from "$admin_allow" --tunnel off

echo "REACH is running. Data: $private   Admin: http://$admin_bind:8788"
