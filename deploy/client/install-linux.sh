#!/usr/bin/env bash
# Machine-level REACH Client install for Linux, from the release artifact (reach-client-linux-x64.tgz): one Client per machine,
# never per project. The install directory and the bootstrap file are separate: binaries go to the install directory, while the
# endpoint, Client id, private key and root anchors stay only in the operator's protected bootstrap file, which this script never
# reads or copies. Install and update are explicit operator actions; nothing here updates itself.
set -eu

DEFAULT_INSTALL_DIR=/opt/reach-mcp-client
UNIT_NAME=reach-mcp-client.service
UPDATE_PATH=reach-mcp-client-update.path
UPDATE_SERVICE=reach-mcp-client-update.service
PRIVILEGED_PATH=reach-mcp-client-privileged.path
PRIVILEGED_SERVICE=reach-mcp-client-privileged.service
DEFAULT_CONTROL_DIR=/etc/reach-mcp-client
TOP=reach-client

usage() {
  cat >&2 <<EOF
usage: install-linux.sh --archive <reach-client-linux-x64.tgz> --bootstrap <abs-file> --build <id>
                        [--install-dir <abs-dir>] [--unit-dir <abs-dir>] [--node <abs-file>] [--user <name>]
                        [--control-dir <abs-dir>] [--allow-insecure-ws] [--enable]
  --install-dir  default $DEFAULT_INSTALL_DIR (an explicit operator choice, never a Server setting)
  --unit-dir     default /etc/systemd/system; the unit is written there, systemd is only touched with --enable
  --enable       daemon-reload, then enable and start $UNIT_NAME
EOF
  exit 2
}

die() {
  echo "install-linux: $1" >&2
  exit 2
}

archive="" bootstrap="" build="" install_dir="$DEFAULT_INSTALL_DIR" unit_dir=/etc/systemd/system node_bin="" run_user="" control_dir="$DEFAULT_CONTROL_DIR" insecure=0 enable=0
while [ $# -gt 0 ]; do
  case "$1" in
    --allow-insecure-ws) insecure=1; shift; continue ;;
    --enable) enable=1; shift; continue ;;
    --archive | --bootstrap | --build | --install-dir | --unit-dir | --node | --user | --control-dir) [ $# -ge 2 ] || usage ;;
    *) usage ;;
  esac
  case "$1" in
    --archive) archive="$2" ;;
    --bootstrap) bootstrap="$2" ;;
    --build) build="$2" ;;
    --install-dir) install_dir="$2" ;;
    --unit-dir) unit_dir="$2" ;;
    --node) node_bin="$2" ;;
    --user) run_user="$2" ;;
    --control-dir) control_dir="$2" ;;
  esac
  shift 2
done
[ -n "$archive" ] && [ -n "$bootstrap" ] && [ -n "$build" ] || usage

# An absolute, plain path that is not "/". Depth is not a safety property; a non-empty directory that is not a REACH install is refused below.
check_path() {
  case "$2" in
    /*) ;;
    *) die "$1 must be an absolute path" ;;
  esac
  [ "$2" != / ] || die "$1 must not be /"
  case "$2" in
    *[!A-Za-z0-9._/\ -]*) die "$1 may contain only letters, digits, space and . _ / -" ;;
  esac
  case "$2/" in
    */../* | */./* | *//*) die "$1 must not contain empty, . or .. segments" ;;
  esac
}

check_path --install-dir "$install_dir"
check_path --bootstrap "$bootstrap"
check_path --unit-dir "$unit_dir"
check_path --control-dir "$control_dir"
install_dir="${install_dir%/}"
case "$bootstrap/" in
  "$install_dir"/*) die "--bootstrap must live outside the install directory (the bootstrap is not part of the install)" ;;
esac
case "$build" in
  [A-Za-z0-9]*) ;;
  *) die "--build must start with a letter or digit" ;;
esac
case "$build" in
  *[!A-Za-z0-9._-]*) die "--build may contain only letters, digits and . _ -" ;;
esac
[ "${#build}" -le 128 ] || die "--build is longer than 128 characters"
[ -z "$run_user" ] || case "$run_user" in
  *[!a-z0-9_-]*) die "--user is not a plain account name" ;;
esac
[ -f "$archive" ] || die "--archive is not a file"
if [ -z "$node_bin" ]; then
  node_bin="$(command -v node)" || die "node was not found; pass --node <abs-file>"
fi
check_path --node "$node_bin"
[ -x "$node_bin" ] || die "--node is not executable"

# The archive must hold one top directory and only regular files and directories under it.
tar -tzf "$archive" | while IFS= read -r entry; do
  case "$entry" in
    "$TOP"/* | "$TOP"/) ;;
    *) die "archive entry outside $TOP/: refusing the archive" ;;
  esac
  case "/$entry" in
    */../*) die "archive entry with a .. segment: refusing the archive" ;;
  esac
done
if tar -tvzf "$archive" | grep -q '^[lh]'; then die "archive contains a link: refusing the archive"; fi

if [ -e "$install_dir" ] && [ -n "$(ls -A "$install_dir")" ] && [ ! -f "$install_dir/$TOP.mjs" ]; then
  die "$install_dir exists, is not empty and is not a REACH Client install: refusing to replace it"
fi

# The unit name is REACH's, but a file already there that does not run the REACH launcher belongs to someone else: refuse before any change.
if [ -e "$unit_dir/$UNIT_NAME" ] && ! grep '^ExecStart=' "$unit_dir/$UNIT_NAME" | grep -Fq "\"$install_dir/$TOP.mjs\""; then
  die "$unit_dir/$UNIT_NAME exists and is not a REACH Client unit: refusing to overwrite it"
fi

parent="$(dirname "$install_dir")"
mkdir -p "$parent" "$unit_dir"
stage="$install_dir.new.$$"
old="$install_dir.old.$$"
trap 'rm -rf "$stage" "$old"' EXIT
mkdir "$stage"
tar -xzf "$archive" -C "$stage" --no-same-owner
[ -f "$stage/$TOP/$TOP.mjs" ] || die "archive has no $TOP/$TOP.mjs launcher"

# Replace: a failure before the swap leaves the previous install untouched; the old tree is removed only after the new one is in place.
if [ -e "$install_dir" ]; then mv "$install_dir" "$old"; fi
if ! mv "$stage/$TOP" "$install_dir"; then
  if [ -e "$old" ]; then mv "$old" "$install_dir"; fi
  die "could not move the new install into place; the previous install was restored"
fi

unit="$unit_dir/$UNIT_NAME"
{
  echo "# REACH MCP Client, installed from a release artifact. The endpoint, Client id, private key and root anchors live only in the bootstrap file."
  echo "[Unit]"
  echo "Description=REACH MCP Client"
  echo "After=network-online.target"
  echo "Wants=network-online.target"
  echo
  echo "[Service]"
  echo "Type=simple"
  if [ -n "$run_user" ]; then echo "User=$run_user"; fi
  line="ExecStart=\"$node_bin\" --use-system-ca \"$install_dir/$TOP.mjs\" --bootstrap \"$bootstrap\" --build $build"
  if [ "$insecure" = 1 ]; then line="$line --allow-insecure-ws"; fi
  echo "$line"
  echo "Restart=on-failure"
  echo "RestartSec=2"
  echo "RestartPreventExitStatus=3"
  echo
  echo "[Install]"
  echo "WantedBy=multi-user.target"
} >"$unit.tmp"
chmod 0644 "$unit.tmp"
mv "$unit.tmp" "$unit"

# The operator-triggered update. The Client runs as an unprivileged user and cannot replace this install, so the installer registers the
# privileged half next to it: a path unit that fires when the Client creates the marker in its update directory, and a one-shot service
# that runs the update script shipped in this install. The marker carries no data; the script takes the Server origin and trust key from the
# root-only control file the public installer wrote, and re-verifies everything against that Server.
state_dir="$(dirname "$bootstrap")"
{
  echo "# Fires when the REACH Client asks for an update (it only creates the marker)."
  echo "[Unit]"
  echo "Description=REACH MCP Client update request"
  echo
  echo "[Path]"
  echo "PathExists=$state_dir/update/apply"
  echo "Unit=$UPDATE_SERVICE"
  echo
  echo "[Install]"
  echo "WantedBy=multi-user.target"
} >"$unit_dir/$UPDATE_PATH.tmp"
{
  echo "# Applies a staged REACH Client update with the installer, as root; started only by $UPDATE_PATH."
  echo "[Unit]"
  echo "Description=REACH MCP Client update"
  echo
  echo "[Service]"
  echo "Type=oneshot"
  echo "Environment=\"PATH=$(dirname "$node_bin"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\""
  echo "ExecStart=/bin/sh \"$install_dir/deploy/apply-update-linux.sh\" --bootstrap \"$bootstrap\" --install-dir \"$install_dir\" --unit-dir \"$unit_dir\" --control \"${control_dir%/}/update-control.env\""
} >"$unit_dir/$UPDATE_SERVICE.tmp"
chmod 0644 "$unit_dir/$UPDATE_PATH.tmp" "$unit_dir/$UPDATE_SERVICE.tmp"
mv "$unit_dir/$UPDATE_PATH.tmp" "$unit_dir/$UPDATE_PATH"
mv "$unit_dir/$UPDATE_SERVICE.tmp" "$unit_dir/$UPDATE_SERVICE"

# Privileged execution (ADR-0006): the one root broker. A separate fixed-purpose pair, never the update script: the path unit fires when the
# Client creates the marker, the one-shot service runs the broker shipped in this install. The request in the state directory is transport only;
# the broker runs it only under a valid Server trust signature checked against the root-only control file, once (replay ledger next to it).
{
  echo "# Fires when the REACH Client hands a Server-signed privileged command to the broker (it only creates the marker)."
  echo "[Unit]"
  echo "Description=REACH MCP Client privileged request"
  echo
  echo "[Path]"
  echo "PathExists=$state_dir/privileged/run"
  echo "Unit=$PRIVILEGED_SERVICE"
  echo
  echo "[Install]"
  echo "WantedBy=multi-user.target"
} >"$unit_dir/$PRIVILEGED_PATH.tmp"
{
  echo "# Runs one Server-signed privileged command as root through the REACH broker; started only by $PRIVILEGED_PATH."
  echo "[Unit]"
  echo "Description=REACH MCP Client privileged broker"
  echo
  echo "[Service]"
  echo "Type=oneshot"
  echo "ExecStart=\"$node_bin\" \"$install_dir/$TOP.mjs\" --privileged-broker --control-dir \"${control_dir%/}\" --state-dir \"$state_dir\""
} >"$unit_dir/$PRIVILEGED_SERVICE.tmp"
chmod 0644 "$unit_dir/$PRIVILEGED_PATH.tmp" "$unit_dir/$PRIVILEGED_SERVICE.tmp"
mv "$unit_dir/$PRIVILEGED_PATH.tmp" "$unit_dir/$PRIVILEGED_PATH"
mv "$unit_dir/$PRIVILEGED_SERVICE.tmp" "$unit_dir/$PRIVILEGED_SERVICE"

# A running Client keeps its old files in memory, so a rerun (an update) restarts it onto the new install; a first install simply starts it.
# The update wrapper sets REACH_NO_START=1: it commits the terminal apply result first and only then restarts the Client, so the new process can never connect before its receipt exists.
if [ "$enable" = 1 ]; then
  systemctl daemon-reload
  systemctl enable "$UNIT_NAME" "$UPDATE_PATH" "$PRIVILEGED_PATH"
  [ "${REACH_NO_START:-}" = 1 ] || systemctl restart "$UNIT_NAME"
  systemctl start "$UPDATE_PATH" "$PRIVILEGED_PATH"
fi
echo "installed $install_dir, unit $unit"
