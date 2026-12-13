# The public one-line REACH Client installer for Windows, served by the Server as /install.ps1 and declared in the release manifest.
#   $env:REACH_SERVER_ORIGIN='https://<server>'; irm https://<server>/install.ps1 | iex     (elevated PowerShell 5.1 or later)
# A script piped to iex cannot know where it came from, so the origin is explicit and never guessed. It reads the release manifest
# (schema v2) from that origin, selects the one client/win32/x64 artifact, downloads it from the manifest's relative path, verifies size
# and SHA-256, and hands the archive to the low-level installer it carries (deploy\install-windows.ps1, the sole owner of the swap and
# the Scheduled Task). The archive carries its own pinned Node runtime, so the machine needs no Node. It writes a bootstrap with only the
# endpoint and a narrow root; the Client generates its own id and private key on first start, nothing here makes or sees them.
$ErrorActionPreference = 'Stop'
# Progress rendering makes Expand-Archive and friends orders of magnitude slower and can block on a console; the installer never needs it.
$ProgressPreference = 'SilentlyContinue'
$StateDir = if ($env:REACH_STATE_DIR) { $env:REACH_STATE_DIR } else { 'C:\ProgramData\REACH\Client' }
$InstallDir = if ($env:REACH_INSTALL_DIR) { $env:REACH_INSTALL_DIR } else { 'C:\Program Files\REACH\Client' }
$RootGiven = [bool]$env:REACH_ROOT
$AllowWholeDrive = $env:REACH_ALLOW_WHOLE_DRIVE -eq '1'
$Root = if ($env:REACH_ROOT) { $env:REACH_ROOT } else { Join-Path $StateDir 'root' }
$Origin = "$env:REACH_SERVER_ORIGIN".TrimEnd('/')
# An archive the Client already downloaded (an operator-triggered update); it is still checked against the manifest below before anything changes.
$Staged = $env:REACH_STAGED
# Root of the privileged update half: its script and control (Server origin and trust key), SYSTEM and Administrators only, never under the state directory.
$PrivilegedDir = Join-Path $env:ProgramData 'REACH\Privileged'
$Control = Join-Path $PrivilegedDir 'update-control.env'
# The install owner record: the one authority over what this installation is and owns, beside the update control, never in the state directory.
$Owner = Join-Path $PrivilegedDir 'install-owner.json'

function Fail([string]$Message) { throw "install.ps1: $Message" }

# Replacing this installation from its own privileged broker kills the broker runtime mid-command and can strand the Client offline.
if ($env:REACH_PRIVILEGED_BROKER -eq '1') { Fail 'do not run the public installer through REACH privileged execute; use an elevated operator shell or the Client update path' }

# The privileged directory and the owner record must be no link and owned by SYSTEM or Administrators, or the record is not the one an
# installer wrote. Then strict schema and the plain path grammar, bound to the state directory given now.
function Read-InstallOwner([string]$Path, [string]$ForStateDir) {
  foreach ($item in @((Get-Item -LiteralPath (Split-Path -Parent $Path) -Force), (Get-Item -LiteralPath $Path -Force))) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail "$($item.FullName) is a link: refusing to trust it" }
    $Sid = $item.GetAccessControl('Owner').GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($Sid -ne 'S-1-5-18' -and $Sid -ne 'S-1-5-32-544') { Fail "$($item.FullName) is not owned by SYSTEM or Administrators: refusing to trust it" }
  }
  try { $R = [IO.File]::ReadAllText($Path) | ConvertFrom-Json } catch { Fail "the install owner record $Path is not valid JSON" }
  $Plain = { param($Value, $DriveRoot) $P = if ($DriveRoot) { '^[A-Za-z]:\\[A-Za-z0-9._ \\-]*$' } else { '^[A-Za-z]:\\[A-Za-z0-9._ \\-]+$' }; ($Value -is [string]) -and ($Value -match $P) -and ($Value -notmatch '(^|\\)\.\.?(\\|$)|\\\\') }
  if ($R.schema_version -ne 1 -or $R.platform -ne 'win32' -or $R.task_name -ne 'REACH Client' -or $null -eq $R.owned) { Fail "the install owner record $Path is not a REACH record" }
  foreach ($key in @('install_dir', 'state_dir', 'bootstrap', 'root')) { if (-not (& $Plain $R.$key ($key -eq 'root'))) { Fail "the install owner record has a bad $key" } }
  foreach ($key in @('state_dir', 'root', 'root_acl')) { if ($R.owned.$key -isnot [bool]) { Fail "the install owner record has a bad ownership flag $key" } }
  if ($R.state_dir.TrimEnd('\') -ne $ForStateDir.TrimEnd('\') -or $R.bootstrap -ne (Join-Path $ForStateDir.TrimEnd('\') 'bootstrap.env')) { Fail "the install owner record $Path belongs to another state directory" }
  return $R
}

# A plain http(s):// authority: host name, IPv4 or bracketed IPv6, an optional port, nothing else.
if ($Origin -eq '') { Fail 'set $env:REACH_SERVER_ORIGIN to http[s]://<host>[:<port>] first' }
if ($Origin -notmatch '^(?<scheme>https?)://(?<authority>([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?)$') { Fail 'REACH_SERVER_ORIGIN must be a plain http[s]://host[:port] with no credentials, path, query or fragment' }
$Scheme = $Matches['scheme']
$Authority = $Matches['authority']
# Plain syntax only: an absolute drive path of letters, digits, space and . _ -, no . or .. segments. How deep a path is is not a safety property;
# what protects the machine is ownership (a state or install directory that is not REACH's is refused below and by the machine installer).
# The state and install directories are what this installer owns, so they must be a directory below the drive root; the project root is the operator's choice.
foreach ($pair in @(@('REACH_STATE_DIR', $StateDir, $false), @('REACH_INSTALL_DIR', $InstallDir, $false), @('REACH_ROOT', $Root, $true))) {
  $Pattern = if ($pair[2]) { '^[A-Za-z]:\\[A-Za-z0-9._ \\-]*$' } else { '^[A-Za-z]:\\[A-Za-z0-9._ \\-]+$' }
  if ($pair[1] -notmatch $Pattern -or $pair[1] -match '(^|\\)\.\.?(\\|$)|\\\\') { Fail "$($pair[0]) must be an absolute drive path of letters, digits, space and . _ -" }
}
# A drive root is one comparable form everywhere: "C:\", never "C:" (which Windows reads as the current directory of that drive).
function Format-Root([string]$Path) { $t = $Path.TrimEnd('\'); if ($t -match '^[A-Za-z]:$') { return "$t\" } return $t }
$Root = Format-Root $Root
if ($Root.Length -le 3) {
  # Sharing a whole drive is the operator's decision, never a default: it is shown and confirmed on purpose.
  [Console]::Error.WriteLine("install.ps1: WARNING: REACH_ROOT $Root shares the WHOLE DRIVE of this machine with the REACH Server (as / would on Linux).")
  if (-not $AllowWholeDrive) { Fail 'to confirm it, set $env:REACH_ALLOW_WHOLE_DRIVE=''1'' and run again' }
}

$Arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($Arch -ne 'AMD64') { Fail "unsupported architecture ${Arch}: only x64 is supported" }
# Elevation is proved by the capability itself, not by token membership: opening the machine hive for writing succeeds only with
# administrative rights, changes nothing, and any failure stops here, before the first change.
try { [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE', $true).Dispose() } catch { Fail 'run this in an elevated (Administrator) PowerShell' }

# Ownership is decided before the first change: what this installer creates is recorded as owned, anything that already existed is never claimed.
# A rerun keeps the original flags and the root of the first install; a different REACH_ROOT has to wait for an uninstall.
$LegacyReceipt = Join-Path $StateDir 'install-receipt.json'
$Bootstrap = Join-Path $StateDir 'bootstrap.env'
# LocalService can rewrite anything in the state directory, so an old receipt there is never imported as authority.
# The one exception is the migration of a pre-owner install by the privileged update (REACH_STAGED, set only by the SYSTEM update wrapper, including
# the one an older release installed): its coordinates come from that task, every ownership claim is false, and the receipt is only checked for consistency.
$Migrating = $false
if (-not (Test-Path -LiteralPath $Owner -PathType Leaf) -and (Test-Path -LiteralPath $LegacyReceipt -PathType Leaf)) {
  if (-not $Staged) { Fail "$LegacyReceipt is an install receipt from an older installer, kept where the runtime account can write it, and is no longer trusted. Nothing was changed. Remove the old installation by hand (docs/architecture.md, Client installation) or update it from the Admin UI (Update Client), then install again" }
  if ((Get-Item -LiteralPath $LegacyReceipt -Force).LinkType) { Fail "$LegacyReceipt is a link: nothing was changed" }
  try { $LegacyInstall = (Get-Content -LiteralPath $LegacyReceipt -Raw | ConvertFrom-Json).install_dir } catch { Fail "$LegacyReceipt is not valid: nothing was changed" }
  if ($null -ne $LegacyInstall -and "$LegacyInstall".TrimEnd('\') -ne $InstallDir.TrimEnd('\')) { Fail "$LegacyReceipt does not describe the install in ${InstallDir}: nothing was changed" }
  $Migrating = $true
}
if (Test-Path -LiteralPath $Owner -PathType Leaf) {
  $Prior = Read-InstallOwner $Owner $StateDir
  # The owner record is the identity of one installation: its runtime coordinates cannot be redefined by a rerun.
  if ($Prior.install_dir -isnot [string] -or $Prior.install_dir.TrimEnd('\') -ne $InstallDir.TrimEnd('\')) { Fail "this machine is already installed in $($Prior.install_dir): uninstall first to change REACH_INSTALL_DIR" }
  if ($RootGiven -and $(Format-Root $Prior.root) -ne $Root) { Fail "this machine is already installed with root $($Prior.root): uninstall first to change it" }
  $Root = $Prior.root
  $OwnState = [bool]$Prior.owned.state_dir
  $OwnRoot = [bool]$Prior.owned.root
  $OwnRootAcl = $Prior.owned.root_acl -eq $true
} elseif ($Migrating) {
  # The root stays what the bootstrap already says (configuration only): access is proved below and never widened for a migration.
  if (-not $RootGiven) {
    $RootsMatch = [Text.RegularExpressions.Regex]::Match([IO.File]::ReadAllText($Bootstrap), '(?m)^REACH_ROOTS=(.+?)\r?$')
    try { $Root = Format-Root ([string](@($RootsMatch.Groups[1].Value | ConvertFrom-Json)[0])) } catch { Fail 'the bootstrap of the install being migrated has no root: nothing was changed' }
    if (-not $RootsMatch.Success -or $Root -notmatch '^[A-Za-z]:\\[A-Za-z0-9._ \\-]*$' -or $Root -match '(^|\\)\.\.?(\\|$)') { Fail 'the bootstrap of the install being migrated has no valid root: nothing was changed' }
  }
  $OwnState = $false
  $OwnRoot = $false
  $OwnRootAcl = $false
} else {
  $OwnState = -not (Test-Path -LiteralPath $StateDir)
  $OwnRoot = -not (Test-Path -LiteralPath $Root)
  $OwnRootAcl = $false
}

# A root rule this attempt creates is provisional until the owner record that records it is written.
$AddedRootAcl = $false
$Committed = $false
$Work = Join-Path ([IO.Path]::GetTempPath()) ("reach-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Work | Out-Null
try {
  # One fetch policy: only the explicitly configured HTTP(S) origin, with redirects disabled so the origin can never be switched silently.
  function Get-Release([string]$RelativePath, [string]$OutFile) {
    $request = [Net.HttpWebRequest]::Create("$Origin$RelativePath")
    $request.AllowAutoRedirect = $false
    $request.Timeout = 600000
    $request.ReadWriteTimeout = 600000
    try { $response = $request.GetResponse() } catch { Fail "could not download $Origin${RelativePath}: $($_.Exception.Message)" }
    try {
      if ([int]$response.StatusCode -ne 200) { Fail "$Origin$RelativePath answered $([int]$response.StatusCode)" }
      $file = [IO.File]::Create($OutFile)
      try { $response.GetResponseStream().CopyTo($file) } finally { $file.Dispose() }
    } finally { $response.Close() }
  }

  $ManifestFile = Join-Path $Work 'manifest.json'
  Get-Release '/release/manifest' $ManifestFile
  # Trust on first use (ADR-0005): the Server public key becomes the Client's pin. REACH_SERVER_TRUST_KEY (obtained out of band) turns it into an expected
  # value that must match; HTTPS additionally protects transport when configured. No signature is verified here: PowerShell 5.1 has no trustworthy Ed25519.
  $TrustFile = Join-Path $Work 'trust-key.json'
  Get-Release '/release/trust-key' $TrustFile
  try { $ServerKey = (Get-Content -LiteralPath $TrustFile -Raw | ConvertFrom-Json).public_key } catch { Fail 'the Server did not publish a valid trust key' }
  if ($ServerKey -isnot [string] -or $ServerKey -cnotmatch '^[A-Za-z0-9_-]{43}$') { Fail 'the Server did not publish a valid trust key' }
  if ("$env:REACH_SERVER_TRUST_KEY" -ne '' -and "$env:REACH_SERVER_TRUST_KEY" -cne $ServerKey) { Fail 'the Server trust key differs from REACH_SERVER_TRUST_KEY: nothing was pinned or installed' }
  # An existing pin is trust state: a normal install, rerun or update never replaces it from this unauthenticated http answer. Replacing it is the separate, explicit
  # $env:REACH_RECOVER_TRUST='1', and only with the new key supplied out of band. Every check here runs before anything is created or changed.
  $Recover = "$env:REACH_RECOVER_TRUST" -eq '1'
  $ExistingPin = ''
  if (Test-Path -LiteralPath $Bootstrap -PathType Leaf) { $PinMatch = [Text.RegularExpressions.Regex]::Match([IO.File]::ReadAllText($Bootstrap), '(?m)^REACH_SERVER_TRUST_KEY=(\S+)\r?$'); if ($PinMatch.Success) { $ExistingPin = $PinMatch.Groups[1].Value } }
  if ($Recover) {
    if ($Staged) { Fail 'REACH_RECOVER_TRUST cannot be combined with an update: an update never changes the pinned Server key' }
    if ("$env:REACH_SERVER_TRUST_KEY" -eq '') { Fail 'REACH_RECOVER_TRUST needs REACH_SERVER_TRUST_KEY set to the new Server public key, obtained out of band: nothing was changed' }
  } elseif ((Test-Path -LiteralPath $Control -PathType Leaf) -and -not ([IO.File]::ReadAllLines($Control) -ccontains "REACH_SERVER_TRUST_KEY=$ServerKey")) {
    Fail "the Server publishes a key that differs from the one in ${Control}: nothing was changed. If the Server key was really replaced, set `$env:REACH_RECOVER_TRUST='1' and REACH_SERVER_TRUST_KEY to the new key obtained out of band, then rerun"
  } elseif ($ExistingPin -ne '' -and $ExistingPin -cne $ServerKey) {
    Fail 'the Server publishes a key that differs from the one pinned in the bootstrap: nothing was changed. If the Server key was really replaced, set $env:REACH_RECOVER_TRUST=''1'' and REACH_SERVER_TRUST_KEY to the new key obtained out of band, then rerun'
  }
  try { $Manifest = Get-Content -LiteralPath $ManifestFile -Raw | ConvertFrom-Json } catch { Fail 'the release manifest is not valid JSON' }
  if ($Manifest.schema_version -ne 2) { Fail "unsupported release manifest schema_version $($Manifest.schema_version) (need 2)" }
  $Hits = @($Manifest.artifacts | Where-Object { $_.role -eq 'client' -and $_.os -eq 'win32' -and $_.arch -eq 'x64' })
  if ($Hits.Count -ne 1) { Fail "the manifest must list exactly one client artifact for win32/x64, found $($Hits.Count)" }
  $Artifact = $Hits[0]
  $Build = $Manifest.client.build_id
  if ($Artifact.download_path -isnot [string] -or $Artifact.download_path -notmatch '^/release/artifacts/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$') { Fail 'the manifest download_path is not a relative /release/artifacts/<name> path' }
  if ($Artifact.sha256 -isnot [string] -or $Artifact.sha256 -cnotmatch '^[0-9a-f]{64}$') { Fail 'the manifest sha256 is not 64 lowercase hex' }
  if ($Artifact.size_bytes -isnot [int] -and $Artifact.size_bytes -isnot [long]) { Fail 'the manifest size_bytes is not a positive integer' }
  if ($Artifact.size_bytes -le 0) { Fail 'the manifest size_bytes is not a positive integer' }
  if ($Build -isnot [string] -or $Build -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$') { Fail 'the manifest client build id is not a plain identifier' }

  $ArchiveFile = Join-Path $Work 'client.zip'
  if ($Staged) { Copy-Item -LiteralPath $Staged -Destination $ArchiveFile } else { Get-Release $Artifact.download_path $ArchiveFile }
  if ((Get-Item -LiteralPath $ArchiveFile).Length -ne $Artifact.size_bytes) { Fail "the downloaded size differs from the manifest $($Artifact.size_bytes)" }
  if ((Get-FileHash -LiteralPath $ArchiveFile -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Artifact.sha256) { Fail 'the downloaded SHA-256 differs from the manifest' }

  # The verified archive carries the low-level installer: the one owner of the atomic swap and the Scheduled Task.
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $Zip = [IO.Compression.ZipFile]::OpenRead($ArchiveFile)
  try {
    $Entry = $Zip.GetEntry('reach-client/deploy/install-windows.ps1')
    if ($null -eq $Entry) { Fail 'the archive has no reach-client/deploy/install-windows.ps1' }
    $LowLevel = Join-Path $Work 'install-windows.ps1'
    [IO.Compression.ZipFileExtensions]::ExtractToFile($Entry, $LowLevel)
    if ($null -eq $Zip.GetEntry('reach-client/runtime/node.exe')) { Fail 'the archive carries no Node runtime (reach-client/runtime/node.exe)' }
  } finally { $Zip.Dispose() }

  # A task of that name that does not run the REACH launcher is someone else's: refuse before the first change (the low-level installer checks again).
  $Occupant = Get-ScheduledTask -TaskName 'REACH Client' -ErrorAction SilentlyContinue
  if ($null -ne $Occupant -and (($Occupant.Actions | ForEach-Object { "$($_.Arguments)" }) -join ' ').IndexOf("`"$($InstallDir.TrimEnd('\'))\reach-client.mjs`"", [StringComparison]::OrdinalIgnoreCase) -lt 0) { Fail "scheduled task 'REACH Client' exists and is not a REACH Client task: refusing to replace it" }

  # The root: the Client (LocalService) needs Read, Write, Delete and Execute (Modify). A rule that already gives that is left alone and is not
  # REACH's. A weaker explicit rule of the same shape is the operator's: adding to it would merge into it, so the install refuses instead.
  $LocalService = New-Object Security.Principal.SecurityIdentifier('S-1-5-19')
  $Inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $Modify = [Security.AccessControl.FileSystemRights]'Modify, Synchronize'
  function Get-LocalServiceAccess($Acl) {
    $Mine = @($Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference -eq $LocalService -and $_.AccessControlType -eq 'Allow' -and $_.InheritanceFlags -eq $Inherit -and $_.PropagationFlags -eq 'None' })
    return @{ Sufficient = [bool]($Mine | Where-Object { ($_.FileSystemRights -band $Modify) -eq $Modify }); ExplicitRule = [bool]($Mine | Where-Object { -not $_.IsInherited }) }
  }
  if (Test-Path -LiteralPath $Root -PathType Container) {
    $Access = Get-LocalServiceAccess ((Get-Item -LiteralPath $Root -Force).GetAccessControl('Access'))
    if (-not $Access.Sufficient -and $Access.ExplicitRule) { Fail "LocalService already has a weaker explicit rule on ${Root}: it is not widened. Give it Modify or remove it, then run again. Nothing was changed" }
  }

  # Machine changes start here, after everything above was validated.
  $Endpoint = if ($Scheme -eq 'https') { "wss://$Authority/client" } else { "ws://$Authority/client" }
  # An older install without a receipt keeps its bootstrap and its root untouched: no new path is created for it.
  # A drive root (C:\ after confirmation) exists already and cannot be created: only the state directory is.
  $Create = @($StateDir)
  if ((-not (Test-Path -LiteralPath $Bootstrap -PathType Leaf) -or (Test-Path -LiteralPath $Owner -PathType Leaf)) -and $Root -ne [IO.Path]::GetPathRoot($Root)) { $Create += $Root }
  New-Item -ItemType Directory -Path $Create -Force | Out-Null
  # The Client (LocalService, S-1-5-19) reads and writes its bootstrap and update files here; it cannot change permissions or ownership.
  & icacls.exe $StateDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M' | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail 'could not restrict the ACL of the state directory' }
  # The rule on the root was classified above; now that the directories exist, a missing right is added as REACH's own separate rule.
  if (Test-Path -LiteralPath $Root -PathType Container) {
    $RootItem = Get-Item -LiteralPath $Root -Force
    $Acl = $RootItem.GetAccessControl('Access')
    $Access = Get-LocalServiceAccess $Acl
    if (-not $Access.Sufficient) {
      if ($Migrating) { Fail "LocalService cannot already use ${Root}: a migration never changes access. Give LocalService Modify on it, then update again" }
      if ($Access.ExplicitRule) { Fail "LocalService already has a weaker explicit rule on ${Root}: it is not widened. Give it Modify or remove it, then run again" }
      $AddedRootAcl = $true
      $OwnRootAcl = $true
      $Acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($LocalService, $Modify, $Inherit, 'None', 'Allow')))
      $RootItem.SetAccessControl($Acl)
    }
  }
  $Utf8 = New-Object Text.UTF8Encoding($false)
  if (Test-Path -LiteralPath $Bootstrap -PathType Leaf) {
    # A rerun keeps the identity and the root; only the endpoint follows the origin given now.
    $Text = [IO.File]::ReadAllText($Bootstrap)
    $Updated = [Text.RegularExpressions.Regex]::Replace($Text, '(?m)^REACH_SERVER_URL=.*$', "REACH_SERVER_URL=$Endpoint")
    # A bootstrap without a pin (installed before pinning) gets it once; with recovery a different pin is replaced and its epoch, digest and generation are reset together.
    # Otherwise an existing pin was proved equal above and nothing about it changes.
    if ($ExistingPin -eq '' -or ($Recover -and $ExistingPin -cne $ServerKey)) {
      $Updated = [Text.RegularExpressions.Regex]::Replace($Updated, '(?m)^(REACH_SERVER_TRUST_KEY|REACH_RELEASE_EPOCH|REACH_RELEASE_DIGEST|REACH_ROTATION_GENERATION)=.*\r?\n?', '')
      if ($Updated.Length -gt 0 -and -not $Updated.EndsWith("`n")) { $Updated += "`n" }
      $Updated += "REACH_SERVER_TRUST_KEY=$ServerKey`n"
    }
    if ($Updated -ne $Text) { [IO.File]::WriteAllText($Bootstrap, $Updated, $Utf8) }
  } else {
    $RootJson = $Root.Replace('\', '\\')
    [IO.File]::WriteAllText($Bootstrap, "REACH_SERVER_URL=$Endpoint`nREACH_ROOTS=[`"$RootJson`"]`nREACH_SERVER_TRUST_KEY=$ServerKey`n", $Utf8)
  }

  # Anyone may create folders under ProgramData: ownership is taken and explicit rules are reset before anything is written, and a junction is refused.
  New-Item -ItemType Directory -Path $PrivilegedDir -Force | Out-Null
  foreach ($dir in @((Split-Path -Parent $PrivilegedDir), $PrivilegedDir)) {
    if ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail "$dir is a link: refusing to use it" }
    & icacls.exe $dir /setowner '*S-1-5-32-544' | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "could not take ownership of $dir" }
    & icacls.exe $dir /reset | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "could not reset the ACL of $dir" }
  }
  & icacls.exe $PrivilegedDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail 'could not restrict the ACL of the privileged directory' }
  if (Get-ChildItem -LiteralPath $PrivilegedDir -Force) {
    & icacls.exe "$PrivilegedDir\*" /setowner '*S-1-5-32-544' /T /L | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail 'could not take ownership of the privileged files' }
    & icacls.exe "$PrivilegedDir\*" /reset /T /L | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail 'could not reset the ACL of the privileged files' }
  }
  [IO.File]::WriteAllText($Control, "REACH_SERVER_ORIGIN=$Origin`nREACH_SERVER_TRUST_KEY=$ServerKey`n", $Utf8)

  # A child process with a Bypass policy: a default Windows client refuses to run a .ps1 file, even though iex of this text is allowed.
  $Shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if ($Scheme -eq 'http') {
    & $Shell -NoProfile -ExecutionPolicy Bypass -File $LowLevel -Archive $ArchiveFile -Bootstrap $Bootstrap -Build $Build -InstallDir $InstallDir -PrivilegedDir $PrivilegedDir -AllowInsecureWs -Start
  } else {
    & $Shell -NoProfile -ExecutionPolicy Bypass -File $LowLevel -Archive $ArchiveFile -Bootstrap $Bootstrap -Build $Build -InstallDir $InstallDir -PrivilegedDir $PrivilegedDir -Start
  }
  if ($LASTEXITCODE -ne 0) { Fail 'the machine installer failed; see its message above' }
  # The owner record is written only after a successful install and holds no identity or secret: it is what the uninstaller trusts. It is
  # written to a new file inside the privileged directory secured above (SYSTEM and Administrators only, links refused), flushed, then moved
  # over the record, so no partial authority is ever visible. PowerShell has no handle-relative open: the guarantee is the directory's ACL.
  $OwnerBody = [ordered]@{ schema_version = 1; platform = 'win32'; install_dir = $InstallDir; state_dir = $StateDir; bootstrap = $Bootstrap; root = $Root; task_name = 'REACH Client'; owned = [ordered]@{ state_dir = [bool]$OwnState; root = [bool]$OwnRoot; root_acl = [bool]$OwnRootAcl } }
  $OwnerTmp = "$Owner.tmp"
  Remove-Item -LiteralPath $OwnerTmp -Force -ErrorAction SilentlyContinue
  $Bytes = $Utf8.GetBytes(($OwnerBody | ConvertTo-Json -Depth 4))
  $Stream = New-Object IO.FileStream($OwnerTmp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  try { $Stream.Write($Bytes, 0, $Bytes.Length); $Stream.Flush($true) } finally { $Stream.Dispose() }
  Move-Item -LiteralPath $OwnerTmp -Destination $Owner -Force
  $Committed = $true
  # A migrated install now has its owner record: the old receipt is retired so it can never be read again.
  if ($Migrating) { Remove-Item -LiteralPath $LegacyReceipt -Force }
  Write-Output "To remove it later (elevated): powershell -NoProfile -ExecutionPolicy Bypass -File `"$InstallDir\deploy\uninstall-windows.ps1`" -StateDir `"$StateDir`""
  Write-Output "REACH Client installed. It registers with $Origin as Pending; an administrator must Enable it in the Admin UI."
} finally {
  if ($AddedRootAcl -and -not $Committed) {
    # The original failure is what the operator sees; a failed cleanup is only reported beside it.
    try {
      $RootItem = Get-Item -LiteralPath $Root -Force
      $Acl = $RootItem.GetAccessControl('Access')
      $Acl.RemoveAccessRuleSpecific((New-Object Security.AccessControl.FileSystemAccessRule($LocalService, $Modify, $Inherit, 'None', 'Allow')))
      $RootItem.SetAccessControl($Acl)
    } catch { Write-Warning "could not remove the LocalService rule this attempt added on ${Root}: $($_.Exception.Message)" }
  }
  Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
}
