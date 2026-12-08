param(
    [Parameter(Mandatory = $true)][ValidateSet('Inspect', 'Install', 'Restore')][string]$Action,
    [Parameter(Mandatory = $true)][string]$Root,
    [string]$Release,
    [string]$NodeCommand,
    [string]$ExpectedEntrySha256,
    [string]$ExpectedLegacySha256
)

$ErrorActionPreference = 'Stop'

function Get-RegularPath($InputPath, [bool]$Directory) {
    $item = Get-Item -LiteralPath $InputPath -Force
    if ($item.PSIsContainer -ne $Directory -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Unexpected type or reparse point: $InputPath"
    }
    return $item.FullName
}

function Get-Digest($File) {
    return (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
}

$rootPath = Get-RegularPath $Root $true
$entryPath = Join-Path $rootPath 'memory-store-entry.json'
$launcherPath = Join-Path $rootPath 'dist/index.js'
$null = Get-RegularPath $launcherPath $false

function Read-State {
    $exists = Test-Path -LiteralPath $entryPath
    $entrySha = 'missing'
    $enabled = $false
    if ($exists) {
        $null = Get-RegularPath $entryPath $false
        $entrySha = Get-Digest $entryPath
        $parsed = [IO.File]::ReadAllText($entryPath) | ConvertFrom-Json
        if ($null -eq $parsed -or $parsed.enabled -isnot [bool]) { throw 'Invalid entry configuration' }
        $enabled = $parsed.enabled
    }
    return [ordered]@{entrySha256 = $entrySha; legacySha256 = Get-Digest $launcherPath; enabled = $enabled}
}

if ($Action -eq 'Inspect') {
    Read-State | ConvertTo-Json -Compress
    return
}

if ($ExpectedEntrySha256 -notmatch '^(missing|[0-9a-fA-F]{64})$' -or $ExpectedLegacySha256 -notmatch '^[0-9a-fA-F]{64}$') {
    throw 'Install and Restore need the exact current entry digest and the verified legacy launcher digest'
}

$hasher = [Security.Cryptography.SHA256]::Create()
try {
    $rootKey = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($rootPath.ToUpperInvariant()))).Replace('-', '')
} finally { $hasher.Dispose() }
$mutex = [Threading.Mutex]::new($false, ('Local\MemoryStoreEntry-' + $rootKey))
$acquired = $false
try {
    $acquired = $mutex.WaitOne(0)
    if (!$acquired) { throw 'Another entry operation is in progress' }
    $before = Read-State
    if ($before.entrySha256 -ne $ExpectedEntrySha256 -or $before.legacySha256 -ne $ExpectedLegacySha256) {
        throw 'Entry or legacy launcher changed after inspection; no file was replaced'
    }
    if ($Action -eq 'Install') {
        if ($before.enabled) { throw 'This migration only installs from the disabled or absent legacy entry' }
        $releasePath = Get-RegularPath $Release $true
        $exe = Get-RegularPath (Join-Path $releasePath 'memory-store.exe') $false
        $runtime = Get-RegularPath $NodeCommand $false
        foreach ($required in @('dist/index.js', 'dist/mcp-contract/tools-list-snapshot.json', 'dist/mcp-contract/guide-text.txt', 'node_modules/@modelcontextprotocol/sdk/package.json')) {
            $null = Get-RegularPath (Join-Path $releasePath $required) $false
        }
        $manifest = [IO.File]::ReadAllText((Get-RegularPath (Join-Path $releasePath 'release-manifest.json') $false)) | ConvertFrom-Json
        if ($manifest.nativeSha256 -ne (Get-Digest $exe)) { throw 'Executable differs from the release manifest' }
        if ([string](& $runtime --version) -ne 'v24.22.3' -or $LASTEXITCODE -ne 0) {
            throw 'The managed worker must use the validated Node runtime v24.22.3'
        }
        $desired = [ordered]@{enabled = $true; command = $exe; args = @(); cwd = $releasePath; env = @{MEMORY_STORE_NODE_COMMAND = $runtime}}
    } else {
        if (!$before.enabled) { throw 'No enabled native entry to restore' }
        $desired = [ordered]@{enabled = $false}
    }

    $temporary = Join-Path $rootPath ('.memory-store-entry-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $previous = $temporary + '.previous'
    try {
        [IO.File]::WriteAllText($temporary, (($desired | ConvertTo-Json -Depth 4 -Compress) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
        $again = Read-State
        if ($again.entrySha256 -ne $before.entrySha256 -or $again.legacySha256 -ne $before.legacySha256) { throw 'Entry changed before replacement' }
        if ($before.entrySha256 -eq 'missing') { [IO.File]::Move($temporary, $entryPath) }
        else { [IO.File]::Replace($temporary, $entryPath, $previous) }
    } finally {
        if (Test-Path -LiteralPath $temporary) { [IO.File]::Delete($temporary) }
    }
    $after = Read-State
    if ($after.enabled -ne $desired.enabled -or $after.legacySha256 -ne $before.legacySha256) { throw 'Readback did not match the intended entry' }
    if (Test-Path -LiteralPath $previous) { [IO.File]::Delete($previous) }
    $after['brokerReloaded'] = $false
    $after | ConvertTo-Json -Compress
} finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
