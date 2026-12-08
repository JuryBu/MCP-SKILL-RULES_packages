[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RustExeSource,
    [Parameter(Mandatory = $true)][string]$OutputZipPath,
    [string]$VersionTag = "",
    [string]$RepoInstallDir = ""
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($VersionTag)) {
    $VersionTag = "rust-broker-" + (Get-Date -Format "yyyyMMdd-v1")
}
if ([string]::IsNullOrWhiteSpace($RepoInstallDir)) {
    $RepoInstallDir = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))) "install"
}

function Get-Sha256Hex {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

$RustExeSource = [System.IO.Path]::GetFullPath($RustExeSource)
$StartSrc = Join-Path $RepoInstallDir "Start-CodexMcpBroker.ps1"
$StopSrc = Join-Path $RepoInstallDir "Stop-CodexMcpBroker.ps1"
$StatusSrc = Join-Path $RepoInstallDir "Status-CodexMcpBroker.ps1"
$SwitchSrc = Join-Path $scriptDir "Switch-RustBrokerLive.ps1"

foreach ($f in @($RustExeSource, $StartSrc, $StopSrc, $StatusSrc, $SwitchSrc)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) {
        throw "Required package input missing: $f"
    }
}

$staging = Join-Path $env:TEMP ("rust-broker-pkg-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $staging | Out-Null

try {
    Copy-Item -LiteralPath $RustExeSource -Destination (Join-Path $staging "codex-mcp-broker.exe") -Force
    Copy-Item -LiteralPath $StartSrc -Destination (Join-Path $staging "Start-CodexMcpBroker.ps1") -Force
    Copy-Item -LiteralPath $StopSrc -Destination (Join-Path $staging "Stop-CodexMcpBroker.ps1") -Force
    Copy-Item -LiteralPath $StatusSrc -Destination (Join-Path $staging "Status-CodexMcpBroker.ps1") -Force
    Copy-Item -LiteralPath $SwitchSrc -Destination (Join-Path $staging "Switch-RustBrokerLive.ps1") -Force

    $files = [ordered]@{}
    foreach ($name in @("codex-mcp-broker.exe", "Start-CodexMcpBroker.ps1", "Stop-CodexMcpBroker.ps1", "Status-CodexMcpBroker.ps1", "Switch-RustBrokerLive.ps1")) {
        $fp = Join-Path $staging $name
        $files[$name] = [ordered]@{
            bytes = (Get-Item -LiteralPath $fp).Length
            sha256 = Get-Sha256Hex $fp
        }
    }

    $manifest = [ordered]@{
        packageVersion = $VersionTag
        createdAt = (Get-Date -Format "o")
        targetArch = "x86_64-pc-windows-msvc (static CRT)"
        engine = "rust"
        features = @(
            "streamable-http-mcp",
            "builtin-exa-key-pool",
            "builtin-sequential-thinking",
            "playwright-direct-cli-no-npx",
            "native-entry-contract-v1",
            "bounded-10mb-log-rotation",
            "dual-engine-start-stop-rollback"
        )
        trainingNotes = @(
            "Zero-compile single static binary for training machine (x86_64-pc-windows-msvc +crt-static, pure Windows system DLLs).",
            "Run Switch-RustBrokerLive.ps1 -RustExeSource .\codex-mcp-broker.exe -ServiceManifestPath <path-to-service-manifest.json> to keep non-flat <release>\install & <release>\mcps\broker layout intact.",
            "Keep broker-private.env.json untouched; supports CODEX_MCP_BROKER_ENGINE=node instant rollback or independent restore-node-broker.ps1.",
            "Watchdog adaptation: in Run-McpBrokerWatchdog.ps1 prefer optional $service.brokerExe (with optional $service.commandFragments, empty array allowed for exe) and fall back to $service.nodeExe + @($service.brokerScript); keep $service.nodeExe unchanged for downstream Node MCP backends."
        )
        watchdogAdaptationHint = [ordered]@{
            serviceManifestBrokerOptionalFields = [ordered]@{
                brokerExe = "<toolkitRoot>\mcps\broker\codex-mcp-broker.exe"
                commandFragments = @()
            }
            keepExistingField = "nodeExe (still used by Start-CodexMcpBroker.ps1 and Node MCP backends)"
            matchRule = "If brokerExe is present & file exists, match Win32_Process.ExecutablePath == brokerExe (and commandFragments if non-empty); otherwise fall back to existing nodeExe + brokerScript check."
        }
        files = $files
    }
    $manifestPath = Join-Path $staging "package-manifest.json"
    $manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

    $outParent = Split-Path -Parent ([System.IO.Path]::GetFullPath($OutputZipPath))
    New-Item -ItemType Directory -Force -Path $outParent | Out-Null
    if (Test-Path -LiteralPath $OutputZipPath) {
        Remove-Item -LiteralPath $OutputZipPath -Force
    }
    Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $OutputZipPath -CompressionLevel Optimal

    [pscustomobject]@{
        ok = $true
        versionTag = $VersionTag
        zipPath = [System.IO.Path]::GetFullPath($OutputZipPath)
        zipBytes = (Get-Item -LiteralPath $OutputZipPath).Length
        zipSha256 = Get-Sha256Hex $OutputZipPath
        manifestSha256 = Get-Sha256Hex $manifestPath
        exeSha256 = $files["codex-mcp-broker.exe"].sha256
        exeBytes = $files["codex-mcp-broker.exe"].bytes
    } | ConvertTo-Json -Depth 6
} finally {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
}
