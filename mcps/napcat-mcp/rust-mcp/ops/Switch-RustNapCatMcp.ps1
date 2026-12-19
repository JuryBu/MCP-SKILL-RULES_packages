[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$RustExeSource,
  [string]$NapCatRoot = "$env:USERPROFILE\.codex\services\napcat-bridge\current",
  [string]$ReleasesRoot = "$env:USERPROFILE\.codex\services\napcat-bridge\releases",
  [string]$BrokerPrivateEnv = "$env:USERPROFILE\.codex\mcp-http-broker\broker-private.env.json",
  [string]$BrokerUrl = "http://127.0.0.1:14588",
  [string]$BackupRoot = "$env:USERPROFILE\.gemini\backups\napcat-mcp-rust",
  [string]$VersionTag = "0.3.18-rust"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-BrokerControlToken {
  param([string]$PrivateEnvPath)
  if (-not [string]::IsNullOrWhiteSpace($PrivateEnvPath) -and (Test-Path -LiteralPath $PrivateEnvPath -PathType Leaf)) {
    $priv = Get-Content -LiteralPath $PrivateEnvPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($key in @("CODEX_MCP_BROKER_CONTROL_TOKEN", "NAPCAT_MCP_TOKEN")) {
      $p = $priv.PSObject.Properties[$key]
      if ($p -and -not [string]::IsNullOrWhiteSpace([string]$p.Value)) {
        return ([string]$p.Value).Trim()
      }
    }
    $envProp = $priv.PSObject.Properties["env"]
    if ($envProp -and $envProp.Value) {
      foreach ($key in @("CODEX_MCP_BROKER_CONTROL_TOKEN", "NAPCAT_MCP_TOKEN")) {
        $p = $envProp.Value.PSObject.Properties[$key]
        if ($p -and -not [string]::IsNullOrWhiteSpace([string]$p.Value)) {
          return ([string]$p.Value).Trim()
        }
      }
    }
  }
  foreach ($envName in @("CODEX_MCP_BROKER_CONTROL_TOKEN", "NAPCAT_MCP_TOKEN")) {
    $v = [Environment]::GetEnvironmentVariable($envName)
    if (-not [string]::IsNullOrWhiteSpace($v)) { return $v.Trim() }
  }
  return $null
}

function Get-PrivateEnvString {
  param($Obj, [string]$Key)
  if (-not $Obj) { return $null }
  $p = $Obj.PSObject.Properties[$Key]
  if ($p -and -not [string]::IsNullOrWhiteSpace([string]$p.Value)) { return ([string]$p.Value).Trim() }
  $envProp = $Obj.PSObject.Properties["env"]
  if ($envProp -and $envProp.Value) {
    $p2 = $envProp.Value.PSObject.Properties[$Key]
    if ($p2 -and -not [string]::IsNullOrWhiteSpace([string]$p2.Value)) { return ([string]$p2.Value).Trim() }
  }
  return $null
}

function Write-AtomicUtf8NoBom {
  param([string]$Path, [string]$Content)
  $tmp = "$Path.tmp-$PID-$([Guid]::NewGuid().ToString('N').Substring(0,8))"
  try {
    [System.IO.File]::WriteAllText($tmp, $Content, [System.Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $tmp -Destination $Path -Force
  } finally {
    if (Test-Path -LiteralPath $tmp -PathType Leaf) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
  }
}

if (-not (Test-Path -LiteralPath $RustExeSource -PathType Leaf)) {
  throw "Rust executable not found: $RustExeSource"
}
if (-not (Test-Path -LiteralPath $NapCatRoot -PathType Container)) {
  throw "NapCatRoot not found: $NapCatRoot"
}

$normNapCatRoot = [System.IO.Path]::GetFullPath($NapCatRoot).TrimEnd('\')

# Pre-flight: ensure broker-private.env.json NAPCAT_MCP_ROOT matches & no NAPCAT_MCP_COMMAND override shadows manifest
$privObj = $null
if (Test-Path -LiteralPath $BrokerPrivateEnv -PathType Leaf) {
  $privObj = Get-Content -LiteralPath $BrokerPrivateEnv -Raw -Encoding UTF8 | ConvertFrom-Json
  $cfgCmd = Get-PrivateEnvString $privObj "NAPCAT_MCP_COMMAND"
  if (-not [string]::IsNullOrWhiteSpace($cfgCmd)) {
    throw "Refusing switch: broker-private.env.json defines NAPCAT_MCP_COMMAND='$cfgCmd' which overrides napcat-entry.json"
  }
  $cfgRoot = Get-PrivateEnvString $privObj "NAPCAT_MCP_ROOT"
  if (-not [string]::IsNullOrWhiteSpace($cfgRoot)) {
    $normCfgRoot = [System.IO.Path]::GetFullPath($cfgRoot).TrimEnd('\')
    if ($normCfgRoot.ToLowerInvariant() -ne $normNapCatRoot.ToLowerInvariant()) {
      throw "Refusing switch: NapCatRoot '$normNapCatRoot' differs from broker-private.env.json NAPCAT_MCP_ROOT '$normCfgRoot'"
    }
  }
}
if (-not [string]::IsNullOrWhiteSpace($env:NAPCAT_MCP_COMMAND)) {
  Write-Warning "Current shell has NAPCAT_MCP_COMMAND set; ensure running broker process does not have it set."
}

$token = Resolve-BrokerControlToken -PrivateEnvPath $BrokerPrivateEnv
if ([string]::IsNullOrWhiteSpace($token)) {
  throw "CODEX_MCP_BROKER_CONTROL_TOKEN / NAPCAT_MCP_TOKEN missing from $BrokerPrivateEnv"
}

$exeHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $RustExeSource).Hash.ToLowerInvariant()
$shortHash = $exeHash.Substring(0, 8)
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$releaseDir = Join-Path $ReleasesRoot "$VersionTag-$shortHash"
$releaseBinDir = Join-Path $releaseDir "bin"
$targetExe = Join-Path $releaseBinDir "napcat-mcp.exe"
$entryJsonPath = Join-Path $normNapCatRoot "napcat-entry.json"
$backupDir = Join-Path $BackupRoot "$stamp-pre-rust-napcat-mcp"

New-Item -ItemType Directory -Force -Path $releaseBinDir | Out-Null
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

# 1. Backup existing napcat-entry.json if present (and embed Base64 in standalone restore script)
$hadEntry = Test-Path -LiteralPath $entryJsonPath -PathType Leaf
$preEntryB64 = ""
if ($hadEntry) {
  Copy-Item -LiteralPath $entryJsonPath -Destination (Join-Path $backupDir "napcat-entry.json.pre") -Force
  $preEntryB64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($entryJsonPath))
}

# 2. Install immutable binary
Copy-Item -LiteralPath $RustExeSource -Destination $targetExe -Force
$installedHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $targetExe).Hash.ToLowerInvariant()
if ($installedHash -ne $exeHash) {
  throw "Installed exe hash mismatch: expected $exeHash got $installedHash"
}

# 3. Generate truly standalone rollback script BEFORE switching (Base64 config avoids any string interpolation hazard)
$restoreMeta = [ordered]@{
  brokerUrl = $BrokerUrl
  brokerPrivateEnv = $BrokerPrivateEnv
  entryPath = $entryJsonPath
  hadPreviousEntry = $hadEntry
  previousEntryB64 = $preEntryB64
}
$restoreMetaB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($restoreMeta | ConvertTo-Json -Depth 4 -Compress)))
$restoreScript = Join-Path $backupDir "restore-node-napcat-mcp.ps1"
$restoreContent = @'
param(
  [string]$BrokerUrl = "",
  [string]$BrokerPrivateEnv = ""
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$meta = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("__RESTORE_META_B64__")) | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($BrokerUrl)) { $BrokerUrl = [string]$meta.brokerUrl }
if ([string]::IsNullOrWhiteSpace($BrokerPrivateEnv)) { $BrokerPrivateEnv = [string]$meta.brokerPrivateEnv }
$entryPath = [string]$meta.entryPath

function Resolve-Token {
  param([string]$EnvFile)
  if (-not [string]::IsNullOrWhiteSpace($EnvFile) -and (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    $priv = Get-Content -LiteralPath $EnvFile -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($k in @("CODEX_MCP_BROKER_CONTROL_TOKEN", "NAPCAT_MCP_TOKEN")) {
      $p = $priv.PSObject.Properties[$k]
      if ($p -and -not [string]::IsNullOrWhiteSpace([string]$p.Value)) { return ([string]$p.Value).Trim() }
    }
    $ep = $priv.PSObject.Properties["env"]
    if ($ep -and $ep.Value) {
      foreach ($k in @("CODEX_MCP_BROKER_CONTROL_TOKEN", "NAPCAT_MCP_TOKEN")) {
        $p = $ep.Value.PSObject.Properties[$k]
        if ($p -and -not [string]::IsNullOrWhiteSpace([string]$p.Value)) { return ([string]$p.Value).Trim() }
      }
    }
  }
  foreach ($k in @("CODEX_MCP_BROKER_CONTROL_TOKEN", "NAPCAT_MCP_TOKEN")) {
    $v = [Environment]::GetEnvironmentVariable($k)
    if (-not [string]::IsNullOrWhiteSpace($v)) { return $v.Trim() }
  }
  throw "Broker control token not found"
}

$tmp = "$entryPath.restore-$PID-$([Guid]::NewGuid().ToString('N').Substring(0,8))"
try {
  if ($meta.hadPreviousEntry -and -not [string]::IsNullOrWhiteSpace([string]$meta.previousEntryB64)) {
    [System.IO.File]::WriteAllBytes($tmp, [Convert]::FromBase64String([string]$meta.previousEntryB64))
  } else {
    $disabled = ([ordered]@{
      schemaVersion = 1
      endpoint = "napcat"
      enabled = $false
      reason = "rolled_back_to_node_index_mjs"
    } | ConvertTo-Json -Depth 4) + "`n"
    [System.IO.File]::WriteAllText($tmp, $disabled, [System.Text.UTF8Encoding]::new($false))
  }
  Move-Item -LiteralPath $tmp -Destination $entryPath -Force
} finally {
  if (Test-Path -LiteralPath $tmp -PathType Leaf) {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
}

$tok = Resolve-Token -EnvFile $BrokerPrivateEnv
$hdr = @{ Authorization = "Bearer $tok" }
$reload = $null
for ($attempt = 1; $attempt -le 5; $attempt++) {
  try {
    $reload = Invoke-RestMethod -Uri "$BrokerUrl/__control/reload-backend" -Method Post -Headers $hdr -ContentType "application/json" -Body '{"endpoint":"napcat","timeoutMs":20000}' -TimeoutSec 35
    break
  } catch {
    $statusCode = $null
    if ($_.Exception.Response) { try { $statusCode = [int]$_.Exception.Response.StatusCode } catch {} }
    if ($statusCode -eq 409 -and $attempt -lt 5) {
      Start-Sleep -Seconds 2
      continue
    }
    throw
  }
}

$health = Invoke-RestMethod -Uri "$BrokerUrl/health?endpoint=napcat&deep=1" -Method Get -TimeoutSec 30
if (-not $health.ok) {
  throw "Rollback deep health check failed: $($health | ConvertTo-Json -Compress)"
}
$rbPid = [int]$health.backend.pid
$rbProc = Get-CimInstance Win32_Process -Filter "ProcessId=$rbPid" -ErrorAction Stop
if (-not $meta.hadPreviousEntry -and ($rbProc.Name -notmatch '^node(\.exe)?$')) {
  throw "Rollback verification failed: expected node.exe, got $($rbProc.Name) ($($rbProc.ExecutablePath))"
}
[PSCustomObject]@{ ok = $true; restored = "node"; pid = $rbPid; executable = $rbProc.ExecutablePath; reload = $reload; health = $health } | ConvertTo-Json -Depth 6
'@.Replace("__RESTORE_META_B64__", $restoreMetaB64)
Write-AtomicUtf8NoBom -Path $restoreScript -Content $restoreContent

# 4. Write napcat-entry.json atomically (with explicit NAPCAT_MCP_ROOT env)
$entryObj = [ordered]@{
  schemaVersion = 1
  endpoint = "napcat"
  enabled = $true
  command = $targetExe
  args = @()
  cwd = $normNapCatRoot
  env = [ordered]@{
    NAPCAT_MCP_ROOT = $normNapCatRoot
  }
  sha256 = $installedHash
  version = "$VersionTag-$shortHash"
}
Write-AtomicUtf8NoBom -Path $entryJsonPath -Content (($entryObj | ConvertTo-Json -Depth 4) + "`n")

# 5. Trigger broker single-endpoint reload + strict process identity verification (auto-rollback on failure)
$headers = @{ Authorization = "Bearer $token" }
try {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $minimumWaitMs = 100L
  while ($true) {
    $remaining = 20000 - $clock.ElapsedMilliseconds
    if ($remaining -le 0) { throw "NapCat reload stayed busy (HTTP 409)" }
    $body = @{ endpoint = "napcat"; timeoutMs = $remaining } | ConvertTo-Json -Compress
    try {
      $reload = Invoke-RestMethod -Uri "$BrokerUrl/__control/reload-backend" -Method Post -Headers $headers -ContentType "application/json" -Body $body -TimeoutSec ([Math]::Ceiling($remaining / 1000) + 15)
      break
    } catch {
      if (-not $_.Exception.PSObject.Properties["Response"] -or -not $_.Exception.Response -or [int]$_.Exception.Response.StatusCode -ne 409) { throw }
      $detail = if ($_.ErrorDetails) { $_.ErrorDetails.Message } else { $null }
      if ([string]::IsNullOrWhiteSpace($detail) -and $_.Exception.Response -is [Net.HttpWebResponse]) {
        $reader = [IO.StreamReader]::new($_.Exception.Response.GetResponseStream())
        try { $detail = $reader.ReadToEnd() } finally { $reader.Dispose() }
      }
      $busy = $null
      try { $busy = $detail | ConvertFrom-Json -ErrorAction Stop } catch {}
      if (-not $busy -or $busy.endpoint -cne "napcat" -or $busy.code -notin @("HTTP_IN_FLIGHT_BUSY", "BACKEND_BUSY_BEFORE_CLOSE") -or
          $busy.configCommitted -isnot [bool] -or $busy.configCommitted -or $busy.stdinClosed -isnot [bool] -or $busy.stdinClosed) {
        throw "NapCat reload refused (HTTP 409)"
      }
      $hint = $busy.PSObject.Properties["retryAfterMs"]
      $hintMs = if ($hint -and ($hint.Value -is [int] -or $hint.Value -is [long])) { [long]$hint.Value } else { 500L }
      $delayMs = [Math]::Max($minimumWaitMs, $hintMs)
      if ($delayMs -ge 20000 - $clock.ElapsedMilliseconds) { throw "NapCat reload stayed busy (HTTP 409)" }
      Start-Sleep -Milliseconds $delayMs
      $minimumWaitMs = [Math]::Min(2000L, 2L * $delayMs)
    }
  }
  $health = Invoke-RestMethod -Uri "$BrokerUrl/health?endpoint=napcat&deep=1" -Method Get -TimeoutSec 30
  if (-not $health.ok) {
    throw "Deep health check failed after switch: $($health | ConvertTo-Json -Compress)"
  }
  $newPid = [int]$health.backend.pid
  $actualExe = (Get-CimInstance Win32_Process -Filter "ProcessId=$newPid" -ErrorAction Stop).ExecutablePath
  if ([string]::IsNullOrWhiteSpace($actualExe) -or ([System.IO.Path]::GetFullPath($actualExe).ToLowerInvariant() -ne [System.IO.Path]::GetFullPath($targetExe).ToLowerInvariant())) {
    throw "Backend PID $newPid executable mismatch: expected '$targetExe', got '$actualExe'"
  }
  $manifest = [ordered]@{
    switchedAt = (Get-Date).ToString("o")
    targetExe = $targetExe
    sha256 = $installedHash
    entryJsonPath = $entryJsonPath
    restoreScript = $restoreScript
    hadPreviousEntry = $hadEntry
    verifiedPid = $newPid
  }
  Write-AtomicUtf8NoBom -Path (Join-Path $backupDir "manifest.json") -Content (($manifest | ConvertTo-Json -Depth 4) + "`n")
  [PSCustomObject]@{
    ok = $true
    targetExe = $targetExe
    sha256 = $installedHash
    restoreScript = $restoreScript
    reload = $reload
    health = $health
  } | ConvertTo-Json -Depth 6
} catch {
  Write-Warning "Switch failed ($($_.Exception.Message)); executing automatic rollback..."
  & $restoreScript
  throw
}
