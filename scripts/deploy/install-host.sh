#!/usr/bin/env bash
# Runs as root on the target host before the deployment controller: installs what it needs, keeps every persistent
# file under the given root (data/, state/, bin/, tunnel/) and, once, moves there a deployment made elsewhere.
set -euo pipefail
root=$1
uid=1000

command -v curl >/dev/null || { apt-get update -q && apt-get install -y -q curl ca-certificates; }
docker compose version >/dev/null 2>&1 || curl -fsSL https://get.docker.com | sh
command -v node >/dev/null || { curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt-get install -y -q nodejs; }
install -d -m 755 /projects "$root" "$root/bin"
install -d -m 750 "$root/state" "$root/tunnel"

# A server already running from another folder: copy its files here (the source is kept until someone verifies).
data=$(docker inspect reach-server --format '{{range .Mounts}}{{if eq .Destination "/reach-private"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)
if [ -n "$data" ] && [ "$data" != "$root/data" ] && [ ! -e "$root/data" ]; then
  old=$(dirname "$data")
  docker stop reach-server >/dev/null
  trap 'docker start reach-server >/dev/null' ERR
  cp -a "$data" "$root/data.new"
  for d in state bin tunnel; do if [ -d "$old/$d" ]; then cp -a "$old/$d/." "$root/$d/"; fi; done
  rm -f "$root/state/deploy.lock"
  grep -rl -- "$data" "$root/state" | xargs -r sed -i "s|$data|$root/data|g"
  mv "$root/data.new" "$root/data"
  trap - ERR
fi
install -d -m 750 "$root/data"
chown "$uid:$uid" "$root/data"
chmod 755 "$root/tunnel" "$root/state"

# The registry certificate travels with the release, so an empty host can pull the image.
if [ -d registry-ca ]; then mkdir -p /etc/docker/certs.d && cp -r registry-ca/. /etc/docker/certs.d/; fi

# One copy of the data as it was before this version. Logs may grow while it is read (tar status 1).
if [ -e "$root/state/state.json" ]; then
  install -d -m 700 "$root/backup"
  tar -C "$root" -czf "$root/backup/data.tar.gz.new" data state || [ $? = 1 ]
  mv "$root/backup/data.tar.gz.new" "$root/backup/data.tar.gz"
fi
