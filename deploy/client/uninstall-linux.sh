#!/bin/sh
# Machine-level REACH Client uninstall for Linux, shipped inside the verified Linux Client archive next to install-linux.sh.
#   sudo sh <install-dir>/deploy/uninstall-linux.sh [--state-dir <abs-dir>] [--control-dir <abs-dir>]
# It trusts only the install owner record written by the installer in the root-only control directory (<control-dir>/install-owner.json), never
# anything in the state directory, which the runtime account can write. It removes only what that record proves REACH owns: the REACH unit, the
# runtime, the bootstrap (and with it the Client's private key), the update control, the record, and the state directory, the root and the
# service account only when the installer created them. A custom root, a directory that is not empty and an account that existed before are left alone.
# Safe to run again. It never touches the Server: the Client record there stays until an administrator removes it.
set -eu

DEFAULT_STATE_DIR=/var/lib/reach-mcp-client
DEFAULT_INSTALL_DIR=/opt/reach-mcp-client
DEFAULT_UNIT=/etc/systemd/system/reach-mcp-client.service
DEFAULT_CONTROL_DIR=/etc/reach-mcp-client

usage() {
  cat >&2 <<EOF
usage: uninstall-linux.sh [--state-dir <abs-dir>] [--control-dir <abs-dir>] [--test-no-system [--test-probe-install <dir>] [--test-probe-unit <file>]]
  --state-dir           the state directory of the install, default $DEFAULT_STATE_DIR
  --control-dir         the root-only control directory holding the install owner record, default $DEFAULT_CONTROL_DIR
  --test-no-system      tests only: no systemd and no account change
  --test-probe-install  tests only, with --test-no-system: the install checked when there is no receipt, default $DEFAULT_INSTALL_DIR
  --test-probe-unit     tests only, with --test-no-system: the unit checked when there is no receipt, default $DEFAULT_UNIT
EOF
  exit 2
}

die() {
  echo "uninstall-linux: $1" >&2
  exit 2
}

state_dir="$DEFAULT_STATE_DIR" control_dir="$DEFAULT_CONTROL_DIR" system=1 probe_install="$DEFAULT_INSTALL_DIR" probe_unit="$DEFAULT_UNIT" probed=0
while [ $# -gt 0 ]; do
  case "$1" in
    --test-no-system) system=0; shift ;;
    --state-dir) [ $# -ge 2 ] || usage; state_dir="$2"; shift 2 ;;
    --control-dir) [ $# -ge 2 ] || usage; control_dir="$2"; shift 2 ;;
    --test-probe-install) [ $# -ge 2 ] || usage; probe_install="$2" probed=1; shift 2 ;;
    --test-probe-unit) [ $# -ge 2 ] || usage; probe_unit="$2" probed=1; shift 2 ;;
    *) usage ;;
  esac
done
# The probe overrides keep a hermetic test away from the host's real install; a privileged run always checks the defaults.
[ "$probed" = 0 ] || [ "$system" = 0 ] || usage
[ "$(uname -s)" = Linux ] || die "this uninstaller supports Linux only"
[ "$system" = 0 ] || [ "$(id -u)" = 0 ] || die "run as root (sudo sh)"
state_dir="${state_dir%/}" control_dir="${control_dir%/}"
owner="$control_dir/install-owner.json"
legacy_receipt="$state_dir/install-receipt.json"
for f in "$owner" "$legacy_receipt"; do [ ! -L "$f" ] || die "$f is a symbolic link: refusing to use it"; done

if [ ! -f "$owner" ]; then
  # A receipt in the state directory is from an older installer and sits where the runtime account can write: it is never authority.
  [ ! -f "$legacy_receipt" ] || die "no install owner record at $owner; $legacy_receipt is from an older installer and is not trusted: remove the old installation by hand (docs/architecture.md, Client installation)"
  # No owner record means no proof of what is REACH's: an install that still exists is refused, a clean machine is already done.
  for leftover in "$probe_install" "$probe_unit"; do
    [ ! -e "$leftover" ] || die "no install owner record at $owner, but $leftover exists: refusing to guess what is REACH's"
  done
  echo "Nothing to uninstall: no REACH Client owner record at $owner."
  exit 0
fi
# Root-owned and not writable by anyone else, or it is not the record the installer wrote.
if [ "$system" = 1 ]; then
  [ "$(stat -c %u "$owner")" = 0 ] && [ "$(stat -c %u "$control_dir")" = 0 ] || die "$owner or $control_dir is not owned by root: refusing to trust it"
  case "$(stat -c %A "$owner")" in -???????w? | -????w????) die "$owner is writable by other accounts: refusing to trust it" ;; esac
fi
node_bin="$(command -v node)" || die "node was not found on PATH (it reads the owner record)"

# Read and validate the owner record; one value per line: install dir, bootstrap, root, unit dir, unit name, service user, then the three ownership flags.
READ='
const fs = require("node:fs");
const fail = (m) => { process.stderr.write("uninstall-linux: " + m + "\n"); process.exit(2); };
let r;
try { r = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { fail("the install owner record is not valid JSON"); }
const plain = (v) => typeof v === "string" && /^\/[A-Za-z0-9._ \/-]+$/.test(v) && !/(^|\/)\.\.?(\/|$)|\/\// .test(v);
if (!r || r.schema_version !== 1 || r.platform !== "linux") fail("unsupported install owner record");
for (const k of ["install_dir", "state_dir", "bootstrap", "unit_dir"]) if (!plain(r[k])) fail("the owner record has a bad " + k);
if (r.root !== "/" && !plain(r.root)) fail("the owner record has a bad root");
if (r.state_dir.replace(/\/$/, "") !== process.argv[2]) fail("the owner record belongs to another state directory");
if (r.bootstrap !== process.argv[2] + "/bootstrap.env") fail("the owner record bootstrap is not inside its state directory");
if (r.unit_name !== "reach-mcp-client.service") fail("the owner record names a unit that is not the REACH unit");
if (r.service_user !== null && !(typeof r.service_user === "string" && /^[a-z0-9_-]+$/.test(r.service_user))) fail("the owner record has a bad service user");
if (!r.owned || typeof r.owned !== "object" || ["state_dir", "root", "service_user"].some((k) => typeof r.owned[k] !== "boolean")) fail("the owner record has no valid ownership flags");
process.stdout.write([r.install_dir, r.bootstrap, r.root, r.unit_dir, r.unit_name, r.service_user ?? "", r.owned.state_dir ? 1 : 0, r.owned.root ? 1 : 0, r.owned.service_user ? 1 : 0].join("\n") + "\n");
'
read_owner="$("$node_bin" -e "$READ" "$owner" "$state_dir")" || exit 2
field() { printf '%s\n' "$read_owner" | sed -n "$1p"; }
install_dir="$(field 1)" bootstrap="$(field 2)" root="$(field 3)" unit_dir="$(field 4)" unit_name="$(field 5)" service_user="$(field 6)"
own_state="$(field 7)" own_root="$(field 8)" own_user="$(field 9)"
root="${root%/}"
[ "$root" != "${install_dir%/}" ] || die "the owner record root is the install directory"

# The service: only a unit that runs the REACH launcher from the recorded install directory is stopped and removed.
unit="$unit_dir/$unit_name"
if [ -e "$unit" ]; then
  grep '^ExecStart=' "$unit" | grep -Fq "\"${install_dir%/}/reach-client.mjs\"" || die "$unit does not run the REACH Client from $install_dir: refusing to remove it"
  if [ "$system" = 1 ]; then systemctl disable --now "$unit_name" reach-mcp-client-update.path reach-mcp-client-privileged.path >/dev/null 2>&1 || true; fi
  rm -f "$unit" "$unit_dir/reach-mcp-client-update.path" "$unit_dir/reach-mcp-client-update.service" "$unit_dir/reach-mcp-client-privileged.path" "$unit_dir/reach-mcp-client-privileged.service"
  if [ "$system" = 1 ]; then systemctl daemon-reload; fi
fi

# The runtime: only a directory that holds the REACH launcher.
if [ -e "$install_dir" ]; then
  [ -f "${install_dir%/}/reach-client.mjs" ] || die "$install_dir is not a REACH Client install: refusing to remove it"
  rm -rf "$install_dir"
fi

# The bootstrap carries the Client's id and private key: it goes with the install; a link there is removed, never followed. The root is removed only when REACH created it and it is empty.
rm -f "$bootstrap"
kept=""
if [ "$own_root" = 1 ] && [ -d "$root" ]; then rmdir "$root" 2>/dev/null || kept="$kept $root"; fi
if [ "$own_user" = 1 ] && [ -n "$service_user" ] && [ "$system" = 1 ] && id "$service_user" >/dev/null 2>&1; then userdel "$service_user" >/dev/null 2>&1 || kept="$kept account:$service_user"; fi
rm -f "$legacy_receipt"
# The privileged hand-off directory holds only transient request/result files.
rm -rf "$state_dir/privileged"
if [ "$own_state" = 1 ] && [ -d "$state_dir" ]; then rmdir "$state_dir" 2>/dev/null || kept="$kept $state_dir"; fi
# The privileged half goes last, the owner record after everything it proved: a failure above leaves it for a rerun.
rm -f "$control_dir/update-control.env" "$control_dir/privileged-ledger.json" "$owner"
rmdir "$control_dir" 2>/dev/null || true
echo "REACH Client uninstalled.${kept:+ Left in place (not empty or not removable):$kept}"
echo "The Server still lists this Client until an administrator removes it there."
