param(
    [string]$BinaryPath = "",
    [string]$GeminiHome = (Join-Path $env:USERPROFILE ".gemini"),
    [string]$HookName = "antigravity-media-guard",
    [switch]$Offline,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

function Get-FileSha256Hex([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Write-Utf8NoBomAtomic([string]$TargetPath, [string]$Content) {
    $dir = Split-Path -Parent $TargetPath
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $tmp = Join-Path $dir (".$(Split-Path -Leaf $TargetPath).tmp.$PID")
    try {
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($tmp, ($Content -replace "`r`n", "`n"), $utf8NoBom)
        if ((Get-Item -LiteralPath $tmp).Length -le 0) {
            throw "Refusing to replace $TargetPath with empty temp file."
        }
        Move-Item -LiteralPath $tmp -Destination $TargetPath -Force
    } finally {
        if (Test-Path -LiteralPath $tmp) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$crateDir = Split-Path -Parent $scriptDir
if ([string]::IsNullOrWhiteSpace($BinaryPath)) {
    $targetDir = Join-Path $env:TEMP "agy-media-guard-target"
    Write-Host "Building release binary into $targetDir ..."
    $env:CARGO_TARGET_DIR = $targetDir
    $manifestPath = Join-Path $crateDir "Cargo.toml"
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & cargo build --release --offline --manifest-path $manifestPath
    $rc = $LASTEXITCODE
    if ($rc -ne 0 -and -not $Offline) {
        Write-Host "Offline cargo build failed (rc=$rc); retrying online ..."
        & cargo build --release --manifest-path $manifestPath
        $rc = $LASTEXITCODE
    }
    $ErrorActionPreference = $prevEap
    if ($rc -ne 0) {
        throw "cargo build failed with exit code $rc"
    }
    $BinaryPath = Join-Path $targetDir "release\agy-media-guard.exe"
}

if (-not (Test-Path -LiteralPath $BinaryPath)) {
    throw "Binary not found: $BinaryPath"
}

$binDir = Join-Path $GeminiHome "bin"
$destBin = Join-Path $binDir "agy-media-guard.exe"
$cfgDir = Join-Path $GeminiHome "config"
$hooksPath = Join-Path $cfgDir "hooks.json"

# Prepare merged hooks.json content (preserving any existing user hooks, rejecting malformed top-level JSON!)
$hooksObj = [ordered]@{}
$hooksExisted = Test-Path -LiteralPath $hooksPath
if ($hooksExisted) {
    $existingRaw = Get-Content -LiteralPath $hooksPath -Raw -Encoding UTF8
    if (-not [string]::IsNullOrWhiteSpace($existingRaw)) {
        $parsed = $existingRaw | ConvertFrom-Json
        if ($null -eq $parsed -or $parsed -is [System.Array] -or $parsed -isnot [PSCustomObject]) {
            throw "Refusing to modify $hooksPath : top-level JSON must be an object."
        }
        foreach ($prop in $parsed.PSObject.Properties) {
            $hooksObj[$prop.Name] = $prop.Value
        }
    }
}

$hooksObj[$HookName] = [ordered]@{
    enabled = $true
    PreToolUse = @(
        [ordered]@{
            matcher = "read_file|view_file"
            hooks = @(
                [ordered]@{
                    type = "command"
                    command = "`"$destBin`""
                    timeout = 20
                }
            )
        }
    )
}
$mergedJson = ($hooksObj | ConvertTo-Json -Depth 32) + "`n"

if ($DryRun) {
    Write-Host "[DryRun] Source binary : $BinaryPath (SHA256=$(Get-FileSha256Hex $BinaryPath))"
    Write-Host "[DryRun] Target binary : $destBin"
    Write-Host "[DryRun] Target hooks  : $hooksPath (existed=$hooksExisted)"
    Write-Host "[DryRun] Merged hooks.json preview:"
    Write-Host $mergedJson
    exit 0
}

# Create centralized backup with SHA256 manifest and standalone restore.ps1
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupDir = Join-Path $GeminiHome "backups\antigravity-media-guard\$stamp-install"
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

$binExisted = Test-Path -LiteralPath $destBin
$manifest = [ordered]@{
    timestamp = (Get-Date -Format "o")
    geminiHome = $GeminiHome
    hookName = $HookName
    hooksJson = [ordered]@{
        path = $hooksPath
        existed = $hooksExisted
        sha256Before = (Get-FileSha256Hex $hooksPath)
        sha256After = $null
        backupFile = $null
    }
    binary = [ordered]@{
        path = $destBin
        existed = $binExisted
        sha256Before = (Get-FileSha256Hex $destBin)
        sha256After = $null
        backupFile = $null
    }
}

if ($hooksExisted) {
    $bkHooks = Join-Path $backupDir "hooks.json.before"
    Copy-Item -LiteralPath $hooksPath -Destination $bkHooks -Force
    $manifest.hooksJson.backupFile = $bkHooks
}
if ($binExisted) {
    $bkBin = Join-Path $backupDir "agy-media-guard.exe.before"
    Copy-Item -LiteralPath $destBin -Destination $bkBin -Force
    $manifest.binary.backupFile = $bkBin
}

# Standalone restore.ps1 (no external dependency; default dry-run verify; -Apply executes rollback;
# refuses to silently clobber hooks.json if user edited it after install unless -Force is passed).
$restoreScript = @'
param(
    [switch]$Apply,
    [switch]$Force
)
$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$manifest = Get-Content -LiteralPath (Join-Path $dir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json

function Sha256([string]$p) {
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    return (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Ensure-ParentDir([string]$p) {
    $parent = Split-Path -Parent $p
    if (-not [string]::IsNullOrWhiteSpace($parent) -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
}

Write-Host "Backup manifest timestamp: $($manifest.timestamp)"
Write-Host "  hooks.json : $($manifest.hooksJson.path) (existedBefore=$($manifest.hooksJson.existed))"
Write-Host "  binary     : $($manifest.binary.path) (existedBefore=$($manifest.binary.existed))"

$curHooksSha = Sha256 $manifest.hooksJson.path
$curBinSha = Sha256 $manifest.binary.path
$hooksDrift = ($manifest.hooksJson.sha256After -and $curHooksSha -and ($curHooksSha -ne $manifest.hooksJson.sha256After))

if (-not $Apply) {
    Write-Host "Read-only check mode (pass -Apply to actually rollback)."
    if ($manifest.hooksJson.backupFile) {
        Write-Host "  backup hooks SHA256 : $(Sha256 $manifest.hooksJson.backupFile) (expected $($manifest.hooksJson.sha256Before))"
    }
    if ($manifest.binary.backupFile) {
        Write-Host "  backup bin   SHA256 : $(Sha256 $manifest.binary.backupFile) (expected $($manifest.binary.sha256Before))"
    }
    if ($hooksDrift) {
        Write-Warning "hooks.json has changed since install (current=$curHooksSha, installed=$($manifest.hooksJson.sha256After)). Pass -Apply -Force to overwrite."
    }
    exit 0
}

if ($hooksDrift -and -not $Force) {
    throw "Refusing to overwrite modified hooks.json without -Force (current=$curHooksSha, installed=$($manifest.hooksJson.sha256After))."
}

if ($manifest.hooksJson.existed) {
    Ensure-ParentDir $manifest.hooksJson.path
    Copy-Item -LiteralPath $manifest.hooksJson.backupFile -Destination $manifest.hooksJson.path -Force
    $cur = Sha256 $manifest.hooksJson.path
    if ($cur -ne $manifest.hooksJson.sha256Before) { throw "hooks.json SHA256 mismatch after restore!" }
    Write-Host "Restored hooks.json (SHA256=$cur)"
} elseif (Test-Path -LiteralPath $manifest.hooksJson.path) {
    Remove-Item -LiteralPath $manifest.hooksJson.path -Force
    Write-Host "Removed newly created hooks.json"
}

if ($manifest.binary.existed) {
    Ensure-ParentDir $manifest.binary.path
    Copy-Item -LiteralPath $manifest.binary.backupFile -Destination $manifest.binary.path -Force
    $cur = Sha256 $manifest.binary.path
    if ($cur -ne $manifest.binary.sha256Before) { throw "binary SHA256 mismatch after restore!" }
    Write-Host "Restored binary (SHA256=$cur)"
} elseif (Test-Path -LiteralPath $manifest.binary.path) {
    Remove-Item -LiteralPath $manifest.binary.path -Force
    Write-Host "Removed newly created binary"
}

Write-Host "Rollback complete."
'@

# Install binary atomically with guaranteed .tmp cleanup
if (-not (Test-Path -LiteralPath $binDir)) {
    New-Item -ItemType Directory -Path $binDir -Force | Out-Null
}
$tmpBin = Join-Path $binDir ".agy-media-guard.exe.tmp.$PID"
try {
    Copy-Item -LiteralPath $BinaryPath -Destination $tmpBin -Force
    Move-Item -LiteralPath $tmpBin -Destination $destBin -Force
} finally {
    if (Test-Path -LiteralPath $tmpBin) {
        Remove-Item -LiteralPath $tmpBin -Force -ErrorAction SilentlyContinue
    }
}

# Install hooks.json atomically
Write-Utf8NoBomAtomic $hooksPath $mergedJson

$manifest.binary.sha256After = Get-FileSha256Hex $destBin
$manifest.hooksJson.sha256After = Get-FileSha256Hex $hooksPath
Write-Utf8NoBomAtomic (Join-Path $backupDir "manifest.json") (($manifest | ConvertTo-Json -Depth 12) + "`n")
Write-Utf8NoBomAtomic (Join-Path $backupDir "restore.ps1") $restoreScript

Write-Host "Installed agy-media-guard successfully!"
Write-Host "  Binary  : $destBin (SHA256=$($manifest.binary.sha256After))"
Write-Host "  Hooks   : $hooksPath (SHA256=$($manifest.hooksJson.sha256After))"
Write-Host "  Backup  : $backupDir (rollback: powershell -ExecutionPolicy Bypass -File `"$backupDir\restore.ps1`" -Apply)"
