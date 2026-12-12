# The privileged half of an operator-triggered REACH Client update on Windows. Run by the one-shot Scheduled Task 'REACH Client Update'
# (SYSTEM) after the Client staged a verified archive and asked for it. It holds no install logic of its own: it runs the public installer
# (install.ps1: the swap, the Scheduled Tasks, the ACLs) carried by the NEW release on that archive, never the installed old one. The staged
# file is writable by the Client, so it is copied to a private directory and its SHA-256 must be listed in the Server's manifest before anything from it runs.
# It is also the ONLY author of the terminal result (update\apply-result.json): the Client's apply-request.json is copied verbatim and closed with the
# outcome, byte for byte what apply-update-linux.sh writes. The request is correlation only, never an authority over the installer.
param(
  [Parameter(Mandatory = $true)][string]$Bootstrap,
  [Parameter(Mandatory = $true)][string]$InstallDir
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$StateDir = Split-Path -Parent $Bootstrap
$Staged = Join-Path $StateDir 'update\client.zip'
$RequestFile = Join-Path $StateDir 'update\apply-request.json'
$ResultFile = Join-Path $StateDir 'update\apply-result.json'
# Without a valid request there is nothing to correlate a result to, and a result is never invented: stop here.
if (-not (Test-Path -LiteralPath $RequestFile -PathType Leaf)) { throw 'no apply request' }
$Request = (Get-Content -LiteralPath $RequestFile -Raw).Trim()
if ($Request -cnotmatch '^\{"schema_version":1,"update_id":"[^"\\]+","from_build":"[^"\\]+","target_build":"[^"\\]+","artifact_sha256":"[0-9a-f]{64}"\}$' -or $Request -match '\p{Cc}') { throw 'the apply request is not the canonical shape' }

# Commits the terminal result atomically (temp file, flush to disk, replace) and only then drops the request; a write that fails throws and leaves no half result.
function Write-Result([string]$State, [string]$Tail) {
  $Temp = "$ResultFile.tmp"
  $Bytes = (New-Object Text.UTF8Encoding $false).GetBytes($Request.Substring(0, $Request.Length - 1) + ",`"state`":`"$State`"$Tail}`n")
  $Stream = [IO.File]::Open($Temp, [IO.FileMode]::Create, [IO.FileAccess]::Write)
  try { $Stream.Write($Bytes, 0, $Bytes.Length); $Stream.Flush($true) } finally { $Stream.Dispose() }
  # PowerShell turns $null into an empty string for a .NET string parameter, which File.Replace refuses: only NullString means "no backup file".
  if (Test-Path -LiteralPath $ResultFile) { [IO.File]::Replace($Temp, $ResultFile, [NullString]::Value) } else { [IO.File]::Move($Temp, $ResultFile) }
  Remove-Item -LiteralPath $RequestFile -Force
}

# The Client is (re)started only after its result is committed, so the new process always finds its receipt: a restart also makes a Client that was never stopped report it.
function Restart-Client {
  Stop-ScheduledTask -TaskName 'REACH Client' -ErrorAction SilentlyContinue
  Start-ScheduledTask -TaskName 'REACH Client' -ErrorAction Stop
}

$Work = Join-Path ([IO.Path]::GetTempPath()) ("reach-update-" + [Guid]::NewGuid().ToString('N'))
$Failure = $null
try {
  if (-not (Test-Path -LiteralPath $Staged -PathType Leaf)) { throw 'no staged archive' }
  # The only authority for where to update from: the control file beside this script, writable by SYSTEM and Administrators only. Never the bootstrap.
  $Control = Join-Path $PSScriptRoot 'update-control.env'
  if (-not (Test-Path -LiteralPath $Control -PathType Leaf)) { throw 'the privileged update control is missing: rerun the installer' }
  $Lines = [IO.File]::ReadAllLines($Control)
  $Origin = @($Lines | Where-Object { $_ -cmatch '^REACH_SERVER_ORIGIN=https?://.+$' })
  $TrustKey = @($Lines | Where-Object { $_ -cmatch '^REACH_SERVER_TRUST_KEY=[A-Za-z0-9_-]{43}$' })
  if ($Origin.Count -ne 1 -or $TrustKey.Count -ne 1) { throw 'the privileged update control is malformed' }
  New-Item -ItemType Directory -Path $Work | Out-Null
  $ServerOrigin = $Origin[0].Substring('REACH_SERVER_ORIGIN='.Length)
  $Archive = Join-Path $Work 'client.zip'
  Copy-Item -LiteralPath $Staged -Destination $Archive
  $ManifestRequest = [Net.HttpWebRequest]::Create("$ServerOrigin/release/manifest")
  $ManifestRequest.AllowAutoRedirect = $false
  $ManifestRequest.Timeout = 60000
  $Response = $ManifestRequest.GetResponse()
  try { $Manifest = (New-Object IO.StreamReader($Response.GetResponseStream())).ReadToEnd() | ConvertFrom-Json } finally { $Response.Close() }
  $Digest = (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant()
  if (@($Manifest.artifacts | Where-Object { $_.sha256 -ceq $Digest }).Count -eq 0) { throw "the staged archive is not an artifact of the Server's release" }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $Installer = Join-Path $Work 'install.ps1'
  $Zip = [IO.Compression.ZipFile]::OpenRead($Archive)
  try {
    $Entry = $Zip.GetEntry('reach-client/deploy/install.ps1')
    if ($null -eq $Entry) { throw 'the archive has no reach-client/deploy/install.ps1' }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($Entry, $Installer)
  } finally { $Zip.Dispose() }
  $env:REACH_SERVER_ORIGIN = $ServerOrigin
  $env:REACH_SERVER_TRUST_KEY = $TrustKey[0].Substring('REACH_SERVER_TRUST_KEY='.Length)
  $env:REACH_STATE_DIR = $StateDir
  $env:REACH_INSTALL_DIR = $InstallDir
  $env:REACH_STAGED = $Archive
  $env:REACH_NO_START = '1'
  $Shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  & $Shell -NoProfile -ExecutionPolicy Bypass -File $Installer
  if ($LASTEXITCODE -ne 0) { throw 'the installer failed; the current install was left in place' }
} catch {
  $Failure = $_
} finally {
  Remove-Item -LiteralPath $Staged -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
}
if ($null -ne $Failure) {
  Write-Result 'failed' ',"reason":"apply"'
  try { Restart-Client } catch { }
  throw $Failure
}
Write-Result 'applied' ''
# `applied` means the verified swap is committed and the start was requested; if the start itself is refused the attempt is `failed`, still before any new Client could connect.
try { Restart-Client } catch { Write-Result 'failed' ',"reason":"apply"'; throw }
