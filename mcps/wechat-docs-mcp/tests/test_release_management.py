from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from ops.release_probe import parse_arguments
from wechat_docs_mcp.ledger import EventLedger


PACKAGE_ROOT = Path(__file__).resolve().parents[1]
RELEASE_SCRIPT = PACKAGE_ROOT / "ops" / "manage-wechat-docs-release.ps1"
PROBE_SCRIPT = PACKAGE_ROOT / "ops" / "release_probe.py"
POWERSHELL = shutil.which("powershell") or shutil.which("powershell.exe")


def run_process(
    arguments: list[str],
    timeout: int = 60,
    extra_environment: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    keys = ("SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "COMSPEC", "TEMP", "TMP")
    environment = {name: os.environ[name] for name in keys if name in os.environ}
    with tempfile.TemporaryDirectory() as data_root:
        environment.update(
            PYTHONPATH=str(PACKAGE_ROOT / "src"),
            PYTHONDONTWRITEBYTECODE="1",
            PYTHONUTF8="1",
            USERPROFILE=data_root,
            HOME=data_root,
            APPDATA=data_root,
            LOCALAPPDATA=data_root,
            PSModuleAnalysisCachePath=str(Path(data_root) / "module-analysis-cache"),
            WECHAT_DOCS_MCP_DATA_ROOT=data_root,
            CODEX_TOOLKIT_DATA_ROOT=data_root,
        )
        environment.update(extra_environment or {})
        return subprocess.run(
            arguments,
            cwd=PACKAGE_ROOT,
            env=environment,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )


class ReleaseProbeTests(unittest.TestCase):
    @unittest.skipUnless(POWERSHELL, "requires PowerShell")
    def test_antigravity_worker_drain_checks_runtime_boolean_without_breaking_v6(self) -> None:
        script = r"""
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tokens = $null
$issues = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:RELEASE_TEST_PS1, [ref]$tokens, [ref]$issues)
if ($issues.Count) { throw 'release script syntax error' }
$function = $ast.Find({ param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-AntigravityWakeIdle'
}, $true)
. ([scriptblock]::Create($function.Extent.Text))
if (-not (Test-AntigravityWakeIdle ([pscustomobject]@{}))) { throw 'v6 must be supported' }
$state = [pscustomobject]@{ wake_notifiers = [pscustomobject]@{ antigravity = [pscustomobject]@{ worker_active = $true } } }
if (Test-AntigravityWakeIdle $state) { throw 'busy wake worker accepted' }
$state.wake_notifiers.antigravity.worker_active = $false
if (-not (Test-AntigravityWakeIdle $state)) { throw 'idle wake worker rejected' }
$state.wake_notifiers.antigravity.worker_active = 'unknown'
try { Test-AntigravityWakeIdle $state; throw 'invalid state was accepted' } catch {
  if ($_.Exception.Message -ne 'Antigravity wake drain state is unknown') { throw }
}
Write-Output 'WAKE_WORKER_DRAIN_CONTRACT_OK'
exit 0
"""
        result = run_process(
            [POWERSHELL, "-NoProfile", "-NonInteractive", "-Command", script],
            extra_environment={"RELEASE_TEST_PS1": str(RELEASE_SCRIPT)},
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("WAKE_WORKER_DRAIN_CONTRACT_OK", result.stdout)

    def test_base64_arguments_preserve_json_property_names(self) -> None:
        encoded = "eyJ0aW1lb3V0Ijo2NS4wLCJmb3JjZV9yZWZyZXNoIjp0cnVlfQ=="
        self.assertEqual(
            {"timeout": 65.0, "force_refresh": True},
            parse_arguments("{}", encoded),
        )

    def test_fixture_and_read_only_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            ledger = Path(temporary_directory) / "含 # 与 % 字符" / "events.sqlite3"
            created = run_process(
                [
                    sys.executable,
                    str(PROBE_SCRIPT),
                    "create-fixture",
                    "--ledger",
                    str(ledger),
                    "--route-id",
                    "route-test",
                ]
            )
            self.assertEqual(0, created.returncode, created.stderr)
            self.assertEqual(
                {
                    "active_wakes": 0,
                    "active_wakes_total": 0,
                    "events": 1,
                    "events_total": 1,
                    "expected_legacy_subscriptions": 0,
                    "pending": 0,
                    "pending_subscriptions": 0,
                    "pending_subscriptions_total": 0,
                    "pending_total": 0,
                    "route_subscription_expected": 0,
                    "routes": 0,
                    "schema_version": 1,
                    "subscriptions": 0,
                    "subscriptions_total": 0,
                    "wakes": 1,
                    "wakes_total": 1,
                },
                json.loads(created.stdout),
            )

            snapshot = run_process(
                [
                    sys.executable,
                    str(PROBE_SCRIPT),
                    "ledger-state",
                    "--ledger",
                    str(ledger),
                    "--route-id",
                    "route-test",
                ]
            )
            self.assertEqual(0, snapshot.returncode, snapshot.stderr)
            self.assertEqual(json.loads(created.stdout), json.loads(snapshot.stdout))

    def test_v2_snapshot_counts_subscription_deliveries(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            path = Path(temporary_directory) / "events.sqlite3"
            ledger = EventLedger(path)
            ledger.register_route("route-v2", profile="test", state="active")
            ledger.register_subscription(
                "route-v2", "conversation-a", 1, subscription_id="subscription-a"
            )
            ledger.register_subscription(
                "route-v2", "conversation-b", 1, subscription_id="subscription-b"
            )
            event = ledger.ingest_event("route-v2", "fingerprint-v2", "text", {"text": "safe"})
            wake = ledger.get_active_wake("subscription-a")
            self.assertIsNotNone(wake)
            ledger.ack("subscription-a", 1, wake["wake_id"], [event["event_id"]])

            snapshot = run_process(
                [
                    sys.executable,
                    str(PROBE_SCRIPT),
                    "ledger-state",
                    "--ledger",
                    str(path),
                    "--route-id",
                    "route-v2",
                ]
            )
            self.assertEqual(0, snapshot.returncode, snapshot.stderr)
            snapshot_state = json.loads(snapshot.stdout)
            business_state_sha256 = snapshot_state.pop("business_state_sha256")
            self.assertEqual(64, len(business_state_sha256))
            self.assertEqual(
                {
                    "active_wakes": 1,
                    "active_wakes_total": 1,
                    "events": 1,
                    "events_total": 1,
                    "executing_drafts": 0,
                    "expected_legacy_subscriptions": 0,
                    "host_mode": "native",
                    "pending": 1,
                    "pending_subscriptions": 1,
                    "pending_subscriptions_total": 1,
                    "pending_total": 1,
                    "routes": 1,
                    "schema_version": 7,
                    "subscriptions": 2,
                    "subscriptions_total": 2,
                    "wakes": 2,
                    "wakes_total": 2,
                },
                snapshot_state,
            )

    def test_ledger_state_hash_detects_delivery_state_swaps(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            path = Path(temporary_directory) / "events.sqlite3"
            ledger = EventLedger(path)
            ledger.register_route("route-hash", profile="test", state="active")
            ledger.register_subscription(
                "route-hash",
                "conversation-hash",
                1,
                subscription_id="subscription-hash",
            )
            first = ledger.ingest_event("route-hash", "fingerprint-first", "text", {"text": "one"})
            second = ledger.ingest_event("route-hash", "fingerprint-second", "text", {"text": "two"})
            wake = ledger.get_active_wake("subscription-hash")
            self.assertIsNotNone(wake)
            ledger.ack("subscription-hash", 1, wake["wake_id"], [first["event_id"]])

            before = json.loads(
                run_process(
                    [
                        sys.executable,
                        str(PROBE_SCRIPT),
                        "ledger-state",
                        "--ledger",
                        str(path),
                        "--route-id",
                        "route-hash",
                    ]
                ).stdout
            )
            connection = sqlite3.connect(path)
            try:
                connection.execute(
                    "UPDATE event_deliveries SET state='PENDING',acked_at=NULL WHERE event_id=?",
                    (first["event_id"],),
                )
                connection.execute(
                    "UPDATE event_deliveries SET state='ACKED',acked_at=? WHERE event_id=?",
                    ("2026-08-22T00:00:00+00:00", second["event_id"]),
                )
                connection.commit()
            finally:
                connection.close()
            after = json.loads(
                run_process(
                    [
                        sys.executable,
                        str(PROBE_SCRIPT),
                        "ledger-state",
                        "--ledger",
                        str(path),
                        "--route-id",
                        "route-hash",
                    ]
                ).stdout
            )

            self.assertNotEqual(before["business_state_sha256"], after["business_state_sha256"])
            before.pop("business_state_sha256")
            after.pop("business_state_sha256")
            self.assertEqual(before, after)

    def test_online_backup_is_complete_and_refuses_overwrite(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            source = root / "source.sqlite3"
            backup = root / "backup" / "events.sqlite3"
            ledger = EventLedger(source)
            ledger.register_route("route-backup", profile="test", state="active")
            result = run_process(
                [
                    sys.executable,
                    str(PROBE_SCRIPT),
                    "backup-ledger",
                    "--source",
                    str(source),
                    "--destination",
                    str(backup),
                ]
            )
            self.assertEqual(0, result.returncode, result.stderr)
            self.assertEqual("ok", json.loads(result.stdout)["integrity"])
            copied = EventLedger(backup)
            self.assertEqual("route-backup", copied.get_route("route-backup")["route_id"])
            duplicate = run_process(
                [
                    sys.executable,
                    str(PROBE_SCRIPT),
                    "backup-ledger",
                    "--source",
                    str(source),
                    "--destination",
                    str(backup),
                ]
            )
            self.assertNotEqual(0, duplicate.returncode)
            ledger.register_route("route-after-backup", profile="test", state="active")
            restored = run_process(
                [
                    sys.executable,
                    str(PROBE_SCRIPT),
                    "restore-ledger",
                    "--source",
                    str(backup),
                    "--destination",
                    str(source),
                ]
            )
            self.assertNotEqual(0, restored.returncode)
            self.assertIn("requires an unused destination", restored.stderr)
            connection = sqlite3.connect(source)
            try:
                route_ids = {row[0] for row in connection.execute("SELECT route_id FROM routes")}
            finally:
                connection.close()
            self.assertEqual({"route-backup", "route-after-backup"}, route_ids)
            recovery = root / "recovery.sqlite3"
            copied = run_process(
                [sys.executable, str(PROBE_SCRIPT), "restore-ledger", "--source", str(backup), "--destination", str(recovery)]
            )
            self.assertEqual(0, copied.returncode, copied.stderr)
            self.assertEqual("ok", json.loads(copied.stdout)["integrity"])
            connection = sqlite3.connect(recovery)
            try:
                self.assertEqual([("route-backup",)], connection.execute("SELECT route_id FROM routes").fetchall())
            finally:
                connection.close()

    def test_package_probe_resolves_inside_expected_root(self) -> None:
        result = run_process(
            [
                sys.executable,
                str(PROBE_SCRIPT),
                "package-info",
                "--expected-root",
                str(PACKAGE_ROOT),
            ]
        )
        self.assertEqual(0, result.returncode, result.stderr)
        package = json.loads(result.stdout)
        self.assertTrue(package["inside_release"])
        self.assertEqual(51, package["tool_count"])
        self.assertEqual(7, package["ledger_schema_version"])
        self.assertEqual("0.8.2", package["package_version"])
        self.assertTrue(package["antigravity_bridge_available"])
        self.assertEqual([], package["missing_bridge_files"])

    @unittest.skipUnless(POWERSHELL, "requires PowerShell")
    def test_release_controls_preserve_cold_start_and_validate_without_candidate_health(self) -> None:
        script = r"""
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tokens = $null
$issues = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:RELEASE_TEST_PS1, [ref]$tokens, [ref]$issues)
if ($issues.Count) { throw ($issues.Message -join '; ') }
$needed = @('Get-EndpointStartupTimeoutKey', 'Get-StartupSeconds', 'Get-StartupTimeoutPlan',
    'Resolve-BrokerDrainStatePath', 'Invoke-BackendReload', 'Assert-CandidatePackage')
foreach ($entry in $ast.FindAll({ param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in $needed
}, $true)) { . ([scriptblock]::Create($entry.Extent.Text)) }
function Expect([bool]$condition, [string]$reason) { if (-not $condition) { throw $reason } }
$configured = [pscustomobject]@{ CODEX_MCP_BROKER_WECHAT_DOCS_STARTUP_TIMEOUT_MS = '300000' }
$kept = Get-StartupTimeoutPlan $configured 'wechat-docs' 15 $false
Expect (-not $kept.writeSetting -and $kept.candidateSeconds -eq 300 -and $kept.waitSeconds -eq 300) 'Existing 300s was not preserved'
$explicit = Get-StartupTimeoutPlan $configured 'wechat-docs' 25 $true
Expect ($explicit.writeSetting -and $explicit.candidateSeconds -eq 25 -and $explicit.waitSeconds -eq 300) 'Rollback budget lost the original 300s'
$missing = Get-StartupTimeoutPlan ([pscustomobject]@{}) 'wechat-docs' 15 $false
Expect ($missing.writeSetting -and $missing.candidateSeconds -eq 15) 'Missing key did not use the default'
function Read-Json([string]$Path) {
  return [pscustomobject]@{ CODEX_MCP_BROKER_STATE = 'fixture-private-state'; CODEX_MCP_BROKER_CONTROL_TOKEN = 'fixture-token' }
}
Expect ((Resolve-BrokerDrainStatePath 'fixture' 'inherited' $false 'fallback') -eq 'fixture-private-state') 'Private path was not preferred'
Expect ((Resolve-BrokerDrainStatePath 'fixture' 'explicit' $true 'fallback') -eq 'explicit') 'Explicit path was not respected'
$ExpectedToolCount = 51
$ExpectedSchemaVersion = 7
$package = [pscustomobject]@{ inside_release = $true; tool_count = 51; ledger_schema_version = 7; package_version = '0.8.0'; antigravity_bridge_available = $true; missing_bridge_files = @() }
Assert-CandidatePackage -PackageInfo $package
function Reject-Package($value, [string]$match) {
  try { Assert-CandidatePackage -PackageInfo $value } catch {
    if ($_.Exception.Message -like $match) { return }
    throw
  }
  throw 'Unexpected package accepted'
}
$package.antigravity_bridge_available = $false
Reject-Package $package '*fixed Antigravity bridge files*'
$package.antigravity_bridge_available = $true
$package.package_version = '0.8.1'
Reject-Package $package '*package version*'
Assert-CandidatePackage -PackageInfo $package -PackageVersion '0.8.1'
$package.package_version = '0.8.0'
Assert-CandidatePackage -PackageInfo $package -PackageVersion '0.8.0'
$package.package_version = '0.7.0'
Reject-Package $package '*package version*'
$package.ledger_schema_version = 6
Reject-Package $package '*ledger schema*'
$ExpectedSchemaVersion = 6
Assert-CandidatePackage -PackageInfo $package

$BrokerBaseUrl = 'http://fixture.invalid'
$TimeoutSeconds = 60
$calls = [System.Collections.Generic.List[string]]::new()
function Get-EndpointHealth { throw 'Reload must not probe or start the failing candidate' }
function Invoke-RestMethod($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec) {
  $calls.Add("$Method $Uri")
  if ($Uri -eq "$BrokerBaseUrl/health") { return [pscustomobject]@{ pid = 4242 } }
  if ($Uri -eq "$BrokerBaseUrl/__control/reload-backend" -and ($Body | ConvertFrom-Json).endpoint -eq 'wechat-docs') {
    return [pscustomobject]@{ ok = $true; brokerPid = 4242; endpoint = 'wechat-docs'; after = [pscustomobject]@{ connected = $false } }
  }
  throw 'Unexpected HTTP request'
}
$closed = Invoke-BackendReload -Mode Http -Name 'wechat-docs' -PrivateEnvPath 'fixture' -TargetToolCount 51
Expect ($closed.ok -and $calls.Count -eq 2 -and $calls[0] -like 'Get */health') 'Scoped close was not independent of candidate health'
Write-Output 'release controls verified'
exit 0
"""
        result = run_process(
            [str(POWERSHELL), "-NoProfile", "-NonInteractive", "-Command", script],
            extra_environment={"RELEASE_TEST_PS1": str(RELEASE_SCRIPT)},
        )
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual("release controls verified", result.stdout.strip())


@unittest.skipUnless(os.name == "nt" and POWERSHELL, "Windows PowerShell and Junctions required")
class ReleaseManagerDrillTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.manifest = self.root / "candidate-manifest.json"
        self.manifest.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "releaseId": "candidate-source",
                    "sourceCommit": "candidate-source-commit",
                    "activated": False,
                    "validation": {"unitTests": "fixture"},
                }
            ),
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_drill_uses_two_phase_polling_and_verifies_precommit_rollbacks(self) -> None:
        drill_root = self.root / "drill"
        result = run_process(
            [
                str(POWERSHELL),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(RELEASE_SCRIPT),
                "-Action",
                "Drill",
                "-DrillRoot",
                str(drill_root),
                "-CandidateManifestPath",
                str(self.manifest),
                "-DrillPackageRoot",
                str(PACKAGE_ROOT),
                "-ProbePython",
                sys.executable,
                "-ServiceRoot",
                str(self.root / "protected-service"),
                "-DataRoot",
                str(self.root / "protected-data"),
                "-BrokerRoot",
                str(self.root / "protected-broker"),
                "-TimeoutSeconds",
                "5",
                "-StartupProbeTimeoutSeconds",
                "25",
                "-ExpectedPackageVersion",
                "0.8.2",
                "-SkipSupervisorCheck",
                "-DrillSameSchemaRollback",
            ],
            timeout=120,
        )
        self.assertEqual(0, result.returncode, result.stderr)
        summary = json.loads(result.stdout)
        self.assertEqual("READY_FOR_ACTIVATION", summary["status"])
        self.assertFalse(summary["productionTouched"])
        self.assertEqual(4, len(summary["successfulCases"]))
        self.assertTrue(all(case["activeBackendPresent"] for case in summary["successfulCases"]))
        self.assertTrue(all(case["activationToolCount"] == 51 for case in summary["successfulCases"]))
        self.assertTrue(all(case["activated"] for case in summary["successfulCases"]))
        self.assertTrue(all(case["phaseAWatcherFrozen"] for case in summary["successfulCases"]))
        self.assertTrue(all(case["postCommitStatusVerified"] for case in summary["successfulCases"]))
        self.assertTrue(all(case["ledgerBackupPresent"] for case in summary["successfulCases"]))
        self.assertIn("v2-schema", {case["case"] for case in summary["successfulCases"]})
        self.assertTrue(all(case["schemaMigrated"] for case in summary["successfulCases"]))
        self.assertTrue(summary["forcedFailure"]["caught"])
        self.assertTrue(summary["forcedFailure"]["rollbackVerified"])
        self.assertTrue(summary["forcedFailure"]["candidateWatcherUnavailable"])
        self.assertEqual("release-old", summary["forcedFailure"]["currentReleaseId"])
        self.assertTrue(summary["forcedPreCommitFailure"]["caught"])
        self.assertTrue(summary["forcedPreCommitFailure"]["rollbackVerified"])
        self.assertTrue(summary["forcedPreCommitFailure"]["ledgerRestoredExactly"])
        self.assertEqual("release-old", summary["forcedPreCommitFailure"]["currentReleaseId"])
        self.assertEqual(
            {
                "verified": True,
                "explicitRollback": True,
                "postActivationEventRetained": True,
                "schemaPath": [6, 7, 6, 7],
            },
            summary["hostRollbackFixture"],
        )
        self.assertEqual(
            {
                "verified": True,
                "explicitRollback": True,
                "postActivationEventRetained": True,
                "schemaPath": [7, 7, 7, 7],
            },
            summary["sameSchemaRollbackFixture"],
        )
        for case in summary["successfulCases"]:
            tools = [entry["tool"] for entry in case["toolHistory"]]
            self.assertLess(tools.index("tdocs_monitor_poll_stop"), tools.index("tdocs_monitor_poll_start"))
            self.assertEqual(
                42.0,
                next(entry["result"]["interval"] for entry in case["toolHistory"]
                     if entry["tool"] == "tdocs_monitor_poll_start"),
            )

        missing_validation = json.loads(
            (drill_root / "missing-validation" / "service" / "releases" / "release-candidate" / "service-manifest.json").read_text(encoding="utf-8")
        )
        null_validation = json.loads(
            (drill_root / "null-validation" / "service" / "releases" / "release-candidate" / "service-manifest.json").read_text(encoding="utf-8")
        )
        null_active_backend = json.loads(
            (drill_root / "null-active-backend" / "service" / "releases" / "release-candidate" / "service-manifest.json").read_text(encoding="utf-8")
        )
        self.assertEqual(51, missing_validation["validation"]["activeBackend"]["toolCount"])
        self.assertEqual(51, null_validation["validation"]["activeBackend"]["toolCount"])
        self.assertEqual(51, null_active_backend["validation"]["activeBackend"]["toolCount"])
        self.assertIsNone(missing_validation["validation"]["supervisor"])
        self.assertFalse((drill_root / "missing-validation" / "data" / "state" / "supervisor-runtime.json").exists())

        for case_name in ("missing-validation", "null-validation", "null-active-backend", "v2-schema"):
            case_root = drill_root / case_name
            active = json.loads((case_root / "service" / "pointers" / "active.json").read_text(encoding="utf-8"))
            last_known_good = json.loads(
                (case_root / "service" / "pointers" / "last-known-good.json").read_text(encoding="utf-8")
            )
            self.assertEqual("release-candidate", active["releaseId"])
            self.assertEqual("release-candidate", last_known_good["releaseId"])
            private_env = json.loads((case_root / "broker" / "broker-private.env.json").read_text(encoding="utf-8"))
            self.assertEqual("25000", private_env["CODEX_MCP_BROKER_WECHAT_DOCS_STARTUP_TIMEOUT_MS"])
            runtime = json.loads((case_root / "data" / "config" / "service-runtime.json").read_text(encoding="utf-8"))
            self.assertEqual("1", runtime["environment"]["WECHAT_DOCS_MCP_AUTO_POLL"])
            self.assertEqual("1", runtime["environment"]["WECHAT_DOCS_MCP_TDOCS_AUTO_POLL"])
            backup = next((case_root / "data" / "backups").glob("*/broker-private.env.json"))
            self.assertEqual("300000", json.loads(backup.read_text(encoding="utf-8"))["CODEX_MCP_BROKER_WECHAT_DOCS_STARTUP_TIMEOUT_MS"])
            self.assertFalse(list((case_root / "service").glob("current.next-*")))
            connection = sqlite3.connect(case_root / "data" / "state" / "events.sqlite3")
            try:
                self.assertEqual(
                    "7",
                    connection.execute(
                        "SELECT value FROM schema_meta WHERE key='schema_version'"
                    ).fetchone()[0],
                )

                self.assertEqual("ok", connection.execute("PRAGMA integrity_check").fetchone()[0])
            finally:
                connection.close()

        for case_name in ("forced-health-failure", "forced-precommit-failure"):
            case_root = drill_root / case_name
            active = json.loads((case_root / "service" / "pointers" / "active.json").read_text(encoding="utf-8"))
            last_known_good = json.loads(
                (case_root / "service" / "pointers" / "last-known-good.json").read_text(encoding="utf-8")
            )
            self.assertEqual("release-old", active["releaseId"])
            self.assertEqual("release-old", last_known_good["releaseId"])
            private_env = case_root / "broker" / "broker-private.env.json"
            backup = next((case_root / "data" / "backups").glob("*/broker-private.env.json"))
            self.assertEqual(backup.read_bytes(), private_env.read_bytes())
            self.assertEqual("300000", json.loads(backup.read_text(encoding="utf-8"))["CODEX_MCP_BROKER_WECHAT_DOCS_STARTUP_TIMEOUT_MS"])
            runtime_backup = backup.parent / "service-runtime.json"
            self.assertEqual(runtime_backup.read_bytes(), (case_root / "data" / "config" / "service-runtime.json").read_bytes())
            self.assertFalse(list((case_root / "service").glob("current.next-*")))
            rollback_files = list((case_root / "data" / "backups").glob("*/rollback-verification.json"))
            self.assertEqual(1, len(rollback_files))
            rollback = json.loads(rollback_files[0].read_text(encoding="utf-8"))
            self.assertTrue(rollback["verified"])
            self.assertTrue(rollback["protectedBackendStable"])
            self.assertTrue(rollback["ledgerRestoredExactly"])
            self.assertTrue(rollback["ledgerPreserved"])
            self.assertTrue(Path(rollback["ledgerBackupPath"]).is_file())
        stopped_fixture = json.loads((drill_root / "forced-health-failure" / "fixture-health.json").read_text(encoding="utf-8"))
        self.assertFalse(stopped_fixture["endpoints"]["wechat-docs"]["autoDocumentPoll"])

    def test_release_reads_post_migration_ledger_after_status(self) -> None:
        script = RELEASE_SCRIPT.read_text(encoding="utf-8")
        status_call = script.index(
            '$PhaseAStatus = Invoke-McpTool -Mode $Mode -PythonPath $SwitchProbePython '
            '-FixtureStatePath $FixtureStatePath -ToolName "wechat_status"'
        )
        ledger_snapshot = script.index(
            "$AfterLedger = Get-LedgerState -PythonPath $SwitchProbePython"
        )
        self.assertLess(status_call, ledger_snapshot)

    def test_drill_rejects_missing_candidate_python(self) -> None:
        drill_root = self.root / "missing-python-drill"
        result = run_process(
            [
                str(POWERSHELL),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(RELEASE_SCRIPT),
                "-Action",
                "Drill",
                "-DrillRoot",
                str(drill_root),
                "-CandidateManifestPath",
                str(self.manifest),
                "-ServiceRoot",
                str(self.root / "protected-service"),
                "-DataRoot",
                str(self.root / "protected-data"),
                "-BrokerRoot",
                str(self.root / "protected-broker"),
            ]
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("Candidate Python not found", result.stderr)
        self.assertFalse(drill_root.exists())

    def test_activate_requires_explicit_confirmation(self) -> None:
        result = run_process(
            [
                str(POWERSHELL),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(RELEASE_SCRIPT),
                "-Action",
                "Activate",
                "-ServiceRoot",
                str(self.root / "service"),
                "-DataRoot",
                str(self.root / "data"),
                "-BrokerRoot",
                str(self.root / "broker"),
            ]
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("ConfirmProductionActivation", result.stderr)
        self.assertFalse((self.root / "service").exists())
        self.assertFalse((self.root / "data").exists())
        self.assertFalse((self.root / "broker").exists())

    def test_legacy_tool_count_remains_explicit_and_activation_requires_quiescence(self) -> None:
        result = run_process(
            [
                str(POWERSHELL), "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                str(RELEASE_SCRIPT), "-Action", "Activate", "-ExpectedCurrentToolCount", "50",
                "-ExpectedToolCount", "51", "-ConfirmProductionActivation",
            ]
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("ConfirmTrafficQuiesced", result.stderr)

    def test_timeout_contract_accepts_300_and_rejects_above_900(self) -> None:
        accepted = run_process(
            [
                str(POWERSHELL),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(RELEASE_SCRIPT),
                "-Action",
                "Activate",
                "-TimeoutSeconds",
                "300",
                "-StartupProbeTimeoutSeconds",
                "300",
            ]
        )
        self.assertNotEqual(0, accepted.returncode)
        self.assertIn("ConfirmProductionActivation", accepted.stderr)
        self.assertNotIn("TimeoutSeconds", accepted.stderr.split("ConfirmProductionActivation")[0])

        rejected = run_process(
            [
                str(POWERSHELL),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(RELEASE_SCRIPT),
                "-Action",
                "Activate",
                "-TimeoutSeconds",
                "901",
            ]
        )
        self.assertNotEqual(0, rejected.returncode)
        self.assertIn("TimeoutSeconds", rejected.stderr)
        self.assertNotIn("ConfirmProductionActivation", rejected.stderr)

    def test_http_wait_budgets_cover_backend_startup_timeout(self) -> None:
        script = RELEASE_SCRIPT.read_text(encoding="utf-8")
        self.assertIn(
            '-TimeoutSec ($StartupProbeTimeoutSeconds + 5)',
            script,
        )
        self.assertIn(
            '[Math]::Max($TimeoutSeconds, $StartupProbeTimeoutSeconds + 5)',
            script,
        )
        self.assertIn(
            '[Math]::Max($TimeoutSeconds, $StartupProbeTimeoutSeconds + 45)',
            script,
        )


if __name__ == "__main__":
    unittest.main()
