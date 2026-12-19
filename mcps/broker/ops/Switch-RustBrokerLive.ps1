[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RustExeSource,
    [string]$BrokerDir = "",
    [string]$LifecycleDir = "",
    [string]$ServiceManifestPath = "",
    [string]$RepoInstallDir = "",
    [string]$BackupRoot = "",
    [string]$ScheduledTaskName = "",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

# Auto-detect portable package layout (Start-CodexMcpBroker.ps1 next to this script) vs repo layout
if ([string]::IsNullOrWhiteSpace($RepoInstallDir)) {
    if (Test-Path -LiteralPath (Join-Path $scriptDir "Start-CodexMcpBroker.ps1") -PathType Leaf) {
        $RepoInstallDir = $scriptDir
    } else {
        $RepoInstallDir = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))) "install"
    }
}

# Resolve BrokerDir and LifecycleDir (supports both flat installation and non-flat managed-release layout!)
if (-not [string]::IsNullOrWhiteSpace($ServiceManifestPath) -and (Test-Path -LiteralPath $ServiceManifestPath -PathType Leaf)) {
    $sm = Get-Content -LiteralPath $ServiceManifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
    if ([string]::IsNullOrWhiteSpace($BrokerDir) -and $sm.broker.brokerScript) {
        $BrokerDir = Split-Path -Parent ([System.IO.Path]::GetFullPath([string]$sm.broker.brokerScript))
    }
    if ([string]::IsNullOrWhiteSpace($LifecycleDir) -and $sm.broker.startScript) {
        $LifecycleDir = Split-Path -Parent ([System.IO.Path]::GetFullPath([string]$sm.broker.startScript))
    }
}
if ([string]::IsNullOrWhiteSpace($BrokerDir)) {
    $BrokerDir = Join-Path $env:USERPROFILE ".codex\mcp-http-broker"
}
$BrokerDir = [System.IO.Path]::GetFullPath($BrokerDir)
if ([string]::IsNullOrWhiteSpace($LifecycleDir)) {
    if (Test-Path -LiteralPath (Join-Path $BrokerDir "Start-CodexMcpBroker.ps1") -PathType Leaf) {
        $LifecycleDir = $BrokerDir
    } else {
        # Check non-flat sibling <releaseRoot>\install\Start-CodexMcpBroker.ps1
        $maybeReleaseRoot = Split-Path -Parent (Split-Path -Parent $BrokerDir)
        $maybeInstall = Join-Path $maybeReleaseRoot "install"
        if (Test-Path -LiteralPath (Join-Path $maybeInstall "Start-CodexMcpBroker.ps1") -PathType Leaf) {
            $LifecycleDir = $maybeInstall
        } else {
            $LifecycleDir = $BrokerDir
        }
    }
}
$LifecycleDir = [System.IO.Path]::GetFullPath($LifecycleDir)
$isFlatLayout = $BrokerDir.Equals($LifecycleDir, [System.StringComparison]::OrdinalIgnoreCase)

if ([string]::IsNullOrWhiteSpace($BackupRoot)) {
    $BackupRoot = Join-Path $env:USERPROFILE (".gemini\backups\mcp-broker\" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-pre-rust-broker")
}
$BackupRoot = [System.IO.Path]::GetFullPath($BackupRoot)

function Get-Sha256Hex {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Resolve-BrokerPort {
    param([string]$Dir)
    $envPort = [Environment]::GetEnvironmentVariable("CODEX_MCP_BROKER_PORT", "Process")
    if (-not [string]::IsNullOrWhiteSpace($envPort)) { return [int]$envPort }
    $privPath = Join-Path $Dir "broker-private.env.json"
    if (Test-Path -LiteralPath $privPath -PathType Leaf) {
        try {
            $priv = Get-Content -LiteralPath $privPath -Encoding UTF8 -Raw | ConvertFrom-Json
            if ($priv.CODEX_MCP_BROKER_PORT) { return [int]$priv.CODEX_MCP_BROKER_PORT }
        } catch {}
    }
    return 14588
}

function Wait-TcpPortFree {
    param([int]$Port, [int]$TimeoutSeconds = 8)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $freeStreak = 0
    do {
        $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        $busy = [bool]@($listeners | Where-Object { $_.Port -eq $Port }).Count
        if (-not $busy) {
            $freeStreak++
            if ($freeStreak -ge 3) { return }
        } else {
            $freeStreak = 0
        }
        Start-Sleep -Milliseconds 60
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Port 127.0.0.1:$Port did not become continuously free within $TimeoutSeconds seconds."
}

function Get-TargetBrokerAncestor {
    param([string]$Dir)
    $targetExe = [System.IO.Path]::GetFullPath((Join-Path $Dir "codex-mcp-broker.exe"))
    $targetMjs = [System.IO.Path]::GetFullPath((Join-Path $Dir "broker.mjs"))
    $procMap = @{}
    foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
        $procMap[[int]$p.ProcessId] = $p
    }
    $curPid = [int]$PID
    $visited = @{}
    for ($depth = 0; $depth -lt 32; $depth++) {
        if (-not $procMap.ContainsKey($curPid) -or $visited.ContainsKey($curPid)) { break }
        $visited[$curPid] = $true
        $proc = $procMap[$curPid]
        if ($depth -gt 0) {
            $exe = [string]$proc.ExecutablePath
            $cmd = [string]$proc.CommandLine
            if (-not [string]::IsNullOrWhiteSpace($exe)) {
                try {
                    if (([System.IO.Path]::GetFullPath($exe)).Equals($targetExe, [System.StringComparison]::OrdinalIgnoreCase)) {
                        return [pscustomobject]@{ pid = $curPid; name = [string]$proc.Name; matched = $targetExe }
                    }
                } catch {}
            }
            if (([string]$proc.Name).Equals("node.exe", [System.StringComparison]::OrdinalIgnoreCase) -and
                -not [string]::IsNullOrWhiteSpace($cmd) -and
                $cmd.IndexOf($targetMjs, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                return [pscustomobject]@{ pid = $curPid; name = [string]$proc.Name; matched = $targetMjs }
            }
        }
        $parentPid = [int]$proc.ParentProcessId
        if ($parentPid -le 0 -or $parentPid -eq $curPid) { break }
        $curPid = $parentPid
    }
    return $null
}

$RustExeSource = [System.IO.Path]::GetFullPath($RustExeSource)
$StartSrc = Join-Path $RepoInstallDir "Start-CodexMcpBroker.ps1"
$StopSrc = Join-Path $RepoInstallDir "Stop-CodexMcpBroker.ps1"
$StatusSrc = Join-Path $RepoInstallDir "Status-CodexMcpBroker.ps1"
$brokerPort = Resolve-BrokerPort -Dir $BrokerDir
$ancestorHit = Get-TargetBrokerAncestor -Dir $BrokerDir

foreach ($req in @($RustExeSource, $StartSrc, $StopSrc, $StatusSrc)) {
    if (-not (Test-Path -LiteralPath $req -PathType Leaf)) {
        throw "Required artifact missing: $req"
    }
}
if (-not (Test-Path -LiteralPath $BrokerDir -PathType Container)) {
    throw "Target broker directory missing: $BrokerDir"
}
if (-not (Test-Path -LiteralPath $LifecycleDir -PathType Container)) {
    throw "Target lifecycle directory missing: $LifecycleDir"
}

if ($DryRun) {
    [pscustomobject]@{
        dryRun = $true
        isFlatLayout = $isFlatLayout
        brokerPort = $brokerPort
        insideTargetBrokerTree = ($null -ne $ancestorHit)
        targetBrokerAncestor = $ancestorHit
        rustExeSource = $RustExeSource
        rustExeSha256 = Get-Sha256Hex $RustExeSource
        rustExeBytes = (Get-Item -LiteralPath $RustExeSource).Length
        brokerDir = $BrokerDir
        lifecycleDir = $LifecycleDir
        backupRoot = $BackupRoot
        startScriptSha256 = Get-Sha256Hex $StartSrc
        stopScriptSha256 = Get-Sha256Hex $StopSrc
        statusScriptSha256 = Get-Sha256Hex $StatusSrc
    } | ConvertTo-Json -Depth 5
    return
}

if ($null -ne $ancestorHit) {
    throw "REFUSED_SELF_TERMINATION: Current process (PID $PID) is inside target broker process tree (ancestor PID $($ancestorHit.pid) $($ancestorHit.name) -> $($ancestorHit.matched)). Run Switch-RustBrokerLive.ps1 from a detached Windows Scheduled Task or standalone shell outside the target broker."
}

# 1. Cold backup existing files (both BrokerDir and LifecycleDir) + generate hardened independent rollback script
New-Item -ItemType Directory -Force -Path $BackupRoot | Out-Null
$brokerBackupDir = Join-Path $BackupRoot "broker"
$lifecycleBackupDir = Join-Path $BackupRoot "lifecycle"
New-Item -ItemType Directory -Force -Path $brokerBackupDir, $lifecycleBackupDir | Out-Null

$backedUp = [ordered]@{}
foreach ($name in @("broker.mjs", "broker-state.json", "broker.pid", "codex-mcp-broker.exe", "Test-CodexMcpBrokerHealth.ps1")) {
    $src = Join-Path $BrokerDir $name
    if (Test-Path -LiteralPath $src -PathType Leaf) {
        $dst = Join-Path $brokerBackupDir $name
        Copy-Item -LiteralPath $src -Destination $dst -Force
        $backedUp["broker/$name"] = [ordered]@{
            originalPath = $src
            bytes = (Get-Item -LiteralPath $src).Length
            sha256 = Get-Sha256Hex $src
        }
    }
}
foreach ($name in @("Start-CodexMcpBroker.ps1", "Stop-CodexMcpBroker.ps1", "Status-CodexMcpBroker.ps1")) {
    $src = Join-Path $LifecycleDir $name
    if (Test-Path -LiteralPath $src -PathType Leaf) {
        $dst = Join-Path $lifecycleBackupDir $name
        Copy-Item -LiteralPath $src -Destination $dst -Force
        $backedUp["lifecycle/$name"] = [ordered]@{
            originalPath = $src
            bytes = (Get-Item -LiteralPath $src).Length
            sha256 = Get-Sha256Hex $src
        }
    }
}

$manifest = [ordered]@{
    createdAt = (Get-Date -Format "o")
    isFlatLayout = $isFlatLayout
    brokerPort = $brokerPort
    brokerDir = $BrokerDir
    lifecycleDir = $LifecycleDir
    rustExeSource = $RustExeSource
    rustExeSha256 = Get-Sha256Hex $RustExeSource
    backedUp = $backedUp
    addedFiles = @("codex-mcp-broker.exe")
}
$manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $BackupRoot "manifest.json") -Encoding UTF8

# Use single-quoted literals to prevent any $ expansion in paths!
# Auto-detect CodexMcpBroker scheduled task when switching the default live flat broker dir
$resolvedTaskName = $ScheduledTaskName
if ([string]::IsNullOrWhiteSpace($resolvedTaskName) -and $isFlatLayout) {
    $defaultLiveDir = [System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE ".codex\mcp-http-broker"))
    if ($BrokerDir.Equals($defaultLiveDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        try {
            $t = Get-ScheduledTask -TaskName "CodexMcpBroker" -ErrorAction SilentlyContinue
            if ($t -and $t.State -ne "Disabled") { $resolvedTaskName = "CodexMcpBroker" }
        } catch {}
    }
}

$bDirEsc = $BrokerDir.Replace("'", "''")
$lDirEsc = $LifecycleDir.Replace("'", "''")
$bakEsc = $BackupRoot.Replace("'", "''")
$taskEsc = $resolvedTaskName.Replace("'", "''")
$restoreScriptPath = Join-Path $BackupRoot "restore-node-broker.ps1"
$restoreContent = @"
`$ErrorActionPreference = "Stop"
`$BrokerDir = '$bDirEsc'
`$LifecycleDir = '$lDirEsc'
`$BackupRoot = '$bakEsc'
`$BrokerPort = $brokerPort
`$ScheduledTaskName = '$taskEsc'
`$exeTarget = Join-Path `$BrokerDir "codex-mcp-broker.exe"

# 1. Stop via lifecycle Stop script if present
`$stopScript = Join-Path `$LifecycleDir "Stop-CodexMcpBroker.ps1"
if (Test-Path -LiteralPath `$stopScript -PathType Leaf) {
    try { & `$stopScript | Out-Null } catch {}
}

# 2. Fallback hard sweep for any lingering codex-mcp-broker.exe pointing at this BrokerDir (prevents Remove-Item lock deadlock!)
`$rustMatches = @(Get-CimInstance Win32_Process -Filter "Name = 'codex-mcp-broker.exe'" -ErrorAction SilentlyContinue |
    Where-Object { `$_.ExecutablePath -and ([System.IO.Path]::GetFullPath([string]`$_.ExecutablePath)).Equals(`$exeTarget, [System.StringComparison]::OrdinalIgnoreCase) })
foreach (`$rp in `$rustMatches) {
    & taskkill.exe /PID `$rp.ProcessId /T /F | Out-Null
    `$dl = [DateTime]::UtcNow.AddSeconds(5)
    while ((Get-Process -Id ([int]`$rp.ProcessId) -ErrorAction SilentlyContinue) -and ([DateTime]::UtcNow -lt `$dl)) { Start-Sleep -Milliseconds 50 }
}

# 3. Wait for TCP port release
`$pdl = [DateTime]::UtcNow.AddSeconds(8)
`$freeStreak = 0
while ([DateTime]::UtcNow -lt `$pdl) {
    `$busy = [bool]@([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { `$_.Port -eq `$BrokerPort }).Count
    if (-not `$busy) { `$freeStreak++; if (`$freeStreak -ge 3) { break } } else { `$freeStreak = 0 }
    Start-Sleep -Milliseconds 60
}

# 4. Restore lifecycle scripts + health script + previous exe state
foreach (`$name in @("Start-CodexMcpBroker.ps1", "Stop-CodexMcpBroker.ps1", "Status-CodexMcpBroker.ps1")) {
    `$b = Join-Path (Join-Path `$BackupRoot "lifecycle") `$name
    if (Test-Path -LiteralPath `$b -PathType Leaf) {
        Copy-Item -LiteralPath `$b -Destination (Join-Path `$LifecycleDir `$name) -Force
    }
}
`$healthBak = Join-Path (Join-Path `$BackupRoot "broker") "Test-CodexMcpBrokerHealth.ps1"
if (Test-Path -LiteralPath `$healthBak -PathType Leaf) {
    Copy-Item -LiteralPath `$healthBak -Destination (Join-Path `$BrokerDir "Test-CodexMcpBrokerHealth.ps1") -Force
}
`$exeBackup = Join-Path (Join-Path `$BackupRoot "broker") "codex-mcp-broker.exe"
if (Test-Path -LiteralPath `$exeBackup -PathType Leaf) {
    Copy-Item -LiteralPath `$exeBackup -Destination `$exeTarget -Force
} elseif (Test-Path -LiteralPath `$exeTarget -PathType Leaf) {
    Remove-Item -LiteralPath `$exeTarget -Force
}

# 5. Restart previous broker (prefer detached Scheduled Task if present so Job Object never reaps it!) and verify health
if (-not [string]::IsNullOrWhiteSpace(`$ScheduledTaskName)) {
    Start-ScheduledTask -TaskName `$ScheduledTaskName
    `$hdl = [DateTime]::UtcNow.AddSeconds(20)
    `$h = `$null
    while ([DateTime]::UtcNow -lt `$hdl) {
        try { `$h = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:`$BrokerPort/health" -TimeoutSec 2; if (`$h.ok -eq `$true) { break } } catch {}
        Start-Sleep -Milliseconds 250
    }
    if (-not `$h) { throw "Rollback scheduled task did not bring up /health within 20s" }
} else {
    & (Join-Path `$LifecycleDir "Start-CodexMcpBroker.ps1")
    `$h = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:`$BrokerPort/health" -TimeoutSec 8
}
Write-Output ("Rollback verified healthy: pid=" + `$h.pid + " engine=" + `$h.engine)
"@
Set-Content -LiteralPath $restoreScriptPath -Value $restoreContent -Encoding UTF8

$switched = $false
$prevEngineEnv = [Environment]::GetEnvironmentVariable("CODEX_MCP_BROKER_ENGINE", "Process")
try {
    $targetExe = Join-Path $BrokerDir "codex-mcp-broker.exe"
    $runningRustNow = @(Get-CimInstance Win32_Process -Filter "Name = 'codex-mcp-broker.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and ([System.IO.Path]::GetFullPath([string]$_.ExecutablePath)).Equals($targetExe, [System.StringComparison]::OrdinalIgnoreCase) })

    # 2. Race-safe staging (prevents CodexNapCatSupervisor 120s watchdog from reviving old Node during cutover!)
    # Install new dual-engine lifecycle scripts FIRST, and pre-stage exe if no Rust process is currently locking it.
    Copy-Item -LiteralPath $StartSrc -Destination (Join-Path $LifecycleDir "Start-CodexMcpBroker.ps1") -Force
    Copy-Item -LiteralPath $StopSrc -Destination (Join-Path $LifecycleDir "Stop-CodexMcpBroker.ps1") -Force
    Copy-Item -LiteralPath $StatusSrc -Destination (Join-Path $LifecycleDir "Status-CodexMcpBroker.ps1") -Force
    if ($runningRustNow.Count -eq 0) {
        $tmpExe = "$targetExe.tmp.$PID"
        Copy-Item -LiteralPath $RustExeSource -Destination $tmpExe -Force
        Move-Item -LiteralPath $tmpExe -Destination $targetExe -Force
    }

    # 3. Stop running broker tree cleanly and wait for continuous TCP port release
    $installedStop = Join-Path $LifecycleDir "Stop-CodexMcpBroker.ps1"
    if (Test-Path -LiteralPath $installedStop -PathType Leaf) {
        & $installedStop | Out-Null
    }
    Wait-TcpPortFree -Port $brokerPort -TimeoutSeconds 8

    # If upgrading Rust -> Rust, replace exe now that old Rust process has exited
    if ($runningRustNow.Count -gt 0) {
        $tmpExe = "$targetExe.tmp.$PID"
        Copy-Item -LiteralPath $RustExeSource -Destination $tmpExe -Force
        Move-Item -LiteralPath $tmpExe -Destination $targetExe -Force
    }

    # Rotate oversized legacy broker.log (> 20 MiB) or oversized broker.log.1 (> 50 MiB) safely into BackupRoot
    foreach ($logCandidate in @(
        @{ Name = "broker.log"; Limit = 20 * 1024 * 1024 },
        @{ Name = "broker.log.1"; Limit = 50 * 1024 * 1024 }
    )) {
        $lp = Join-Path $BrokerDir $logCandidate.Name
        if ((Test-Path -LiteralPath $lp -PathType Leaf) -and (Get-Item -LiteralPath $lp).Length -gt $logCandidate.Limit) {
            Move-Item -LiteralPath $lp -Destination (Join-Path $BackupRoot ($logCandidate.Name + ".pre-rust")) -Force
        }
    }

    # Update local Test-CodexMcpBrokerHealth.ps1 (if present) to recognize codex-mcp-broker.exe & direct playwright cli.js
    $healthScriptPath = Join-Path $BrokerDir "Test-CodexMcpBrokerHealth.ps1"
    if (Test-Path -LiteralPath $healthScriptPath -PathType Leaf) {
        $healthRaw = Get-Content -LiteralPath $healthScriptPath -Encoding UTF8 -Raw
        if ($healthRaw -notmatch "codex-mcp-broker\.exe") {
            $oldFn = @'
function Get-BrokerProcesses {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object {
            ([string]$_.CommandLine).IndexOf($brokerScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
        } |
        ForEach-Object {
            [PSCustomObject]@{
                ProcessId = [int]$_.ProcessId
                CommandLine = [string]$_.CommandLine
            }
        }
}
'@
            $newFn = @'
function Get-BrokerProcesses {
    $rustExe = [System.IO.Path]::GetFullPath((Join-Path $brokerDir "codex-mcp-broker.exe"))
    $found = @()
    $found += @(Get-CimInstance Win32_Process -Filter "Name = 'codex-mcp-broker.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.ExecutablePath -and ([System.IO.Path]::GetFullPath([string]$_.ExecutablePath)).Equals($rustExe, [System.StringComparison]::OrdinalIgnoreCase)
        } |
        ForEach-Object {
            [PSCustomObject]@{
                ProcessId = [int]$_.ProcessId
                CommandLine = [string]$_.ExecutablePath
            }
        })
    $found += @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            ([string]$_.CommandLine).IndexOf($brokerScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
        } |
        ForEach-Object {
            [PSCustomObject]@{
                ProcessId = [int]$_.ProcessId
                CommandLine = [string]$_.CommandLine
            }
        })
    return $found
}
'@
            $normalizedRaw = $healthRaw -replace "`r`n", "`n"
            $normalizedOld = $oldFn -replace "`r`n", "`n"
            if ($normalizedRaw.Contains($normalizedOld)) {
                $updatedHealth = $normalizedRaw.Replace($normalizedOld, ($newFn -replace "`r`n", "`n"))
                $updatedHealth = $updatedHealth.Replace('@{ Role = "playwright"; Pattern = "@playwright/mcp" }', '@{ Role = "playwright"; Pattern = "@playwright/mcp" }, @{ Role = "playwright"; Pattern = "@playwright\mcp" }')
                $updatedHealth = $updatedHealth -replace "`n", "`r`n"
                Set-Content -LiteralPath $healthScriptPath -Value $updatedHealth -Encoding UTF8
            } else {
                Write-Warning "Test-CodexMcpBrokerHealth.ps1 signature changed; skipped automatic patch."
            }
        }
    }

    # 4. Start broker (prefer detached Windows Scheduled Task for live flat install so caller Job Object cannot reap it!)
    [Environment]::SetEnvironmentVariable("CODEX_MCP_BROKER_ENGINE", $null, "Process")
    if (-not [string]::IsNullOrWhiteSpace($resolvedTaskName)) {
        Start-ScheduledTask -TaskName $resolvedTaskName
        $hdl = [DateTime]::UtcNow.AddSeconds(20)
        $health = $null
        while ([DateTime]::UtcNow -lt $hdl) {
            try {
                $health = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:$brokerPort/health" -TimeoutSec 2
                if ($health.ok -eq $true) { break }
            } catch {}
            Start-Sleep -Milliseconds 250
        }
        if (-not $health) { throw "Scheduled task $resolvedTaskName did not bring up /health within 20s" }
    } else {
        & (Join-Path $LifecycleDir "Start-CodexMcpBroker.ps1") | Out-Null
        $health = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:$brokerPort/health" -TimeoutSec 8
    }
    if ($health.ok -ne $true -or $health.engine -ne "rust") {
        throw "Health verification failed after Rust broker switch: $($health | ConvertTo-Json -Compress)"
    }

    $switched = $true
    $proc = Get-Process -Id ([int]$health.pid) -ErrorAction Stop
    [pscustomobject]@{
        ok = $true
        isFlatLayout = $isFlatLayout
        brokerPort = $brokerPort
        engine = $health.engine
        pid = $health.pid
        workingSetMB = [Math]::Round($proc.WorkingSet64 / 1MB, 2)
        privateMB = [Math]::Round($proc.PrivateMemorySize64 / 1MB, 2)
        endpoints = $health.endpoints
        exeSha256 = Get-Sha256Hex $targetExe
        backupRoot = $BackupRoot
        rollbackScript = $restoreScriptPath
    } | ConvertTo-Json -Depth 6
} catch {
    $errMsg = $_.Exception.Message
    if (-not $switched) {
        Write-Warning "Rust broker switch failed ($errMsg); triggering automatic rollback via $restoreScriptPath ..."
        try {
            & $restoreScriptPath | Out-Null
            Write-Warning "Automatic rollback completed."
        } catch {
            Write-Error "Automatic rollback ALSO failed: $($_.Exception.Message)"
        }
    }
    throw
} finally {
    [Environment]::SetEnvironmentVariable("CODEX_MCP_BROKER_ENGINE", $prevEngineEnv, "Process")
}
