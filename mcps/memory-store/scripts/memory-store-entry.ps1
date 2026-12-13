param(
    [Parameter(Mandatory = $true)][ValidateSet('Inspect', 'Install', 'Upgrade', 'Restore')][string]$Action,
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
    $cmd = $null
    $cwd = $null
    $nodeCmd = $null
    if ($exists) {
        $null = Get-RegularPath $entryPath $false
        $entrySha = Get-Digest $entryPath
        $parsed = [IO.File]::ReadAllText($entryPath) | ConvertFrom-Json
        if ($null -eq $parsed -or $parsed.enabled -isnot [bool]) { throw 'Invalid entry configuration' }
        $enabled = $parsed.enabled
        if ($parsed.PSObject.Properties['command'] -and $parsed.command -is [string]) { $cmd = $parsed.command }
        if ($parsed.PSObject.Properties['cwd'] -and $parsed.cwd -is [string]) { $cwd = $parsed.cwd }
        if ($parsed.PSObject.Properties['env'] -and $null -ne $parsed.env -and $parsed.env.PSObject.Properties['MEMORY_STORE_NODE_COMMAND'] -and $parsed.env.MEMORY_STORE_NODE_COMMAND -is [string]) {
            $nodeCmd = $parsed.env.MEMORY_STORE_NODE_COMMAND
        }
    }
    return [ordered]@{
        entrySha256 = $entrySha
        legacySha256 = Get-Digest $launcherPath
        enabled = $enabled
        command = $cmd
        cwd = $cwd
        nodeCommand = $nodeCmd
    }
}

if ($Action -eq 'Inspect') {
    Read-State | ConvertTo-Json -Compress
    return
}

if ($ExpectedEntrySha256 -notmatch '^(missing|[0-9a-fA-F]{64})$' -or $ExpectedLegacySha256 -notmatch '^[0-9a-fA-F]{64}$') {
    throw 'Install, Upgrade and Restore need the exact current entry digest and the verified legacy launcher digest'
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
    $targetExe = $null
    $targetReleasePath = $null
    $targetRuntime = $null
    if ($Action -eq 'Install' -or $Action -eq 'Upgrade') {
        if ($Action -eq 'Install' -and $before.enabled) {
            throw 'Install only migrates from a disabled or absent legacy entry; use Upgrade to switch enabled releases'
        }
        if ($Action -eq 'Upgrade' -and !$before.enabled) {
            throw 'Upgrade requires an enabled native entry; use Install for initial migration'
        }
        $releasePath = Get-RegularPath $Release $true
        $exe = Get-RegularPath (Join-Path $releasePath 'memory-store.exe') $false
        $runtime = Get-RegularPath $NodeCommand $false
        foreach ($required in @('dist/index.js', 'dist/mcp-contract/tools-list-snapshot.json', 'dist/mcp-contract/guide-text.txt', 'node_modules/@modelcontextprotocol/sdk/package.json')) {
            $null = Get-RegularPath (Join-Path $releasePath $required) $false
        }
        $manifest = [IO.File]::ReadAllText((Get-RegularPath (Join-Path $releasePath 'release-manifest.json') $false)) | ConvertFrom-Json
        if ($manifest.nativeSha256 -ne (Get-Digest $exe)) { throw 'Executable differs from the release manifest' }
        $runtimeVersion = [string](& $runtime --version)
        $runtimeOk = ($LASTEXITCODE -eq 0) -and ($runtimeVersion -match '^v(\d+)\.(\d+)\.(\d+)$') -and (
            ([int]$Matches[1] -eq 24) -and (([int]$Matches[2] -gt 22) -or (([int]$Matches[2] -eq 22) -and ([int]$Matches[3] -ge 3)))
        )
        if (-not $runtimeOk) {
            throw "The managed worker must use a validated Node 24 runtime >= v24.22.3 (got: $runtimeVersion)"
        }
        if ($Action -eq 'Upgrade' -and $before.cwd -eq $releasePath -and $before.command -eq $exe -and $before.nodeCommand -eq $runtime) {
            throw 'Target release and runtime already match the active entry; no file was replaced'
        }
        $targetExe = $exe
        $targetReleasePath = $releasePath
        $targetRuntime = $runtime
        $desired = [ordered]@{enabled = $true; command = $exe; args = @(); cwd = $releasePath; env = @{MEMORY_STORE_NODE_COMMAND = $runtime}}
    } else {
        if (!$before.enabled) { throw 'No enabled native entry to restore' }
        $desired = [ordered]@{enabled = $false}
    }

    $temporary = Join-Path $rootPath ('.memory-store-entry-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $previous = $temporary + '.previous'
    $desiredSha256 = $null
    try {
        [IO.File]::WriteAllText($temporary, (($desired | ConvertTo-Json -Depth 4 -Compress) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
        $desiredSha256 = Get-Digest $temporary
        $again = Read-State
        if ($again.entrySha256 -ne $before.entrySha256 -or $again.legacySha256 -ne $before.legacySha256) { throw 'Entry changed before replacement' }
        if ($before.entrySha256 -eq 'missing') { [IO.File]::Move($temporary, $entryPath) }
        else { [IO.File]::Replace($temporary, $entryPath, $previous) }
    } finally {
        if (Test-Path -LiteralPath $temporary) { [IO.File]::Delete($temporary) }
    }
    $after = Read-State
    if ($after.entrySha256 -ne $desiredSha256 -or $after.enabled -ne $desired.enabled -or $after.legacySha256 -ne $before.legacySha256) {
        throw 'Readback did not match the intended entry'
    }
    if ($Action -eq 'Install' -or $Action -eq 'Upgrade') {
        if ($after.command -ne $targetExe -or $after.cwd -ne $targetReleasePath -or $after.nodeCommand -ne $targetRuntime) {
            throw 'Readback command, cwd or nodeCommand did not match target release'
        }
    }
    if (Test-Path -LiteralPath $previous) { [IO.File]::Delete($previous) }
    $after['previousEntrySha256'] = $before.entrySha256
    $after['previousCwd'] = $before.cwd
    $after['brokerReloaded'] = $false
    $after | ConvertTo-Json -Compress
} finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
