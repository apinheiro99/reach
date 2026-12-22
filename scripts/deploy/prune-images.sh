#!/usr/bin/env bash
# Runs as root on the target after a successful deploy: keeps only the images of the current and the previous deployment.
set -euo pipefail
root=$1
keep=$(node -e 'const s=require(process.argv[1]);for(const d of [s.current,s.previous]) if(d) console.log(d.image)' "$root/state/state.json")
ids=$(for image in $keep; do docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || true; done)
[ -n "$ids" ] || exit 0
docker images --no-trunc --format '{{.Repository}} {{.ID}}' | awk '$1 ~ /(\/reach\/reach|^reach-server)$/ {print $2}' | sort -u |
  while read -r id; do grep -qxF "$id" <<<"$ids" || docker rmi -f "$id" >/dev/null 2>&1 || true; done
