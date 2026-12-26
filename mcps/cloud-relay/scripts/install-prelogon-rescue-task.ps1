<#
.SYNOPSIS
  Install, sync pinned runtime, inspect, or uninstall the CatLink-Bridge pre-logon lockscreen rescue
  Windows Scheduled Task (NT AUTHORITY\SYSTEM, BootTrigger).

.DESCRIPTION
  Security & Reliability Hardening (v3.1.11):
  - Enforces administrator privileges for Install / SyncRuntime / Uninstall.
  - Locks C:\ProgramData\CatLink-PreLogon against ReparsePoint/junction hijack and removes inherited
    BUILTIN\Users write permissions (SYSTEM + Administrators Full Control only).
  - Isolates read-only handoff state under C:\ProgramData\CatLink-PreLogon\state\ (Users: RX only)
    so standard Session 1 Bridge can read rescue-runtime-<machine>.json without any write/spoof surface.
  - Mirrors the active runtime-<sha> bundle into administrator-owned C:\ProgramData\CatLink-PreLogon\runtime\
    so SYSTEM NEVER executes JavaScript from a standard user-writable directory.
  - Uses .NET System.Diagnostics.Process in the launcher to stream UTF-8 stdout/stderr with live 2 MiB
    log rotation, completely immune to Windows PowerShell 5.1 stderr RemoteException termination bugs.
  - Writes the launcher script as UTF-8 with BOM (required by Windows PowerShell 5.1 for non-ASCII paths).
#>
param(
  [ValidateSet("Install", "SyncRuntime", "Status", "Uninstall")]
  [string]$Action = "Status",

  [string]$TaskName = "CatLink-Bridge-PreLogon-Dev",

  [string]$WorkDir = "",

  [string]$PrivateConfigPath = "",

  [string]$SourceRuntimeDir = "",

  [string]$NodeExe = "C:\Program Files\nodejs\node.exe",

  [int]$BootDelaySec = 5,

  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

function Test-IsAdministrator {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return ($id.User.Value -eq "S-1-5-18") -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-NotReparsePoint {
  param([string]$TargetPath)
  if (Test-Path -LiteralPath $TargetPath) {
    $item = Get-Item -LiteralPath $TargetPath -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
      throw "Security check failed: '$TargetPath' is a reparse point / symlink / junction."
    }
  }
}

function Ensure-HardenedDirectory {
  param(
    [string]$DirPath,
    [bool]$GrantUsersReadOnly = $false
  )
  Assert-NotReparsePoint $DirPath
  if (-not (Test-Path -LiteralPath $DirPath)) {
    New-Item -ItemType Directory -Path $DirPath -Force | Out-Null
  }
  Assert-NotReparsePoint $DirPath

  # Take ownership as Administrators and remove inherited Users write/append ACLs.
  $icacls = Join-Path $env:SystemRoot "System32\icacls.exe"
  & $icacls $DirPath /setowner "*S-1-5-32-544" /Q 2>&1 | Out-Null
  if ($GrantUsersReadOnly) {
    & $icacls $DirPath /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" /Q 2>&1 | Out-Null
  } else {
    & $icacls $DirPath /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /Q 2>&1 | Out-Null
  }
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to harden ACL on '$DirPath' (icacls exit=$LASTEXITCODE)"
  }
}

function Resolve-SourceRuntimeDirectory {
  param(
    [string]$WorkDirPath,
    [string]$ExplicitDir
  )
  if ($ExplicitDir) {
    $resolved = [System.IO.Path]::GetFullPath($ExplicitDir)
    $entry = Join-Path $resolved "src\catlink-bridge.mjs"
    if (-not (Test-Path -LiteralPath $entry)) {
      throw "SourceRuntimeDir does not contain src\catlink-bridge.mjs: $resolved"
    }
    return $resolved
  }
  $vbsPath = Join-Path $WorkDirPath "start-catlink-bridge-hidden.vbs"
  if (Test-Path -LiteralPath $vbsPath) {
    $vbsText = Get-Content -Raw -LiteralPath $vbsPath -ErrorAction SilentlyContinue
    if ($vbsText -match 'runtime-[0-9a-f]{7,40}') {
      $candidate = Join-Path $WorkDirPath $Matches[0]
      if (Test-Path -LiteralPath (Join-Path $candidate "src\catlink-bridge.mjs")) {
        return [System.IO.Path]::GetFullPath($candidate)
      }
    }
  }
  $latestRt = Get-ChildItem -LiteralPath $WorkDirPath -Directory -Filter "runtime-*" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($latestRt -and (Test-Path -LiteralPath (Join-Path $latestRt.FullName "src\catlink-bridge.mjs"))) {
    return [System.IO.Path]::GetFullPath($latestRt.FullName)
  }
  throw "No active runtime-*/src/catlink-bridge.mjs found under $WorkDirPath"
}

function Sync-PinnedRuntime {
  param(
    [string]$SourceDir,
    [string]$DestDir
  )
  $stagingDir = "$DestDir.staging.$PID"
  $backupDir = "$DestDir.prev.$PID"
  if (Test-Path -LiteralPath $stagingDir) { Remove-Item -LiteralPath $stagingDir -Recurse -Force }
  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force }

  New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
  try {
    Copy-Item -Path (Join-Path $SourceDir "*") -Destination $stagingDir -Recurse -Force
    if (-not (Test-Path -LiteralPath (Join-Path $stagingDir "src\catlink-bridge.mjs"))) {
      throw "Pinned runtime copy verification failed: missing src\catlink-bridge.mjs"
    }
    if (Test-Path -LiteralPath $DestDir) {
      Move-Item -LiteralPath $DestDir -Destination $backupDir -Force
    }
    Move-Item -LiteralPath $stagingDir -Destination $DestDir -Force
    Ensure-HardenedDirectory -DirPath $DestDir -GrantUsersReadOnly $false
    if (Test-Path -LiteralPath $backupDir) {
      Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  } catch {
    if (-not (Test-Path -LiteralPath $DestDir) -and (Test-Path -LiteralPath $backupDir)) {
      Move-Item -LiteralPath $backupDir -Destination $DestDir -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $stagingDir) {
      Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    throw
  }
}

if (-not $WorkDir) {
  $WorkDir = Join-Path $env:USERPROFILE ".gemini\workstate\catlink"
}
if (-not $PrivateConfigPath) {
  $PrivateConfigPath = Join-Path $env:USERPROFILE ".gemini\private\catlink\bridge-config.private.json"
}

$WorkDir = [System.IO.Path]::GetFullPath($WorkDir)
$PrivateConfigPath = [System.IO.Path]::GetFullPath($PrivateConfigPath)
$BaseDir = Join-Path $env:ProgramData "CatLink-PreLogon"
$StateDir = Join-Path $BaseDir "state"
$PinnedRuntimeDir = Join-Path $BaseDir "runtime"
$SafeTaskSlug = ($TaskName -replace '[^A-Za-z0-9._-]', '_')
$LauncherScript = Join-Path $BaseDir "launch-$SafeTaskSlug.ps1"
$LogFile = Join-Path $BaseDir "prelogon-$SafeTaskSlug.log"
$PsExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

if ($Action -eq "Status") {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $info = if ($task) { Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue } else { $null }
  [ordered]@{
    task_name = $TaskName
    installed = [bool]$task
    state = if ($task) { "$($task.State)" } else { "NotInstalled" }
    principal = if ($task) { "$($task.Principal.UserId) ($($task.Principal.RunLevel))" } else { $null }
    triggers = if ($task) { @($task.Triggers | ForEach-Object { $_.CimClass.CimClassName }) } else { @() }
    last_run_time = if ($info) { "$($info.LastRunTime)" } else { $null }
    last_task_result = if ($info) { $info.LastTaskResult } else { $null }
    launcher_script = $LauncherScript
    launcher_exists = (Test-Path -LiteralPath $LauncherScript)
    pinned_runtime_dir = $PinnedRuntimeDir
    pinned_runtime_exists = (Test-Path -LiteralPath (Join-Path $PinnedRuntimeDir "src\catlink-bridge.mjs"))
    state_dir = $StateDir
    log_file = $LogFile
  } | ConvertTo-Json -Depth 4
  exit 0
}

if (-not $DryRun -and -not (Test-IsAdministrator)) {
  throw "Action '$Action' requires Administrator privileges to manage SYSTEM Scheduled Task and harden C:\ProgramData\CatLink-PreLogon. Please re-run in an elevated PowerShell window (pass -WorkDir and -PrivateConfigPath explicitly if elevating under a different admin account)."
}

if ($Action -eq "Uninstall") {
  if ($DryRun) {
    Write-Output "DRY_RUN_UNINSTALL task=$TaskName launcher=$LauncherScript"
    exit 0
  }
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
  if (Test-Path -LiteralPath $LauncherScript) {
    Remove-Item -LiteralPath $LauncherScript -Force -ErrorAction SilentlyContinue
  }
  Write-Output "UNINSTALLED_OK task=$TaskName"
  exit 0
}

# Action = Install or SyncRuntime
if (-not (Test-Path -LiteralPath $NodeExe)) {
  throw "Node.js executable not found: $NodeExe"
}
if (-not (Test-Path -LiteralPath $WorkDir)) {
  throw "WorkDir not found: $WorkDir (tip: pass -WorkDir explicitly when running from an elevated admin account)"
}
if (-not (Test-Path -LiteralPath $PrivateConfigPath)) {
  throw "PrivateConfigPath not found: $PrivateConfigPath (tip: pass -PrivateConfigPath explicitly when running from an elevated admin account)"
}
$resolvedSourceRuntime = Resolve-SourceRuntimeDirectory -WorkDirPath $WorkDir -ExplicitDir $SourceRuntimeDir

if ($Action -eq "SyncRuntime") {
  if ($DryRun) {
    Write-Output "DRY_RUN_SYNC_RUNTIME source=$resolvedSourceRuntime dest=$PinnedRuntimeDir"
    exit 0
  }
  Ensure-HardenedDirectory -DirPath $BaseDir -GrantUsersReadOnly $false
  Ensure-HardenedDirectory -DirPath $StateDir -GrantUsersReadOnly $true
  Sync-PinnedRuntime -SourceDir $resolvedSourceRuntime -DestDir $PinnedRuntimeDir
  Write-Output "SYNC_RUNTIME_OK source=$resolvedSourceRuntime dest=$PinnedRuntimeDir"
  exit 0
}

# Action = Install
$launcherTemplate = @'
$ErrorActionPreference = "Continue"
$pinnedRuntimeDir = __PINNED_RUNTIME_DIR__
$privCfg = __PRIV_CFG__
$nodeExe = __NODE_EXE__
$logFile = __LOG_FILE__
$maxLogBytes = 2MB

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$logDir = Split-Path -Parent $logFile
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

function Write-RotatedLogLine {
  param([string]$Line)
  try {
    if (Test-Path -LiteralPath $logFile) {
      $fi = Get-Item -LiteralPath $logFile -ErrorAction SilentlyContinue
      if ($fi -and $fi.Length -gt $maxLogBytes) {
        Move-Item -LiteralPath $logFile -Destination "$logFile.prev" -Force -ErrorAction SilentlyContinue
      }
    }
    [System.IO.File]::AppendAllText($logFile, $Line + "`n", $utf8NoBom)
  } catch {}
}

$entryScript = Join-Path $pinnedRuntimeDir "src\catlink-bridge.mjs"
if (-not (Test-Path -LiteralPath $entryScript)) {
  Write-RotatedLogLine ("$(Get-Date -Format o) [prelogon-launcher] ERROR: pinned runtime entry missing: $entryScript")
  exit 2
}

function Quote-WinArg {
  param([string]$Arg)
  if ($Arg -notmatch '[\s"]') { return $Arg }
  return '"' + ($Arg -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

$argArray = @(
  "--max-old-space-size=64",
  "--max-semi-space-size=4",
  $entryScript,
  "--config",
  $privCfg,
  "--prelogon-rescue"
)
$argLine = ($argArray | ForEach-Object { Quote-WinArg $_ }) -join " "

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $nodeExe
$psi.Arguments = $argLine
$psi.WorkingDirectory = $pinnedRuntimeDir
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = $utf8NoBom
$psi.StandardErrorEncoding = $utf8NoBom

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
if (-not $proc.Start()) {
  Write-RotatedLogLine ("$(Get-Date -Format o) [prelogon-launcher] ERROR: failed to start node.exe")
  exit 3
}

$logLock = New-Object object
$onLine = {
  param($sender, $e)
  if ($null -eq $e.Data) { return }
  [System.Threading.Monitor]::Enter($Event.MessageData.Lock)
  try {
    $lf = $Event.MessageData.LogFile
    $maxB = $Event.MessageData.MaxBytes
    $enc = $Event.MessageData.Encoding
    if ([System.IO.File]::Exists($lf)) {
      $fi = New-Object System.IO.FileInfo($lf)
      if ($fi.Length -gt $maxB) {
        $prev = "$lf.prev"
        if ([System.IO.File]::Exists($prev)) { [System.IO.File]::Delete($prev) }
        [System.IO.File]::Move($lf, $prev)
      }
    }
    [System.IO.File]::AppendAllText($lf, $e.Data + "`n", $enc)
  } catch {
  } finally {
    [System.Threading.Monitor]::Exit($Event.MessageData.Lock)
  }
}

$ctx = @{ Lock = $logLock; LogFile = $logFile; MaxBytes = $maxLogBytes; Encoding = $utf8NoBom }
$outSub = Register-ObjectEvent -InputObject $proc -EventName OutputDataReceived -Action $onLine -MessageData $ctx
$errSub = Register-ObjectEvent -InputObject $proc -EventName ErrorDataReceived -Action $onLine -MessageData $ctx
try {
  $proc.BeginOutputReadLine()
  $proc.BeginErrorReadLine()
  $proc.WaitForExit()
  $exitCode = $proc.ExitCode
} finally {
  Unregister-Event -SourceIdentifier $outSub.Name -ErrorAction SilentlyContinue
  Unregister-Event -SourceIdentifier $errSub.Name -ErrorAction SilentlyContinue
  Remove-Job -Id $outSub.Id -Force -ErrorAction SilentlyContinue
  Remove-Job -Id $errSub.Id -Force -ErrorAction SilentlyContinue
  $proc.Dispose()
}
exit $exitCode
'@

$launcherContent = $launcherTemplate.
  Replace("__PINNED_RUNTIME_DIR__", "'" + $PinnedRuntimeDir.Replace("'", "''") + "'").
  Replace("__PRIV_CFG__", "'" + $PrivateConfigPath.Replace("'", "''") + "'").
  Replace("__NODE_EXE__", "'" + $NodeExe.Replace("'", "''") + "'").
  Replace("__LOG_FILE__", "'" + $LogFile.Replace("'", "''") + "'")

if ($DryRun) {
  Write-Output "DRY_RUN_INSTALL task=$TaskName sourceRuntime=$resolvedSourceRuntime pinnedRuntime=$PinnedRuntimeDir config=$PrivateConfigPath stateDir=$StateDir launcher=$LauncherScript delay=${BootDelaySec}s"
  exit 0
}

# Harden BaseDir (SYSTEM+Administrators only) & StateDir (SYSTEM+Administrators F, Users RX only)
Ensure-HardenedDirectory -DirPath $BaseDir -GrantUsersReadOnly $false
# Allow Users traverse-only on BaseDir so Session 1 non-elevated Bridge can reach StateDir without listing/writing BaseDir
$icaclsExe = Join-Path $env:SystemRoot "System32\icacls.exe"
& $icaclsExe $BaseDir /grant "*S-1-5-32-545:(X)" /Q 2>&1 | Out-Null
Ensure-HardenedDirectory -DirPath $StateDir -GrantUsersReadOnly $true

# Mirror active runtime into administrator-owned pinned directory
Sync-PinnedRuntime -SourceDir $resolvedSourceRuntime -DestDir $PinnedRuntimeDir

# Write launcher script as UTF-8 WITH BOM so Windows PowerShell 5.1 handles non-ASCII paths cleanly
$tmpLauncher = "$LauncherScript.tmp.$PID"
[System.IO.File]::WriteAllText($tmpLauncher, $launcherContent, [System.Text.UTF8Encoding]::new($true))
Move-Item -LiteralPath $tmpLauncher -Destination $LauncherScript -Force

$trigger = New-ScheduledTaskTrigger -AtStartup
if ($BootDelaySec -gt 0) {
  $trigger.Delay = "PT${BootDelaySec}S"
}
$actionObj = New-ScheduledTaskAction -Execute $PsExe -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$LauncherScript`""
$principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -StartWhenAvailable
# Override Windows Task Scheduler default Priority 7 (BELOW_NORMAL + Low I/O + PagePriority 2)
# to Priority 4 (NORMAL + Normal I/O + PagePriority 5) so memory/disk spikes never starve the Bridge.
$settings.Priority = 4

Register-ScheduledTask -TaskName $TaskName -Action $actionObj -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "INSTALLED_OK task=$TaskName pinnedRuntime=$PinnedRuntimeDir launcher=$LauncherScript stateDir=$StateDir principal=SYSTEM delay=${BootDelaySec}s"
