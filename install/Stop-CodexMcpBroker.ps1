$ErrorActionPreference = "Stop"

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$flatBrokerPath = Join-Path $scriptDirectory "broker.mjs"
$isFlatInstallation = Test-Path -LiteralPath $flatBrokerPath -PathType Leaf
$toolkitRoot = Split-Path -Parent $scriptDirectory
$brokerScript = if ($isFlatInstallation) {
    [System.IO.Path]::GetFullPath($flatBrokerPath)
} else {
    [System.IO.Path]::GetFullPath((Join-Path $toolkitRoot "mcps\broker\broker.mjs"))
}
$rustBrokerExe = [System.IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $brokerScript) "codex-mcp-broker.exe"))
$dataRoot = if ($env:CODEX_TOOLKIT_DATA_ROOT) { $env:CODEX_TOOLKIT_DATA_ROOT } else { Join-Path $env:USERPROFILE ".codex-toolkit" }
$pidPath = if ($isFlatInstallation) { Join-Path $scriptDirectory "broker.pid" } else { Join-Path $dataRoot "mcp-http-broker\broker.pid" }

function Get-NodeEntryScript {
    param([string]$CommandLine)
    if (-not $CommandLine) { return $null }
    $tokens = @([regex]::Matches($CommandLine, '(?:"((?:\\.|[^"])*)"|(\S+))') | ForEach-Object {
        if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Groups[2].Value }
    })
    if ($tokens.Count -lt 2) { return $null }
    $candidate = $tokens[1]
    if (-not [System.IO.Path]::IsPathRooted($candidate)) { return $null }
    return [System.IO.Path]::GetFullPath($candidate)
}

function Test-BrokerCommandLine {
    param([string]$CommandLine)
    $entryScript = Get-NodeEntryScript -CommandLine $CommandLine
    return $entryScript -and $entryScript.Equals($brokerScript, [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-RustBrokerExecutable {
    param([string]$ExecutablePath)
    if ([string]::IsNullOrWhiteSpace($ExecutablePath)) { return $false }
    try {
        return ([System.IO.Path]::GetFullPath($ExecutablePath)).Equals($rustBrokerExe, [System.StringComparison]::OrdinalIgnoreCase)
    } catch {
        return $false
    }
}

function Find-BrokerProcesses {
    $found = @()
    $found += @(Get-CimInstance Win32_Process -Filter "Name = 'codex-mcp-broker.exe'" -ErrorAction SilentlyContinue |
        Where-Object { Test-RustBrokerExecutable -ExecutablePath ([string]$_.ExecutablePath) })
    $found += @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { Test-BrokerCommandLine -CommandLine ([string]$_.CommandLine) })
    return $found
}

function Wait-BrokerProcessExit {
    param(
        [int]$TargetProcessId,
        [int]$TimeoutMilliseconds = 5000
    )
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMilliseconds)
    do {
        if (-not (Get-Process -Id $TargetProcessId -ErrorAction SilentlyContinue)) {
            return
        }
        Start-Sleep -Milliseconds 50
    } while ([DateTime]::UtcNow -lt $deadline)

    throw "Timed out waiting for Codex MCP broker process to exit: PID $TargetProcessId"
}

function Get-BrokerProcessFromPid {
    param([string]$PidValue)
    if (-not $PidValue) { return $null }
    $process = Get-Process -Id ([int]$PidValue) -ErrorAction SilentlyContinue
    if (-not $process) { return $null }
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)" -ErrorAction SilentlyContinue
    if ($null -eq $cim) { return $null }
    if ($process.ProcessName -eq "codex-mcp-broker" -and (Test-RustBrokerExecutable -ExecutablePath ([string]$cim.ExecutablePath))) {
        return $process
    }
    if ($process.ProcessName -eq "node" -and (Test-BrokerCommandLine -CommandLine ([string]$cim.CommandLine))) {
        return $process
    }
    return $null
}

if (-not (Test-Path -LiteralPath $pidPath)) {
    $brokerProcesses = @(Find-BrokerProcesses)
    if ($brokerProcesses.Count -eq 0) {
        Write-Output "Codex MCP broker pid file not found."
        exit 0
    }
    foreach ($brokerProcess in $brokerProcesses) {
        & taskkill.exe /PID $brokerProcess.ProcessId /T /F | Out-Null
        Wait-BrokerProcessExit -TargetProcessId $brokerProcess.ProcessId
        Write-Output "Stopped Codex MCP broker process tree by command line match: PID $($brokerProcess.ProcessId)"
    }
    exit 0
}

$pidValue = Get-Content -LiteralPath $pidPath -Encoding UTF8 | Select-Object -First 1
$brokerProcess = Get-BrokerProcessFromPid -PidValue $pidValue
if ($brokerProcess) {
    & taskkill.exe /PID $pidValue /T /F | Out-Null
    Wait-BrokerProcessExit -TargetProcessId ([int]$pidValue)
    Write-Output "Stopped Codex MCP broker process tree: PID $pidValue"
} else {
    $process = if ($pidValue) { Get-Process -Id ([int]$pidValue) -ErrorAction SilentlyContinue } else { $null }
    if ($process) {
        Write-Output "Codex MCP broker was not stopped: PID $pidValue is $($process.ProcessName), not this broker"
    } else {
        Write-Output "Broker process not running: PID $pidValue"
    }
}

# Sweep any straggler processes from either engine (rust or node) matching this installation
foreach ($liveBrokerProcess in @(Find-BrokerProcesses)) {
    & taskkill.exe /PID $liveBrokerProcess.ProcessId /T /F | Out-Null
    Wait-BrokerProcessExit -TargetProcessId $liveBrokerProcess.ProcessId
    Write-Output "Stopped Codex MCP broker process tree by command line match: PID $($liveBrokerProcess.ProcessId)"
}

Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
