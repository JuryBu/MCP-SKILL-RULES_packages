[CmdletBinding()]
param(
  [ValidateSet("Drill", "Activate")]
  [string]$Action = "Drill",
  [string]$ServiceRoot = $(Join-Path $env:USERPROFILE ".codex\services\wechat-docs-bridge"),
  [string]$DataRoot = $(Join-Path $env:USERPROFILE ".codex-toolkit\wechat-docs-mcp"),
  [string]$BrokerRoot = $(Join-Path $env:USERPROFILE ".codex\mcp-http-broker"),
  [string]$CandidateReleaseId,
  [string]$ExpectedCurrentReleaseId,
  [string]$RouteId,
  [string]$CandidateManifestPath,
  [string]$DrillRoot,
  [string]$Endpoint = "wechat-docs",
  [int]$ExpectedCurrentToolCount = 51,
  [int]$ExpectedToolCount = 51,
  [ValidateRange(6, 7)]
  [int]$ExpectedSchemaVersion = 7,
  [ValidatePattern('^\d+\.\d+\.\d+$')]
  [string]$ExpectedPackageVersion,
  [string]$ProtectedEndpoint = "napcat",
  [int]$ExpectedProtectedToolCount = 0,
  [string]$BrokerBaseUrl = "http://127.0.0.1:14588",
  [ValidateRange(5, 900)]
  [int]$TimeoutSeconds = 60,
  [ValidateRange(5, 600)]
  [int]$StartupProbeTimeoutSeconds = 15,
  [string]$ProbePython,
  [switch]$ConfirmProductionActivation,
  [switch]$FailBeforePollStart,
  [string]$DrillPackageRoot,
  [switch]$DrillSameSchemaRollback,
  [string]$BrokerStatePath = $env:CODEX_MCP_BROKER_STATE,
  [switch]$SkipSupervisorCheck,
  [switch]$ConfirmTrafficQuiesced
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$ProbeScript = Join-Path $PSScriptRoot "release_probe.py"
$StartupTimeoutExplicit = $PSBoundParameters.ContainsKey("StartupProbeTimeoutSeconds")
$BrokerStatePathExplicit = $PSBoundParameters.ContainsKey("BrokerStatePath")
. (Join-Path $PSScriptRoot "release_drill.ps1")

function Get-FullPath {
  param([string]$Path)
  return [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
}

function Assert-ChildPath {
  param([string]$Path, [string]$Parent, [string]$Label)
  $FullPath = Get-FullPath $Path
  $FullParent = Get-FullPath $Parent
  if (-not $FullPath.StartsWith($FullParent + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "$Label is outside its allowed root: $FullPath"
  }
}

function Read-Json {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "JSON file not found: $Path" }
  return Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Write-JsonAtomic {
  param([string]$Path, $Value)
  $Parent = Split-Path -Parent $Path
  New-Item -ItemType Directory -Path $Parent -Force | Out-Null
  $TemporaryPath = "$Path.$PID.$([guid]::NewGuid().ToString('N')).tmp"
  [System.IO.File]::WriteAllText($TemporaryPath, (($Value | ConvertTo-Json -Depth 30) + "`n"), $Utf8NoBom)
  Move-Item -LiteralPath $TemporaryPath -Destination $Path -Force
}

function Set-JsonProperty {
  param($Object, [string]$Name, $Value)
  if ($null -eq $Object) { throw "Cannot set property $Name on null" }
  $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force
}

function Ensure-JsonObject {
  param($Parent, [string]$Name)
  $Property = $Parent.PSObject.Properties[$Name]
  if ($null -eq $Property -or $null -eq $Property.Value -or $Property.Value -isnot [pscustomobject]) {
    $Value = [pscustomobject]@{}
    Set-JsonProperty -Object $Parent -Name $Name -Value $Value
    return $Value
  }
  return $Property.Value
}

function Get-JunctionTarget {
  param([string]$Path)
  $Item = Get-Item -LiteralPath $Path -Force
  if ($Item.LinkType -ne "Junction") { throw "Expected a Junction: $Path" }
  $Target = [string]($Item.Target | Select-Object -First 1)
  if ([string]::IsNullOrWhiteSpace($Target)) { throw "Junction has no target: $Path" }
  return Get-FullPath $Target
}

function Get-ReleaseIdFromPointer {
  param([string]$Path)
  return [string](Read-Json $Path).releaseId
}

function Get-LedgerState {
  param([string]$PythonPath, [string]$LedgerPath, [string]$BoundRouteId)
  if (-not (Test-Path -LiteralPath $PythonPath -PathType Leaf)) { throw "Probe Python not found: $PythonPath" }
  if (-not (Test-Path -LiteralPath $ProbeScript -PathType Leaf)) { throw "Ledger probe not found: $ProbeScript" }
  $Raw = & $PythonPath $ProbeScript ledger-state --ledger $LedgerPath --route-id $BoundRouteId
  if ($LASTEXITCODE -ne 0) { throw "Ledger probe failed with exit code $LASTEXITCODE" }
  return ($Raw -join "`n") | ConvertFrom-Json
}

function Get-CandidatePackageInfo {
  param([string]$PythonPath, [string]$ReleasePath)
  $Raw = & $PythonPath $ProbeScript package-info --expected-root $ReleasePath
  if ($LASTEXITCODE -ne 0) { throw "Candidate package probe failed with exit code $LASTEXITCODE" }
  return ($Raw -join "`n") | ConvertFrom-Json
}

function Compare-JsonValue {
  param($Left, $Right)
  return (($Left | ConvertTo-Json -Depth 30 -Compress) -eq ($Right | ConvertTo-Json -Depth 30 -Compress))
}

function Test-LedgerTransition {
  param($Before, $After)
  if (Compare-JsonValue $Before $After) { return $true }
  $BeforeVersion = [int]$Before.schema_version
  $AfterVersion = [int]$After.schema_version
  if ($BeforeVersion -in @(6, 7) -and $AfterVersion -in @(6, 7)) {
    return ([string]$Before.business_state_sha256 -ceq [string]$After.business_state_sha256)
  }
  if ($BeforeVersion -in @(2, 3, 4, 5) -and $AfterVersion -in @(3, 4, 5, 6, 7) -and $AfterVersion -gt $BeforeVersion) {
    if ($BeforeVersion -eq 5 -and $AfterVersion -eq 6 -and [string]$Before.business_state_sha256 -ne [string]$After.business_state_sha256) {
      return $false
    }
    foreach ($Name in @(
      "routes", "events_total", "subscriptions_total", "pending_total", "pending_subscriptions_total",
      "wakes_total", "active_wakes_total", "events", "subscriptions", "pending",
      "pending_subscriptions", "wakes", "active_wakes"
    )) {
      if ([int]$Before.$Name -ne [int]$After.$Name) { return $false }
    }
    return $true
  }
  if ($BeforeVersion -ne 1 -or $AfterVersion -notin @(2, 3, 4, 5, 6, 7)) { return $false }
  foreach ($Name in @("routes", "events_total", "pending_total", "pending_subscriptions_total", "events", "pending", "pending_subscriptions")) {
    if ([int]$Before.$Name -ne [int]$After.$Name) { return $false }
  }
  $SubscriptionsValid = (
    [int]$After.subscriptions_total -eq [int]$Before.expected_legacy_subscriptions -and
    [int]$After.subscriptions -eq [int]$Before.route_subscription_expected
  )
  $WakeTotalsValid = (
    [int]$After.wakes_total -ge [int]$Before.wakes_total -and
    [int]$After.wakes_total -le ([int]$Before.wakes_total + [int]$After.pending_subscriptions_total) -and
    [int]$After.wakes -ge [int]$Before.wakes -and
    [int]$After.wakes -le ([int]$Before.wakes + [int]$After.pending_subscriptions)
  )
  $ActiveWakesValid = (
    [int]$After.active_wakes_total -eq [int]$After.pending_subscriptions_total -and
    [int]$After.active_wakes -eq [int]$After.pending_subscriptions
  )
  return ($SubscriptionsValid -and $WakeTotalsValid -and $ActiveWakesValid)
}

function Backup-Ledger {
  param([string]$PythonPath, [string]$LedgerPath, [string]$Destination)
  $Raw = & $PythonPath $ProbeScript backup-ledger --source $LedgerPath --destination $Destination
  if ($LASTEXITCODE -ne 0) { throw "Ledger backup failed with exit code $LASTEXITCODE" }
  $Result = ($Raw -join "`n") | ConvertFrom-Json
  if ($Result.integrity -ne "ok" -or -not (Test-Path -LiteralPath $Destination -PathType Leaf)) {
    throw "Ledger backup verification failed"
  }
  return $Result
}

function Switch-HostLedger {
  param([string]$PythonPath, [string]$LedgerPath, [int]$TargetSchema)
  $Raw = & $PythonPath $ProbeScript switch-host-ledger --ledger $LedgerPath --target-schema $TargetSchema
  if ($LASTEXITCODE -ne 0) { throw "In-place host ledger transition to schema $TargetSchema failed (exit $LASTEXITCODE)" }
  return ($Raw -join "`n") | ConvertFrom-Json
}

function Invoke-FixtureMigration {
  param([string]$PythonPath, [string]$LedgerPath, [string]$BoundRouteId, [int]$TargetSchema)
  $Raw = & $PythonPath $ProbeScript migrate-ledger --ledger $LedgerPath --route-id $BoundRouteId
  if ($LASTEXITCODE -ne 0) { throw "Fixture candidate ledger migration failed" }
  $Migration = ($Raw -join "`n") | ConvertFrom-Json
  if ([int]$Migration.schema_version -ne $TargetSchema) { throw "Fixture did not migrate the ledger to schema $TargetSchema" }
}

function Set-AutoPoll {
  param([string]$PrivateEnvPath, [bool]$Enabled, [string]$DocumentFlagSource)
  $PrivateEnv = Read-Json $PrivateEnvPath
  Set-JsonProperty -Object $PrivateEnv -Name "WECHAT_DOCS_MCP_AUTO_POLL" -Value $(if ($Enabled) { "1" } else { "0" })
  $DocumentFlag = "WECHAT_DOCS_MCP_TDOCS_AUTO_POLL"
  if (-not $Enabled) {
    Set-JsonProperty -Object $PrivateEnv -Name $DocumentFlag -Value "0"
  } elseif ($DocumentFlagSource) {
    $Original = (Read-Json $DocumentFlagSource).PSObject.Properties[$DocumentFlag]
    if ($null -eq $Original) {
      $PrivateEnv.PSObject.Properties.Remove($DocumentFlag)
    } else {
      Set-JsonProperty -Object $PrivateEnv -Name $DocumentFlag -Value $Original.Value
    }
  }
  Write-JsonAtomic -Path $PrivateEnvPath -Value $PrivateEnv
}

function Set-RuntimeStartupPoll {
  param($Runtime, [bool]$WeChat, [bool]$Documents)
  $RuntimeEnvironment = Ensure-JsonObject -Parent $Runtime -Name "environment"
  Set-JsonProperty -Object $RuntimeEnvironment -Name "WECHAT_DOCS_MCP_AUTO_POLL" -Value $(if ($WeChat) { "1" } else { "0" })
  Set-JsonProperty -Object $RuntimeEnvironment -Name "WECHAT_DOCS_MCP_TDOCS_AUTO_POLL" -Value $(if ($Documents) { "1" } else { "0" })
}

function Get-EndpointStartupTimeoutKey {
  param([string]$Name)
  $Suffix = $Name.Trim().ToUpperInvariant() -replace '[^A-Z0-9]+', '_'
  $Suffix = $Suffix.Trim('_')
  if ([string]::IsNullOrWhiteSpace($Suffix)) { throw "Endpoint name is required for startup timeout configuration" }
  return "CODEX_MCP_BROKER_$($Suffix)_STARTUP_TIMEOUT_MS"
}

function Assert-CandidatePackage {
  param($PackageInfo, [string]$PackageVersion)
  if ($PackageInfo.inside_release -ne $true -or [int]$PackageInfo.tool_count -ne $ExpectedToolCount) {
    throw "Candidate package does not resolve from the final release path with the expected tools"
  }
  if ([int]$PackageInfo.ledger_schema_version -ne $ExpectedSchemaVersion) {
    throw "Candidate ledger schema $($PackageInfo.ledger_schema_version) does not match expected schema $ExpectedSchemaVersion"
  }
  $ExpectedVersion = $(if ($PackageVersion) { $PackageVersion } elseif ($ExpectedSchemaVersion -eq 7) { "0.8.0" } else { "0.7.0" })
  if ($PackageInfo.package_version -cne $ExpectedVersion) {
    throw "Candidate package version $($PackageInfo.package_version) does not match $ExpectedVersion"
  }
  if ($ExpectedSchemaVersion -eq 7 -and $PackageInfo.antigravity_bridge_available -ne $true) {
    throw "Candidate is missing the fixed Antigravity bridge files: $($PackageInfo.missing_bridge_files -join ', ')"
  }
}

function Get-StartupSeconds {
  param($Value, [int]$Fallback)
  $Milliseconds = 0.0
  if (-not [double]::TryParse([string]$Value, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$Milliseconds) -or
      [double]::IsInfinity($Milliseconds) -or [double]::IsNaN($Milliseconds) -or $Milliseconds -le 0) {
    return $Fallback
  }
  return [int][Math]::Ceiling([Math]::Max(1000, [Math]::Min($Milliseconds, 600000)) / 1000)
}

function Get-StartupTimeoutPlan {
  param($PrivateEnv, [string]$Name, [int]$RequestedSeconds, [bool]$Explicit)
  $Key = Get-EndpointStartupTimeoutKey -Name $Name
  $DefaultKey = "CODEX_MCP_BROKER_STARTUP_TIMEOUT_MS"
  $DefaultProperty = $PrivateEnv.PSObject.Properties[$DefaultKey]
  $EndpointProperty = $PrivateEnv.PSObject.Properties[$Key]
  $DefaultValue = $(if ($null -ne $DefaultProperty -and $null -ne $DefaultProperty.Value) { $DefaultProperty.Value } else { [Environment]::GetEnvironmentVariable($DefaultKey) })
  $EndpointValue = $(if ($null -ne $EndpointProperty -and $null -ne $EndpointProperty.Value) { $EndpointProperty.Value } else { [Environment]::GetEnvironmentVariable($Key) })
  $OriginalSeconds = Get-StartupSeconds $EndpointValue (Get-StartupSeconds $DefaultValue 15)
  $WriteSetting = $Explicit -or $null -eq $EndpointProperty
  $CandidateSeconds = $(if ($Explicit) { $RequestedSeconds } else { $OriginalSeconds })
  return [pscustomobject]@{
    key = $Key
    writeSetting = $WriteSetting
    candidateSeconds = $CandidateSeconds
    waitSeconds = [Math]::Max($OriginalSeconds, $CandidateSeconds)
  }
}

function Resolve-BrokerDrainStatePath {
  param([string]$PrivateEnvPath, [string]$InheritedPath, [bool]$Explicit, [string]$FallbackPath)
  if ($Explicit -and -not [string]::IsNullOrWhiteSpace($InheritedPath)) { return $InheritedPath }
  $Configured = (Read-Json $PrivateEnvPath).PSObject.Properties["CODEX_MCP_BROKER_STATE"]
  if ($null -ne $Configured -and -not [string]::IsNullOrWhiteSpace([string]$Configured.Value)) { return [string]$Configured.Value }
  if (-not [string]::IsNullOrWhiteSpace($InheritedPath)) { return $InheritedPath }
  return $FallbackPath
}

function Invoke-McpTool {
  param(
    [ValidateSet("Http", "Fixture")][string]$Mode,
    [string]$PythonPath,
    [string]$FixtureStatePath,
    [string]$ToolName,
    $Arguments = [pscustomobject]@{},
    [int]$CallTimeoutSeconds = 0
  )
  if ($Mode -eq "Http") {
    $EffectiveTimeout = $(if ($CallTimeoutSeconds -gt 0) { $CallTimeoutSeconds } else { $TimeoutSeconds })
    $ArgumentsJson = $Arguments | ConvertTo-Json -Depth 20 -Compress
    $ArgumentsBase64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($ArgumentsJson))
    $Raw = & $PythonPath $ProbeScript mcp-call --url "$BrokerBaseUrl/$Endpoint/mcp" --name $ToolName --arguments-base64 $ArgumentsBase64 --timeout $EffectiveTimeout
    if ($LASTEXITCODE -ne 0) { throw "MCP tool call failed: $ToolName (exit $LASTEXITCODE)" }
    $Envelope = ($Raw -join "`n") | ConvertFrom-Json
    if ($Envelope.is_error -eq $true) { throw "MCP tool returned an error: $ToolName" }
    return $Envelope.structured_content
  }

  $State = Get-FixtureState $FixtureStatePath
  $Entry = $State.endpoints.PSObject.Properties[$Endpoint].Value
  $History = @($State.toolHistory)
  if ($ToolName -in @("wechat_poll_stop", "tdocs_monitor_poll_stop")) {
    if (-not [bool]$Entry.healthy) { throw "Fixture backend unavailable for $ToolName" }
    $PollProperty = $(if ($ToolName -eq "wechat_poll_stop") { "autoPoll" } else { "autoDocumentPoll" })
    $WasRunning = [bool]$Entry.$PollProperty
    Set-JsonProperty -Object $Entry -Name $PollProperty -Value $false
    $Result = [pscustomobject]@{ status = $(if ($WasRunning) { "stopped" } else { "not_running" }) }
  } elseif ($ToolName -in @("wechat_poll_start", "tdocs_monitor_poll_start")) {
    $PollProperty = $(if ($ToolName -eq "wechat_poll_start") { "autoPoll" } else { "autoDocumentPoll" })
    Set-JsonProperty -Object $Entry -Name $PollProperty -Value $true
    $Result = [pscustomobject]@{ status = "started"; interval = $Arguments.interval }
  } elseif ($ToolName -eq "wechat_poll") {
    Set-JsonProperty -Object $Entry -Name "pollCycles" -Value ([int]$Entry.pollCycles + 1)
    $Result = [pscustomobject]@{ status = "ok"; forced = [bool]$Arguments.force_refresh }
  } elseif ($ToolName -eq "wechat_status") {
    $Result = [pscustomobject]@{
      watcher_ready = $true
      background_polling = [bool]$Entry.autoPoll
      tdocs_monitoring = [pscustomobject]@{ background_polling = [bool]$Entry.autoDocumentPoll }
      poll_consecutive_failures = 0
      route_count = 1
    }
  } else {
    throw "Unsupported fixture MCP tool: $ToolName"
  }
  Set-JsonProperty -Object $State -Name "toolHistory" -Value @($History + [pscustomobject]@{ tool = $ToolName; result = $Result })
  Write-JsonAtomic -Path $FixtureStatePath -Value $State
  return $Result
}

function Assert-PollStatus {
  param($Status, [bool]$ExpectedRunning, [bool]$ExpectedDocumentsRunning)
  if ($Status.watcher_ready -ne $true -or [bool]$Status.background_polling -ne $ExpectedRunning -or [int]$Status.poll_consecutive_failures -ne 0 -or [bool]$Status.tdocs_monitoring.background_polling -ne $ExpectedDocumentsRunning) {
    throw "Watcher state does not match the release phase"
  }
}

function Test-AntigravityWakeIdle {
  param($Status)
  $Notifiers = $Status.PSObject.Properties["wake_notifiers"]
  if ($null -eq $Notifiers) { return $true }
  if ($null -eq $Notifiers.Value) { throw "Wake notifier status is incomplete" }
  $Antigravity = $Notifiers.Value.PSObject.Properties["antigravity"]
  if ($null -eq $Antigravity -or $null -eq $Antigravity.Value) { throw "Antigravity wake status is missing" }
  $Worker = $Antigravity.Value.PSObject.Properties["worker_active"]
  if ($null -eq $Worker -or $Worker.Value -isnot [bool]) { throw "Antigravity wake drain state is unknown" }
  return (-not $Worker.Value)
}

function Wait-PollStatus {
  param(
    [ValidateSet("Http", "Fixture")][string]$Mode,
    [string]$PythonPath,
    [string]$FixtureStatePath,
    [bool]$ExpectedRunning,
    [bool]$ExpectedDocumentsRunning
  )
  $Deadline = [DateTimeOffset]::UtcNow.AddSeconds($TimeoutSeconds + 15)
  do {
    $Status = Invoke-McpTool -Mode $Mode -PythonPath $PythonPath -FixtureStatePath $FixtureStatePath -ToolName "wechat_status"
    if ([bool]$Status.background_polling -eq $ExpectedRunning -and [bool]$Status.tdocs_monitoring.background_polling -eq $ExpectedDocumentsRunning -and ($ExpectedRunning -or $ExpectedDocumentsRunning -or (Test-AntigravityWakeIdle $Status))) {
      Assert-PollStatus -Status $Status -ExpectedRunning $ExpectedRunning -ExpectedDocumentsRunning $ExpectedDocumentsRunning
      return $Status
    }
    Start-Sleep -Milliseconds 250
  } while ([DateTimeOffset]::UtcNow -lt $Deadline)
  throw "WeChat and document watchers and their wake worker did not reach the expected polling states"
}

function Stop-ReleaseWatchers {
  param([string]$Mode, [string]$PythonPath, [string]$FixtureStatePath)
  foreach ($ToolName in @("wechat_poll_stop", "tdocs_monitor_poll_stop")) {
    $Result = Invoke-McpTool -Mode $Mode -PythonPath $PythonPath -FixtureStatePath $FixtureStatePath -ToolName $ToolName -Arguments ([pscustomobject]@{ timeout = [double]($TimeoutSeconds + 5) }) -CallTimeoutSeconds ($TimeoutSeconds + 20)
    if ($Result.status -notin @("stopped", "not_running", "stopping")) { throw "Watcher could not be drained: $ToolName" }
  }
  Wait-PollStatus -Mode $Mode -PythonPath $PythonPath -FixtureStatePath $FixtureStatePath -ExpectedRunning $false -ExpectedDocumentsRunning $false
}

function Start-ReleaseWatchers {
  param([string]$Mode, [string]$PythonPath, [string]$FixtureStatePath, [double]$PollInterval, [bool]$DocumentsWereRunning, [double]$DocumentPollInterval)
  if ($DocumentsWereRunning) {
    $DocumentStart = Invoke-McpTool -Mode $Mode -PythonPath $PythonPath -FixtureStatePath $FixtureStatePath -ToolName "tdocs_monitor_poll_start" -Arguments ([pscustomobject]@{ interval = $DocumentPollInterval })
    if ($DocumentStart.status -notin @("started", "already_running")) { throw "Document watcher did not resume" }
  }
  $Result = Invoke-McpTool -Mode $Mode -PythonPath $PythonPath -FixtureStatePath $FixtureStatePath -ToolName "wechat_poll_start" -Arguments ([pscustomobject]@{ interval = $PollInterval })
  if ($Result.status -notin @("started", "already_running")) { throw "WeChat watcher did not resume" }
  return $Result
}

function Wait-EndpointDrain {
  param([string]$Mode)
  if ($Mode -eq "Fixture") { return }
  $Deadline = [DateTimeOffset]::UtcNow.AddSeconds($TimeoutSeconds)
  do {
    $RequestTime = [DateTimeOffset]::UtcNow
    $Health = Invoke-RestMethod -Method Get -Uri "$BrokerBaseUrl/health" -TimeoutSec 5
    $Snapshot = Read-Json $BrokerStatePath
    $Entry = $Snapshot.endpoints.PSObject.Properties[$Endpoint]
    if ($null -eq $Entry -or [int]$Snapshot.pid -ne [int]$Health.pid -or [DateTimeOffset]$Snapshot.updatedAt -lt $RequestTime.AddSeconds(-2)) {
      throw "Broker drain evidence is missing or stale; verify BrokerStatePath"
    }
    if ([int]$Entry.Value.inFlight -eq 0 -and [int]$Entry.Value.activeToolCalls -eq 0 -and -not [bool]$Entry.Value.reloading) { return }
    Start-Sleep -Milliseconds 250
  } while ([DateTimeOffset]::UtcNow -lt $Deadline)
  throw "Broker endpoint still has in-flight requests; keep clients quiesced and retry"
}

function Get-FileSha256 {
  param([string]$Path)
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-FixtureState {
  param([string]$Path)
  return Read-Json $Path
}

function Get-EndpointHealth {
  param([ValidateSet("Http", "Fixture")][string]$Mode, [string]$Name, [string]$FixtureStatePath)
  if ($Mode -eq "Http") {
    return Invoke-RestMethod -Method Get -Uri "$BrokerBaseUrl/health?endpoint=$Name&deep=1" -TimeoutSec ($StartupProbeTimeoutSeconds + 5)
  }
  $State = Get-FixtureState $FixtureStatePath
  $Entry = $State.endpoints.PSObject.Properties[$Name].Value
  return [pscustomobject]@{
    ok = $true
    healthy = [bool]$Entry.healthy
    toolCount = [int]$Entry.toolCount
    pid = [int]$State.brokerPid
    backend = [pscustomobject]@{ pid = [int]$Entry.pid; generation = [int]$Entry.generation }
  }
}

function Wait-EndpointHealth {
  param(
    [ValidateSet("Http", "Fixture")][string]$Mode,
    [string]$Name,
    [int]$ToolCount,
    [string]$FixtureStatePath,
    [int]$MinimumGeneration = 0
  )
  $DeadlineSeconds = $(if ($Mode -eq "Http") { [Math]::Max($TimeoutSeconds, $StartupProbeTimeoutSeconds + 5) } else { $TimeoutSeconds })
  $Deadline = [DateTimeOffset]::UtcNow.AddSeconds($DeadlineSeconds)
  do {
    try { $Health = Get-EndpointHealth -Mode $Mode -Name $Name -FixtureStatePath $FixtureStatePath } catch { $Health = $null }
    if ($null -ne $Health -and $Health.healthy -eq $true -and [int]$Health.toolCount -gt 0 -and
        ($ToolCount -eq 0 -or [int]$Health.toolCount -eq $ToolCount) -and [int]$Health.backend.generation -ge $MinimumGeneration) {
      return $Health
    }
    Start-Sleep -Milliseconds 250
  } while ([DateTimeOffset]::UtcNow -lt $Deadline)
  throw "Endpoint did not become healthy: $Name"
}

function Invoke-BackendReload {
  param(
    [ValidateSet("Http", "Fixture")][string]$Mode,
    [string]$Name,
    [string]$PrivateEnvPath,
    [string]$FixtureStatePath,
    [int]$TargetToolCount,
    [switch]$FailFixtureHealth
  )
  if ($Mode -eq "Http") {
    $BrokerHealth = Invoke-RestMethod -Method Get -Uri "$BrokerBaseUrl/health" -TimeoutSec 5
    $PrivateEnv = Read-Json $PrivateEnvPath
    $Token = [string]$PrivateEnv.CODEX_MCP_BROKER_CONTROL_TOKEN
    if ([string]::IsNullOrWhiteSpace($Token)) { throw "Broker control token is missing" }
    $Body = @{ endpoint = $Name; timeoutMs = $TimeoutSeconds * 1000 } | ConvertTo-Json -Compress
    $Result = Invoke-RestMethod -Method Post -Uri "$BrokerBaseUrl/__control/reload-backend" -Headers @{ Authorization = "Bearer $Token" } -ContentType "application/json" -Body $Body -TimeoutSec ($TimeoutSeconds + 5)
    if ($Result.ok -ne $true -or [int]$Result.brokerPid -ne [int]$BrokerHealth.pid -or $Result.endpoint -ne $Name -or $Result.after.connected -ne $false) {
      throw "Scoped backend reload did not close the expected backend while preserving the broker"
    }
    return $Result
  }
  $State = Get-FixtureState $FixtureStatePath
  $Entry = $State.endpoints.PSObject.Properties[$Name].Value
  $PrivateEnv = Read-Json $PrivateEnvPath
  $AutoPoll = ([string]$PrivateEnv.WECHAT_DOCS_MCP_AUTO_POLL -eq "1")
  $AutoDocumentPoll = ([string]$PrivateEnv.WECHAT_DOCS_MCP_TDOCS_AUTO_POLL -eq "1")
  $BeforeBackend = [pscustomobject]@{ pid = [int]$Entry.pid; generation = [int]$Entry.generation }
  Set-JsonProperty -Object $Entry -Name "pid" -Value ([int]$Entry.pid + 1)
  Set-JsonProperty -Object $Entry -Name "generation" -Value ([int]$Entry.generation + 1)
  Set-JsonProperty -Object $Entry -Name "toolCount" -Value $TargetToolCount
  Set-JsonProperty -Object $Entry -Name "healthy" -Value (-not $FailFixtureHealth)
  Set-JsonProperty -Object $Entry -Name "autoPoll" -Value $AutoPoll
  Set-JsonProperty -Object $Entry -Name "autoDocumentPoll" -Value $AutoDocumentPoll
  $Supervisor = Ensure-JsonObject -Parent $State -Name "supervisor"
  Set-JsonProperty -Object $Supervisor -Name "pid" -Value 7001
  Set-JsonProperty -Object $Supervisor -Name "healthy" -Value (-not $FailFixtureHealth)
  Set-JsonProperty -Object $Supervisor -Name "consecutiveFailures" -Value $(if ($FailFixtureHealth) { 1 } else { 0 })
  Set-JsonProperty -Object $Supervisor -Name "backendPid" -Value ([int]$Entry.pid)
  Set-JsonProperty -Object $Supervisor -Name "backendGeneration" -Value ([int]$Entry.generation)
  Write-JsonAtomic -Path $FixtureStatePath -Value $State
  return [pscustomobject]@{
    ok = $true
    brokerPid = [int]$State.brokerPid
    endpoint = $Name
    before = $BeforeBackend
    after = [pscustomobject]@{ pid = $null; generation = [int]$Entry.generation }
  }
}

function Get-SupervisorState {
  param([ValidateSet("Http", "Fixture")][string]$Mode, [string]$SupervisorPath, [string]$FixtureStatePath)
  if ($Mode -eq "Fixture") { return (Get-FixtureState $FixtureStatePath).supervisor }
  return Read-Json $SupervisorPath
}

function Wait-Supervisor {
  param(
    [ValidateSet("Http", "Fixture")][string]$Mode,
    [string]$SupervisorPath,
    [string]$FixtureStatePath,
    [int]$BackendPid,
    [int]$BackendGeneration
  )
  if ($SkipSupervisorCheck) { return $null }
  $DeadlineSeconds = $(if ($Mode -eq "Http") { [Math]::Max($TimeoutSeconds, $StartupProbeTimeoutSeconds + 45) } else { $TimeoutSeconds })
  $Deadline = [DateTimeOffset]::UtcNow.AddSeconds($DeadlineSeconds)
  do {
    $State = Get-SupervisorState -Mode $Mode -SupervisorPath $SupervisorPath -FixtureStatePath $FixtureStatePath
    if ($State.healthy -eq $true -and [int]$State.consecutiveFailures -eq 0 -and [int]$State.backendPid -eq $BackendPid -and [int]$State.backendGeneration -eq $BackendGeneration) {
      return $State
    }
    Start-Sleep -Milliseconds 250
  } while ([DateTimeOffset]::UtcNow -lt $Deadline)
  throw "Supervisor did not converge on the expected backend"
}

function Update-ServiceManifest {
  param([string]$Path, [string]$ReleaseId, [string]$SourceCommit, $Health, $Supervisor)
  $Manifest = Read-Json $Path
  Set-JsonProperty -Object $Manifest -Name "schemaVersion" -Value 1
  Set-JsonProperty -Object $Manifest -Name "releaseId" -Value $ReleaseId
  Set-JsonProperty -Object $Manifest -Name "sourceCommit" -Value $SourceCommit
  Set-JsonProperty -Object $Manifest -Name "activated" -Value $true
  Set-JsonProperty -Object $Manifest -Name "currentSwitched" -Value $true
  Set-JsonProperty -Object $Manifest -Name "productionBrokerConnected" -Value $true
  $Validation = Ensure-JsonObject -Parent $Manifest -Name "validation"
  Set-JsonProperty -Object $Validation -Name "activeBackend" -Value ([pscustomobject]@{
    toolCount = [int]$Health.toolCount
    backendPid = [int]$Health.backend.pid
    generation = [int]$Health.backend.generation
  })
  $SupervisorRecord = $null
  if ($null -ne $Supervisor) {
    $SupervisorRecord = [pscustomobject]@{
      pid = [int]$Supervisor.pid
      healthy = [bool]$Supervisor.healthy
      consecutiveFailures = [int]$Supervisor.consecutiveFailures
    }
  }
  Set-JsonProperty -Object $Validation -Name "supervisor" -Value $SupervisorRecord
  Write-JsonAtomic -Path $Path -Value $Manifest
  return $Manifest
}

function New-ReleasePointer {
  param([string]$ReleaseId, [string]$ReleasePath, [string]$SourceCommit, [bool]$Activated, [string]$Reason)
  return [pscustomobject]@{
    schemaVersion = 1
    releaseId = $ReleaseId
    releasePath = $ReleasePath
    sourceCommit = $SourceCommit
    activated = $Activated
    reason = $Reason
  }
}

function Copy-ActivationBackup {
  param([string]$BackupRoot, [string]$PointersRoot, [string]$RuntimePath, [string]$PrivateEnvPath, [string]$ManifestPath, [string]$CurrentTarget)
  New-Item -ItemType Directory -Path (Join-Path $BackupRoot "pointers") -Force | Out-Null
  foreach ($Name in @("active.json", "candidate.json", "last-known-good.json")) {
    Copy-Item -LiteralPath (Join-Path $PointersRoot $Name) -Destination (Join-Path $BackupRoot "pointers\$Name")
  }
  Copy-Item -LiteralPath $RuntimePath -Destination (Join-Path $BackupRoot "service-runtime.json")
  Copy-Item -LiteralPath $PrivateEnvPath -Destination (Join-Path $BackupRoot "broker-private.env.json")
  Copy-Item -LiteralPath $ManifestPath -Destination (Join-Path $BackupRoot "candidate-manifest.json")
  [System.IO.File]::WriteAllText((Join-Path $BackupRoot "current-target.txt"), $CurrentTarget + "`n", $Utf8NoBom)
}

function Restore-ActivationFiles {
  param([string]$BackupRoot, [string]$PointersRoot, [string]$RuntimePath, [string]$PrivateEnvPath, [string]$ManifestPath)
  foreach ($Name in @("active.json", "candidate.json", "last-known-good.json")) {
    Copy-Item -LiteralPath (Join-Path $BackupRoot "pointers\$Name") -Destination (Join-Path $PointersRoot $Name) -Force
  }
  Copy-Item -LiteralPath (Join-Path $BackupRoot "service-runtime.json") -Destination $RuntimePath -Force
  Copy-Item -LiteralPath (Join-Path $BackupRoot "broker-private.env.json") -Destination $PrivateEnvPath -Force
  Copy-Item -LiteralPath (Join-Path $BackupRoot "candidate-manifest.json") -Destination $ManifestPath -Force
}

function Restore-ReleaseSwitch {
  param($Context, [switch]$Automatic)
  $StartupProbeTimeoutSeconds = $Context.startupProbeTimeoutSeconds
  Set-AutoPoll -PrivateEnvPath $Context.privateEnvPath -Enabled $false
  $WatcherStopError = $null
  try {
    Stop-ReleaseWatchers -Mode $Context.mode -PythonPath $Context.probePython -FixtureStatePath $Context.fixtureStatePath | Out-Null
  } catch {
    $WatcherStopError = $_.Exception.Message
    [Console]::Error.WriteLine("Warning: candidate did not acknowledge watcher stop; closing only its broker backend before ledger recovery.")
  }
  Wait-EndpointDrain -Mode $Context.mode
  if ($null -ne $WatcherStopError) {
    $Closed = Invoke-BackendReload -Mode $Context.mode -Name $Endpoint -PrivateEnvPath $Context.privateEnvPath -FixtureStatePath $Context.fixtureStatePath -TargetToolCount $ExpectedToolCount
    if ($Context.mode -eq "Http" -and $null -ne $Closed.before.lastPid -and (Get-Process -Id ([int]$Closed.before.lastPid) -ErrorAction SilentlyContinue)) {
      throw "Candidate process still exists after scoped close; the ledger was not switched."
    }
  }
  $RecoveryLedger = Get-LedgerState -PythonPath $Context.probePython -LedgerPath $Context.ledgerPath -BoundRouteId $Context.routeId
  $PreviousSchema = [int]$Context.beforeLedger.schema_version
  $RecoverySchema = [int]$RecoveryLedger.schema_version
  $HostTransition = $null
  $RestoredLedger = $null
  if ($PreviousSchema -eq 6) {
    $HostTransition = Switch-HostLedger -PythonPath $Context.probePython -LedgerPath $Context.ledgerPath -TargetSchema 6
    $RestoredLedger = Get-LedgerState -PythonPath $Context.probePython -LedgerPath $Context.ledgerPath -BoundRouteId $Context.routeId
    if ([int]$RestoredLedger.schema_version -ne 6 -or -not (Test-LedgerTransition $RecoveryLedger $RestoredLedger)) {
      throw "Rollback ledger verification failed before starting the old release."
    }
  } elseif ($PreviousSchema -ne $RecoverySchema -and -not ($PreviousSchema -eq 7 -and $RecoverySchema -eq 6 -and $RecoveryLedger.host_mode -eq "parked")) {
    throw "No in-place rollback to schema $PreviousSchema from $RecoverySchema. The live ledger was retained; the backup is for recovery to a separate path only."
  }
  if (Test-Path -LiteralPath $Context.previousLinkPath) {
    if (Test-Path -LiteralPath $Context.currentPath) {
      [System.IO.Directory]::Move($Context.currentPath, $Context.failedLinkPath)
    }
    [System.IO.Directory]::Move($Context.previousLinkPath, $Context.currentPath)
  } elseif ((Get-JunctionTarget $Context.currentPath) -ne $Context.previousTarget) {
    throw "Previous Junction is missing during rollback"
  }
  Restore-ActivationFiles -BackupRoot $Context.backupRoot -PointersRoot $Context.pointersRoot -RuntimePath $Context.runtimePath -PrivateEnvPath $Context.privateEnvPath -ManifestPath $Context.manifestPath
  if ($PreviousSchema -ne 6) {
    $Runtime = Read-Json $Context.runtimePath
    Set-RuntimeStartupPoll -Runtime $Runtime -WeChat $false -Documents $false
    Write-JsonAtomic -Path $Context.runtimePath -Value $Runtime
    Set-AutoPoll -PrivateEnvPath $Context.privateEnvPath -Enabled $false
  }
  Invoke-BackendReload -Mode $Context.mode -Name $Endpoint -PrivateEnvPath $Context.privateEnvPath -FixtureStatePath $Context.fixtureStatePath -TargetToolCount $Context.expectedCurrentToolCount | Out-Null
  if ($Context.mode -eq "Fixture" -and $PreviousSchema -eq 7 -and $RecoverySchema -eq 6) {
    Invoke-FixtureMigration -PythonPath $Context.probePython -LedgerPath $Context.ledgerPath -BoundRouteId $Context.routeId -TargetSchema 7
  }
  $IdleHealth = Wait-EndpointHealth -Mode $Context.mode -Name $Endpoint -ToolCount $Context.expectedCurrentToolCount -FixtureStatePath $Context.fixtureStatePath
  Wait-Supervisor -Mode $Context.mode -SupervisorPath $Context.supervisorPath -FixtureStatePath $Context.fixtureStatePath -BackendPid ([int]$IdleHealth.backend.pid) -BackendGeneration ([int]$IdleHealth.backend.generation) | Out-Null
  if ($PreviousSchema -ne 6) {
    Wait-PollStatus -Mode $Context.mode -PythonPath $Context.probePython -FixtureStatePath $Context.fixtureStatePath -ExpectedRunning $false -ExpectedDocumentsRunning $false | Out-Null
    Wait-EndpointDrain -Mode $Context.mode
    if ($PreviousSchema -eq 7) {
      $HostTransition = Switch-HostLedger -PythonPath $Context.probePython -LedgerPath $Context.ledgerPath -TargetSchema 7
    }
    $RestoredLedger = Get-LedgerState -PythonPath $Context.probePython -LedgerPath $Context.ledgerPath -BoundRouteId $Context.routeId
  }
  $LedgerPreserved = [int]$RestoredLedger.schema_version -eq $PreviousSchema -and (Test-LedgerTransition $RecoveryLedger $RestoredLedger)
  if (-not $LedgerPreserved) { throw "Rollback ledger verification failed; both watchers remain stopped and the live ledger was retained." }
  $LedgerRestoredExactly = Test-LedgerTransition $Context.beforeLedger $RestoredLedger
  if ($PreviousSchema -ne 6) {
    Copy-Item -LiteralPath (Join-Path $Context.backupRoot "service-runtime.json") -Destination $Context.runtimePath -Force
    Copy-Item -LiteralPath (Join-Path $Context.backupRoot "broker-private.env.json") -Destination $Context.privateEnvPath -Force
  }
  Start-ReleaseWatchers -Mode $Context.mode -PythonPath $Context.probePython -FixtureStatePath $Context.fixtureStatePath -PollInterval $Context.pollInterval -DocumentsWereRunning $Context.documentsWereRunning -DocumentPollInterval $Context.documentPollInterval | Out-Null
  $ResumeStatus = Invoke-McpTool -Mode $Context.mode -PythonPath $Context.probePython -FixtureStatePath $Context.fixtureStatePath -ToolName "wechat_status"
  Assert-PollStatus -Status $ResumeStatus -ExpectedRunning $true -ExpectedDocumentsRunning $Context.documentsWereRunning
  $Health = Wait-EndpointHealth -Mode $Context.mode -Name $Endpoint -ToolCount $Context.expectedCurrentToolCount -FixtureStatePath $Context.fixtureStatePath
  $Supervisor = Wait-Supervisor -Mode $Context.mode -SupervisorPath $Context.supervisorPath -FixtureStatePath $Context.fixtureStatePath -BackendPid ([int]$Health.backend.pid) -BackendGeneration ([int]$Health.backend.generation)
  $ProtectedHealth = Wait-EndpointHealth -Mode $Context.mode -Name $ProtectedEndpoint -ToolCount $Context.beforeProtectedToolCount -FixtureStatePath $Context.fixtureStatePath
  $Ledger = Get-LedgerState -PythonPath $Context.probePython -LedgerPath $Context.ledgerPath -BoundRouteId $Context.routeId
  $ActiveRelease = Get-ReleaseIdFromPointer (Join-Path $Context.pointersRoot "active.json")
  $CandidateRelease = Get-ReleaseIdFromPointer (Join-Path $Context.pointersRoot "candidate.json")
  $LastKnownGood = Get-ReleaseIdFromPointer (Join-Path $Context.pointersRoot "last-known-good.json")
  $RestoredFiles = @(
    [pscustomobject]@{ current = Join-Path $Context.pointersRoot "active.json"; backup = Join-Path $Context.backupRoot "pointers\active.json" }
    [pscustomobject]@{ current = Join-Path $Context.pointersRoot "candidate.json"; backup = Join-Path $Context.backupRoot "pointers\candidate.json" }
    [pscustomobject]@{ current = Join-Path $Context.pointersRoot "last-known-good.json"; backup = Join-Path $Context.backupRoot "pointers\last-known-good.json" }
    [pscustomobject]@{ current = $Context.runtimePath; backup = Join-Path $Context.backupRoot "service-runtime.json" }
    [pscustomobject]@{ current = $Context.privateEnvPath; backup = Join-Path $Context.backupRoot "broker-private.env.json" }
    [pscustomobject]@{ current = $Context.manifestPath; backup = Join-Path $Context.backupRoot "candidate-manifest.json" }
  )
  $FilesRestoredExactly = @($RestoredFiles | Where-Object { (Get-FileSha256 $_.current) -ne (Get-FileSha256 $_.backup) }).Count -eq 0
  $ProtectedBackendStable = (
    [int]$ProtectedHealth.pid -eq $Context.beforeBrokerPid -and
    [int]$ProtectedHealth.backend.pid -eq $Context.beforeProtectedBackendPid -and
    [int]$ProtectedHealth.backend.generation -eq $Context.beforeProtectedBackendGeneration
  )
  $Result = [pscustomobject]@{
    verified = ((Get-JunctionTarget $Context.currentPath) -eq $Context.previousTarget -and $ActiveRelease -eq $Context.expectedCurrentReleaseId -and $CandidateRelease -eq $Context.beforeCandidateReleaseId -and $LastKnownGood -eq $Context.expectedCurrentReleaseId -and $LedgerPreserved -and $ProtectedBackendStable -and $FilesRestoredExactly -and (Test-Path -LiteralPath $Context.ledgerBackupPath -PathType Leaf))
    automatic = [bool]$Automatic
    currentTarget = Get-JunctionTarget $Context.currentPath
    activeReleaseId = $ActiveRelease
    candidateReleaseId = $CandidateRelease
    lastKnownGoodReleaseId = $LastKnownGood
    filesRestoredExactly = $FilesRestoredExactly
    protectedBackendStable = $ProtectedBackendStable
    ledger = $Ledger
    restoredLedger = $RestoredLedger
    ledgerRestoredExactly = $LedgerRestoredExactly
    ledgerPreserved = $LedgerPreserved
    hostTransition = $HostTransition
    ledgerBackupPath = $Context.ledgerBackupPath
    backendGeneration = [int]$Health.backend.generation
    supervisorGeneration = $(if ($null -ne $Supervisor) { [int]$Supervisor.backendGeneration } else { $null })
    protectedBackendGeneration = [int]$ProtectedHealth.backend.generation
    candidateWatcherStopError = $WatcherStopError
  }
  Write-JsonAtomic -Path (Join-Path $Context.backupRoot "rollback-verification.json") -Value $Result
  if ($Result.verified -ne $true) { throw "Rollback verification failed" }
  return $Result
}

function Invoke-ReleaseSwitch {
  param(
    [ValidateSet("Http", "Fixture")][string]$Mode,
    [string]$SwitchServiceRoot,
    [string]$SwitchDataRoot,
    [string]$SwitchBrokerRoot,
    [string]$SwitchCandidateReleaseId,
    [string]$SwitchExpectedCurrentReleaseId,
    [string]$SwitchRouteId,
    [string]$SwitchProbePython,
    [string]$FixtureStatePath,
    [int]$FixtureTargetSchema,
    [switch]$FailFixtureHealth,
    [switch]$FailBeforePollStart
  )
  $Service = Get-FullPath $SwitchServiceRoot
  $Data = Get-FullPath $SwitchDataRoot
  $ReleasesRoot = Join-Path $Service "releases"
  $PointersRoot = Join-Path $Service "pointers"
  $CurrentPath = Join-Path $Service "current"
  $CandidatePath = Join-Path $ReleasesRoot $SwitchCandidateReleaseId
  $RuntimePath = Join-Path $Data "config\service-runtime.json"
  $PrivateEnvPath = Join-Path $SwitchBrokerRoot "broker-private.env.json"
  $LedgerPath = Join-Path $Data "state\events.sqlite3"
  $SupervisorPath = Join-Path $Data "state\supervisor-runtime.json"
  $ManifestPath = Join-Path $CandidatePath "service-manifest.json"
  $Stamp = [DateTimeOffset]::UtcNow.ToString("yyyyMMdd-HHmmss-fff") + "-" + [guid]::NewGuid().ToString("N").Substring(0, 8)
  $BackupRoot = Join-Path $Data "backups\release-switch-$Stamp"
  $PreviousLinkPath = Join-Path $Service "current.before-$Stamp"
  $NextLinkPath = Join-Path $Service "current.next-$Stamp"
  $FailedLinkPath = Join-Path $Service "current.failed-$Stamp"

  Assert-ChildPath -Path $CandidatePath -Parent $ReleasesRoot -Label "Candidate release"
  foreach ($Path in @($BackupRoot, $PreviousLinkPath, $NextLinkPath, $FailedLinkPath)) {
    if (Test-Path -LiteralPath $Path) { throw "Activation path already exists: $Path" }
  }
  if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) { throw "Candidate manifest is missing: $ManifestPath" }
  $PreviousTarget = Get-JunctionTarget $CurrentPath
  Assert-ChildPath -Path $PreviousTarget -Parent $ReleasesRoot -Label "Current release"
  if ((Split-Path -Leaf $PreviousTarget) -ne $SwitchExpectedCurrentReleaseId) { throw "Current Junction does not match the expected release" }
  if ((Get-ReleaseIdFromPointer (Join-Path $PointersRoot "active.json")) -ne $SwitchExpectedCurrentReleaseId) { throw "Active pointer does not match the expected release" }
  if ((Get-ReleaseIdFromPointer (Join-Path $PointersRoot "last-known-good.json")) -ne $SwitchExpectedCurrentReleaseId) { throw "Last-known-good pointer does not match the expected release" }
  $BeforeCandidateReleaseId = Get-ReleaseIdFromPointer (Join-Path $PointersRoot "candidate.json")

  $CandidateManifest = Read-Json $ManifestPath
  $SourceCommit = [string]$CandidateManifest.sourceCommit
  if ([string]::IsNullOrWhiteSpace($SourceCommit)) { throw "Candidate sourceCommit is missing" }
  $PackageInfo = $null
  $TargetSchema = $FixtureTargetSchema
  if ($Mode -eq "Http") {
    $PackageInfo = Get-CandidatePackageInfo -PythonPath $SwitchProbePython -ReleasePath $CandidatePath
    Assert-CandidatePackage -PackageInfo $PackageInfo -PackageVersion $ExpectedPackageVersion
    $TargetSchema = [int]$PackageInfo.ledger_schema_version
  }
  if ($TargetSchema -notin @(6, 7)) { throw "Unsupported candidate ledger schema: $TargetSchema" }
  $OriginalPrivateEnv = Read-Json $PrivateEnvPath
  $StartupPlan = Get-StartupTimeoutPlan -PrivateEnv $OriginalPrivateEnv -Name $Endpoint -RequestedSeconds $StartupProbeTimeoutSeconds -Explicit $StartupTimeoutExplicit
  $StartupProbeTimeoutSeconds = $StartupPlan.waitSeconds
  if ([string]$OriginalPrivateEnv.WECHAT_DOCS_MCP_AUTO_POLL -ne "1") { throw "Activation requires the existing watcher to be configured for automatic polling" }
  $PollInterval = 5.0
  if ($null -ne $OriginalPrivateEnv.PSObject.Properties["WECHAT_DOCS_MCP_POLL_INTERVAL"]) {
    $PollInterval = [double]$OriginalPrivateEnv.WECHAT_DOCS_MCP_POLL_INTERVAL
  }
  $DocumentPollInterval = 60.0
  if ($null -ne $OriginalPrivateEnv.PSObject.Properties["WECHAT_DOCS_MCP_TDOCS_POLL_INTERVAL"]) {
    $DocumentPollInterval = [double]$OriginalPrivateEnv.WECHAT_DOCS_MCP_TDOCS_POLL_INTERVAL
  }
  $BeforeHealth = Wait-EndpointHealth -Mode $Mode -Name $Endpoint -ToolCount $ExpectedCurrentToolCount -FixtureStatePath $FixtureStatePath
  $BeforeProtectedHealth = Wait-EndpointHealth -Mode $Mode -Name $ProtectedEndpoint -ToolCount $ExpectedProtectedToolCount -FixtureStatePath $FixtureStatePath
  $BeforeStatus = Invoke-McpTool -Mode $Mode -PythonPath $SwitchProbePython -FixtureStatePath $FixtureStatePath -ToolName "wechat_status"
  $DocumentsWereRunning = [bool]$BeforeStatus.tdocs_monitoring.background_polling
  Assert-PollStatus -Status $BeforeStatus -ExpectedRunning $true -ExpectedDocumentsRunning $DocumentsWereRunning
  Copy-ActivationBackup -BackupRoot $BackupRoot -PointersRoot $PointersRoot -RuntimePath $RuntimePath -PrivateEnvPath $PrivateEnvPath -ManifestPath $ManifestPath -CurrentTarget $PreviousTarget
  $PollStopAttempted = $false
  try {
    if ($StartupPlan.writeSetting) {
      $PrivateEnv = Read-Json $PrivateEnvPath
      Set-JsonProperty -Object $PrivateEnv -Name $StartupPlan.key -Value ([string]($StartupPlan.candidateSeconds * 1000))
      Write-JsonAtomic -Path $PrivateEnvPath -Value $PrivateEnv
    }
    Set-AutoPoll -PrivateEnvPath $PrivateEnvPath -Enabled $false
    $PollStopAttempted = $true
    Stop-ReleaseWatchers -Mode $Mode -PythonPath $SwitchProbePython -FixtureStatePath $FixtureStatePath | Out-Null
    Wait-EndpointDrain -Mode $Mode
    $BeforeLedger = Get-LedgerState -PythonPath $SwitchProbePython -LedgerPath $LedgerPath -BoundRouteId $SwitchRouteId
    $BeforeSchema = [int]$BeforeLedger.schema_version
    if ($BeforeSchema -gt 7) { throw "Release manager cannot switch ledger schema $BeforeSchema" }
    if ($null -ne $BeforeLedger.PSObject.Properties["executing_drafts"] -and [int]$BeforeLedger.executing_drafts -ne 0) {
      throw "Ledger still has an in-flight outbound execution"
    }
    $LedgerBackupPath = Join-Path $BackupRoot "events.sqlite3"
    $LedgerBackup = Backup-Ledger -PythonPath $SwitchProbePython -LedgerPath $LedgerPath -Destination $LedgerBackupPath
  } catch {
    $PreflightFailure = $_.Exception.Message
    try {
      Copy-Item -LiteralPath (Join-Path $BackupRoot "broker-private.env.json") -Destination $PrivateEnvPath -Force
      if ($PollStopAttempted) {
        Start-ReleaseWatchers -Mode $Mode -PythonPath $SwitchProbePython -FixtureStatePath $FixtureStatePath -PollInterval $PollInterval -DocumentsWereRunning $DocumentsWereRunning -DocumentPollInterval $DocumentPollInterval | Out-Null
        Wait-PollStatus -Mode $Mode -PythonPath $SwitchProbePython -FixtureStatePath $FixtureStatePath -ExpectedRunning $true -ExpectedDocumentsRunning $DocumentsWereRunning | Out-Null
      }
    } catch {
      throw "Preflight failed and watcher recovery was not verified: $PreflightFailure; $($_.Exception.Message)"
    }
    throw $PreflightFailure
  }

  $Context = [pscustomobject]@{
    mode = $Mode
    serviceRoot = $Service
    dataRoot = $Data
    pointersRoot = $PointersRoot
    currentPath = $CurrentPath
    runtimePath = $RuntimePath
    privateEnvPath = $PrivateEnvPath
    manifestPath = $ManifestPath
    supervisorPath = $SupervisorPath
    ledgerPath = $LedgerPath
    routeId = $SwitchRouteId
    probePython = $SwitchProbePython
    fixtureStatePath = $FixtureStatePath
    expectedCurrentReleaseId = $SwitchExpectedCurrentReleaseId
    candidateReleaseId = $SwitchCandidateReleaseId
    beforeCandidateReleaseId = $BeforeCandidateReleaseId
    candidatePath = $CandidatePath
    previousTarget = $PreviousTarget
    backupRoot = $BackupRoot
    previousLinkPath = $PreviousLinkPath
    failedLinkPath = $FailedLinkPath
    beforeLedger = $BeforeLedger
    ledgerBackupPath = $LedgerBackupPath
    ledgerBackup = $LedgerBackup
    pollInterval = $PollInterval
    documentsWereRunning = $DocumentsWereRunning
    documentPollInterval = $DocumentPollInterval
    beforeStatus = $BeforeStatus
    beforeBrokerPid = [int]$BeforeHealth.pid
    beforeBackendGeneration = [int]$BeforeHealth.backend.generation
    startupProbeTimeoutSeconds = $StartupProbeTimeoutSeconds
    expectedCurrentToolCount = [int]$ExpectedCurrentToolCount
    beforeProtectedBackendPid = [int]$BeforeProtectedHealth.backend.pid
    beforeProtectedBackendGeneration = [int]$BeforeProtectedHealth.backend.generation
    beforeProtectedToolCount = [int]$BeforeProtectedHealth.toolCount
  }

  $HostTransition = $null
  try {
    if ($BeforeSchema -ge 6 -and $TargetSchema -eq 6) {
      $HostTransition = Switch-HostLedger -PythonPath $SwitchProbePython -LedgerPath $LedgerPath -TargetSchema 6
    }
    New-Item -ItemType Junction -Path $NextLinkPath -Target $CandidatePath | Out-Null
    [System.IO.Directory]::Move($CurrentPath, $PreviousLinkPath)
    try {
      [System.IO.Directory]::Move($NextLinkPath, $CurrentPath)
    } catch {
      [System.IO.Directory]::Move($PreviousLinkPath, $CurrentPath)
      throw
    }

    $Runtime = Read-Json $RuntimePath
    Set-JsonProperty -Object $Runtime -Name "releaseId" -Value $SwitchCandidateReleaseId
    Set-JsonProperty -Object $Runtime -Name "sourceCommit" -Value $SourceCommit
    Set-RuntimeStartupPoll -Runtime $Runtime -WeChat $false -Documents $false
    Write-JsonAtomic -Path $RuntimePath -Value $Runtime

    $PrivateEnv = Read-Json $PrivateEnvPath
    Set-JsonProperty -Object $PrivateEnv -Name "WECHAT_DOCS_MCP_ROOT" -Value $CurrentPath
    Set-JsonProperty -Object $PrivateEnv -Name "WECHAT_DOCS_MCP_PYTHON" -Value (Join-Path $CurrentPath "env\Scripts\python.exe")
    Set-JsonProperty -Object $PrivateEnv -Name "WECHAT_DOCS_MCP_AUTO_POLL" -Value "0"
    Write-JsonAtomic -Path $PrivateEnvPath -Value $PrivateEnv

    Invoke-BackendReload -Mode $Mode -Name $Endpoint -PrivateEnvPath $PrivateEnvPath -FixtureStatePath $FixtureStatePath -TargetToolCount $ExpectedToolCount -FailFixtureHealth:$FailFixtureHealth | Out-Null
    if ($Mode -eq "Fixture" -and $BeforeSchema -lt $TargetSchema) {
      Invoke-FixtureMigration -PythonPath $SwitchProbePython -LedgerPath $LedgerPath -BoundRouteId $SwitchRouteId -TargetSchema $TargetSchema
    }
    $Health = Wait-EndpointHealth -Mode $Mode -Name $Endpoint -ToolCount $ExpectedToolCount -FixtureStatePath $FixtureStatePath -MinimumGeneration ($Context.beforeBackendGeneration + 1)
    $Supervisor = Wait-Supervisor -Mode $Mode -SupervisorPath $SupervisorPath -FixtureStatePath $FixtureStatePath -BackendPid ([int]$Health.backend.pid) -BackendGeneration ([int]$Health.backend.generation)
    $ProtectedHealth = Wait-EndpointHealth -Mode $Mode -Name $ProtectedEndpoint -ToolCount $Context.beforeProtectedToolCount -FixtureStatePath $FixtureStatePath -MinimumGeneration $Context.beforeProtectedBackendGeneration
    if ([int]$Health.pid -ne [int]$BeforeHealth.pid -or [int]$ProtectedHealth.pid -ne [int]$BeforeProtectedHealth.pid -or [int]$ProtectedHealth.backend.pid -ne [int]$BeforeProtectedHealth.backend.pid -or [int]$ProtectedHealth.backend.generation -ne [int]$BeforeProtectedHealth.backend.generation) {
      throw "Protected endpoint changed during the WeChat release switch"
    }
    $PhaseAStatus = Invoke-McpTool -Mode $Mode -PythonPath $SwitchProbePython -FixtureStatePath $FixtureStatePath -ToolName "wechat_status"
    Assert-PollStatus -Status $PhaseAStatus -ExpectedRunning $false -ExpectedDocumentsRunning $false
    Wait-EndpointDrain -Mode $Mode
    if ($TargetSchema -eq 7) {
      $HostTransition = Switch-HostLedger -PythonPath $SwitchProbePython -LedgerPath $LedgerPath -TargetSchema 7
    }
    $AfterLedger = Get-LedgerState -PythonPath $SwitchProbePython -LedgerPath $LedgerPath -BoundRouteId $SwitchRouteId
    if ([int]$AfterLedger.schema_version -ne $TargetSchema -or -not (Test-LedgerTransition $BeforeLedger $AfterLedger)) {
      throw "Ledger transition did not preserve the expected business state and schema"
    }
    if ($FailBeforePollStart) { throw "Forced failure after Phase A before polling resumes" }

    $UpdatedManifest = Update-ServiceManifest -Path (Join-Path $CurrentPath "service-manifest.json") -ReleaseId $SwitchCandidateReleaseId -SourceCommit $SourceCommit -Health $Health -Supervisor $Supervisor
    $Reason = $(if ($SkipSupervisorCheck) { "Scoped reload and ledger persistence verified (Supervisor check skipped)" } else { "Scoped reload, ledger persistence and supervisor health verified" })
    $Pointer = New-ReleasePointer -ReleaseId $SwitchCandidateReleaseId -ReleasePath $CandidatePath -SourceCommit $SourceCommit -Activated $true -Reason $Reason
    foreach ($Name in @("active.json", "candidate.json", "last-known-good.json")) { Write-JsonAtomic -Path (Join-Path $PointersRoot $Name) -Value $Pointer }
    foreach ($Name in @("active.json", "candidate.json", "last-known-good.json")) {
      if ((Get-ReleaseIdFromPointer (Join-Path $PointersRoot $Name)) -ne $SwitchCandidateReleaseId) { throw "Pointer verification failed: $Name" }
    }
    Set-JsonProperty -Object $Context -Name "phaseAHealth" -Value $Health
    Set-JsonProperty -Object $Context -Name "phaseASupervisor" -Value $Supervisor
    Set-JsonProperty -Object $Context -Name "phaseAProtectedHealth" -Value $ProtectedHealth
    Set-JsonProperty -Object $Context -Name "phaseALedger" -Value $AfterLedger
    Set-JsonProperty -Object $Context -Name "phaseAStatus" -Value $PhaseAStatus
    Set-JsonProperty -Object $Context -Name "updatedManifest" -Value $UpdatedManifest
  } catch {
    $Failure = $_.Exception.Message
    try {
      $Rollback = Restore-ReleaseSwitch -Context $Context -Automatic
    } catch {
      throw "Activation failed and safe rollback was not verified: $Failure; $($_.Exception.Message); backupRoot=$BackupRoot"
    }
    throw "Activation failed before polling resumed and completed a verified rollback: $Failure; rollbackGeneration=$($Rollback.backendGeneration)"
  }

  $PostCommitStatus = $null
  $PostCommitStatusVerified = $false
  $PostCommitStatusError = $null
  $StartResult = $null
  $ActiveHealth = $Context.phaseAHealth
  try {
    Set-AutoPoll -PrivateEnvPath $PrivateEnvPath -Enabled $true -DocumentFlagSource (Join-Path $BackupRoot "broker-private.env.json")
    if ($TargetSchema -eq 7) {
      $Runtime = Read-Json $RuntimePath
      Set-RuntimeStartupPoll -Runtime $Runtime -WeChat $true -Documents $DocumentsWereRunning
      Write-JsonAtomic -Path $RuntimePath -Value $Runtime
    } else {
      Invoke-BackendReload -Mode $Mode -Name $Endpoint -PrivateEnvPath $PrivateEnvPath -FixtureStatePath $FixtureStatePath -TargetToolCount $ExpectedToolCount | Out-Null
      $ActiveHealth = Wait-EndpointHealth -Mode $Mode -Name $Endpoint -ToolCount $ExpectedToolCount -FixtureStatePath $FixtureStatePath -MinimumGeneration ([int]$Context.phaseAHealth.backend.generation + 1)
      $ActiveSupervisor = Wait-Supervisor -Mode $Mode -SupervisorPath $SupervisorPath -FixtureStatePath $FixtureStatePath -BackendPid ([int]$ActiveHealth.backend.pid) -BackendGeneration ([int]$ActiveHealth.backend.generation)
      Set-JsonProperty -Object $Context -Name "updatedManifest" -Value (Update-ServiceManifest -Path (Join-Path $CurrentPath "service-manifest.json") -ReleaseId $SwitchCandidateReleaseId -SourceCommit $SourceCommit -Health $ActiveHealth -Supervisor $ActiveSupervisor)
    }
    $StartResult = Start-ReleaseWatchers -Mode $Mode -PythonPath $SwitchProbePython -FixtureStatePath $FixtureStatePath -PollInterval $PollInterval -DocumentsWereRunning $DocumentsWereRunning -DocumentPollInterval $DocumentPollInterval
    $PostCommitStatus = Invoke-McpTool -Mode $Mode -PythonPath $SwitchProbePython -FixtureStatePath $FixtureStatePath -ToolName "wechat_status"
    Assert-PollStatus -Status $PostCommitStatus -ExpectedRunning $true -ExpectedDocumentsRunning $DocumentsWereRunning
    $PostCommitStatusVerified = $true
  } catch {
    $PostCommitStatusError = $_.Exception.Message
  }
  $Result = [pscustomobject]@{
    status = $(if ($PostCommitStatusVerified) { "activated" } else { "activated_poll_status_unverified" })
    releaseId = $SwitchCandidateReleaseId
    sourceCommit = $SourceCommit
    backupRoot = $BackupRoot
    previousLinkPath = $PreviousLinkPath
    backendPid = [int]$ActiveHealth.backend.pid
    backendGeneration = [int]$ActiveHealth.backend.generation
    protectedBackendGeneration = [int]$Context.phaseAProtectedHealth.backend.generation
    protectedToolCount = [int]$Context.phaseAProtectedHealth.toolCount
    supervisor = $Context.updatedManifest.validation.supervisor
    ledger = $Context.phaseALedger
    ledgerBackupPath = $LedgerBackupPath
    schemaMigrated = ([int]$BeforeLedger.schema_version -ne [int]$Context.phaseALedger.schema_version)
    phaseAWatcherFrozen = (-not [bool]$Context.phaseAStatus.background_polling -and -not [bool]$Context.phaseAStatus.tdocs_monitoring.background_polling)
    pollStart = $StartResult
    hostTransition = $HostTransition
    hostPauseWindow = $(if ($Context.phaseALedger.host_mode -eq "parked") { "No new Antigravity deliveries while v6 is running. Already pending work remains; events and batches made READY in v6 are not backfilled. A batch still OPEN at v7 promotion follows the normal v7 fanout." } else { $null })
    postCommitStatusVerified = $PostCommitStatusVerified
    postCommitStatus = $PostCommitStatus
    postCommitStatusError = $PostCommitStatusError
    manifestActiveBackend = $Context.updatedManifest.validation.activeBackend
    packageInfo = $PackageInfo
  }
  Set-JsonProperty -Object $Context -Name "activationResult" -Value $Result
  Write-JsonAtomic -Path (Join-Path $BackupRoot "activation-verification.json") -Value $Result
  return $Context
}

if ($Action -eq "Drill") {
  Invoke-Drill | ConvertTo-Json -Depth 20
  return
}

if (-not $ConfirmProductionActivation) { throw "Activate requires -ConfirmProductionActivation" }
if (-not $ConfirmTrafficQuiesced) { throw "Activate requires -ConfirmTrafficQuiesced: suspend all other WeChat Docs MCP callers until the release switch returns." }
foreach ($Required in @($CandidateReleaseId, $ExpectedCurrentReleaseId, $RouteId)) {
  if ([string]::IsNullOrWhiteSpace($Required)) { throw "Activate requires CandidateReleaseId, ExpectedCurrentReleaseId and RouteId" }
}
if ([string]::IsNullOrWhiteSpace($ProbePython)) { $ProbePython = Join-Path $ServiceRoot "releases\$CandidateReleaseId\env\Scripts\python.exe" }
$ToolkitRoot = $(if ($env:CODEX_TOOLKIT_DATA_ROOT) { $env:CODEX_TOOLKIT_DATA_ROOT } else { Join-Path $env:USERPROFILE ".codex-toolkit" })
$BrokerStatePath = Resolve-BrokerDrainStatePath -PrivateEnvPath (Join-Path $BrokerRoot "broker-private.env.json") -InheritedPath $BrokerStatePath -Explicit $BrokerStatePathExplicit -FallbackPath (Join-Path $ToolkitRoot "broker\broker-state.json")
$Context = Invoke-ReleaseSwitch -Mode Http -SwitchServiceRoot $ServiceRoot -SwitchDataRoot $DataRoot -SwitchBrokerRoot $BrokerRoot -SwitchCandidateReleaseId $CandidateReleaseId -SwitchExpectedCurrentReleaseId $ExpectedCurrentReleaseId -SwitchRouteId $RouteId -SwitchProbePython $ProbePython -FixtureStatePath "" -FailBeforePollStart:$FailBeforePollStart
$Context.activationResult | ConvertTo-Json -Depth 20
