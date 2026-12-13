#!/bin/sh
# The public one-line REACH Client installer for Linux, served by the Server as /install.sh and declared in the release manifest.
#   curl -fsSL https://<server>/install.sh | sudo sh -s -- --server-origin https://<server>
# It never guesses the Server: the origin is the one argument. It reads the release manifest (schema v2) from that origin, selects the one
# client/linux/<arch> artifact, downloads it from the manifest's relative path, verifies size and SHA-256, and hands the archive to the
# low-level machine installer it carries (deploy/install-linux.sh, the sole owner of the swap and the systemd unit). It writes a bootstrap
# with only the endpoint and a root anchor. The Client generates its own id and private key on first start; nothing here makes or sees them.
# Prerequisites: curl, tar, systemd and Node >= 24 (the Client runtime itself needs it; the script also uses it to read the manifest).
set -eu

SERVICE_USER=reach-mcp
DEFAULT_STATE_DIR=/var/lib/reach-mcp-client
DEFAULT_INSTALL_DIR=/opt/reach-mcp-client
DEFAULT_UNIT_DIR=/etc/systemd/system
DEFAULT_CONTROL_DIR=/etc/reach-mcp-client

usage() {
  cat >&2 <<EOF
usage: install.sh --server-origin http[s]://<host>[:<port>] [--root <abs-dir>] [--state-dir <abs-dir>] [--install-dir <abs-dir>] [--unit-dir <abs-dir>] [--control-dir <abs-dir>] [--staged <abs-file>] [--recover-trust] [--run-as-user <existing-user>] [--allow-whole-disk] [--test-no-system]
  --root         the one physical root the Client may serve; default <state-dir>/root (any directory, including /)
  --run-as-user  run the Client as this existing account (Read, Write and Execute then have exactly its permissions); it is never created,
                 changed or removed. Without it an installed Client keeps the account of its unit; a first install uses the dedicated $SERVICE_USER account, created when absent
  --allow-whole-disk  required to share / (the whole disk) as the root; without it the installer stops and shows the warning
  --control-dir  root-only directory of the privileged update control (Server origin and trust key), default $DEFAULT_CONTROL_DIR
  --staged       an already downloaded archive (an operator-triggered update stages it); it is still checked against the manifest's size and SHA-256 before anything changes
  --recover-trust  explicit recovery after the Server key was lost: replaces the pinned Server key and resets its epoch and generation, only when REACH_SERVER_TRUST_KEY (the new key, obtained out of band) is set and equals the key the Server publishes; never with --staged
  --test-no-system  tests only: no account, ownership or systemd change; the unit is written and not started
EOF
  exit 2
}

die() {
  echo "install.sh: $1" >&2
  exit 2
}

staged="" recover="" run_as_user="" origin="" root="" root_given="" whole_disk="" state_dir="$DEFAULT_STATE_DIR" install_dir="$DEFAULT_INSTALL_DIR" unit_dir="$DEFAULT_UNIT_DIR" control_dir="" system=1
while [ $# -gt 0 ]; do
  case "$1" in
    --test-no-system) system=0; shift; continue ;;
    --allow-whole-disk) whole_disk=1; shift; continue ;;
    --recover-trust) recover=1; shift; continue ;;
    --server-origin | --root | --state-dir | --install-dir | --unit-dir | --control-dir | --staged | --run-as-user) [ $# -ge 2 ] || usage ;;
    *) usage ;;
  esac
  case "$1" in
    --server-origin) origin="$2" ;;
    --root) root="$2"; root_given=1 ;;
    --state-dir) state_dir="$2" ;;
    --install-dir) install_dir="$2" ;;
    --unit-dir) unit_dir="$2" ;;
    --control-dir) control_dir="$2" ;;
    --staged) staged="$2" ;;
    --run-as-user) run_as_user="$2"; [ -n "$run_as_user" ] || usage ;;
  esac
  shift 2
done
[ -n "$origin" ] || { echo "install.sh: ERROR: --server-origin is required" >&2; usage; }
case "$run_as_user" in
  "") ;;
  [!a-z_]* | *[!a-z0-9_-]*) die "--run-as-user is not a plain account name" ;;
esac

# A plain http(s):// authority: host name, IPv4 or bracketed IPv6, an optional port, an optional trailing slash, nothing else.
origin="${origin%/}"
case "$origin" in
  http://*) scheme=http; authority="${origin#http://}" ;;
  https://*) scheme=https; authority="${origin#https://}" ;;
  *) die "--server-origin must be http[s]://<host>[:<port>]" ;;
esac
[ -n "$authority" ] || die "--server-origin has no host"
case "$authority" in
  *[!A-Za-z0-9.:\[\]-]*) die "--server-origin must be a plain host[:port] with no credentials, path, query or fragment" ;;
  [-.:]* | *[-.]) die "--server-origin is not a valid host" ;;
esac
case "$authority" in
  *:*[!0-9]*) case "$authority" in \[*\]*) ;; *) die "--server-origin has a bad port" ;; esac ;;
esac

abs_path() {
  case "$2" in
    /*) ;;
    *) die "$1 must be an absolute path" ;;
  esac
  [ "$2" != / ] || die "$1 must not be /"
  case "$2" in
    *[!A-Za-z0-9._/-]*) die "$1 may contain only letters, digits and . _ / -" ;;
  esac
  case "$2/" in
    */../* | */./* | *//*) die "$1 must not contain empty, . or .. segments" ;;
  esac
  # Depth is not a safety property: /scope, /data or /projects are valid. Only / itself is refused. Protection against replacing a
  # directory that is not REACH's is by ownership below (state directory here, install directory and unit file in install-linux.sh).
}
abs_path --state-dir "$state_dir"
abs_path --install-dir "$install_dir"
abs_path --unit-dir "$unit_dir"
state_dir="${state_dir%/}"
# A test install never writes under the host's /etc.
if [ -z "$control_dir" ]; then if [ "$system" = 1 ]; then control_dir="$DEFAULT_CONTROL_DIR"; else control_dir="${unit_dir%/}/reach-mcp-client-control"; fi; fi
abs_path --control-dir "$control_dir"
control_dir="${control_dir%/}"
case "$control_dir/" in "$state_dir"/*) die "--control-dir must be outside the state directory, which the runtime account can write" ;; esac
control="$control_dir/update-control.env"
# The install owner record is the one authority over what this installation is and owns; it lives in the root-only control directory.
owner="$control_dir/install-owner.json"
legacy_receipt="$state_dir/install-receipt.json"
# These files live where the runtime account can write and this script runs as root: a link there is never followed.
for f in "$state_dir/bootstrap.env" "$legacy_receipt" "$owner"; do [ ! -L "$f" ] || die "$f is a symbolic link: refusing to use it"; done
if [ -d "$state_dir" ] && [ -n "$(ls -A "$state_dir")" ] && [ ! -f "$legacy_receipt" ] && [ ! -f "$state_dir/bootstrap.env" ]; then
  die "$state_dir exists, is not empty and is not a REACH Client state directory: refusing to use it"
fi
[ -n "$root" ] || root="$state_dir/root"
if [ "$root" = / ]; then
  echo "install.sh: WARNING: --root / shares the WHOLE DISK of this machine with the REACH Server (as C:\\ would on Windows)." >&2
  [ -n "$whole_disk" ] || die "to confirm it, run again with --allow-whole-disk"
else
  abs_path --root "$root"
  root="${root%/}"
fi

[ "$(uname -s)" = Linux ] || die "this installer supports Linux only"
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  *) die "unsupported architecture $(uname -m): only x86_64 is supported" ;;
esac
command -v curl >/dev/null 2>&1 || die "curl was not found"
command -v tar >/dev/null 2>&1 || die "tar was not found"
node_bin="$(command -v node)" || die "Node >= 24 was not found on PATH (sudo may reset PATH: pass it through or install a system Node)"
[ "$("$node_bin" -p 'process.versions.node.split(".")[0]')" -ge 24 ] 2>/dev/null || die "Node >= 24 is required, found $("$node_bin" -v)"
[ "$system" = 0 ] || [ "$(id -u)" = 0 ] || die "run as root (sudo sh)"

# Ownership is decided before the first change: what this installer creates is recorded as owned, anything that already existed is never claimed.
# A rerun keeps the original flags and the root of the first install; a different --root has to wait for an uninstall.
# Strict schema, the plain path grammar, and bound to the state directory given now. Prints: root, the three ownership flags, install dir,
# unit dir, state dir, service user.
READ_OWNER='
const fs = require("node:fs");
let r;
try { r = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(2); }
const plain = (v) => typeof v === "string" && /^\/[A-Za-z0-9._ \/-]+$/.test(v) && !/(^|\/)\.\.?(\/|$)|\/\//.test(v);
if (!r || r.schema_version !== 1 || r.platform !== "linux" || !r.owned || typeof r.owned !== "object") process.exit(2);
for (const k of ["install_dir", "state_dir", "bootstrap", "unit_dir"]) if (!plain(r[k])) process.exit(2);
if (r.root !== "/" && !plain(r.root)) process.exit(2);
if (r.state_dir.replace(/\/$/, "") !== process.argv[2]) process.exit(2);
if (r.unit_name !== "reach-mcp-client.service" || r.bootstrap !== process.argv[2] + "/bootstrap.env") process.exit(2);
if (r.service_user !== null && !(typeof r.service_user === "string" && /^[a-z_][a-z0-9_-]*$/.test(r.service_user))) process.exit(2);
for (const k of ["state_dir", "root", "service_user"]) if (typeof r.owned[k] !== "boolean") process.exit(2);
process.stdout.write([r.root, r.owned.state_dir ? 1 : 0, r.owned.root ? 1 : 0, r.owned.service_user ? 1 : 0, r.install_dir, r.unit_dir, r.state_dir, r.service_user ?? ""].join("\n") + "\n");
'
# The runtime account can rewrite anything in the state directory, so an old receipt there is never imported as authority. The one exception is
# the migration of a pre-owner install by the privileged update (--staged, passed only by the root update wrapper, including the one an older
# release installed): its coordinates come from the root-owned update unit, every ownership claim is false, and the receipt is only checked for consistency.
migrating=0
if [ ! -f "$owner" ] && [ -f "$legacy_receipt" ]; then
  [ -n "$staged" ] && [ "$system" = 1 ] || die "$legacy_receipt is an install receipt from an older installer, kept where the runtime account can write it, and is no longer trusted. Nothing was changed. Remove the old installation by hand (docs/architecture.md, Client installation) or update it from the Admin UI (Update Client), then install again"
  migrating=1
fi
own_state=0 own_root=0 own_user=0 prior_user=""
if [ -f "$owner" ]; then
  # Root-owned and not writable by anyone else, or it is not the record this installer wrote.
  if [ "$system" = 1 ]; then
    [ "$(stat -c %u "$owner")" = 0 ] && [ "$(stat -c %u "$control_dir")" = 0 ] || die "$owner or $control_dir is not owned by root: refusing to trust it"
    case "$(stat -c %A "$owner")" in -???????w? | -????w????) die "$owner is writable by other accounts: refusing to trust it" ;; esac
  fi
  prior="$("$node_bin" -e "$READ_OWNER" "$owner" "$state_dir")" || die "the install owner record $owner is not valid"
  prior_root="$(printf '%s\n' "$prior" | sed -n 1p)"
  own_state="$(printf '%s\n' "$prior" | sed -n 2p)" own_root="$(printf '%s\n' "$prior" | sed -n 3p)" own_user="$(printf '%s\n' "$prior" | sed -n 4p)"
  # The owner record is the identity of one installation: its runtime and unit coordinates cannot be redefined by a rerun.
  prior_install="$(printf '%s\n' "$prior" | sed -n 5p)" prior_unit_dir="$(printf '%s\n' "$prior" | sed -n 6p)" prior_state="$(printf '%s\n' "$prior" | sed -n 7p)"
  prior_user="$(printf '%s\n' "$prior" | sed -n 8p)"
  if [ "${install_dir%/}" != "$prior_install" ]; then die "this machine is already installed in $prior_install: uninstall first to change --install-dir"; fi
  if [ "${unit_dir%/}" != "$prior_unit_dir" ]; then die "this machine is already installed with units in $prior_unit_dir: uninstall first to change --unit-dir"; fi
  if [ -n "$root_given" ] && [ "$root" != "$prior_root" ]; then die "this machine is already installed with root $prior_root: uninstall first to change it"; fi
  root="$prior_root"
elif [ "$migrating" = 1 ]; then
  # The receipt names the install it came from; one that disagrees with the root-owned coordinates is not this install.
  "$node_bin" -e 'try { const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.exit(r && typeof r === "object" && (r.install_dir === undefined || String(r.install_dir).replace(/\/$/, "") === process.argv[2]) ? 0 : 2); } catch { process.exit(2); }' "$legacy_receipt" "${install_dir%/}" || die "$legacy_receipt does not describe the install in ${install_dir%/}: nothing was changed"
  # The root stays what the bootstrap already says (configuration only, never a reason to change access); it is proved below like any root.
  if [ -z "$root_given" ]; then
    root="$("$node_bin" -e 'const m = /^REACH_ROOTS=(.*)$/m.exec(require("node:fs").readFileSync(process.argv[1], "utf8")); try { const r = JSON.parse(m[1])[0]; if (typeof r === "string") process.stdout.write(r); else process.exit(2); } catch { process.exit(2); }' "$state_dir/bootstrap.env")" || die "the bootstrap of the install being migrated has no root: nothing was changed"
    [ "$root" = / ] || { abs_path --root "$root"; root="${root%/}"; }
  fi
else
  [ -d "$state_dir" ] || own_state=1
  [ -d "$root" ] || own_root=1
fi
# The one runtime identity: the operator's explicit choice, else the User= of the installed REACH unit, else the owner record, else the dedicated
# default. Only the default account may be created here.
unit="$unit_dir/reach-mcp-client.service"
unit_user=""
if [ -f "$unit" ] && grep '^ExecStart=' "$unit" | grep -Fq "\"${install_dir%/}/reach-client.mjs\""; then unit_user="$(sed -n 's/^User=//p' "$unit" | sed -n 1p)"; fi
run_user="${run_as_user:-${unit_user:-${prior_user:-$SERVICE_USER}}}"
# Ownership belongs to the account REACH created, which is only ever the default one: another account is never REACH's to remove.
[ "$run_user" = "$SERVICE_USER" ] || own_user=0
if [ "$system" = 1 ]; then
  if ! id "$run_user" >/dev/null 2>&1; then
    { [ -z "$run_as_user" ] && [ "$run_user" = "$SERVICE_USER" ]; } || die "the account $run_user does not exist: REACH does not create it. Nothing was changed."
  elif [ "$(id -u "$run_user")" = 0 ]; then
    die "the account $run_user is root: the Client never runs as root. Nothing was changed."
  fi
fi

# The unit runs this exact Node as the runtime account, so that account must be able to execute it (and traverse every parent directory) and to
# enter and list an existing root. Prove it directly, before anything on the machine changes: a Node inside a private home would otherwise install
# fine and then die with systemd 203/EXEC. Nothing is chowned or chmodded to make a check pass.
# An account that does not exist yet is created later with no group memberships, so it can only act as "others": uid 65534 with no groups
# stands in for it, and nothing is created for the check. Commands run under sh because setpriv execs its target in a way that skips the parent-directory traversal check of the new uid. Switching users needs root; in --test-no-system as a normal user there is no way to do it, so the checks are skipped there.
if [ "$system" = 1 ] || [ "$(id -u)" = 0 ]; then
  # runuser and setpriv are util-linux tools that live in /usr/sbin or /usr/bin, which a sudo PATH may not include.
  sys_path="$PATH:/usr/sbin:/sbin:/usr/bin:/bin"
  if id "$run_user" >/dev/null 2>&1; then
    runuser_bin="$(PATH="$sys_path" command -v runuser)" || die "runuser was not found: cannot prove what $run_user can access"
    as_run_user() { (cd / && "$runuser_bin" -u "$run_user" -- "$@" >/dev/null 2>&1); }
  else
    setpriv_bin="$(PATH="$sys_path" command -v setpriv)" || die "setpriv was not found: cannot prove what the new $run_user account can access"
    as_run_user() { (cd / && "$setpriv_bin" --reuid=65534 --regid=65534 --clear-groups "$@" >/dev/null 2>&1); }
  fi
  as_run_user sh -c '"$1" -v' sh "$node_bin" || die "the service user $run_user cannot run $node_bin (a parent directory is probably not traversable, for example a Node inside a private home): install a system Node such as /usr/local/bin/node, put it first on PATH and run again. Nothing was changed."
  # A root inside the state directory is REACH's own and is handed to the account below. --test-no-system installs no runtime identity, so
  # there is no account whose access to the root could be proved.
  case "$root/" in
    "$state_dir"/*) ;;
    *) [ "$system" = 0 ] || [ ! -d "$root" ] || as_run_user sh -c 'cd "$1" && ls . >/dev/null' sh "$root" || die "the service user $run_user cannot enter and list the root $root: grant that account access or choose another --run-as-user. Nothing was changed." ;;
  esac
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
chmod 700 "$work"

# One fetch policy: only the explicitly configured HTTP(S) origin, with redirects disabled so the origin can never be switched silently.
fetch() {
  curl -g --fail --silent --show-error --proto '=http,https' --max-redirs 0 --max-time 600 -o "$2" "$origin$1" || die "could not download $origin$1"
}

fetch /release/manifest "$work/manifest.json"

# Trust on first use (ADR-0005): the Server public key goes into the bootstrap as the Client's pin. REACH_SERVER_TRUST_KEY
# (obtained out of band) turns it into an expected value that must match; HTTPS additionally protects transport when configured.
fetch /release/trust-key "$work/trust-key.json"
server_key="$("$node_bin" -e 'try { const k = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).public_key; if (typeof k === "string" && /^[A-Za-z0-9_-]{43}$/.test(k)) process.stdout.write(k); else process.exit(2); } catch { process.exit(2); }' "$work/trust-key.json")" || die "the Server did not publish a valid trust key"
if [ -n "${REACH_SERVER_TRUST_KEY:-}" ] && [ "$REACH_SERVER_TRUST_KEY" != "$server_key" ]; then die "the Server trust key differs from REACH_SERVER_TRUST_KEY: nothing was pinned or installed"; fi
# An existing pin is trust state: a normal install, rerun or update never replaces it from this unauthenticated http answer. Replacing it is the separate,
# explicit --recover-trust, and only with the new key supplied out of band. Every check here runs before anything is created or changed.
existing_pin=""
if [ -f "$state_dir/bootstrap.env" ]; then existing_pin="$(sed -n 's/^REACH_SERVER_TRUST_KEY=//p' "$state_dir/bootstrap.env" | sed -n 1p)"; fi
if [ -n "$recover" ]; then
  [ -z "$staged" ] || die "--recover-trust cannot be combined with --staged: an update never changes the pinned Server key"
  [ -n "${REACH_SERVER_TRUST_KEY:-}" ] || die "--recover-trust needs REACH_SERVER_TRUST_KEY set to the new Server public key, obtained out of band: nothing was changed"
elif [ -n "$existing_pin" ] && [ "$existing_pin" != "$server_key" ]; then
  die "the Server publishes a key that differs from the one pinned in $state_dir/bootstrap.env: nothing was changed. If the Server key was really replaced, rerun with --recover-trust and REACH_SERVER_TRUST_KEY set to the new key obtained out of band"
elif [ -f "$control" ] && [ "$(sed -n 's/^REACH_SERVER_TRUST_KEY=//p' "$control")" != "$server_key" ]; then
  die "the Server publishes a key that differs from the one in $control: nothing was changed. If the Server key was really replaced, rerun with --recover-trust and REACH_SERVER_TRUST_KEY set to the new key obtained out of band"
fi

# Read and validate the manifest, select the one client/linux/<arch> entry. Prints: relative path, sha256, size, build id.
SELECT='
const fs = require("node:fs");
const fail = (m) => { process.stderr.write("install.sh: " + m + "\n"); process.exit(2); };
let m;
try { m = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { fail("the release manifest is not valid JSON"); }
if (m.schema_version !== 2) fail("unsupported release manifest schema_version " + m.schema_version + " (need 2)");
const hits = (Array.isArray(m.artifacts) ? m.artifacts : []).filter((a) => a && a.role === "client" && a.os === "linux" && a.arch === process.argv[2]);
if (hits.length !== 1) fail("the manifest must list exactly one client artifact for linux/" + process.argv[2] + ", found " + hits.length);
const a = hits[0];
const build = m.client && m.client.build_id;
if (typeof a.download_path !== "string" || !/^\/release\/artifacts\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(a.download_path)) fail("the manifest download_path is not a relative /release/artifacts/<name> path");
if (typeof a.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256)) fail("the manifest sha256 is not 64 lowercase hex");
if (!Number.isSafeInteger(a.size_bytes) || a.size_bytes <= 0) fail("the manifest size_bytes is not a positive integer");
if (typeof build !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(build)) fail("the manifest client build id is not a plain identifier");
process.stdout.write([a.download_path, a.sha256, a.size_bytes, build].join("\n") + "\n");
'
selection="$("$node_bin" -e "$SELECT" "$work/manifest.json" "$arch")" || exit 2
download_path="$(printf '%s\n' "$selection" | sed -n 1p)"
want_sha="$(printf '%s\n' "$selection" | sed -n 2p)"
want_size="$(printf '%s\n' "$selection" | sed -n 3p)"
build="$(printf '%s\n' "$selection" | sed -n 4p)"

if [ -n "$staged" ]; then
  [ -f "$staged" ] || die "--staged is not a file"
  cp "$staged" "$work/client.tgz"
else
  fetch "$download_path" "$work/client.tgz"
fi
CHECK='
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const bytes = fs.readFileSync(process.argv[1]);
if (bytes.length !== Number(process.argv[3])) { process.stderr.write("install.sh: the downloaded size " + bytes.length + " differs from the manifest " + process.argv[3] + "\n"); process.exit(2); }
if (createHash("sha256").update(bytes).digest("hex") !== process.argv[2]) { process.stderr.write("install.sh: the downloaded SHA-256 differs from the manifest\n"); process.exit(2); }
'
"$node_bin" -e "$CHECK" "$work/client.tgz" "$want_sha" "$want_size" || exit 2

# The verified archive carries the low-level installer: the one owner of the atomic swap and the unit.
tar -xzf "$work/client.tgz" -C "$work" --no-same-owner reach-client/deploy/install-linux.sh || die "the archive has no reach-client/deploy/install-linux.sh"

# A unit of that name that does not run the REACH launcher is someone else's: refuse before the first change (the low-level installer checks again).
if [ -e "$unit_dir/reach-mcp-client.service" ] && ! grep '^ExecStart=' "$unit_dir/reach-mcp-client.service" | grep -Fq "\"${install_dir%/}/reach-client.mjs\""; then
  die "$unit_dir/reach-mcp-client.service exists and is not a REACH Client unit: refusing to overwrite it"
fi

# Machine changes start here, after everything above was validated.
bootstrap="$state_dir/bootstrap.env"
# Reached with a missing account only for the default one, which is then REACH's to remove.
if [ "$system" = 1 ] && ! id "$run_user" >/dev/null 2>&1; then
  useradd --system --home-dir "$state_dir" --no-create-home --shell /usr/sbin/nologin "$run_user"
  own_user=1
fi
# An older install without a receipt keeps its bootstrap and its root untouched: no new path is created for it.
if [ ! -f "$bootstrap" ] || [ -f "$owner" ]; then
  mkdir -p "$state_dir" "$root"
  chmod 700 "$state_dir"
  # Only a root this run creates on a first install is restricted and handed over; an existing root (for example a shared project tree) keeps its
  # owner and mode. A rerun trusts no recorded path for this: a root inside the state directory follows the account through the chown below.
  if [ "$own_root" = 1 ] && [ ! -f "$owner" ]; then
    chmod 700 "$root"
    if [ "$system" = 1 ]; then chown "$run_user:" "$root"; fi
  fi
fi
if [ "$scheme" = https ]; then ws="wss://$authority/client"; else ws="ws://$authority/client"; fi
# The bootstrap with this Server's pin and without the old pin's freshness state.
repin() {
  sed -e '/^REACH_SERVER_TRUST_KEY=/d' -e '/^REACH_RELEASE_EPOCH=/d' -e '/^REACH_RELEASE_DIGEST=/d' -e '/^REACH_ROTATION_GENERATION=/d' "$bootstrap"
  printf 'REACH_SERVER_TRUST_KEY=%s\n' "$server_key"
}
# Writes a command's output to a private file that must not exist yet (noclobber opens it exclusively, so a planted link is not followed).
new_file() {
  target="$1"
  shift
  rm -f "$target"
  (umask 077; set -C; "$@" >"$target")
}
if [ -f "$bootstrap" ]; then
  # A rerun keeps the identity and the root; only the endpoint follows the origin given now.
  if ! grep -qx "REACH_SERVER_URL=$ws" "$bootstrap"; then
    new_file "$bootstrap.tmp.$$" sed "s|^REACH_SERVER_URL=.*|REACH_SERVER_URL=$ws|" "$bootstrap"
    mv "$bootstrap.tmp.$$" "$bootstrap"
  fi
  # A bootstrap without a pin (a Client installed before pinning) gets it once; with --recover-trust a different pin is replaced and its epoch, digest and generation are reset
  # together, atomically, because a restarted Server restarts them too. Otherwise an existing pin was proved equal above and nothing about it changes.
  if { [ -z "$existing_pin" ] || { [ -n "$recover" ] && [ "$existing_pin" != "$server_key" ]; }; }; then
    new_file "$bootstrap.tmp.$$" repin
    mv "$bootstrap.tmp.$$" "$bootstrap"
  fi
else
  # The restrictive umask is only for the bootstrap: it must not leak into the low-level installer, whose extracted tree the service user has to read.
  (umask 077; printf 'REACH_SERVER_URL=%s\nREACH_ROOTS=["%s"]\nREACH_SERVER_TRUST_KEY=%s\n' "$ws" "$root" "$server_key" >"$bootstrap")
fi
if [ "$system" = 1 ]; then chown -R "$run_user:" "$state_dir"; fi

# The privileged update takes the Server origin and trust key from here only: root-owned, never from anything the runtime account can write.
mkdir -p "$control_dir"
chmod 755 "$control_dir"
new_file "$control.tmp" printf 'REACH_SERVER_ORIGIN=%s\nREACH_SERVER_TRUST_KEY=%s\n' "$origin" "$server_key"
mv "$control.tmp" "$control"

set -- --control-dir "$control_dir" --archive "$work/client.tgz" --bootstrap "$bootstrap" --build "$build" --install-dir "$install_dir" --unit-dir "$unit_dir" --node "$node_bin"
if [ "$scheme" = http ]; then set -- "$@" --allow-insecure-ws; fi
if [ "$system" = 1 ]; then set -- "$@" --user "$run_user" --enable; fi
sh "$work/reach-client/deploy/install-linux.sh" "$@"

# The owner record is written only after a successful install and holds no identity or secret: it is what the uninstaller trusts. A private
# temporary file opened exclusively in the root-only control directory, flushed, then renamed over the record: never a half-written authority.
WRITE_OWNER='
const fs = require("node:fs");
const [file, installDir, stateDir, bootstrap, root, unitDir, user, ownState, ownRoot, ownUser] = process.argv.slice(1);
const record = { schema_version: 1, platform: "linux", install_dir: installDir, state_dir: stateDir, bootstrap, root, unit_dir: unitDir, unit_name: "reach-mcp-client.service", service_user: user === "" ? null : user, owned: { state_dir: ownState === "1", root: ownRoot === "1", service_user: ownUser === "1" } };
fs.rmSync(file + ".tmp", { force: true });
const fd = fs.openSync(file + ".tmp", fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
fs.writeFileSync(fd, JSON.stringify(record, null, 2) + "\n");
fs.fsyncSync(fd);
fs.closeSync(fd);
fs.renameSync(file + ".tmp", file);
'
if [ "$system" = 1 ]; then owner_user="$run_user"; else owner_user=""; fi
"$node_bin" -e "$WRITE_OWNER" "$owner" "$install_dir" "$state_dir" "$bootstrap" "$root" "$unit_dir" "$owner_user" "$own_state" "$own_root" "$own_user"
# A migrated install now has its owner record: the old receipt is retired so it can never be read again.
if [ "$migrating" = 1 ]; then rm -f "$legacy_receipt"; fi
echo "To remove it later: sudo sh \"$install_dir/deploy/uninstall-linux.sh\" --state-dir \"$state_dir\" --control-dir \"$control_dir\""
echo "REACH Client installed. It registers with $origin as Pending; an administrator must Enable it in the Admin UI."
