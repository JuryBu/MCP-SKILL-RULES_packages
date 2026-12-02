function New-DrillLayout {
  param([string]$CaseRoot, [string]$Shape, [string]$SourceManifestPath, [bool]$DocumentsRunning = $true)
  $Service = Join-Path $CaseRoot "service"
  $Data = Join-Path $CaseRoot "data"
  $Broker = Join-Path $CaseRoot "broker"
  $OldReleaseId = "release-old"
  $CandidateId = "release-candidate"
  $OldRelease = Join-Path $Service "releases\$OldReleaseId"
  $Candidate = Join-Path $Service "releases\$CandidateId"
  New-Item -ItemType Directory -Path $OldRelease, $Candidate, (Join-Path $Service "pointers"), (Join-Path $Data "config"), (Join-Path $Data "state"), $Broker -Force | Out-Null
  Write-JsonAtomic -Path (Join-Path $OldRelease "service-manifest.json") -Value ([pscustomobject]@{ schemaVersion = 1; releaseId = $OldReleaseId; sourceCommit = "old-commit" })
  $Manifest = Read-Json $SourceManifestPath
  Set-JsonProperty -Object $Manifest -Name "releaseId" -Value $CandidateId
  Set-JsonProperty -Object $Manifest -Name "sourceCommit" -Value "candidate-commit"
  if ($Shape -eq "missing-validation") {
    $Manifest.PSObject.Properties.Remove("validation")
  } elseif ($Shape -eq "null-validation") {
    Set-JsonProperty -Object $Manifest -Name "validation" -Value $null
  } elseif ($Shape -eq "null-active-backend") {
    $Validation = Ensure-JsonObject -Parent $Manifest -Name "validation"
    Set-JsonProperty -Object $Validation -Name "activeBackend" -Value $null
  }
  Set-JsonProperty -Object $Manifest -Name "activated" -Value $false
  Set-JsonProperty -Object $Manifest -Name "currentSwitched" -Value $false
  Set-JsonProperty -Object $Manifest -Name "productionBrokerConnected" -Value $false
  Write-JsonAtomic -Path (Join-Path $Candidate "service-manifest.json") -Value $Manifest
  New-Item -ItemType Junction -Path (Join-Path $Service "current") -Target $OldRelease | Out-Null
  Write-JsonAtomic -Path (Join-Path $Service "pointers\active.json") -Value (New-ReleasePointer -ReleaseId $OldReleaseId -ReleasePath $OldRelease -SourceCommit "old-commit" -Activated $true -Reason "fixture")
  Write-JsonAtomic -Path (Join-Path $Service "pointers\candidate.json") -Value (New-ReleasePointer -ReleaseId $CandidateId -ReleasePath $Candidate -SourceCommit "candidate-commit" -Activated $false -Reason "fixture")
  Write-JsonAtomic -Path (Join-Path $Service "pointers\last-known-good.json") -Value (New-ReleasePointer -ReleaseId $OldReleaseId -ReleasePath $OldRelease -SourceCommit "old-commit" -Activated $true -Reason "fixture")
  Write-JsonAtomic -Path (Join-Path $Data "config\service-runtime.json") -Value ([pscustomobject]@{ schemaVersion = 1; releaseId = $OldReleaseId })
  Write-JsonAtomic -Path (Join-Path $Broker "broker-private.env.json") -Value ([pscustomobject]@{ CODEX_MCP_BROKER_CONTROL_TOKEN = "fixture-token"; CODEX_MCP_BROKER_WECHAT_DOCS_STARTUP_TIMEOUT_MS = "300000"; WECHAT_DOCS_MCP_ROOT = (Join-Path $Service "current"); WECHAT_DOCS_MCP_PYTHON = "fixture-python"; WECHAT_DOCS_MCP_AUTO_POLL = "1"; WECHAT_DOCS_MCP_POLL_INTERVAL = "5"; WECHAT_DOCS_MCP_TDOCS_AUTO_POLL = $(if ($DocumentsRunning) { "1" } else { "0" }); WECHAT_DOCS_MCP_TDOCS_POLL_INTERVAL = "42" })
  if (-not $SkipSupervisorCheck) {
    Write-JsonAtomic -Path (Join-Path $Data "state\supervisor-runtime.json") -Value ([pscustomobject]@{ pid = 7001; healthy = $true; consecutiveFailures = 0; backendPid = 5100; backendGeneration = 3 })
  }
  $FixtureStatePath = Join-Path $CaseRoot "fixture-health.json"
  Write-JsonAtomic -Path $FixtureStatePath -Value ([pscustomobject]@{
    brokerPid = 4242
    endpoints = [pscustomobject]@{
      "wechat-docs" = [pscustomobject]@{ healthy = $true; toolCount = $ExpectedCurrentToolCount; pid = 5100; generation = 3; autoPoll = $true; autoDocumentPoll = $DocumentsRunning; pollCycles = 0 }
      napcat = [pscustomobject]@{ healthy = $true; toolCount = $(if ($ExpectedProtectedToolCount -gt 0) { $ExpectedProtectedToolCount } else { 37 }); pid = 5200; generation = 2 }
    }
    supervisor = [pscustomobject]@{ pid = 7001; healthy = $true; consecutiveFailures = 0; backendPid = 5100; backendGeneration = 3 }
    toolHistory = @()
  })
  $LedgerPath = Join-Path $Data "state\events.sqlite3"
  $FixtureAction = switch ($Shape) {
    "v2-schema" { "create-v2-fixture" }
    "v6-schema" { "create-v6-fixture" }
    default { "create-release-v1-fixture" }
  }
  & $ProbePython $ProbeScript $FixtureAction --ledger $LedgerPath --route-id "route-fixture" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Fixture ledger creation failed" }
  return [pscustomobject]@{ service = $Service; data = $Data; broker = $Broker; oldReleaseId = $OldReleaseId; candidateReleaseId = $CandidateId; fixtureStatePath = $FixtureStatePath }
}

function Invoke-HostRollbackDrill {
  param([string]$Root, [ValidateSet(6, 7)][int]$StartingSchema = 6)
  $Layout = New-DrillLayout -CaseRoot (Join-Path $Root "host-rollback-v$StartingSchema") -Shape "v6-schema" -SourceManifestPath $CandidateManifestPath
  if ($StartingSchema -eq 7) {
    $LedgerPath = Join-Path $Layout.data "state\events.sqlite3"
    Invoke-FixtureMigration -PythonPath $ProbePython -LedgerPath $LedgerPath -BoundRouteId "route-fixture" -TargetSchema 7
    Switch-HostLedger -PythonPath $ProbePython -LedgerPath $LedgerPath -TargetSchema 7 | Out-Null
  }
  $Switch = @{
    Mode = "Fixture"
    SwitchServiceRoot = $Layout.service
    SwitchDataRoot = $Layout.data
    SwitchBrokerRoot = $Layout.broker
    SwitchRouteId = "route-fixture"
    SwitchProbePython = $ProbePython
    FixtureStatePath = $Layout.fixtureStatePath
  }
  $Upgrade = Invoke-ReleaseSwitch @Switch -SwitchCandidateReleaseId $Layout.candidateReleaseId -SwitchExpectedCurrentReleaseId $Layout.oldReleaseId -FixtureTargetSchema 7
  $Append = 'import sys; from wechat_docs_mcp.ledger import EventLedger; EventLedger(sys.argv[1]).ingest_event(''route-fixture'', ''after-activation-fixture'', ''text'', {''visible_text'': ''synthetic'', ''direction'': ''inbound''})'
  & $ProbePython -B -c $Append $Upgrade.ledgerPath | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not add the fixture post-activation event" }
  $Rollback = Restore-ReleaseSwitch -Context $Upgrade
  $Reupgrade = Invoke-ReleaseSwitch @Switch -SwitchCandidateReleaseId $Layout.candidateReleaseId -SwitchExpectedCurrentReleaseId $Layout.oldReleaseId -FixtureTargetSchema 7
  $Retained = [int]$Rollback.restoredLedger.events_total -eq ([int]$Upgrade.phaseALedger.events_total + 1) -and [int]$Reupgrade.phaseALedger.events_total -eq [int]$Rollback.restoredLedger.events_total
  $ExplicitRollback = $null
  if ($ExpectedCurrentToolCount -eq $ExpectedToolCount) {
    $Explicit = Invoke-ReleaseSwitch @Switch -SwitchCandidateReleaseId $Layout.oldReleaseId -SwitchExpectedCurrentReleaseId $Layout.candidateReleaseId -FixtureTargetSchema $StartingSchema
    $ExpectedHostMode = $(if ($StartingSchema -eq 6) { "parked" } else { "native" })
    $ExplicitRollback = $Explicit.activationResult.status -eq "activated" -and $Explicit.phaseALedger.host_mode -eq $ExpectedHostMode -and (Test-LedgerTransition $Reupgrade.phaseALedger $Explicit.phaseALedger)
  }
  return [pscustomobject]@{
    verified = $Rollback.verified -and $Rollback.ledgerPreserved -and -not $Rollback.ledgerRestoredExactly -and $Retained -and $Reupgrade.phaseALedger.host_mode -eq "native" -and $ExplicitRollback -ne $false
    explicitRollback = $ExplicitRollback
    postActivationEventRetained = $Retained
    schemaPath = @($Upgrade.beforeLedger.schema_version, $Upgrade.phaseALedger.schema_version, $Rollback.restoredLedger.schema_version, $Reupgrade.phaseALedger.schema_version)
  }
}

function Invoke-Drill {
  if ([string]::IsNullOrWhiteSpace($CandidateManifestPath)) { throw "Drill requires CandidateManifestPath" }
  $CandidateSourceRoot = Split-Path -Parent (Get-FullPath $CandidateManifestPath)
  if ($DrillPackageRoot) { $CandidateSourceRoot = Get-FullPath $DrillPackageRoot }
  if ([string]::IsNullOrWhiteSpace($ProbePython)) { $script:ProbePython = Join-Path $CandidateSourceRoot "env\Scripts\python.exe" }
  if (-not (Test-Path -LiteralPath $ProbePython -PathType Leaf)) { throw "Candidate Python not found: $ProbePython" }
  $CandidatePackageInfo = Get-CandidatePackageInfo -PythonPath $ProbePython -ReleasePath $CandidateSourceRoot
  Assert-CandidatePackage -PackageInfo $CandidatePackageInfo -PackageVersion $ExpectedPackageVersion
  $CandidatePackage = [pscustomobject]@{
    checked = $true
    insideRelease = [bool]$CandidatePackageInfo.inside_release
    toolCount = [int]$CandidatePackageInfo.tool_count
    ledgerSchemaVersion = [int]$CandidatePackageInfo.ledger_schema_version
    packageVersion = $CandidatePackageInfo.package_version
    antigravityBridgeAvailable = [bool]$CandidatePackageInfo.antigravity_bridge_available
  }
  if ([string]::IsNullOrWhiteSpace($DrillRoot)) { $script:DrillRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("wechat-docs-release-drill-" + [guid]::NewGuid().ToString("N")) }
  $Root = Get-FullPath $DrillRoot
  foreach ($ProtectedRoot in @((Get-FullPath $ServiceRoot), (Get-FullPath $DataRoot), (Get-FullPath $BrokerRoot))) {
    if ($Root -eq $ProtectedRoot -or $Root.StartsWith($ProtectedRoot + '\', [System.StringComparison]::OrdinalIgnoreCase)) { throw "DrillRoot must not be inside a production root" }
  }
  if (Test-Path -LiteralPath $Root) { throw "DrillRoot already exists: $Root" }
  New-Item -ItemType Directory -Path $Root | Out-Null
  $Results = @()
  foreach ($Shape in @("missing-validation", "null-validation", "null-active-backend", "v2-schema")) {
    $CaseRoot = Join-Path $Root $Shape
    $Layout = New-DrillLayout -CaseRoot $CaseRoot -Shape $Shape -SourceManifestPath $CandidateManifestPath
    $Context = Invoke-ReleaseSwitch -Mode Fixture -SwitchServiceRoot $Layout.service -SwitchDataRoot $Layout.data -SwitchBrokerRoot $Layout.broker -SwitchCandidateReleaseId $Layout.candidateReleaseId -SwitchExpectedCurrentReleaseId $Layout.oldReleaseId -SwitchRouteId "route-fixture" -SwitchProbePython $ProbePython -FixtureStatePath $Layout.fixtureStatePath -FixtureTargetSchema $CandidatePackage.ledgerSchemaVersion
    $ActivatedManifest = Read-Json (Join-Path $Layout.service "current\service-manifest.json")
    $FixtureState = Read-Json $Layout.fixtureStatePath
    $Results += [pscustomobject]@{
      case = $Shape
      activationGeneration = [int]$ActivatedManifest.validation.activeBackend.generation
      activationToolCount = [int]$ActivatedManifest.validation.activeBackend.toolCount
      activeBackendPresent = ($null -ne $ActivatedManifest.validation.activeBackend)
      activated = ($Context.activationResult.status -eq "activated")
      phaseAWatcherFrozen = [bool]$Context.activationResult.phaseAWatcherFrozen
      postCommitStatusVerified = [bool]$Context.activationResult.postCommitStatusVerified
      ledgerBackupPresent = (Test-Path -LiteralPath $Context.activationResult.ledgerBackupPath -PathType Leaf)
      schemaMigrated = [bool]$Context.activationResult.schemaMigrated
      toolHistory = $FixtureState.toolHistory
    }
  }
  $FailureRoot = Join-Path $Root "forced-health-failure"
  $FailureLayout = New-DrillLayout -CaseRoot $FailureRoot -Shape "v6-schema" -SourceManifestPath $CandidateManifestPath -DocumentsRunning $false
  $FailureCaught = $false
  try {
    Invoke-ReleaseSwitch -Mode Fixture -SwitchServiceRoot $FailureLayout.service -SwitchDataRoot $FailureLayout.data -SwitchBrokerRoot $FailureLayout.broker -SwitchCandidateReleaseId $FailureLayout.candidateReleaseId -SwitchExpectedCurrentReleaseId $FailureLayout.oldReleaseId -SwitchRouteId "route-fixture" -SwitchProbePython $ProbePython -FixtureStatePath $FailureLayout.fixtureStatePath -FixtureTargetSchema $CandidatePackage.ledgerSchemaVersion -FailFixtureHealth | Out-Null
  } catch {
    $FailureCaught = $_.Exception.Message -like "Activation failed before polling resumed and completed a verified rollback:*"
  }
  $FailureRollback = Read-Json (Get-ChildItem -LiteralPath (Join-Path $FailureLayout.data "backups") -Directory | Sort-Object Name -Descending | Select-Object -First 1 | ForEach-Object { Join-Path $_.FullName "rollback-verification.json" })
  $FailureCurrent = Get-JunctionTarget (Join-Path $FailureLayout.service "current")
  $FailureVerified = $FailureCaught -and $FailureRollback.verified -eq $true -and $null -ne $FailureRollback.candidateWatcherStopError -and (Split-Path -Leaf $FailureCurrent) -eq $FailureLayout.oldReleaseId

  $PreCommitRoot = Join-Path $Root "forced-precommit-failure"
  $PreCommitLayout = New-DrillLayout -CaseRoot $PreCommitRoot -Shape "v6-schema" -SourceManifestPath $CandidateManifestPath
  $PreCommitCaught = $false
  try {
    Invoke-ReleaseSwitch -Mode Fixture -SwitchServiceRoot $PreCommitLayout.service -SwitchDataRoot $PreCommitLayout.data -SwitchBrokerRoot $PreCommitLayout.broker -SwitchCandidateReleaseId $PreCommitLayout.candidateReleaseId -SwitchExpectedCurrentReleaseId $PreCommitLayout.oldReleaseId -SwitchRouteId "route-fixture" -SwitchProbePython $ProbePython -FixtureStatePath $PreCommitLayout.fixtureStatePath -FixtureTargetSchema $CandidatePackage.ledgerSchemaVersion -FailBeforePollStart | Out-Null
  } catch {
    $PreCommitCaught = $_.Exception.Message -like "Activation failed before polling resumed and completed a verified rollback:*"
  }
  $PreCommitRollback = Read-Json (Get-ChildItem -LiteralPath (Join-Path $PreCommitLayout.data "backups") -Directory | Sort-Object Name -Descending | Select-Object -First 1 | ForEach-Object { Join-Path $_.FullName "rollback-verification.json" })
  $PreCommitCurrent = Get-JunctionTarget (Join-Path $PreCommitLayout.service "current")
  $PreCommitVerified = $PreCommitCaught -and $PreCommitRollback.verified -eq $true -and $PreCommitRollback.ledgerRestoredExactly -eq $true -and (Split-Path -Leaf $PreCommitCurrent) -eq $PreCommitLayout.oldReleaseId
  $CandidatePackageReady = $CandidatePackage.checked -eq $true -and $CandidatePackage.insideRelease -eq $true -and $CandidatePackage.toolCount -eq $ExpectedToolCount
  $HostRollback = $(if ($CandidatePackage.ledgerSchemaVersion -eq 7) { Invoke-HostRollbackDrill -Root $Root } else { $null })
  $HostRollbackVerified = $null -eq $HostRollback -or $HostRollback.verified
  $SameSchemaRollback = $(if ($DrillSameSchemaRollback -and $CandidatePackage.ledgerSchemaVersion -eq 7) { Invoke-HostRollbackDrill -Root $Root -StartingSchema 7 } else { $null })
  $SameSchemaRollbackVerified = -not $DrillSameSchemaRollback -or ($null -ne $SameSchemaRollback -and $SameSchemaRollback.verified)
  $Summary = [pscustomobject]@{
    status = $(if ($FailureVerified -and $PreCommitVerified -and $CandidatePackageReady -and $HostRollbackVerified -and $SameSchemaRollbackVerified -and @($Results | Where-Object { -not $_.activated -or -not $_.phaseAWatcherFrozen -or -not $_.postCommitStatusVerified -or -not $_.ledgerBackupPresent }).Count -eq 0) { "READY_FOR_ACTIVATION" } else { "DRILL_FAILED" })
    drillRoot = $Root
    candidatePackage = $CandidatePackage
    successfulCases = $Results
    forcedFailure = [pscustomobject]@{ caught = $FailureCaught; rollbackVerified = [bool]$FailureRollback.verified; candidateWatcherUnavailable = ($null -ne $FailureRollback.candidateWatcherStopError); currentReleaseId = Split-Path -Leaf $FailureCurrent }
    forcedPreCommitFailure = [pscustomobject]@{ caught = $PreCommitCaught; rollbackVerified = [bool]$PreCommitRollback.verified; ledgerRestoredExactly = [bool]$PreCommitRollback.ledgerRestoredExactly; currentReleaseId = Split-Path -Leaf $PreCommitCurrent }
    hostRollbackFixture = $HostRollback
    sameSchemaRollbackFixture = $SameSchemaRollback
    productionTouched = $false
  }
  Write-JsonAtomic -Path (Join-Path $Root "drill-summary.json") -Value $Summary
  return $Summary
}
