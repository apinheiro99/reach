// Machine-level Client install contract. Linux is executed for real against a temporary prefix with a stand-in archive (the real
// release archive is installed in `npm run check:release`). Windows is proved structurally only: no PowerShell or Task Scheduler
// runs here, so native execution on a Windows host remains an explicit evidence limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

const SCRIPT = path.join(import.meta.dirname, "..", "deploy", "client", "install-linux.sh");
const PS1 = path.join(import.meta.dirname, "..", "deploy", "client", "install-windows.ps1");
const LEAK_MARKER = "client-credential-" + "Xk93Pq41";
const base = mkdtempSync(path.join(tmpdir(), "reach-install-"));

/** A stand-in for reach-client-linux-x64.tgz: the same top directory and launcher name, a launcher that proves it ran. */
function archive(name = "client.tgz", extra?: (top: string) => void): string {
  const src = mkdtempSync(path.join(base, "src-"));
  const top = path.join(src, "reach-client");
  mkdirSync(path.join(top, "lib"), { recursive: true });
  writeFileSync(path.join(top, "reach-client.mjs"), "process.stdout.write('launcher ' + process.argv.slice(2).join(' ') + '\\n');\n");
  writeFileSync(path.join(top, "lib", "marker.txt"), "v1");
  extra?.(top);
  const file = path.join(base, name);
  execFileSync("tar", ["-czf", file, "-C", src, "reach-client"]);
  return file;
}

const dirs = () => {
  const root = mkdtempSync(path.join(base, "t-"));
  return { root, install: path.join(root, "opt", "reach client"), units: path.join(root, "units"), bootstrap: path.join(root, "private", "bootstrap.env") };
};
const run = (args: string[]) => spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8" });
const common = (d: { bootstrap: string; install: string; units: string }, file: string) => ["--archive", file, "--bootstrap", d.bootstrap, "--build", "dev-1", "--install-dir", d.install, "--unit-dir", d.units, "--node", process.execPath];

test("Linux: installs the extracted runtime to an explicit directory (spaces allowed) and writes a unit that runs the installed launcher, never the source tree", () => {
  const d = dirs();
  const result = run([...common(d, archive()), "--user", "dev", "--allow-insecure-ws"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(d.install, "lib", "marker.txt"), "utf8"), "v1");
  const unit = readFileSync(path.join(d.units, "reach-mcp-client.service"), "utf8");
  const exec = unit.split("\n").find((l) => l.startsWith("ExecStart="));
  assert.equal(exec, `ExecStart="${process.execPath}" --use-system-ca "${d.install}/reach-client.mjs" --bootstrap "${d.bootstrap}" --build dev-1 --allow-insecure-ws`);
  assert.match(unit, /^User=dev$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^RestartPreventExitStatus=3$/m, "a Client the Server refused (exit 3) is not restarted in a loop");
  assert.doesNotMatch(unit, /packages\/|WorkingDirectory|reach-private|Environment|credential=/i, "no source checkout, no private path, no secret");
  assert.ok(!readdirSync(path.dirname(d.install)).some((n) => n.includes(".new.") || n.includes(".old.")), "no staging leftovers");
  const start = spawnSync(process.execPath, [path.join(d.install, "reach-client.mjs"), "--bootstrap", d.bootstrap], { encoding: "utf8" });
  assert.equal(start.stdout, `launcher --bootstrap ${d.bootstrap}\n`, "the installed launcher runs from the install directory");
});

test("Linux: the secure default is not insecure-ws, the default install directory is /opt/reach-mcp-client, and the bootstrap is only a path", () => {
  const d = dirs();
  const result = run(["--archive", archive(), "--bootstrap", d.bootstrap, "--build", "b1", "--unit-dir", d.units, "--node", process.execPath, "--install-dir", d.install]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(readFileSync(path.join(d.units, "reach-mcp-client.service"), "utf8"), /allow-insecure-ws|^User=/m);
  const script = readFileSync(SCRIPT, "utf8");
  assert.match(script, /^DEFAULT_INSTALL_DIR=\/opt\/reach-mcp-client$/m);
  assert.ok(!/reach-private|\/reach\/|packages\/client|\.env\b.*(cat|source|cp )/.test(script), "no PO-private path, source path or bootstrap read in the installer");
  assert.ok(!existsSync(d.bootstrap), "the installer never creates or copies the bootstrap");
});

test("Linux: unsafe or incomplete input exits 2 before touching the disk", () => {
  const d = dirs();
  const file = archive();
  const base = common(d, file);
  const swap = (flag: string, value: string) => base.map((v, i) => (base[i - 1] === flag ? value : v));
  const cases = [
    swap("--install-dir", ""),
    swap("--install-dir", "relative/dir"),
    swap("--install-dir", "/"),
    swap("--install-dir", "/usr"),
    swap("--install-dir", "/opt/../etc"),
    swap("--install-dir", "/opt/reach;rm"),
    swap("--bootstrap", "relative.env"),
    swap("--bootstrap", path.join(d.install, "bootstrap.env")),
    swap("--build", "bad id"),
    swap("--build", "-leading"),
    swap("--build", "a".repeat(129)),
    swap("--archive", path.join(d.root, "missing.tgz")),
    base.slice(0, 2),
  ];
  for (const args of cases) {
    const r = run(args);
    assert.equal(r.status, 2, `${JSON.stringify(args)}: ${r.stderr}`);
    assert.ok(!r.stderr.includes(LEAK_MARKER));
  }
  assert.ok(!existsSync(d.install) && !existsSync(d.units), "nothing was created");
});

test("Linux: a hostile archive (outside the top directory, a link) is refused", () => {
  const d = dirs();
  const withLink = archive("link.tgz", (top) => symlinkSync("/etc/passwd", path.join(top, "lib", "link")));
  assert.match(run(common(d, withLink)).stderr, /contains a link/);
  const other = mkdtempSync(path.join(base, "other-"));
  writeFileSync(path.join(other, "stray.txt"), "x");
  const outside = path.join(base, "outside.tgz");
  execFileSync("tar", ["-czf", outside, "-C", other, "stray.txt"]);
  assert.match(run(common(d, outside)).stderr, /outside reach-client\//);
  const noLauncher = path.join(base, "nolauncher.tgz");
  mkdirSync(path.join(other, "reach-client"));
  writeFileSync(path.join(other, "reach-client", "x.txt"), "x");
  execFileSync("tar", ["-czf", noLauncher, "-C", other, "reach-client"]);
  assert.match(run(common(d, noLauncher)).stderr, /no reach-client\/reach-client\.mjs launcher/);
  assert.ok(!existsSync(d.install), "no install from a refused archive");
});

test("Linux: reinstall replaces the previous runtime; a directory that is not a Client install is never replaced", () => {
  const d = dirs();
  assert.equal(run(common(d, archive())).status, 0);
  writeFileSync(path.join(d.install, "lib", "stale.txt"), "old");
  const second = archive("v2.tgz", (top) => writeFileSync(path.join(top, "lib", "marker.txt"), "v2"));
  assert.equal(run(common(d, second)).status, 0);
  assert.equal(readFileSync(path.join(d.install, "lib", "marker.txt"), "utf8"), "v2");
  assert.ok(!existsSync(path.join(d.install, "lib", "stale.txt")), "the old tree is gone, not merged");
  const foreign = dirs();
  mkdirSync(foreign.install, { recursive: true });
  writeFileSync(path.join(foreign.install, "precious.txt"), "keep");
  const r = run(common(foreign, archive()));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not a REACH Client install/);
  assert.equal(readFileSync(path.join(foreign.install, "precious.txt"), "utf8"), "keep");
  assert.equal(statSync(path.join(d.units, "reach-mcp-client.service")).mode & 0o777, 0o644);
});

test("Windows (structural only, no PowerShell runs here): defaults, explicit override, quoting, no secret, no source checkout, no per-project artifact", () => {
  const ps = readFileSync(PS1, "utf8").replace(/^#.*$/gm, "");
  assert.match(ps, /\[string\]\$InstallDir = 'C:\\Program Files\\REACH\\Client'/, "platform default");
  assert.match(ps, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$Bootstrap/, "bootstrap is always an explicit, separate input");
  assert.match(ps, /Bootstrap must live outside the install directory/);
  assert.match(ps, /\$Arguments = "--use-system-ca `"\$Launcher`" --bootstrap `"\$Bootstrap`" --build \$Build"/, "Client uses the OS trust store and launcher/bootstrap paths stay quoted");
  assert.match(ps, /New-ScheduledTaskAction -Execute \$NodePath -Argument \$Arguments/);
  assert.match(ps, /New-ScheduledTaskTrigger -AtStartup/);
  assert.match(ps, /\$Arguments \+= ' --allow-insecure-ws'/);
  assert.match(ps, /\[switch\]\$AllowInsecureWs/, "the insecure switch is opt-in");
  assert.match(ps, /\$Top = 'reach-client'/);
  assert.match(ps, /Assert-AbsolutePath 'InstallDir'/);
  assert.doesNotMatch(ps, /credential|secret|REACH_CLIENT|Get-Content|\.env\b/i, "the script never reads the bootstrap or mentions a credential");
  assert.doesNotMatch(ps, /packages\\client|packages\/client|reach-private|\/reach\//, "no source checkout and no PO-private path");
  assert.doesNotMatch(ps, /Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer/, "no download and no self-update");
  assert.equal([...ps.matchAll(/Register-ScheduledTask/g)].length, 3, "one Client per machine: the Client task, the one machine-level update task and the one privileged broker task, never one per project");
  // The privileged broker (ADR-0006 amendment): a SYSTEM one-shot task with no trigger, LocalService may only read and run it.
  assert.match(ps, /Register-ScheduledTask -TaskName 'REACH Client Privileged' -Action \$PrivilegedAction -Principal \$UpdatePrincipal /);
  assert.match(ps, /GetTask\('REACH Client Privileged'\)\.SetSecurityDescriptor\('D:P\(A;;FA;;;SY\)\(A;;FA;;;BA\)\(A;;GRGX;;;LS\)', 0\)/);
  assert.match(ps, /--privileged-broker --control-dir `"\$PrivilegedDir`" --state-dir/);
  assert.match(ps, /-TaskName 'REACH Client Update'/, "the second task is the one-shot update task (no trigger)");
});

test("one Client install per machine: the install assets know no project and have no self-update", () => {
  for (const file of [SCRIPT, PS1]) {
    const text = readFileSync(file, "utf8");
    assert.ok(!/project[_ -]?id|--project|-Project|\$Project/i.test(text.replace(/never per project/g, "")), `${path.basename(file)} has no per-project input`);
    assert.ok(!/curl|wget|Invoke-WebRequest|auto-?update|cron|timer/i.test(text.replace(/nothing here updates itself/g, "")), `${path.basename(file)} fetches nothing`);
  }
});

test("Windows public installer (structural only, no PowerShell runs here): explicit origin, manifest v2 selection, verified bytes, narrow ACL'd root, no identity, Bypass child for the low-level script", () => {
  const ps = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "install.ps1"), "utf8").replace(/^\s*#.*$/gm, "");
  assert.match(ps, /\$env:REACH_SERVER_ORIGIN/, "the origin is explicit");
  assert.match(ps, /AllowAutoRedirect = \$false/, "no redirect, so the origin cannot be switched");
  assert.match(ps, /schema_version -ne 2/);
  assert.match(ps, /\$_\.role -eq 'client' -and \$_\.os -eq 'win32' -and \$_\.arch -eq 'x64'/, "selected by role/os/arch, never by filename");
  assert.match(ps, /Get-FileHash .* SHA256/);
  assert.ok(ps.indexOf("Get-FileHash") < ps.indexOf("New-Item -ItemType Directory -Path $Create"), "integrity is verified before any machine change");
  assert.match(ps, /\$StateDir \/inheritance:r \/grant:r '\*S-1-5-18:\(OI\)\(CI\)F' '\*S-1-5-32-544:\(OI\)\(CI\)F' '\*S-1-5-19:\(OI\)\(CI\)M'/, "SYSTEM and Administrators control the state directory; LocalService may only modify its content");
  assert.match(ps, /-ExecutionPolicy Bypass -File \$LowLevel/, "a default Windows client refuses to run a .ps1 file directly");
  assert.match(ps, /\$Scheme -eq 'http'/, "only an explicit HTTP origin enables insecure WS");
  assert.match(ps, /if \(\$Scheme -eq 'http'\) \{\n\s+& \$Shell[^\n]+-AllowInsecureWs -Start\n\s+\} else \{\n\s+& \$Shell[^\n]+-PrivilegedDir \$PrivilegedDir -Start\n\s+\}/, "HTTP/HTTPS installer branches must be real PowerShell lines, never escaped newline text");
  assert.doesNotMatch(ps, /\\n\s*& \$Shell/, "literal \\n text would make install.ps1 invalid PowerShell");
  assert.doesNotMatch(ps, /REACH_CLIENT_ID|REACH_CLIENT_IDENTITY_KEY|openssl|New-SelfSigned/i, "identity is the Client's alone");
  assert.doesNotMatch(ps, /winget|choco|nodejs\.org/i, "no uncontrolled runtime supply chain: Node comes from the verified archive");
  assert.doesNotMatch(ps, /Invoke-WebRequest|Invoke-RestMethod|\birm\b/, "only the origin-pinned fetch");
});

test("Windows public installer refuses REACH privileged-broker execution before any machine change", () => {
  const ps = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "install.ps1"), "utf8").replace(/^\s*#.*$/gm, "");
  const broker = readFileSync(path.join(import.meta.dirname, "..", "packages", "client", "src", "privileged-broker.ts"), "utf8");
  const guard = ps.indexOf("if ($env:REACH_PRIVILEGED_BROKER -eq '1') { Fail");
  const firstChange = ps.indexOf("New-Item -ItemType Directory -Path $Create");
  assert.ok(guard >= 0, "the public installer detects the privileged broker context");
  assert.ok(firstChange > 0 && guard < firstChange, "the refusal happens before any machine change");
  assert.match(ps, /do not run the public installer through REACH privileged execute/i);
  assert.match(broker, /process\.env\.REACH_PRIVILEGED_BROKER = "1"/);
  assert.match(broker, /delete process\.env\.REACH_PRIVILEGED_BROKER/, "the broker marker is scoped to the one privileged command");
});

test("public installers and update wrappers accept HTTP and HTTPS and map HTTPS to WSS without an insecure fallback", () => {
  const dir = path.join(import.meta.dirname, "..", "deploy", "client");
  const sh = readFileSync(path.join(dir, "install.sh"), "utf8");
  const ps = readFileSync(path.join(dir, "install.ps1"), "utf8");
  const updateSh = readFileSync(path.join(dir, "apply-update-linux.sh"), "utf8");
  const updatePs = readFileSync(path.join(dir, "apply-update-windows.ps1"), "utf8");
  assert.match(sh, /https:\/\/\*\) scheme=https/);
  assert.match(sh, /--proto '=http,https'/, "Linux installer fetch permits exactly HTTP and HTTPS");
  assert.match(sh, /scheme.*https.*wss:\/\//s);
  assert.match(updateSh, /http:\/\/\?\*\|https:\/\/\?\*/, "Linux updater accepts either origin scheme");
  assert.match(updateSh, /--proto '=http,https'/, "Linux updater fetch permits exactly HTTP and HTTPS");
  assert.match(ps, /\(\?<scheme>https\?\)/);
  assert.match(ps, /\$Scheme -eq 'https'.*wss:\/\//s);
  assert.match(updatePs, /\^REACH_SERVER_ORIGIN=https\?:\/\/.+\$/, "Windows updater accepts either origin scheme");
  assert.match(updatePs, /AllowAutoRedirect = \$false/, "Windows updater keeps the configured origin pinned");
});

test("PowerShell scripts: no double-quoted string puts a scope-like ':' right after a variable (a parse error on Windows PowerShell 5.1, found natively)", () => {
  for (const file of ["install.ps1", "install-windows.ps1", "uninstall-windows.ps1"]) {
    const text = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", file), "utf8");
    const risky = text.split("\n").filter((line) => /"[^"]*\$(?!env:)[A-Za-z_][A-Za-z0-9_]*:[^"]*"/.test(line) && !/^\s*#/.test(line));
    assert.deepEqual(risky, [], `${file}: use \${name} or $($name) before a colon`);
  }
});

test("Windows identity (structural only): the Client is LocalService and Limited, only the update task is SYSTEM", () => {
  const ps = readFileSync(PS1, "utf8").replace(/^\s*#.*$/gm, "");
  assert.match(ps, /\$ClientPrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\LOCAL SERVICE' -LogonType ServiceAccount -RunLevel Limited/);
  assert.match(ps, /\$UpdatePrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\SYSTEM' -LogonType ServiceAccount -RunLevel Highest/);
  assert.match(ps, /Register-ScheduledTask -TaskName \$TaskName [^\n]*-Principal \$ClientPrincipal /);
  assert.equal([...ps.matchAll(/New-ScheduledTaskPrincipal/g)].length, 2);
  assert.doesNotMatch(ps, /S4U|-Password|New-Service|sc\.exe|New-LocalUser/);
});

test("Windows root ACL (structural only): LocalService gets Modify beside existing rules, owns only a rule it created, and uninstall removes only that one", () => {
  const read = (file: string) => readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", file), "utf8").replace(/^\s*#.*$/gm, "");
  const install = read("install.ps1");
  const uninstall = read("uninstall-windows.ps1");
  for (const script of [install, uninstall]) {
    assert.match(script, /SecurityIdentifier\('S-1-5-19'\)/);
    assert.match(script, /\[Security\.AccessControl\.FileSystemRights\]'Modify, Synchronize'/);
    assert.match(script, /\[Security\.AccessControl\.InheritanceFlags\]'ContainerInherit, ObjectInherit'/);
    assert.doesNotMatch(script, /FullControl|S-1-1-0|S-1-5-32-545|SetOwner|PurgeAccessRules|RemoveAccessRuleAll/);
  }
  assert.match(install, /\$OwnRootAcl = \$Prior\.owned\.root_acl -eq \$true/, "a rerun keeps the first fact; an old receipt owns nothing");
  assert.equal([...install.matchAll(/\.AddAccessRule\(/g)].length, 1);
  assert.match(install, /if \(-not \$Access\.Sufficient\) \{\s*(if \(\$Migrating\) \{ Fail [^\n]*\}\s*)?if \(\$Access\.ExplicitRule\) \{ Fail [^\n]*\}\s*\$AddedRootAcl = \$true\s*\$OwnRootAcl = \$true\s*\$Acl\.AddAccessRule/, "a weaker explicit rule is refused before the only grant, which happens only when nothing sufficient exists");
  const refusal = install.indexOf("-not $Access.Sufficient -and $Access.ExplicitRule) { Fail");
  assert.ok(refusal > 0 && refusal < install.indexOf("New-Item -ItemType Directory -Path $Create"), "the refusal also comes before any machine change");
  const commit = install.indexOf("$Committed = $true");
  assert.ok(commit > install.indexOf("Move-Item -LiteralPath $OwnerTmp -Destination $Owner -Force"), "committed only once the owner record is in place");
  assert.match(install, /\} finally \{\s*if \(\$AddedRootAcl -and -not \$Committed\) \{\s*try \{[\s\S]*?RemoveAccessRuleSpecific[\s\S]*?\} catch \{ Write-Warning/, "any failure before the receipt removes exactly the rule this attempt added, without masking the error");
  assert.match(install, /root_acl = \[bool\]\$OwnRootAcl/);
  assert.match(uninstall, /if \(\$R\.owned\.root_acl -eq \$true -and/);
  assert.match(uninstall, /RemoveAccessRuleSpecific\(\$Rule\)/);
});

test("Windows low-level installer (structural): a running Client is stopped before the swap and restarted if the swap fails", () => {
  const ps = readFileSync(PS1, "utf8").replace(/^\s*#.*$/gm, "");
  const stop = ps.indexOf("Stop-ScheduledTask");
  assert.ok(stop > 0 && stop < ps.indexOf("Move-Item -LiteralPath $InstallDir -Destination $Old"), "the task is stopped before the old tree is moved");
  assert.match(ps, /Stop-Process -Force/, "a node.exe started from the install is stopped too");
  assert.equal([...ps.matchAll(/Start-ScheduledTask -TaskName \$TaskName -ErrorAction SilentlyContinue/g)].length, 2, "restarted after a failed move and after a failed swap");
});

test("Windows lifecycle (structural only, no PowerShell runs here): an owner-record-driven uninstaller removes only the REACH-owned task, runtime and state and keeps a custom root", () => {
  const dir = path.join(import.meta.dirname, "..", "deploy", "client");
  const un = readFileSync(path.join(dir, "uninstall-windows.ps1"), "utf8").replace(/^\s*#.*$/gm, "");
  for (const f of ["install.ps1", "install-windows.ps1", "uninstall-windows.ps1"]) assert.match(readFileSync(path.join(dir, f), "utf8"), /^\$ProgressPreference = 'SilentlyContinue'$/m, `${f} turns progress rendering off (Expand-Archive progress made the install take many minutes)`);
  for (const script of [un, readFileSync(path.join(dir, "install.ps1"), "utf8").replace(/^\s*#.*$/gm, "")]) {
    assert.match(script, /\$Owner = Join-Path \$PrivilegedDir 'install-owner\.json'/, "driven by the owner record in the SYSTEM/Administrators-only privileged directory");
    assert.match(script, /Attributes -band \[IO\.FileAttributes\]::ReparsePoint\) \{ Fail "\$\(\$item\.FullName\) is a link: refusing to trust it" \}/, "a linked privileged directory or record is refused");
    assert.match(script, /\$Sid -ne 'S-1-5-18' -and \$Sid -ne 'S-1-5-32-544'\) \{ Fail/, "a record not owned by SYSTEM or Administrators is refused");
    assert.match(script, /older installer[^\n]*(not|no longer) trusted/, "a legacy state receipt is never imported as authority");
  }
  assert.doesNotMatch(un, /ConvertFrom-Json[^\n]*\n?[^\n]*\$LegacyReceipt|Get-Content -LiteralPath \$LegacyReceipt|ReadAllText\(\$LegacyReceipt\)/, "the uninstaller never reads the legacy receipt");
  // Task #337: the installer reads the legacy receipt only inside the migration that only the SYSTEM update wrapper can request, and only to check consistency.
  const ip = readFileSync(path.join(dir, "install.ps1"), "utf8");
  const gate = ip.indexOf("if (-not $Staged) { Fail");
  assert.ok(gate > 0 && ip.indexOf("Get-Content -LiteralPath $LegacyReceipt") > gate, "the receipt is read only after the migration gate");
  assert.match(ip, /\} elseif \(\$Migrating\) \{[\s\S]*?\$OwnState = \$false\n {2}\$OwnRoot = \$false\n {2}\$OwnRootAcl = \$false/, "a migration claims nothing");
  assert.match(ip, /if \(\$Migrating\) \{ Fail "LocalService cannot already use \$\{Root\}: a migration never changes access/, "a migration never widens the root ACL");
  assert.match(ip, /\$Committed = \$true\n[^\n]*\n {2}if \(\$Migrating\) \{ Remove-Item -LiteralPath \$LegacyReceipt -Force \}/, "the receipt is retired only after the owner record is committed");
  for (const f of ["apply-update-windows.ps1", "apply-update-linux.sh"]) assert.doesNotMatch(readFileSync(path.join(dir, f), "utf8"), /REACH_LEGACY|install-receipt/, `${f} carries no migration switch: the staged update is the only signal, so an older wrapper migrates too`);
  assert.match(un, /if \(\$null -eq \$R\.owned -or @\('state_dir', 'root', 'root_acl' \| Where-Object \{ \$R\.owned\.\$_ -isnot \[bool\] \}\)\.Count -gt 0\)/, "ownership flags must be real booleans");
  assert.match(readFileSync(path.join(dir, "install.ps1"), "utf8"), /\[IO\.FileMode\]::CreateNew[\s\S]*Flush\(\$true\)[\s\S]*Move-Item -LiteralPath \$OwnerTmp -Destination \$Owner -Force/, "the record is written to a new flushed file and moved over atomically");
  assert.match(un, /Unregister-ScheduledTask/);
  assert.match(un, /IndexOf\("`"\$InstallDir\\reach-client\.mjs`"", \[StringComparison\]::OrdinalIgnoreCase\) -lt 0/, "a task that does not run the exact recorded launcher path is refused, case-insensitively");
  assert.match(un, /StartsWith\(\$InstallDir \+ '\\'/, "only Node processes under the recorded install directory are stopped");
  const low = readFileSync(path.join(dir, "install-windows.ps1"), "utf8").replace(/^\s*#.*$/gm, "");
  assert.doesNotMatch(low, /\$_\.Path -and \$_\.Path\.StartsWith/, "the process Path is never read twice: PowerShell 5.1 can return null on the second read");
  assert.equal(low.match(/\$p = \$_\.Path; \$p -and \$p\.StartsWith\(/g)?.length, 2, "both the stop filter and the wait loop read Path once and test the captured value");
  const pub = readFileSync(path.join(dir, "install.ps1"), "utf8").replace(/^\s*#.*$/gm, "");
  assert.match(pub, /-and \$Root -ne \[IO\.Path\]::GetPathRoot\(\$Root\)\) \{ \$Create \+= \$Root \}/, "a drive root is never passed to New-Item: it exists and C:\\ is not a creatable path");
  assert.doesNotMatch(pub, /New-Item[^\n]*\$StateDir, \$Root/, "state directory and root are not created together");
  assert.match(un, /if \(\[bool\]\$R\.owned\.root -and \$Root\.Length -gt 3\) \{ Remove-IfEmpty \$Root \}/, "the root goes only when REACH created it and it is empty, and a drive root never goes");
  assert.doesNotMatch(un, /Remove-Item[^\n]*\$Root[^\n]*-Recurse/, "no recursive deletion of a root");
  const ps = readFileSync(path.join(dir, "install.ps1"), "utf8").replace(/^\s*#.*$/gm, "");
  assert.match(ps, /\$OwnRoot = -not \(Test-Path -LiteralPath \$Root\)/, "ownership is decided before the first change");
  assert.match(ps, /uninstall first to change it/, "a conflicting root fails before any change");
  assert.match(ps, /uninstall first to change REACH_INSTALL_DIR/, "a changed install directory fails before any change");
  assert.match(ps, /IndexOf\("`"\$\(\$InstallDir\.TrimEnd\('\\'\)\)\\reach-client\.mjs`"", \[StringComparison\]::OrdinalIgnoreCase\) -lt 0/, "the public installer proves a task by the exact launcher path");
  assert.ok(ps.indexOf("uninstall first to change REACH_INSTALL_DIR") < ps.indexOf("New-Item -ItemType Directory -Path $Create"), "the coordinate check precedes every machine change");
  assert.match(readFileSync(PS1, "utf8"), /IndexOf\("`"\$Launcher`"", \[StringComparison\]::OrdinalIgnoreCase\) -lt 0/, "the low-level installer proves a task by the exact launcher path");
  assert.match(readFileSync(PS1, "utf8"), /is not a REACH Client task: refusing to replace it/, "a foreign Scheduled Task is refused by the low-level installer too");
  assert.ok(ps.indexOf("is not a REACH Client task") > 0 && ps.indexOf("is not a REACH Client task") < ps.indexOf("New-Item -ItemType Directory -Path $Create"), "the public installer refuses a foreign task before creating any state or bootstrap");
});

const CLIENT_DIR = path.join(import.meta.dirname, "..", "deploy", "client");
const strip = (file: string) => readFileSync(path.join(CLIENT_DIR, file), "utf8").replace(/^\s*#.*$/gm, "");
/** The single-quoted regex literals of a PowerShell file that describe a plain drive path, as JavaScript regular expressions. */
const drivePatterns = (file: string) => [...strip(file).matchAll(/'(\^\[A-Za-z\]:[^']*\$)'/g)].map((m) => m[1]!);

test("Windows roots: no path-depth rule anywhere, a shallow root is valid, and a whole drive is refused until the operator confirms it", () => {
  for (const file of ["install.ps1", "install-windows.ps1", "uninstall-windows.ps1"]) {
    const text = strip(file);
    assert.doesNotMatch(text, /two segments|Count -ge 2|Count -lt 2|must not be a drive root/, `${file} has no depth heuristic`);
  }
  const ps = strip("install.ps1");
  assert.match(ps, /\$AllowWholeDrive = \$env:REACH_ALLOW_WHOLE_DRIVE -eq '1'/, "one explicit confirmation switch, the Windows counterpart of --allow-whole-disk");
  assert.match(ps, /WARNING: REACH_ROOT \$Root shares the WHOLE DRIVE/, "the warning names the whole drive");
  assert.match(ps, /to confirm it, set \$env:REACH_ALLOW_WHOLE_DRIVE=/, "the refusal says how to confirm");
  assert.ok(ps.indexOf("REACH_ALLOW_WHOLE_DRIVE -eq") > 0 && ps.indexOf("WHOLE DRIVE") < ps.indexOf("New-Item -ItemType Directory -Path $Create"), "the confirmation precedes every machine change");
  const root = /Format-Root \$Root/.test(ps);
  assert.ok(root && /\$RootJson = \$Root\.Replace/.test(ps) && /root = \$Root; task_name/.test(ps), "a drive root is kept as C:\\ in the bootstrap and the owner record, never the drive-relative C:");
  const low = strip("install-windows.ps1");
  assert.match(low, /\$segments \| Where-Object \{ \$_ -eq '' -or \$_ -eq '\.' -or \$_ -eq '\.\.' \}/, "installer-owned coordinates keep plain syntax: no empty, . or .. segment");
});

test("Windows path grammar is symmetric: the installer writes only what the uninstaller accepts, and both treat the same strings alike", () => {
  const install = drivePatterns("install.ps1");
  const uninstall = drivePatterns("uninstall-windows.ps1");
  assert.deepEqual([...new Set(install)].sort(), [...new Set(uninstall)].sort(), "the same two grammars (below a drive, or a whole drive) in both scripts");
  const [below, whole] = [install.find((p) => p.endsWith("+$"))!, install.find((p) => p.endsWith("*$"))!];
  const ok = (pattern: string, value: string) => new RegExp(pattern).test(value) && !/(^|\\)\.\.?(\\|$)|\\\\/.test(value);
  assert.ok(ok(whole, "C:\\scope") && ok(below, "C:\\scope"), "a shallow root is valid");
  assert.ok(ok(whole, "C:\\") && !ok(below, "C:\\"), "a drive root is valid only as the project root, never as a state or install directory");
  assert.ok(!ok(whole, "C:\\..\\x") && !ok(whole, "\\\\host\\share") && !ok(whole, "C:relative"), "relative segments, UNC and drive-relative forms stay refused");
});

const asRoot = process.getuid?.() === 0;
const SYSTEM_NODE = "/usr/local/bin/node";
function preflight(nodeDir: string) {
  const state = path.join(base, `pf-state-${path.basename(nodeDir)}`);
  const result = spawnSync("sh", [path.join(CLIENT_DIR, "install.sh"), "--server-origin", "http://127.0.0.1:1", "--state-dir", state, "--install-dir", path.join(base, "pf-install"), "--unit-dir", path.join(base, "pf-units"), "--test-no-system"], { encoding: "utf8", env: { PATH: `${nodeDir}:/usr/bin:/bin` } });
  return { result, state };
}

test("Linux preflight (structural): the service user's Node check runs before any account, directory, download or unit change", () => {
  const sh = strip("install.sh");
  const check = sh.indexOf("cannot run $node_bin");
  assert.ok(check > 0);
  for (const change of ['useradd --system', 'mkdir -p "$state_dir"', "fetch /release/manifest", 'sh "$work/reach-client/deploy/install-linux.sh"']) assert.ok(check < sh.indexOf(change), `the check precedes ${change}`);
  assert.match(sh, /"\$runuser_bin" -u "\$run_user" -- "\$@"/, "an existing account runs the checks itself");
  assert.match(sh, /"\$setpriv_bin" --reuid=65534 --regid=65534 --clear-groups "\$@"/, "an account that does not exist yet is stood in for by an unprivileged identity, nothing is created");
  assert.match(sh, /as_run_user sh -c '"\$1" -v' sh "\$node_bin"/, "the exact Node");
});

test("Linux preflight: a Node inside a directory the service user cannot traverse is refused before anything is created", { skip: !asRoot && "switching users needs root" }, () => {
  const private700 = mkdtempSync(path.join(base, "private-node-"));
  execFileSync("chmod", ["700", private700]);
  symlinkSync(process.execPath, path.join(private700, "node"));
  const { result, state } = preflight(private700);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /the service user reach-mcp cannot run .*\/node .*Nothing was changed\./s);
  assert.ok(!existsSync(state) && !existsSync(path.join(base, "pf-install")) && !existsSync(path.join(base, "pf-units")), "no state, install or unit directory was created");
});

test("Linux preflight: a system Node the service user can run passes the check and the installer goes on to the download", { skip: (!asRoot && "switching users needs root") || (!existsSync(SYSTEM_NODE) && "no /usr/local/bin/node on this host") }, () => {
  const { result } = preflight("/usr/local/bin");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /could not download http:\/\/127\.0\.0\.1:1\/release\/manifest/, "it got past the Node check to the first network step");
  assert.doesNotMatch(result.stderr, /cannot run/);
});

test("Linux update: the installer registers the privileged half (a path unit on the Client's marker and a one-shot service) beside the Client unit, and a rerun restarts the Client onto the new install", () => {
  const d = dirs();
  const result = run([...common(d, archive()), "--user", "dev"]);
  assert.equal(result.status, 0, result.stderr);
  const state = path.dirname(d.bootstrap);
  const pathUnit = readFileSync(path.join(d.units, "reach-mcp-client-update.path"), "utf8");
  assert.match(pathUnit, new RegExp(`^PathExists=${state.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/update/apply$`, "m"));
  assert.match(pathUnit, /^Unit=reach-mcp-client-update\.service$/m);
  const service = readFileSync(path.join(d.units, "reach-mcp-client-update.service"), "utf8");
  assert.match(service, /^Type=oneshot$/m);
  assert.doesNotMatch(service, /^User=/m, "the update half runs as root: the Client's own account cannot replace its install");
  assert.ok(service.includes(`ExecStart=/bin/sh "${d.install}/deploy/apply-update-linux.sh" --bootstrap "${d.bootstrap}" --install-dir "${d.install}" --unit-dir "${d.units}" --control "/etc/reach-mcp-client/update-control.env"`));
  assert.doesNotMatch(pathUnit + service, /curl|wget|http|credential|secret/i, "the units carry no URL and no secret");
  // The privileged broker (ADR-0006 amendment) is its own fixed-purpose root pair, never the update script.
  const privPath = readFileSync(path.join(d.units, "reach-mcp-client-privileged.path"), "utf8");
  assert.match(privPath, new RegExp(`^PathExists=${state.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/privileged/run$`, "m"));
  assert.match(privPath, /^Unit=reach-mcp-client-privileged\.service$/m);
  const privService = readFileSync(path.join(d.units, "reach-mcp-client-privileged.service"), "utf8");
  assert.match(privService, /^Type=oneshot$/m);
  assert.doesNotMatch(privService, /^User=/m, "the broker runs as root");
  assert.ok(privService.includes(`"${d.install}/reach-client.mjs" --privileged-broker --control-dir "/etc/reach-mcp-client" --state-dir "${state}"`));
  assert.doesNotMatch(privPath + privService, /curl|wget|http|credential|secret/i, "the broker units carry no URL and no secret");
  const script = readFileSync(SCRIPT, "utf8");
  assert.match(script, /systemctl enable "\$UNIT_NAME" "\$UPDATE_PATH" "\$PRIVILEGED_PATH"\n\s+\[ "\$\{REACH_NO_START:-\}" = 1 \] \|\| systemctl restart "\$UNIT_NAME"/, "enabling restarts the Client so a rerun runs the new files, unless the update wrapper owns the final start");
});

/** A systemctl that records, at the moment the Client is (re)started, whether the terminal result already exists: the order the update must keep. */
function fakeSystemctl(state: string, exitCode = 0): { env: NodeJS.ProcessEnv; log: string } {
  const bin = path.join(state, "bin");
  const log = path.join(state, "systemctl.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh\nif [ -f "${state}/update/apply-result.json" ]; then seen=result-present; else seen=result-missing; fi\necho "$* $seen" >>"${log}"\nexit ${exitCode}\n`, { mode: 0o755 });
  return { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, log };
}
const KEY_CONTROL = "k".repeat(43);
/** The root-only control of the install; the runtime's bootstrap in these tests points somewhere else on purpose. */
function writeControl(state: string, body = `REACH_SERVER_ORIGIN=http://127.0.0.1:8787\nREACH_SERVER_TRUST_KEY=${KEY_CONTROL}\n`): string {
  const file = path.join(mkdtempSync(path.join(base, "control-")), "update-control.env");
  writeFileSync(file, body, { mode: 0o600 });
  return file;
}
const applyArgs = (apply: string, d: ReturnType<typeof dirs>, control: string) => [apply, "--bootstrap", d.bootstrap, "--install-dir", d.install, "--unit-dir", d.units, "--control", control];
const REQUEST_JSON = '{"schema_version":1,"update_id":"update-1","from_build":"build-1","target_build":"build-2","artifact_sha256":"' + "a".repeat(64) + '"}';
const APPLIED_JSON = `${REQUEST_JSON.slice(0, -1)},"state":"applied"}\n`;
const FAILED_JSON = `${REQUEST_JSON.slice(0, -1)},"state":"failed","reason":"apply"}\n`;

/** A staged archive carrying `installer` as the NEW release's install.sh, an obsolete one in the install tree, and a fake curl serving a manifest that lists `listed` (default: the staged bytes). */
function stageRelease(state: string, installDir: string, installer: string, env: NodeJS.ProcessEnv, listed?: string) {
  const tree = mkdtempSync(path.join(state, "release-"));
  mkdirSync(path.join(tree, "reach-client", "deploy"), { recursive: true });
  writeFileSync(path.join(tree, "reach-client", "deploy", "install.sh"), installer);
  const staged = path.join(state, "update", "client.tgz");
  assert.equal(spawnSync("tar", ["-czf", staged, "-C", tree, "reach-client"]).status, 0);
  mkdirSync(path.join(installDir, "deploy"), { recursive: true });
  const obsolete = path.join(state, "obsolete-ran");
  writeFileSync(path.join(installDir, "deploy", "install.sh"), `touch "${obsolete}"\nexit 9\n`);
  const sha = listed ?? createHash("sha256").update(readFileSync(staged)).digest("hex");
  const bin = mkdtempSync(path.join(state, "curl-"));
  writeFileSync(path.join(bin, "curl"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\nprintf '{"artifacts":[{"sha256":"${sha}"}]}' >"$out"\n`, { mode: 0o755 });
  return { obsolete, env: { ...env, PATH: `${bin}:${env.PATH}` } };
}

test("Linux update: a staged archive that the Server's release does not list never runs anything from it", () => {
  const apply = path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-linux.sh");
  const d = dirs();
  const state = path.dirname(d.bootstrap);
  mkdirSync(path.join(state, "update"), { recursive: true });
  writeFileSync(d.bootstrap, "REACH_SERVER_URL=ws://127.0.0.1:8787/client\n");
  const control = writeControl(state);
  writeFileSync(path.join(state, "update", "apply-request.json"), REQUEST_JSON);
  const ran = path.join(state, "ran");
  const release = stageRelease(state, d.install, `touch "${ran}"\n`, fakeSystemctl(state).env, "b".repeat(64));
  const result = spawnSync("sh", applyArgs(apply, d, control), { encoding: "utf8", env: release.env });
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual([existsSync(ran), existsSync(release.obsolete), readFileSync(path.join(state, "update", "apply-result.json"), "utf8")], [false, false, FAILED_JSON]);
});

test("Linux update: the privileged script runs the NEW release's installer, never the installed one, consumes the request first, and always removes the staged file", () => {
  const apply = path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-linux.sh");
  const text = readFileSync(apply, "utf8");
  assert.doesNotMatch(text.replace("systemctl restart reach-mcp-client.service", ""), /wget|systemctl|chown|useradd|\$install_dir\/deploy/, "no install logic of its own and nothing from the installed release: the wrapper only verifies, extracts the target installer and owns the final restart");
  for (const exitCode of [0, 2]) {
    const d = dirs();
    const state = path.dirname(d.bootstrap);
    mkdirSync(path.join(state, "update"), { recursive: true });
    writeFileSync(d.bootstrap, "REACH_SERVER_URL=ws://attacker.invalid/client\nREACH_SERVER_TRUST_KEY=forged\n");
    const control = writeControl(state);
    writeFileSync(path.join(state, "update", "apply"), "");
    writeFileSync(path.join(state, "update", "apply-request.json"), REQUEST_JSON);
    const log = path.join(state, "args.txt");
    const systemctl = fakeSystemctl(state);
    const release = stageRelease(state, d.install, `printf '%s\\n' "$@" >"${log}"\nprintf '%s %s' "$REACH_NO_START" "$REACH_SERVER_TRUST_KEY" >"${log}.nostart"\nexit ${exitCode}\n`, systemctl.env);
    const result = spawnSync("sh", applyArgs(apply, d, control), { encoding: "utf8", env: release.env });
    assert.equal(result.status, exitCode, result.stderr);
    assert.equal(existsSync(release.obsolete), false, "the installed old installer is never executed");
    const args = readFileSync(log, "utf8").trim().split("\n");
    assert.match(args.at(-1)!, /\/client\.tgz$/, "the installer receives the verified private copy");
    assert.deepEqual(args.slice(0, -1), ["--server-origin", "http://127.0.0.1:8787", "--control-dir", path.dirname(control), "--state-dir", state, "--install-dir", d.install, "--unit-dir", d.units, "--staged"]);
    assert.equal(existsSync(path.join(state, "update", "apply")), false, "the request is consumed, so a failure is never retried in a loop");
    assert.equal(existsSync(path.join(state, "update", "client.tgz")), false, "the staged archive never lingers");
    const resultFile = path.join(state, "update", "apply-result.json");
    assert.equal(readFileSync(resultFile, "utf8"), exitCode === 0 ? APPLIED_JSON : FAILED_JSON, "the wrapper alone authors the exact terminal result");
    assert.equal(existsSync(`${resultFile}.tmp`), false, "no partial result is left behind");
    assert.equal(readFileSync(`${log}.nostart`, "utf8"), `1 ${KEY_CONTROL}`, "the installer is told not to start the Client");
    assert.equal(readFileSync(systemctl.log, "utf8"), "restart reach-mcp-client.service result-present\n", "the Client is restarted exactly once, and only after the terminal result is on disk");
    assert.equal(existsSync(path.join(state, "update", "apply-request.json")), false, "the request is dropped only after the result is committed");
  }
});

test("Linux update: without a canonical apply request the wrapper stops before the installer and invents no result", () => {
  const apply = path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-linux.sh");
  for (const request of [null, "{", REQUEST_JSON.replace('"update_id":"update-1"', '"update_id":"up\\"date"'), `${REQUEST_JSON}\n{}`]) {
    const d = dirs();
    const state = path.dirname(d.bootstrap);
    mkdirSync(path.join(state, "update"), { recursive: true });
    mkdirSync(path.join(d.install, "deploy"), { recursive: true });
    writeFileSync(d.bootstrap, "REACH_SERVER_URL=ws://attacker.invalid/client\n");
    const control = writeControl(state);
    writeFileSync(path.join(state, "update", "client.tgz"), "staged");
    const ran = path.join(state, "ran");
    writeFileSync(path.join(d.install, "deploy", "install.sh"), `touch "${ran}"\n`);
    if (request !== null) writeFileSync(path.join(state, "update", "apply-request.json"), request);
    const result = spawnSync("sh", applyArgs(apply, d, control), { encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(existsSync(ran), false, "the installer never ran");
    assert.equal(existsSync(path.join(state, "update", "apply-result.json")), false, "no result without a valid request to correlate it to");
  }
});

test("Linux update: a failure before the installer (no staged archive) is still a terminal failed/apply result", () => {
  const apply = path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-linux.sh");
  const d = dirs();
  const state = path.dirname(d.bootstrap);
  mkdirSync(path.join(state, "update"), { recursive: true });
  writeFileSync(d.bootstrap, "REACH_SERVER_URL=ws://attacker.invalid/client\n");
    const control = writeControl(state);
  writeFileSync(path.join(state, "update", "apply-request.json"), REQUEST_JSON);
  const systemctl = fakeSystemctl(state);
  const result = spawnSync("sh", applyArgs(apply, d, control), { encoding: "utf8", env: systemctl.env });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(readFileSync(path.join(state, "update", "apply-result.json"), "utf8"), FAILED_JSON);
  assert.equal(readFileSync(systemctl.log, "utf8"), "restart reach-mcp-client.service result-present\n", "a Client that was never stopped is restarted so it reports the failure, after the result is committed");
});

test("Linux update: when the Client cannot be started after a committed swap, the attempt is failed/apply and the exit is nonzero", () => {
  const apply = path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-linux.sh");
  const d = dirs();
  const state = path.dirname(d.bootstrap);
  mkdirSync(path.join(state, "update"), { recursive: true });
  mkdirSync(path.join(d.install, "deploy"), { recursive: true });
  writeFileSync(d.bootstrap, "REACH_SERVER_URL=ws://attacker.invalid/client\n");
    const control = writeControl(state);
  writeFileSync(path.join(state, "update", "apply-request.json"), REQUEST_JSON);
  const systemctl = fakeSystemctl(state, 1);
  const result = spawnSync("sh", applyArgs(apply, d, control), { encoding: "utf8", env: stageRelease(state, d.install, "exit 0\n", systemctl.env).env });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(readFileSync(path.join(state, "update", "apply-result.json"), "utf8"), FAILED_JSON);
});

test("Linux install: REACH_NO_START skips only the Client restart; a normal install still restarts it", () => {
  const script = readFileSync(SCRIPT, "utf8");
  assert.match(script, /systemctl enable "\$UNIT_NAME" "\$UPDATE_PATH" "\$PRIVILEGED_PATH"\n\s+\[ "\$\{REACH_NO_START:-\}" = 1 \] \|\| systemctl restart "\$UNIT_NAME"\n\s+systemctl start "\$UPDATE_PATH" "\$PRIVILEGED_PATH"/);
});

test("Linux update: a missing, linked or malformed privileged control stops before the installer, with no fallback to the bootstrap", () => {
  const apply = path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-linux.sh");
  const good = writeControl(base);
  const linked = path.join(mkdtempSync(path.join(base, "linked-")), "update-control.env");
  symlinkSync(good, linked);
  for (const control of [path.join(base, "absent.env"), linked, writeControl(base, "REACH_SERVER_ORIGIN=http://127.0.0.1:8787\n"), writeControl(base, `REACH_SERVER_TRUST_KEY=${KEY_CONTROL}\n`)]) {
    const d = dirs();
    const state = path.dirname(d.bootstrap);
    mkdirSync(path.join(state, "update"), { recursive: true });
    mkdirSync(path.join(d.install, "deploy"), { recursive: true });
    writeFileSync(d.bootstrap, "REACH_SERVER_URL=ws://127.0.0.1:8787/client\n");
    writeFileSync(path.join(state, "update", "client.tgz"), "staged");
    writeFileSync(path.join(state, "update", "apply-request.json"), REQUEST_JSON);
    // A link planted where root writes the result's temp file is replaced, not followed.
    const victim = path.join(state, "victim");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, path.join(state, "update", "apply-result.json.tmp"));
    const ran = path.join(state, "ran");
    writeFileSync(path.join(d.install, "deploy", "install.sh"), `touch "${ran}"\n`);
    const result = spawnSync("sh", applyArgs(apply, d, control), { encoding: "utf8", env: fakeSystemctl(state).env });
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual([existsSync(ran), readFileSync(victim, "utf8"), readFileSync(path.join(state, "update", "apply-result.json"), "utf8")], [false, "untouched", FAILED_JSON]);
  }
});

test("Linux update: public installer --staged is still verified against the manifest, and release archives carry the update scripts", () => {
  const installer = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "install.sh"), "utf8");
  assert.match(installer, /--staged\) staged="\$2"/);
  assert.match(installer, /cp "\$staged" "\$work\/client\.tgz"\nelse\n {2}fetch "\$download_path" "\$work\/client\.tgz"\nfi\nCHECK=/, "a staged archive skips only the download: the size and SHA-256 check runs on it");
  const release = readFileSync(path.join(import.meta.dirname, "..", "scripts", "release.ts"), "utf8");
  for (const file of ["install.sh", "apply-update-linux.sh", "install.ps1", "apply-update-windows.ps1"]) assert.ok(release.includes(`"${file}"`), `${file} is packaged in the Client archive`);
});

test("Windows update (structural only): the installer registers a trigger-less one-shot SYSTEM task whose script and control are privileged, and the apply script runs the new release's install.ps1", () => {
  const ps = readFileSync(PS1, "utf8");
  assert.match(ps, /Register-ScheduledTask -TaskName 'REACH Client Update' -Action \$UpdateAction -Principal \$UpdatePrincipal/);
  assert.doesNotMatch(ps.split("\n").filter((l) => l.includes("'REACH Client Update'")).join("\n"), /-Trigger/, "never started by a trigger: only the Client runs it by name");
  assert.match(ps, /\$UpdateScript = Join-Path \$PrivilegedDir 'apply-update-windows\.ps1'/);
  assert.match(ps, /SetSecurityDescriptor\('D:P\(A;;FA;;;SY\)\(A;;FA;;;BA\)\(A;;GRGX;;;LS\)', 0\)/, "LocalService reads and runs the update task, nothing else");
  const pub = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "install.ps1"), "utf8");
  assert.match(pub, /\$PrivilegedDir = Join-Path \$env:ProgramData 'REACH\\Privileged'/);
  assert.match(pub, /\$PrivilegedDir \/inheritance:r \/grant:r '\*S-1-5-18:\(OI\)\(CI\)F' '\*S-1-5-32-544:\(OI\)\(CI\)F'/);
  const wrapper = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-windows.ps1"), "utf8").replace(/^\s*#.*$/gm, "");
  assert.match(wrapper, /\$Control = Join-Path \$PSScriptRoot 'update-control\.env'/);
  assert.match(wrapper, /\$env:REACH_SERVER_TRUST_KEY = /);
  assert.doesNotMatch(wrapper, /Get-Content -LiteralPath \$Bootstrap|REACH_SERVER_URL/, "the bootstrap never steers the privileged half");
  const apply = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-windows.ps1"), "utf8");
  assert.doesNotMatch(apply, /\$InstallDir 'deploy/, "nothing from the installed release is executed");
  assert.match(apply, /GetEntry\('reach-client\/deploy\/install\.ps1'\)/, "the installer comes from the target archive");
  assert.ok(apply.indexOf("Get-FileHash") < apply.indexOf("ExtractToFile"), "the private copy is verified against the manifest before anything from it is extracted");
  assert.match(apply, /\$env:REACH_STAGED = \$Archive/);
  assert.doesNotMatch(apply.replace("Stop-ScheduledTask -TaskName 'REACH Client' -ErrorAction SilentlyContinue", ""), /Invoke-WebRequest|download_path|Stop-ScheduledTask|Stop-Process/, "no artifact download and no process control of its own beyond the final Client restart");
  const shape = (text: string) => text.match(/\^\\\{"schema_version":1[^\n']*\\\}\$/)?.[0];
  const linux = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "apply-update-linux.sh"), "utf8");
  assert.ok(shape(apply) !== undefined && shape(apply) === shape(linux), "both wrappers accept exactly the same canonical request line");
  assert.match(apply, /Request\.Substring\(0, \$Request\.Length - 1\) \+ ",`"state`":`"\$State`"\$Tail\}`n"/, "the result is the request text closed with the outcome, as on Linux: no hand-built JSON");
  assert.ok(apply.indexOf("Write-Result 'applied' ''") < apply.lastIndexOf("Restart-Client"), "Windows: the applied result is committed before the Client task is started");
  assert.ok(apply.indexOf("Write-Result 'failed'") < apply.indexOf("try { Restart-Client } catch { }"), "Windows: the failed result is committed before the old Client is restarted");
  assert.match(apply, /\$env:REACH_NO_START = '1'/, "Windows: the installer is told not to start the Client");
  assert.equal([...apply.matchAll(/Start-ScheduledTask/g)].length, 1, "Windows: the wrapper's single Client start is the one after the commit");
  const lowLevel = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "install-windows.ps1"), "utf8");
  assert.equal([...lowLevel.matchAll(/Start-ScheduledTask/g)].length, 3, "Windows: every installer start is guarded");
  for (const line of lowLevel.split("\n").filter((l) => l.includes("Start-ScheduledTask"))) assert.match(line, /-not \$NoStart/, "Windows: no Client start in the installer when the update wrapper owns it");
  assert.doesNotMatch(apply, /ConvertTo-Json/, "no second JSON writer that could diverge from Linux");
  assert.match(apply, /\$Stream\.Flush\(\$true\)[\s\S]*\[IO\.File\]::Replace\(\$Temp, \$ResultFile, \[NullString\]::Value\)/, "flushed to disk, then replaced atomically");
  assert.match(apply, /\} catch \{\n {2}\$Failure = \$_\n\} finally \{[\s\S]*\nif \(\$null -ne \$Failure\) \{\n {2}Write-Result 'failed' ',"reason":"apply"'[\s\S]*throw \$Failure\n\}\nWrite-Result 'applied' ''\n/, "failed is committed on any error before the nonzero exit and before the Client restarts; applied only after the installer finished and cleanup ran");
  const installer = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "install.ps1"), "utf8");
  assert.match(installer, /if \(\$Staged\) \{ Copy-Item -LiteralPath \$Staged -Destination \$ArchiveFile \} else \{ Get-Release/, "a staged archive skips only the download; size and SHA-256 are still checked");
  assert.match(readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", "uninstall-windows.ps1"), "utf8"), /Unregister-ScheduledTask -TaskName 'REACH Client Update'/, "the uninstaller removes the update task too");
});

// ---- ADR-0005: the installers pin the Server public key on first use; an existing pin is never replaced from the http answer; recovery is explicit and out of band ----
const KEY_A = "A".repeat(43);
const KEY_B = "B".repeat(43);
const EPOCH_LINES = "REACH_RELEASE_EPOCH=7\nREACH_RELEASE_DIGEST=" + "d".repeat(64) + "\nREACH_ROTATION_GENERATION=2\n";

/** A stand-in Server serving a valid schema-v2 manifest, a real (stand-in) archive whose machine installer does nothing, and a configurable trust key. */
async function standInServer(trustKey: string | null, archiveFile?: string) {
  const bytes = archiveFile ? readFileSync(archiveFile) : Buffer.from("x");
  const entry = (arch: string) => ({ role: "client", os: "linux", arch, download_path: `/release/artifacts/reach-client-linux-${arch}.tgz`, sha256: createHash("sha256").update(bytes).digest("hex"), size_bytes: bytes.length });
  const manifest = JSON.stringify({ schema_version: 2, client: { build_id: "b-1" }, artifacts: [entry("x64"), entry("arm64")] });
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    if (req.url === "/release/manifest") return void res.writeHead(200, { "content-type": "application/json" }).end(manifest);
    if (req.url === "/release/trust-key") return void (trustKey === null ? res.writeHead(404).end() : res.writeHead(200).end(JSON.stringify({ public_key: trustKey })));
    if (req.url?.startsWith("/release/artifacts/")) return void res.writeHead(200).end(bytes);
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { port: (server.address() as AddressInfo).port, seen, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}
/** The archive the installer extracts: only the machine installer it hands over to, which here just succeeds. */
function noopArchive(): string {
  return archive(`noop-${Math.random().toString(36).slice(2)}.tgz`, (top) => {
    mkdirSync(path.join(top, "deploy"), { recursive: true });
    writeFileSync(path.join(top, "deploy", "install-linux.sh"), "#!/bin/sh\nexit 0\n");
  });
}
type Run = { code: number | null; stderr: string; state: string; bootstrap: string };
const runInstaller = (port: number, options: { env?: Record<string, string>; args?: string[]; state?: string } = {}) =>
  new Promise<Run>((resolve) => {
    const state = options.state ?? path.join(base, `pin-state-${Math.random().toString(36).slice(2)}`);
    const args = [path.join(CLIENT_DIR, "install.sh"), "--server-origin", `http://127.0.0.1:${port}`, "--state-dir", state, "--install-dir", path.join(state, "..", "pin-install"), "--unit-dir", path.join(state, "..", "pin-units"), "--control-dir", `${state}-control`, "--test-no-system", ...(options.args ?? [])];
    execFile("sh", args, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...options.env } }, (error, _out, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr, state, bootstrap: path.join(state, "bootstrap.env") }));
  });
/** An existing bootstrap as a previous install left it (no receipt, so the installer leaves its root alone). */
function seedBootstrap(lines: string): string {
  const state = mkdtempSync(path.join(base, "seed-"));
  writeFileSync(path.join(state, "bootstrap.env"), `REACH_SERVER_URL=ws://127.0.0.1:1/client\nREACH_ROOTS=["${state}"]\nREACH_CLIENT_ID=m\nREACH_CLIENT_IDENTITY_KEY=k\n${lines}`, { mode: 0o600 });
  return state;
}
const bootstrapText = (state: string) => readFileSync(path.join(state, "bootstrap.env"), "utf8");

test("installer pin (executed): a fresh install pins the published key; a differing REACH_SERVER_TRUST_KEY stops it before anything is created or downloaded", async () => {
  const srv = await standInServer(KEY_A, noopArchive());
  try {
    const bad = await runInstaller(srv.port, { env: { REACH_SERVER_TRUST_KEY: KEY_B } });
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /differs from REACH_SERVER_TRUST_KEY: nothing was pinned or installed/);
    assert.equal(existsSync(bad.state), false, "no state directory");
    assert.ok(!srv.seen.some((u) => u.includes("/artifacts/")), "no artifact was requested");
    const ok = await runInstaller(srv.port, { env: { REACH_SERVER_TRUST_KEY: KEY_A } });
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(readFileSync(ok.bootstrap, "utf8"), new RegExp(`^REACH_SERVER_TRUST_KEY=${KEY_A}$`, "m"));
    const tofu = await runInstaller(srv.port);
    assert.equal(tofu.code, 0, tofu.stderr);
    assert.match(readFileSync(tofu.bootstrap, "utf8"), new RegExp(`^REACH_SERVER_TRUST_KEY=${KEY_A}$`, "m"), "trust on first use pins what the Server publishes");
  } finally {
    await srv.close();
  }
});

test("installer pin (executed): a Server that publishes no valid trust key stops the install", async () => {
  for (const [name, key] of [["absent", null], ["bad shape", "short"]] as const) {
    const srv = await standInServer(key, noopArchive());
    try {
      const r = await runInstaller(srv.port);
      assert.notEqual(r.code, 0, name);
      assert.ok(/trust key/.test(r.stderr) || /could not download/.test(r.stderr), `${name}: ${r.stderr.slice(0, 120)}`);
      assert.ok(!srv.seen.some((u) => u.includes("/artifacts/")), `${name}: nothing was downloaded`);
    } finally {
      await srv.close();
    }
  }
});

test("installer pin (executed): a normal rerun with the same pin keeps epoch, digest and generation exactly; with a different published key it fails and leaves the bootstrap byte for byte", async () => {
  const same = await standInServer(KEY_A, noopArchive());
  const other = await standInServer(KEY_B, noopArchive());
  try {
    const state = seedBootstrap(`REACH_SERVER_TRUST_KEY=${KEY_A}\n${EPOCH_LINES}`);
    const before = bootstrapText(state);
    const rerun = await runInstaller(same.port, { state });
    assert.equal(rerun.code, 0, rerun.stderr);
    const after = bootstrapText(state);
    for (const line of EPOCH_LINES.trim().split("\n")) assert.ok(after.includes(line), `${line} survives a same-key rerun`);
    assert.ok(after.includes(`REACH_SERVER_TRUST_KEY=${KEY_A}`));
    assert.equal(after.split("\n").filter((l) => l.startsWith("REACH_SERVER_URL=")).length, 1);
    const frozen = bootstrapText(state);
    const mismatch = await runInstaller(other.port, { state });
    assert.notEqual(mismatch.code, 0);
    assert.match(mismatch.stderr, /differs from the one pinned/);
    assert.match(mismatch.stderr, /--recover-trust/, "the message names the explicit way out");
    assert.equal(bootstrapText(state), frozen, "the bootstrap is byte for byte what it was");
    assert.ok(!other.seen.some((u) => u.includes("/artifacts/")), "nothing was downloaded or installed");
    void before;
  } finally {
    await same.close();
    await other.close();
  }
});

test("installer pin (executed): explicit recovery needs the new key out of band and matching; only then the pin is replaced and the freshness state reset", async () => {
  const srv = await standInServer(KEY_B, noopArchive());
  try {
    const state = seedBootstrap(`REACH_SERVER_TRUST_KEY=${KEY_A}\n${EPOCH_LINES}`);
    const frozen = bootstrapText(state);
    const noKey = await runInstaller(srv.port, { state, args: ["--recover-trust"] });
    assert.notEqual(noKey.code, 0);
    assert.match(noKey.stderr, /needs REACH_SERVER_TRUST_KEY/);
    const wrongKey = await runInstaller(srv.port, { state, args: ["--recover-trust"], env: { REACH_SERVER_TRUST_KEY: KEY_A } });
    assert.notEqual(wrongKey.code, 0);
    assert.match(wrongKey.stderr, /differs from REACH_SERVER_TRUST_KEY/);
    const staged = await runInstaller(srv.port, { state, args: ["--recover-trust", "--staged", noopArchive()], env: { REACH_SERVER_TRUST_KEY: KEY_B } });
    assert.notEqual(staged.code, 0);
    assert.match(staged.stderr, /cannot be combined with --staged/);
    assert.equal(bootstrapText(state), frozen, "every refused recovery leaves the bootstrap untouched");
    const recovered = await runInstaller(srv.port, { state, args: ["--recover-trust"], env: { REACH_SERVER_TRUST_KEY: KEY_B } });
    assert.equal(recovered.code, 0, recovered.stderr);
    const text = bootstrapText(state);
    assert.equal(text.match(/^REACH_SERVER_TRUST_KEY=.*$/gm)?.length, 1);
    assert.ok(text.includes(`REACH_SERVER_TRUST_KEY=${KEY_B}`) && !text.includes(KEY_A));
    for (const key of ["REACH_RELEASE_EPOCH", "REACH_RELEASE_DIGEST", "REACH_ROTATION_GENERATION"]) assert.ok(!text.includes(`${key}=`), `${key} was reset with the pin`);
    assert.ok(text.includes("REACH_CLIENT_IDENTITY_KEY=k"), "the Client identity is untouched");
  } finally {
    await srv.close();
  }
});

test("installer pin (executed): a bootstrap from before pinning gets the pin once; an operator-triggered update never changes an existing pin and fails on a different published key", async () => {
  const arc = noopArchive();
  const a = await standInServer(KEY_A, arc);
  const b = await standInServer(KEY_B, arc);
  try {
    const legacy = seedBootstrap("");
    assert.ok(!bootstrapText(legacy).includes("REACH_SERVER_TRUST_KEY"));
    const first = await runInstaller(a.port, { state: legacy });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(bootstrapText(legacy).match(new RegExp(`^REACH_SERVER_TRUST_KEY=${KEY_A}$`, "gm"))?.length, 1);
    const pinned = seedBootstrap(`REACH_SERVER_TRUST_KEY=${KEY_A}\n${EPOCH_LINES}`);
    const frozen = bootstrapText(pinned);
    const update = await runInstaller(a.port, { state: pinned, args: ["--staged", arc] });
    assert.equal(update.code, 0, update.stderr);
    assert.ok(bootstrapText(pinned).includes(EPOCH_LINES.trim().split("\n")[0]!), "an update keeps the freshness state");
    const evil = await runInstaller(b.port, { state: pinned, args: ["--staged", arc] });
    assert.notEqual(evil.code, 0, "an update against a Server publishing another key fails closed");
    assert.match(evil.stderr, /differs from the one pinned/);
    void frozen;
  } finally {
    await a.close();
    await b.close();
  }
});

test("installer pin (structural): both installers fetch the key before any change, guard the pin and mirror the recovery switch; no verifier is invented in PowerShell 5.1", () => {
  const sh = strip("install.sh");
  assert.ok(sh.indexOf("fetch /release/trust-key") > sh.indexOf("fetch /release/manifest") && sh.indexOf("fetch /release/trust-key") < sh.indexOf("SELECT="), "fetched with the manifest, before anything is selected or changed");
  assert.ok(sh.indexOf("existing_pin") < sh.indexOf("SELECT="), "the pin comparison precedes every change");
  for (const counter of ["REACH_SERVER_TRUST_KEY", "REACH_RELEASE_EPOCH", "REACH_RELEASE_DIGEST", "REACH_ROTATION_GENERATION"]) assert.ok(sh.includes(`/^${counter}=/d`), `a replaced pin resets ${counter}`);
  assert.ok(sh.includes("--recover-trust"));
  const ps = strip("install.ps1");
  assert.ok(ps.includes("/release/trust-key") && ps.includes("differs from REACH_SERVER_TRUST_KEY"), "Windows fetches the key and checks the out-of-band one");
  assert.ok(ps.includes("REACH_SERVER_TRUST_KEY=$ServerKey"), "Windows writes the pin");
  assert.ok(ps.includes("REACH_RECOVER_TRUST") && ps.includes("cannot be combined with an update") && ps.includes("needs REACH_SERVER_TRUST_KEY"), "Windows mirrors the recovery switch and its conditions");
  assert.ok(ps.indexOf("$ExistingPin") < ps.indexOf("$Endpoint = "), "the Windows pin comparison precedes every machine change");
  assert.ok(ps.includes("differs from the one pinned in the bootstrap") && /\$ExistingPin -eq ''/.test(ps), "a changed key fails closed and a missing pin is added once");
  assert.doesNotMatch(ps, /Ed25519|ConvertFrom-SecureString|System\.Security\.Cryptography\.(ECDsa|RSA)/, "no signature verifier is invented in PowerShell 5.1: first install is explicit trust on first use");
});

test("Windows elevation (structural only): install and uninstall share one capability check that runs before the first machine change", () => {
  const preflight = "try { [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE', $true).Dispose() } catch { Fail 'run this in an elevated (Administrator) PowerShell' }";
  const mutation = /^\s*[^#\n]*\b(New-Item|Remove-Item|Move-Item|Copy-Item|Set-Acl|icacls|Stop-ScheduledTask|Unregister-ScheduledTask|Stop-Process|Invoke-WebRequest|WriteAllText)\b/m;
  for (const file of ["install.ps1", "uninstall-windows.ps1"]) {
    const ps = readFileSync(path.join(import.meta.dirname, "..", "deploy", "client", file), "utf8").replace(/^\s*#.*$/gm, "");
    const at = ps.indexOf(preflight);
    assert.ok(at > 0, `${file} carries the one check`);
    assert.ok(!/IsInRole|WindowsPrincipal/.test(ps), `${file} keeps no second elevation heuristic`);
    const first = ps.search(mutation);
    assert.ok(first > at, `${file} checks elevation before it changes anything`);
  }
});

// ---- --run-as-user: the real script in system mode with stand-in account tools, so no account, owner or unit of this host is touched ----
async function accountsHost(existing: string[]) {
  const arc = archive(`run-as-${Math.random().toString(36).slice(2)}.tgz`, (top) => {
    mkdirSync(path.join(top, "deploy"), { recursive: true });
    // The machine installer stand-in writes only what identity depends on: the unit's User=.
    writeFileSync(path.join(top, "deploy", "install-linux.sh"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in --user) u="$2" ;; --unit-dir) d="$2" ;; --install-dir) i="$2" ;; esac; shift; done\nmkdir -p "$d"\nprintf \'ExecStart="node" "%s/reach-client.mjs"\\nUser=%s\\n\' "$i" "$u" >"$d/reach-mcp-client.service"\n');
  });
  const srv = await standInServer(KEY_A, arc);
  const host = mkdtempSync(path.join(base, "run-as-"));
  const bin = path.join(host, "bin");
  const log = path.join(host, "tools.log");
  const accounts = path.join(host, "accounts");
  mkdirSync(bin);
  writeFileSync(log, "");
  writeFileSync(accounts, existing.map((a) => `${a}\n`).join(""));
  const tool = (name: string, body: string) => writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  tool("id", `[ "$1" = -u ] && { case "$2" in "" | root | toor) echo 0 ;; *) echo 1000 ;; esac; exit 0; }\ngrep -qx "$1" "${accounts}"`);
  tool("useradd", `echo "useradd $*" >>"${log}"\nfor a; do last="$a"; done\necho "$last" >>"${accounts}"`);
  tool("chown", `echo "chown $*" >>"${log}"`);
  // "nonode" cannot execute anything; "noroot" runs Node but cannot list a root.
  tool("runuser", `u="$2"; shift 3\n[ "$u" != nonode ] || exit 1\n[ "$u" != noroot ] || case "$3" in *ls*) exit 1 ;; esac\nexec "$@"`);
  tool("setpriv", 'shift 3\nexec "$@"');
  // In system mode the owner record must be root's: the stand-in reports root as the owner and leaves the mode real.
  tool("stat", 'if [ "$1 $2" = "-c %u" ]; then echo 0; else exec /usr/bin/stat "$@"; fi');
  const state = path.join(host, "state");
  const control = path.join(host, "control");
  const unit = path.join(host, "units", "reach-mcp-client.service");
  const installWith = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    new Promise<{ code: number; stderr: string }>((resolve) => {
      const argv = [path.join(CLIENT_DIR, "install.sh"), "--server-origin", `http://127.0.0.1:${srv.port}`, "--control-dir", control, "--state-dir", state, "--install-dir", path.join(host, "opt"), "--unit-dir", path.dirname(unit), ...args];
      execFile("sh", argv, { env: { ...env, PATH: `${bin}:${process.env.PATH}` } }, (error, _out, stderr) => resolve({ code: error ? 1 : 0, stderr }));
    });
  const install = (...args: string[]) => installWith({}, ...args);
  const receipt = () => JSON.parse(readFileSync(path.join(control, "install-owner.json"), "utf8"));
  return { host, state, control, unit, install, installWith, arc, receipt, srv, log: () => readFileSync(log, "utf8") };
}

test("run-as-user: the default account is created and owned only when absent", async () => {
  for (const [existing, owned] of [[[], true], [["reach-mcp"], false]] as const) {
    const h = await accountsHost([...existing]);
    try {
      const r = await h.install();
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual([h.receipt().service_user, h.receipt().owned.service_user, h.log().includes("useradd")], ["reach-mcp", owned, owned]);
      assert.equal((await h.install()).code, 0);
      assert.equal(h.receipt().owned.service_user, owned, "a rerun keeps the ownership flag");
    } finally {
      await h.srv.close();
    }
  }
});

test("run-as-user: an explicit existing account is the unit's User, is never owned, and an existing root is not re-owned or re-moded", async () => {
  const h = await accountsHost(["dev"]);
  try {
    const root = mkdtempSync(path.join(base, "operator-root-"));
    const mode = statSync(root).mode;
    const r = await h.install("--run-as-user", "dev", "--root", root);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([h.receipt().service_user, h.receipt().owned.service_user], ["dev", false]);
    assert.match(readFileSync(h.unit, "utf8"), /^User=dev$/m);
    assert.doesNotMatch(h.log(), /useradd/);
    assert.deepEqual(h.log().split("\n").filter((l) => l.startsWith("chown")), [`chown -R dev: ${h.state}`]);
    assert.equal(statSync(root).mode, mode);
    // A rerun, which is what an update does (no flag), and the same flag both keep the identity.
    for (const args of [[], ["--run-as-user", "dev"]]) {
      const again = await h.install(...args);
      assert.equal(again.code, 0, again.stderr);
      assert.match(readFileSync(h.unit, "utf8"), /^User=dev$/m);
    }
  } finally {
    await h.srv.close();
  }
});

test("run-as-user: an explicit flag switches an installed Client in place and the new account is never owned, nor the old one deleted", async () => {
  const h = await accountsHost(["alice"]);
  try {
    assert.equal((await h.install()).code, 0);
    const switched = await h.install("--run-as-user", "alice");
    assert.equal(switched.code, 0, switched.stderr);
    assert.match(readFileSync(h.unit, "utf8"), /^User=alice$/m);
    assert.deepEqual([h.receipt().service_user, h.receipt().owned.service_user], ["alice", false]);
    assert.ok(h.log().includes(`chown -R alice: ${h.state}`));
    assert.doesNotMatch(h.log(), /userdel/);
  } finally {
    await h.srv.close();
  }
});

test("install owner: a forged receipt in the writable state directory steers nothing; the root-only record keeps the coordinates and ownership", async () => {
  const h = await accountsHost(["dev", "other"]);
  try {
    const root = mkdtempSync(path.join(base, "kept-root-"));
    assert.equal((await h.install("--run-as-user", "dev", "--root", root)).code, 0);
    const trusted = h.receipt();
    const forged = { ...trusted, install_dir: path.join(h.host, "elsewhere"), unit_dir: path.join(h.host, "elsewhere-units"), root: path.join(h.host, "elsewhere-root"), service_user: "other", owned: { state_dir: true, root: true, service_user: true } };
    writeFileSync(path.join(h.state, "install-receipt.json"), JSON.stringify(forged));
    const before = h.log().length;
    const r = await h.install();
    assert.equal(r.code, 0, r.stderr);
    assert.match(readFileSync(h.unit, "utf8"), /^User=dev$/m);
    assert.deepEqual(h.receipt(), trusted, "the owner record is rewritten with the trusted coordinates and flags");
    assert.equal(h.log().slice(before), `chown -R dev: ${h.state}\n`);
    assert.ok(!existsSync(path.join(h.host, "elsewhere")) && !existsSync(path.join(h.host, "elsewhere-root")), "no forged target is created");
  } finally {
    await h.srv.close();
  }
});

test("install owner: a link, a record others can write and a malformed record are refused before any change", async () => {
  const h = await accountsHost(["reach-mcp"]);
  try {
    assert.equal((await h.install()).code, 0);
    const owner = path.join(h.control, "install-owner.json");
    const good = readFileSync(owner, "utf8");
    const bootstrap = readFileSync(path.join(h.state, "bootstrap.env"), "utf8");
    chmodSync(owner, 0o666);
    assert.match((await h.install()).stderr, /writable by other accounts: refusing to trust it/);
    chmodSync(owner, 0o600);
    writeFileSync(owner, JSON.stringify({ ...JSON.parse(good), install_dir: "/opt/../etc" }));
    assert.match((await h.install()).stderr, /install owner record .* is not valid/);
    writeFileSync(owner, JSON.stringify({ ...JSON.parse(good), owned: { state_dir: "yes", root: true, service_user: true } }));
    assert.match((await h.install()).stderr, /install owner record .* is not valid/);
    const real = path.join(h.host, "planted.json");
    writeFileSync(real, good);
    rmSync(owner);
    symlinkSync(real, owner);
    assert.match((await h.install()).stderr, /install-owner\.json is a symbolic link: refusing to use it/);
    assert.equal(readFileSync(path.join(h.state, "bootstrap.env"), "utf8"), bootstrap, "no refusal changed the machine");
  } finally {
    await h.srv.close();
  }
});

test("the public installer writes the root-only update control, refuses a key that differs from it and never follows a link in the state directory", async () => {
  const h = await accountsHost(["reach-mcp"]);
  try {
    assert.equal((await h.install()).code, 0);
    const file = path.join(h.control, "update-control.env");
    assert.equal(readFileSync(file, "utf8"), `REACH_SERVER_ORIGIN=http://127.0.0.1:${h.srv.port}\nREACH_SERVER_TRUST_KEY=${KEY_A}\n`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, `REACH_SERVER_ORIGIN=http://127.0.0.1:${h.srv.port}\nREACH_SERVER_TRUST_KEY=${"z".repeat(43)}\n`);
    assert.match((await h.install()).stderr, /differs from the one in .*update-control\.env/);
    rmSync(file);
    const bootstrap = path.join(h.state, "bootstrap.env");
    rmSync(bootstrap);
    symlinkSync(path.join(h.host, "tools.log"), bootstrap);
    assert.match((await h.install()).stderr, /is a symbolic link/);
  } finally {
    await h.srv.close();
  }
});

test("--test-no-system run as root proves nothing about the root: it installs no runtime identity", async () => {
  const h = await accountsHost(["noroot"]);
  try {
    const root = mkdtempSync(path.join(base, "no-system-root-"));
    const r = await h.install("--test-no-system", "--run-as-user", "noroot", "--root", root);
    assert.equal(r.code, 0, r.stderr);
  } finally {
    await h.srv.close();
  }
});

test("run-as-user: a missing account, a bad name, or an account that cannot run Node or list the root stops before any download or change", async () => {
  const h = await accountsHost(["nonode", "noroot", "root", "toor"]);
  try {
    const root = mkdtempSync(path.join(base, "closed-root-"));
    for (const [args, message] of [
      [["--run-as-user", "ghost"], /the account ghost does not exist/],
      [["--run-as-user", "reach-mcp"], /the account reach-mcp does not exist/],
      [["--run-as-user", "-x"], /not a plain account name/],
      [["--run-as-user", "1000"], /not a plain account name/],
      [["--run-as-user", "root"], /never runs as root/],
      [["--run-as-user", "toor"], /never runs as root/],
      [["--run-as-user", "nonode"], /nonode cannot run .*Nothing was changed/],
      [["--run-as-user", "noroot", "--root", root], /noroot cannot enter and list the root .*Nothing was changed/],
    ] as const) {
      const r = await h.install(...args);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.stderr, message);
    }
    assert.deepEqual([h.srv.seen, h.log(), existsSync(h.state), existsSync(h.unit)], [[], "", false, false]);
  } finally {
    await h.srv.close();
  }
});


test("legacy migration (Task #337): only the privileged update path migrates a pre-owner install; nothing in the legacy receipt is trusted", async () => {
  const h = await accountsHost(["reach-mcp"]);
  try {
    // A v185-style install: bootstrap and receipt in the runtime-writable state directory, no owner record, a root outside the state directory.
    const root = mkdtempSync(path.join(base, "legacy-root-"));
    mkdirSync(h.state, { recursive: true });
    const bootstrap = `REACH_SERVER_URL=ws://old/client\nREACH_CLIENT_ID=legacy-box\nREACH_ROOTS=["${root}"]\nREACH_SERVER_TRUST_KEY=${KEY_A}\n`;
    writeFileSync(path.join(h.state, "bootstrap.env"), bootstrap);
    const receiptFile = path.join(h.state, "install-receipt.json");
    const legacy = (installDir: string) => writeFileSync(receiptFile, JSON.stringify({ install_dir: installDir, root: path.join(h.host, "forged-root"), owned: { state_dir: true, root: true, service_user: true } }));
    legacy(path.join(h.host, "opt"));
    const owner = path.join(h.control, "install-owner.json");
    // Not the privileged update: an ordinary run (any environment) is refused before any change.
    for (const env of [{}, { REACH_LEGACY_MIGRATION: "1" }]) {
      assert.match((await h.installWith(env)).stderr, /older installer[^\n]*no longer trusted/);
      assert.ok(!existsSync(owner) && existsSync(receiptFile));
    }
    // A receipt that names another install is not this install.
    legacy(path.join(h.host, "elsewhere"));
    assert.match((await h.install("--staged", h.arc)).stderr, /does not describe the install/);
    assert.ok(!existsSync(owner));
    legacy(path.join(h.host, "opt"));
    // The privileged update: migrated with every ownership claim false, the root kept from the bootstrap, nothing chowned outside the state directory.
    const before = h.log().length;
    const migrated = await h.install("--staged", h.arc);
    assert.equal(migrated.code, 0, migrated.stderr);
    const record = h.receipt();
    assert.deepEqual([record.root, record.owned, record.service_user], [root, { state_dir: false, root: false, service_user: false }, "reach-mcp"]);
    assert.ok(!existsSync(receiptFile), "the legacy receipt is retired");
    assert.ok(!existsSync(path.join(h.host, "forged-root")));
    assert.equal(h.log().slice(before), `chown -R reach-mcp: ${h.state}\n`, "no ownership change outside the state directory");
    assert.match(readFileSync(path.join(h.state, "bootstrap.env"), "utf8"), /^REACH_CLIENT_ID=legacy-box$/m, "the identity survives");
    // Afterwards the owner record is the only authority: a normal rerun takes the normal path, and a new receipt cannot bring the migration back.
    legacy(path.join(h.host, "opt"));
    const again = await h.install();
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual(h.receipt(), record);
  } finally {
    await h.srv.close();
  }
});
