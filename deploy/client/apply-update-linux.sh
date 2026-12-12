#!/bin/sh
# The privileged half of an operator-triggered REACH Client update on Linux. Started by systemd as root (reach-mcp-client-update.service)
# when the unprivileged Client has staged a verified archive and created the marker. This script holds no install logic of its own: it
# runs the public installer carried by the NEW release (install.sh, the one owner of the swap, the unit and everything the release needs)
# on that archive, never the installed old one. The staged file is written by the Client's account, so it is trusted for nothing: it is
# copied to a private directory and its SHA-256 must be listed in the Server's manifest before anything from it runs; the installer
# checks it again, and a failure leaves the current install and its bootstrap untouched.
# It is also the ONLY author of the terminal result (update/apply-result.json): the Client's apply-request.json is copied verbatim and closed with
# the outcome, so the Windows wrapper produces the same bytes. The request is correlation only, never an authority over the installer.
set -eu

die() {
  echo "apply-update-linux: $1" >&2
  exit 2
}

bootstrap="" install_dir="" unit_dir="" control=""
while [ $# -ge 2 ]; do
  case "$1" in
    --bootstrap) bootstrap="$2" ;;
    --install-dir) install_dir="$2" ;;
    --unit-dir) unit_dir="$2" ;;
    --control) control="$2" ;;
    *) die "unknown option $1" ;;
  esac
  shift 2
done
[ -n "$bootstrap" ] && [ -n "$install_dir" ] && [ -n "$unit_dir" ] && [ -n "$control" ] || die "usage: apply-update-linux.sh --bootstrap <file> --install-dir <dir> --unit-dir <dir> --control <file>"

state_dir="$(dirname "$bootstrap")"
staged="$state_dir/update/client.tgz"
request_file="$state_dir/update/apply-request.json"
result_file="$state_dir/update/apply-result.json"
# The request is consumed first, so a failure is never retried in a loop; the Client asks again on the next operator action.
rm -f "$state_dir/update/apply"
# Without a valid request there is nothing to correlate a result to, and a result is never invented: stop here.
[ -f "$request_file" ] || die "no apply request"
request="$(cat "$request_file")"
case "$request" in *[[:cntrl:]]*) die "the apply request is not one line" ;; esac
printf '%s\n' "$request" | grep -Eq '^\{"schema_version":1,"update_id":"[^"\\]+","from_build":"[^"\\]+","target_build":"[^"\\]+","artifact_sha256":"[0-9a-f]{64}"\}$' || die "the apply request is not the canonical shape"

# Commits the terminal result atomically (temp file, fsync, rename) and only then drops the request; a write that fails exits nonzero and leaves no half result.
write_result() {
  # The directory belongs to the runtime account: the temp file is created exclusively, so a planted link is not followed.
  rm -f "$result_file.tmp"
  (umask 022; set -C; printf '%s,"state":"%s"%s}\n' "${request%\}}" "$1" "$2" >"$result_file.tmp")
  sync "$result_file.tmp"
  mv -f "$result_file.tmp" "$result_file"
  rm -f "$request_file"
}
# The Client is (re)started only after its result is committed, so the new process always finds its receipt: a restart also makes a Client that was never stopped report it.
restart_client() {
  systemctl restart reach-mcp-client.service
}
fail() {
  echo "apply-update-linux: $1" >&2
  write_result failed ',"reason":"apply"'
  restart_client || true
  exit "${2:-2}"
}

[ -f "$staged" ] || fail "no staged archive"
# The only authority for where to update from: a regular file of this (root) account. Nothing in the runtime's bootstrap or state is consulted.
[ -f "$control" ] && [ ! -L "$control" ] && [ -O "$control" ] || fail "the privileged update control $control is missing or not owned by this account: rerun the installer"
origin="$(sed -n 's/^REACH_SERVER_ORIGIN=//p' "$control")"
trust_key="$(sed -n 's/^REACH_SERVER_TRUST_KEY=//p' "$control")"
case "$origin" in http://?*|https://?*) ;; *) fail "the privileged update control has no Server origin" ;; esac
printf '%s\n' "$trust_key" | grep -Eqx '[A-Za-z0-9_-]{43}' || fail "the privileged update control has no Server trust key"
work="$(mktemp -d)" || fail "no private work directory"
trap 'rm -rf "$staged" "$work"' EXIT
archive="$work/client.tgz"
cp "$staged" "$archive" || fail "the staged archive could not be copied"
curl -g --fail --silent --show-error --proto '=http,https' --max-redirs 0 --max-time 60 -o "$work/manifest.json" "$origin/release/manifest" || fail "the release manifest could not be downloaded"
sha="$(sha256sum "$archive" | cut -d ' ' -f 1)"
grep -Eq "\"sha256\"[[:space:]]*:[[:space:]]*\"$sha\"" "$work/manifest.json" || fail "the staged archive is not an artifact of the Server's release"
tar -xzf "$archive" -C "$work" --no-same-owner reach-client/deploy/install.sh || fail "the archive has no reach-client/deploy/install.sh"
code=0
REACH_NO_START=1 REACH_SERVER_TRUST_KEY="$trust_key" sh "$work/reach-client/deploy/install.sh" --server-origin "$origin" --control-dir "$(dirname "$control")" --state-dir "$state_dir" --install-dir "$install_dir" --unit-dir "$unit_dir" --staged "$archive" || code=$?
[ "$code" -eq 0 ] || fail "the installer failed; the current install was left in place" "$code"
write_result applied ""
# `applied` means the verified swap is committed and the start was requested; if the start itself is refused the attempt is `failed`, still before any new Client could connect.
restart_client || { echo "apply-update-linux: the Client could not be started" >&2; write_result failed ',"reason":"apply"'; exit 2; }
