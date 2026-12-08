$ErrorActionPreference = "Stop"

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$flatBrokerPath = Join-Path $scriptDirectory "broker.mjs"
$isFlatInstallation = Test-Path -LiteralPath $flatBrokerPath -PathType Leaf
$toolkitRoot = Split-Path -Parent $scriptDirectory
$brokerDir = if ($isFlatInstallation) { $scriptDirectory } else { Join-Path $toolkitRoot "mcps\broker" }
$brokerScript = [System.IO.Path]::GetFullPath((Join-Path $brokerDir "broker.mjs"))
$rustBrokerExe = [System.IO.Path]::GetFullPath((Join-Path $brokerDir "codex-mcp-broker.exe"))
$privateEnvPath = Join-Path $brokerDir "broker-private.env.json"

# Read broker-private.env.json read-only (works for BOTH flat and non-flat layouts)
# without mutating or leaking secrets into the caller's PowerShell process environment!
$privateEnvMap = @{}
if (Test-Path -LiteralPath $privateEnvPath -PathType Leaf) {
    $privateEnv = Get-Content -LiteralPath $privateEnvPath -Encoding UTF8 -Raw | ConvertFrom-Json
    foreach ($property in $privateEnv.PSObject.Properties) {
        if ($property.Name -and $null -ne $property.Value -and [string]$property.Value -ne "") {
            $privateEnvMap[$property.Name] = [string]$property.Value
        }
    }
}

function Get-EffectiveSetting {
    param([string]$Name)
    $shellVal = [Environment]::GetEnvironmentVariable($Name, "Process")
    if (-not [string]::IsNullOrWhiteSpace($shellVal)) {
        return $shellVal
    }
    if ($privateEnvMap.ContainsKey($Name) -and -not [string]::IsNullOrWhiteSpace($privateEnvMap[$Name])) {
        return $privateEnvMap[$Name]
    }
    return ""
}

# Shell env takes precedence over broker-private.env.json (supports persistent node rollback via private env too!)
$effectiveEngine = (Get-EffectiveSetting -Name "CODEX_MCP_BROKER_ENGINE").Trim().ToLowerInvariant()
$useRustEngine = (Test-Path -LiteralPath $rustBrokerExe -PathType Leaf) -and ($effectiveEngine -ne "node")
$desiredEngineLabel = if ($useRustEngine) { "rust" } else { "node" }

$effectiveManifestEnv = Get-EffectiveSetting -Name "CODEX_TOOLKIT_SERVICE_MANIFEST"
$serviceManifestPath = if (-not [string]::IsNullOrWhiteSpace($effectiveManifestEnv)) {
    [System.IO.Path]::GetFullPath($effectiveManifestEnv)
} else {
    Join-Path $env:USERPROFILE ".codex-toolkit\services\infrastructure\service-manifest.json"
}
$manifestNodeExe = ""
if (Test-Path -LiteralPath $serviceManifestPath -PathType Leaf) {
    try {
        $serviceManifest = Get-Content -LiteralPath $serviceManifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
        $manifestNodeExe = [string]$serviceManifest.broker.nodeExe
    } catch {
        throw "Unable to read the broker service manifest: $serviceManifestPath"
    }
}
$packagedNodeExe = Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE ".codex-toolkit\runtime") -Filter node.exe -File -Recurse -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending |
    Select-Object -First 1 -ExpandProperty FullName
$nodeExe = @(
    (Get-EffectiveSetting -Name "CODEX_TOOLKIT_NODE_EXE"),
    $manifestNodeExe,
    [string]$packagedNodeExe
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1
if ([string]::IsNullOrWhiteSpace($nodeExe)) {
    $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $nodeCommand) { $nodeExe = [string]$nodeCommand.Source }
}
if ([string]::IsNullOrWhiteSpace($nodeExe)) {
    if (-not $useRustEngine) {
        throw "No managed Node executable is available for the MCP broker."
    }
} else {
    $nodeExe = [System.IO.Path]::GetFullPath($nodeExe)
    if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
        if (-not $useRustEngine) {
            throw "Configured Node executable is missing: $nodeExe"
        }
        $nodeExe = ""
    }
}

$effectiveDataRoot = Get-EffectiveSetting -Name "CODEX_TOOLKIT_DATA_ROOT"
$dataRoot = if (-not [string]::IsNullOrWhiteSpace($effectiveDataRoot)) { $effectiveDataRoot } else { Join-Path $env:USERPROFILE ".codex-toolkit" }
$brokerDataDir = if ($isFlatInstallation) { $brokerDir } else { Join-Path $dataRoot "mcp-http-broker" }
$stdoutPath = Join-Path $brokerDataDir "broker-stdout.log"
$stderrPath = Join-Path $brokerDataDir "broker-stderr.log"
$pidPath = Join-Path $brokerDataDir "broker.pid"
$statePath = Join-Path $brokerDataDir "broker-state.json"
$effectivePort = Get-EffectiveSetting -Name "CODEX_MCP_BROKER_PORT"
$brokerPort = if (-not [string]::IsNullOrWhiteSpace($effectivePort)) { [int]$effectivePort } else { 14588 }
$effectiveTimeout = Get-EffectiveSetting -Name "CODEX_MCP_BROKER_STARTUP_TIMEOUT_SECONDS"
$startupTimeoutSeconds = if (-not [string]::IsNullOrWhiteSpace($effectiveTimeout)) { [int]$effectiveTimeout } else { 30 }

New-Item -ItemType Directory -Force -Path $brokerDataDir | Out-Null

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

function Find-BrokerProcess {
    $rustProc = Get-CimInstance Win32_Process -Filter "Name = 'codex-mcp-broker.exe'" -ErrorAction SilentlyContinue |
        Where-Object { Test-RustBrokerExecutable -ExecutablePath ([string]$_.ExecutablePath) } |
        Select-Object -First 1
    if ($rustProc) { return $rustProc }
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { Test-BrokerCommandLine -CommandLine ([string]$_.CommandLine) } |
        Select-Object -First 1
}

function Wait-BrokerEndpoint {
    param([int]$ProcessId)
    $healthUrl = "http://127.0.0.1:$brokerPort/health"
    $deadline = [DateTime]::UtcNow.AddSeconds($startupTimeoutSeconds)
    $lastObservation = "no response"
    do {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) {
            throw "Managed broker exited before its health endpoint became ready: PID $ProcessId"
        }
        try {
            $health = Invoke-RestMethod -Method Get -Uri $healthUrl -TimeoutSec 3
            if ($health.ok -eq $true -and [int]$health.pid -eq $ProcessId) {
                Write-Output "Codex MCP broker endpoint verified: $healthUrl"
                return
            }
            $lastObservation = $health | ConvertTo-Json -Compress -Depth 4
        } catch {
            $lastObservation = $_.Exception.Message
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Managed broker endpoint did not become healthy within $startupTimeoutSeconds seconds: $lastObservation"
}

if (Test-Path -LiteralPath $pidPath) {
    $existingPid = Get-Content -LiteralPath $pidPath -Encoding UTF8 | Select-Object -First 1
    $brokerProcess = Get-BrokerProcessFromPid -PidValue $existingPid
    if ($brokerProcess) {
        Wait-BrokerEndpoint -ProcessId ([int]$existingPid)
        $runningEngine = if ($brokerProcess.ProcessName -eq "codex-mcp-broker") { "rust" } else { "node" }
        if ($runningEngine -ne $desiredEngineLabel) {
            Write-Warning "Broker already running with engine=$runningEngine (requested=$desiredEngineLabel). Stop the broker first to switch engines."
        }
        Write-Output "Codex MCP broker already running ($runningEngine): PID $existingPid"
        Write-Output "Data root: $dataRoot"
        exit 0
    }
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
}

$existingBroker = Find-BrokerProcess
if ($existingBroker) {
    Set-Content -LiteralPath $pidPath -Value $existingBroker.ProcessId -Encoding UTF8
    Wait-BrokerEndpoint -ProcessId ([int]$existingBroker.ProcessId)
    $runningEngine = if ([string]$existingBroker.Name -eq "codex-mcp-broker.exe") { "rust" } else { "node" }
    if ($runningEngine -ne $desiredEngineLabel) {
        Write-Warning "Broker already running with engine=$runningEngine (requested=$desiredEngineLabel). Stop the broker first to switch engines."
    }
    Write-Output "Codex MCP broker already running ($runningEngine): PID $($existingBroker.ProcessId)"
    Write-Output "Data root: $dataRoot"
    exit 0
}

$previousEnv = @{}
$envVars = @{}
# Fill flat private env ONLY for Node fallback (Rust reads broker-private.env.json directly on boot and reload,
# avoiding boot-time env pollution that would resurrect deleted keys on hot reload!).
if ($isFlatInstallation) {
    if (-not $useRustEngine) {
        foreach ($entry in $privateEnvMap.GetEnumerator()) {
            $existingShell = [Environment]::GetEnvironmentVariable($entry.Key, "Process")
            if ([string]::IsNullOrWhiteSpace($existingShell)) {
                $envVars[$entry.Key] = $entry.Value
            }
        }
    }
} else {
    $envVars["CODEX_TOOLKIT_MCP_ROOT"] = (Join-Path $toolkitRoot "mcps")
    $envVars["CODEX_TOOLKIT_DATA_ROOT"] = $dataRoot
    $envVars["CODEX_MCP_BROKER_LOG"] = (Join-Path $brokerDataDir "broker.log")
    $envVars["CODEX_MCP_BROKER_STATE"] = $statePath
    $envVars["MEMORY_STORE_DATA_ROOT"] = (Join-Path $dataRoot "memory-store")
    $envVars["SANDBOX_DATA_ROOT"] = (Join-Path $dataRoot "sandbox-data")
    $envVars["WEB_FETCHER_PROFILE_BASE_DIR"] = (Join-Path $dataRoot "web-fetcher-profiles")
}
if ($useRustEngine) {
    $envVars["CODEX_TOOLKIT_BROKER_ROOT"] = $brokerDir
    if (-not [string]::IsNullOrWhiteSpace($nodeExe)) {
        $envVars["CODEX_TOOLKIT_NODE_EXE"] = $nodeExe
    }
}
foreach ($entry in $envVars.GetEnumerator()) {
    $previousEnv[$entry.Key] = [Environment]::GetEnvironmentVariable($entry.Key, "Process")
    [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, "Process")
}
try {
    if ($useRustEngine) {
        $process = Start-Process -FilePath $rustBrokerExe `
            -WorkingDirectory $brokerDir `
            -RedirectStandardOutput $stdoutPath `
            -RedirectStandardError $stderrPath `
            -WindowStyle Hidden `
            -PassThru
    } else {
        $process = Start-Process -FilePath $nodeExe `
            -ArgumentList @($brokerScript) `
            -WorkingDirectory $brokerDir `
            -RedirectStandardOutput $stdoutPath `
            -RedirectStandardError $stderrPath `
            -WindowStyle Hidden `
            -PassThru
    }
} finally {
    foreach ($entry in $previousEnv.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, "Process")
    }
}

Set-Content -LiteralPath $pidPath -Value $process.Id -Encoding UTF8
Wait-BrokerEndpoint -ProcessId $process.Id
Write-Output "Codex MCP broker started ($desiredEngineLabel): PID $($process.Id)"
Write-Output "Data root: $dataRoot"
