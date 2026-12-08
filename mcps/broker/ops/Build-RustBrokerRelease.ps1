[CmdletBinding()]
param(
    [string]$RustProjectDir = "",
    [string]$TargetDir = "",
    [switch]$Online
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($RustProjectDir)) {
    $RustProjectDir = Join-Path (Split-Path -Parent $scriptDir) "rust"
}
if ([string]::IsNullOrWhiteSpace($TargetDir)) {
    $TargetDir = Join-Path $env:TEMP "rust-broker-target"
}

$RustProjectDir = [System.IO.Path]::GetFullPath($RustProjectDir)
$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $RustProjectDir "..\..\.."))
$UserHome = [System.IO.Path]::GetFullPath($env:USERPROFILE)
$Sysroot = [System.IO.Path]::GetFullPath((& rustc --print sysroot).Trim())

$remaps = @(
    "$RustProjectDir=/src/broker",
    "$($RustProjectDir.Replace('\','/'))=/src/broker",
    "$RepoRoot=/src/repo",
    "$($RepoRoot.Replace('\','/'))=/src/repo",
    "$UserHome=/home/user",
    "$($UserHome.Replace('\','/'))=/home/user",
    "$Sysroot=/rust/sysroot",
    "$($Sysroot.Replace('\','/'))=/rust/sysroot"
)

$flags = @("-C", "target-feature=+crt-static", "-C", "link-arg=/Brepro")
foreach ($r in $remaps) {
    $flags += "--remap-path-prefix=$r"
}

$prevTargetDir = [Environment]::GetEnvironmentVariable("CARGO_TARGET_DIR", "Process")
$prevRustflags = [Environment]::GetEnvironmentVariable("RUSTFLAGS", "Process")
$prevEncodedRustflags = [Environment]::GetEnvironmentVariable("CARGO_ENCODED_RUSTFLAGS", "Process")

[Environment]::SetEnvironmentVariable("CARGO_TARGET_DIR", $TargetDir, "Process")
[Environment]::SetEnvironmentVariable("RUSTFLAGS", $null, "Process")
[Environment]::SetEnvironmentVariable("CARGO_ENCODED_RUSTFLAGS", ($flags -join [char]0x1f), "Process")

Write-Host "Building release binary with sanitized paths and static CRT..."
Push-Location $RustProjectDir
try {
    $cargoArgs = @("build", "--release", "--locked")
    if (-not $Online) { $cargoArgs += "--offline" }
    & cargo @cargoArgs
    if ($LASTEXITCODE -ne 0) {
        throw "cargo build --release failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
    [Environment]::SetEnvironmentVariable("CARGO_TARGET_DIR", $prevTargetDir, "Process")
    [Environment]::SetEnvironmentVariable("RUSTFLAGS", $prevRustflags, "Process")
    [Environment]::SetEnvironmentVariable("CARGO_ENCODED_RUSTFLAGS", $prevEncodedRustflags, "Process")
}

$exe = Join-Path $TargetDir "release\codex-mcp-broker.exe"
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "Built binary not found: $exe"
}

# Scan final binary (UTF-8 & UTF-16LE) for private path leaks
$bytes = [System.IO.File]::ReadAllBytes($exe)
$utf8 = [System.Text.Encoding]::UTF8.GetString($bytes)
$utf16 = [System.Text.Encoding]::Unicode.GetString($bytes)
$repoParent = Split-Path -Parent $RepoRoot
$repoParentLeaf = Split-Path -Leaf $repoParent
$repoGrandParentLeaf = Split-Path -Leaf (Split-Path -Parent $repoParent)
$privateTokens = @(
    $UserHome,
    $UserHome.Replace('\', '/'),
    $env:USERNAME,
    $repoParentLeaf,
    $repoGrandParentLeaf,
    $Sysroot
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique

$leaks = @()
foreach ($tok in $privateTokens) {
    if ($utf8.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $leaks += "UTF8:$tok"
    }
    if ($utf16.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $leaks += "UTF16:$tok"
    }
}

$sha = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
[pscustomobject]@{
    ok = ($leaks.Count -eq 0)
    exe = $exe
    bytes = $bytes.Length
    sizeMB = [Math]::Round($bytes.Length / 1MB, 2)
    sha256 = $sha
    privateLeaks = $leaks
} | ConvertTo-Json -Depth 5

if ($leaks.Count -gt 0) {
    throw "Private path leaks detected in binary: $($leaks -join ', ')"
}
