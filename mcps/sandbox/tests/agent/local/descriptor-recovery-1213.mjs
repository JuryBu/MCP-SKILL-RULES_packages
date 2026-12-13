import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, unlink, writeFile, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import * as discovery from '../../../src/agent-server/discovery.ts';
import { PROTOCOL_VERSION } from '../../../src/agent-server/protocol.ts';

const owned = async operation => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sandbox-discovery-hold-'));
    const runtimeDir = join(dataDir, 'runtime');
    await mkdir(runtimeDir);
    const target = join(runtimeDir, 'server.json');
    const descriptor = { schemaVersion: 1, serverInstanceId: randomUUID(), pid: process.pid, endpoint: discovery.endpointFor(dataDir),
        protocolVersion: PROTOCOL_VERSION, serverVersion: 'fixture', dataDir };
    const authority = { dataDir, runtimeDir };
    try { await operation({ target, descriptor, authority }); }
    finally {
        for (const name of await readdir(runtimeDir)) {
            assert.ok(name === 'server.json' || name === 'server.' + descriptor.serverInstanceId + '.pending');
            await unlink(join(runtimeDir, name));
        }
        await rmdir(runtimeDir);
        await rmdir(dataDir);
    }
};

async function withSharedRead(target, operation) {
    const script = "$stream=[IO.File]::Open($env:TEST_FILE,'Open','Read','Read');try{[Console]::WriteLine('locked');Start-Sleep -Milliseconds 650}finally{$stream.Dispose()}";
    const processHandle = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, env: { ...process.env, TEST_FILE: target }, stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(processHandle, 'close');
    try {
        const result = await Promise.race([once(processHandle.stdout, 'data'), closed]);
        assert.match(String(result[0]), /locked/);
        await operation();
    } finally { await closed; }
}

test('publication recovers when another reader temporarily blocks replacing a stale Windows descriptor',
    { skip: process.platform !== 'win32' }, () => owned(async ({ target, descriptor, authority }) => {
        const previous = { ...descriptor, pid: 2147483601, serverInstanceId: randomUUID() };
        await writeFile(target, JSON.stringify(previous));
        await withSharedRead(target, () => discovery.publishDescriptor(authority, descriptor));
        assert.equal(JSON.parse(await readFile(target, 'utf8')).serverInstanceId, descriptor.serverInstanceId);
        assert.deepEqual(await readdir(authority.runtimeDir), ['server.json']);
    }));

test('retirement checks ownership on each attempt and preserves an unrelated descriptor',
    { skip: process.platform !== 'win32' }, () => owned(async ({ target, descriptor, authority }) => {
        await discovery.publishDescriptor(authority, descriptor);
        const other = { ...descriptor, serverInstanceId: randomUUID() };
        await discovery.retireDescriptor(authority, other);
        assert.equal((await discovery.readServerDescriptor(authority.dataDir)).serverInstanceId, descriptor.serverInstanceId);
        await withSharedRead(target, () => discovery.retireDescriptor(authority, descriptor));
        assert.equal(await discovery.readServerDescriptor(authority.dataDir), null);
    }));

test('a child which exited before registration does not report an unconfirmed live process', () => owned(async ({ authority }) => {
    const entry = join(authority.dataDir, 'early.mjs');
    await writeFile(entry, 'process.exitCode = 78;');
    try {
        await assert.rejects(discovery.ensureAgentServer({ dataDir: authority.dataDir, serverEntry: entry, startupTimeoutMs: 4000 }),
            error => error.code === 'SERVER_DESCRIPTOR_BUSY' && error.details.exitCode === 78 && !error.mayHaveStarted);
    } finally { await unlink(entry); }
}));
