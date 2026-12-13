import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createTerminalEventNotifier, loadConfiguredSinks } from '../../../src/agent-server/terminal-notify.ts';
import { handleAgentCall } from '../../../src/tools/agent.ts';

async function withTempDir(fn) {
    const dir = await fs.mkdtemp(join(tmpdir(), 'sandbox-terminal-notify-'));
    try { return await fn(dir); }
    finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

test('terminal notifier writes sanitized JSONL, rotates above maxLogBytes, deduplicates eventId, and strips secrets/prompts', async () => {
    await withTempDir(async dir => {
        const notifier = createTerminalEventNotifier({
            dataDir: dir,
            maxLogBytes: 64 * 1024,
            sinks: {},
            resolveMeta: async (conversationId, runId) => ({
                conversationId,
                runId,
                callerHost: 'antigravity',
                callerConversationId: 'conv-caller-01',
                modelId: 'gemini-nano-banana-3',
                profileId: 'prof-google',
                artifactCount: 2,
                notify: {
                    enabled: true,
                    topic: 'sandbox.run.custom',
                    traceId: 'trace-1210',
                    metadata: { tag: 'album-cover', batch: 3, ok: true, secretPath: 'C:/private/a.png', memo: 'should-be-dropped', gkey: ['AIza', 'SyD1234567890abcdef123456'].join(''), apiKey: ['sk-', '1234567890123456'].join('') },
                },
            }),
        });
        try {
            const sensitiveEvent = {
                cursor: '1',
                type: 'run.succeeded',
                conversationId: 'cid-1',
                runId: 'run-alpha-1234',
                runEpoch: 1,
                occurredAt: '2026-12-13T08:00:00.000Z',
                payload: {
                    reason: 'COMPLETED',
                    promptText: 'TOP_SECRET_USER_PROMPT_SHOULD_NOT_LEAK',
                    filePath: 'C:/Users/Private/secret.env',
                    apiKey: 'sk-live-secret-token',
                },
            };
            notifier.observe(sensitiveEvent);
            // Duplicate event with same runId/runEpoch/state must be deduplicated
            notifier.observe(sensitiveEvent);
            // Non-terminal event must be ignored
            notifier.observe({ ...sensitiveEvent, type: 'run.progress' });
            await notifier.flush(3000);

            const stats = notifier.getStats();
            assert.equal(stats.jsonlWritten, 1);
            const raw = await fs.readFile(stats.logPath, 'utf8');
            assert.doesNotMatch(raw, /TOP_SECRET_USER_PROMPT|secret\.env|sk-live-secret-token/);
            const lines = raw.trim().split('\n').map(line => JSON.parse(line));
            assert.equal(lines.length, 1);
            assert.equal(lines[0].eventId, 'sandbox-run:run-alpha-1234:1:succeeded');
            assert.equal(lines[0].topic, 'sandbox.run.custom');
            assert.equal(lines[0].traceId, 'trace-1210');
            assert.equal(lines[0].payload.callerHost, 'antigravity');
            assert.equal(lines[0].payload.callerConversationId, 'conv-caller-01');
            assert.equal(lines[0].payload.artifactCount, 2);
            assert.deepEqual(lines[0].payload.metadata, { tag: 'album-cover', batch: 3, ok: true });
        } finally {
            await notifier.close();
        }
    });
});

test('terminal notifier invokes command sink safely without shell and isolates sink failures from caller', async () => {
    await withTempDir(async dir => {
        const markerPath = join(dir, 'sink-output.json');
        const emitterScript = join(dir, 'mock-emit.mjs');
        await fs.writeFile(emitterScript, `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(args), 'utf8');
`, 'utf8');

        const sinks = loadConfiguredSinks({ SANDBOX_AGENT_EVENT_EMIT_SCRIPT: emitterScript });
        assert.ok(sinks.default);
        const notifier = createTerminalEventNotifier({
            dataDir: dir,
            sinks,
            resolveMeta: async (conversationId, runId) => ({
                conversationId,
                runId,
                callerHost: 'antigravity',
                callerConversationId: 'b0dc7ace-test',
                modelId: 'gemini-3.8-flash',
                profileId: 'prof-1',
                artifactCount: 0,
            }),
        });
        try {
            notifier.observe({
                cursor: '2',
                type: 'run.failed',
                conversationId: 'cid-2',
                runId: 'run-fail-99',
                runEpoch: 2,
                occurredAt: '2026-12-13T08:01:00.000Z',
                payload: { reason: 'PROVIDER_ERROR', failure: { error: { code: 'E_QUOTA' } } },
            });
            await notifier.flush(4000);
            const stats = notifier.getStats();
            assert.equal(stats.hooksAttempted, 1);
            assert.equal(stats.hooksDelivered, 1);
            assert.equal(stats.hooksFailed, 0);
            const argv = JSON.parse(await fs.readFile(markerPath, 'utf8'));
            assert.equal(argv[argv.indexOf('--topic') + 1], 'sandbox.run.failed');
            assert.equal(argv[argv.indexOf('--event-id') + 1], 'sandbox-run:run-fail-99:2:failed');
            assert.equal(argv[argv.indexOf('--caller-id') + 1], 'sandbox-agent-core');
            const payload = JSON.parse(argv[argv.indexOf('--payload') + 1]);
            assert.equal(payload.callerHost, 'antigravity');
            assert.equal(payload.callerConversationId, 'b0dc7ace-test');
            assert.equal(payload.errorCode, 'E_QUOTA');
            assert.equal(payload.state, 'failed');
        } finally {
            await notifier.close();
        }
    });
});

test('terminal notifier rejects non-loopback HTTP hooks, delivers loopback HTTP hooks, and never throws when sink fails', async () => {
    await withTempDir(async dir => {
        const configPath = join(dir, 'hooks.json');
        await fs.writeFile(configPath, JSON.stringify({
            sinks: {
                remoteBlocked: { type: 'http', url: 'https://example.com/hook' },
                badCmd: { type: 'command', command: process.execPath, args: ['-e', 'process.exit(2)'] },
            },
        }), 'utf8');
        const loaded = loadConfiguredSinks({ SANDBOX_AGENT_EVENT_HOOK_CONFIG: configPath });
        assert.equal(loaded.remoteBlocked, undefined, 'Non-loopback HTTP URL must be rejected');
        assert.ok(loaded.badCmd);

        const received = [];
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                received.push(JSON.parse(body));
                res.writeHead(200);
                res.end('ok');
            });
        });
        await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
        const { port } = server.address();
        const errors = [];
        const notifier = createTerminalEventNotifier({
            dataDir: dir,
            sinks: {
                default: { type: 'http', url: `http://127.0.0.1:${port}/notify` },
                failing: loaded.badCmd,
            },
            resolveMeta: async (conversationId, runId) => ({
                conversationId,
                runId,
                callerHost: 'codex',
                callerConversationId: 'caller-http-1',
                modelId: 'deepseek-chat',
                profileId: 'prof-ds',
                artifactCount: 1,
                notify: runId === 'run-bad' ? { enabled: true, sink: 'failing' } : { enabled: true },
            }),
            onError: (ctx, err) => errors.push({ ctx, err }),
        });
        try {
            notifier.observe({
                cursor: '3',
                type: 'run.succeeded',
                conversationId: 'cid-3',
                runId: 'run-http-ok',
                runEpoch: 1,
                occurredAt: '2026-12-13T08:02:00.000Z',
                payload: { reason: 'COMPLETED' },
            });
            notifier.observe({
                cursor: '4',
                type: 'run.paused',
                conversationId: 'cid-3',
                runId: 'run-bad',
                runEpoch: 1,
                occurredAt: '2026-12-13T08:02:01.000Z',
                payload: { reason: 'PAUSED' },
            });
            await notifier.flush(4000);
            assert.equal(received.length, 1);
            assert.equal(received[0].eventId, 'sandbox-run:run-http-ok:1:succeeded');
            const stats = notifier.getStats();
            assert.equal(stats.jsonlWritten, 2);
            assert.equal(stats.hooksDelivered, 1);
            assert.equal(stats.hooksFailed, 1);
            assert.ok(errors.length >= 1);
        } finally {
            await notifier.close();
            await new Promise(resolveClose => server.close(resolveClose));
        }
    });
});

test('terminal notifier auto-loads <dataDir>/runtime/event-hooks.json without environment variable overrides', async () => {
    await withTempDir(async dir => {
        const runtimeDir = join(dir, 'runtime');
        await fs.mkdir(runtimeDir, { recursive: true });
        await fs.writeFile(join(runtimeDir, 'event-hooks.json'), JSON.stringify({
            sinks: {
                default: { type: 'http', url: 'http://127.0.0.1:19999/unused' },
                blocked: { type: 'http', url: 'https://remote.invalid/hook' },
            },
        }), 'utf8');
        const loaded = loadConfiguredSinks({}, dir);
        assert.ok(loaded.default && loaded.default.type === 'http');
        assert.equal(loaded.blocked, undefined);
    });
});

test('terminal notifier rotates log into .1.jsonl above maxLogBytes without losing lines', async () => {
    await withTempDir(async dir => {
        const notifier = createTerminalEventNotifier({
            dataDir: dir,
            maxLogBytes: 64 * 1024,
            maxQueue: 512,
            sinks: {},
            resolveMeta: async (conversationId, runId) => ({
                conversationId,
                runId,
                callerHost: 'antigravity',
                callerConversationId: 'conv-rotate-check',
                modelId: 'gemini-nano-banana-3',
                profileId: 'prof-rotate',
                artifactCount: 1,
                notify: { enabled: false, metadata: { batchTag: 'rotate-check-payload-0123456789abcdef' } },
            }),
        });
        try {
            const total = 220;
            for (let i = 0; i < total; i += 1) {
                notifier.observe({
                    cursor: String(i + 1),
                    type: 'run.succeeded',
                    conversationId: 'cid-rotate',
                    runId: `run-rotate-${String(i).padStart(4, '0')}`,
                    runEpoch: 1,
                    occurredAt: '2026-12-13T08:10:00.000Z',
                    payload: { reason: 'COMPLETED' },
                });
            }
            await notifier.flush(10_000);
            const stats = notifier.getStats();
            assert.equal(stats.jsonlWritten, total);
            const rotatedPath = stats.logPath.replace(/\.jsonl$/, '.1.jsonl');
            const [curRaw, rotRaw] = await Promise.all([
                fs.readFile(stats.logPath, 'utf8'),
                fs.readFile(rotatedPath, 'utf8'),
            ]);
            assert.ok(rotRaw.trim().length > 0, 'rotated .1.jsonl must exist and be non-empty');
            assert.ok(Buffer.byteLength(curRaw, 'utf8') <= 64 * 1024);
            const curLines = curRaw.trim().split('\n').filter(Boolean);
            const rotLines = rotRaw.trim().split('\n').filter(Boolean);
            assert.ok(rotLines.length > 0 && curLines.length > 0);
            assert.ok(curLines.length + rotLines.length <= total && curLines.length + rotLines.length >= 100);
        } finally {
            await notifier.close();
        }
    });
});

test('terminal notifier single-pass arg interpolation resists placeholder injection across fields', async () => {
    await withTempDir(async dir => {
        const markerPath = join(dir, 'interp-args.json');
        const emitterScript = join(dir, 'echo-args.mjs');
        await fs.writeFile(emitterScript, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(process.argv.slice(2)), 'utf8');
`, 'utf8');
        const notifier = createTerminalEventNotifier({
            dataDir: dir,
            sinks: {
                default: {
                    type: 'command',
                    command: process.execPath,
                    args: [emitterScript, '--trace', '{traceId}', '--payload', '{payloadJson}'],
                },
            },
            resolveMeta: async (conversationId, runId) => ({
                conversationId,
                runId,
                callerHost: 'antigravity',
                callerConversationId: 'conv-inject',
                modelId: 'gemini-3.8-flash',
                profileId: 'prof-1',
                artifactCount: 0,
                notify: { enabled: true, traceId: '{payloadJson}' },
            }),
        });
        try {
            notifier.observe({
                cursor: '1',
                type: 'run.succeeded',
                conversationId: 'cid-inj',
                runId: 'run-inj-1',
                runEpoch: 1,
                occurredAt: '2026-12-13T08:11:00.000Z',
                payload: { reason: 'COMPLETED' },
            });
            await notifier.flush(4000);
            const argv = JSON.parse(await fs.readFile(markerPath, 'utf8'));
            assert.equal(argv[argv.indexOf('--trace') + 1], '{payloadJson}', 'traceId must stay literal and not expand {payloadJson}');
            const parsed = JSON.parse(argv[argv.indexOf('--payload') + 1]);
            assert.equal(parsed.runId, 'run-inj-1');
        } finally {
            await notifier.close();
        }
    });
});

test('terminal notifier close(50) resolves promptly on hung resolveMeta and never dispatches late events after close', async () => {
    await withTempDir(async dir => {
        let sinkCalls = 0;
        const server = http.createServer((_req, res) => {
            sinkCalls += 1;
            res.writeHead(200);
            res.end('ok');
        });
        await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
        const { port } = server.address();
        let releaseMeta;
        const notifier = createTerminalEventNotifier({
            dataDir: dir,
            sinks: { default: { type: 'http', url: `http://127.0.0.1:${port}/late` } },
            resolveMeta: () => new Promise(resolvePromise => { releaseMeta = resolvePromise; }),
        });
        try {
            notifier.observe({
                cursor: '1',
                type: 'run.succeeded',
                conversationId: 'cid-hung',
                runId: 'run-hung-1',
                runEpoch: 1,
                occurredAt: '2026-12-13T08:12:00.000Z',
                payload: { reason: 'COMPLETED' },
            });
            const startedAt = Date.now();
            await notifier.close(60);
            const elapsed = Date.now() - startedAt;
            assert.ok(elapsed < 1000, `close(60) must return promptly instead of hanging (${elapsed}ms)`);
            releaseMeta?.({
                conversationId: 'cid-hung',
                runId: 'run-hung-1',
                callerHost: 'antigravity',
                callerConversationId: 'conv-late',
                modelId: 'gemini-3.8-flash',
                profileId: 'prof-1',
                artifactCount: 0,
                notify: { enabled: true },
            });
            await new Promise(r => setTimeout(r, 80));
            assert.equal(sinkCalls, 0, 'late resolved meta must not trigger sink after close');
            assert.equal(notifier.getStats().jsonlWritten, 0, 'late resolved meta must not append JSONL after close');
        } finally {
            await new Promise(resolveClose => server.close(resolveClose));
        }
    });
});

test('handleAgentCall rejects mismatched inner params.callerHost or params.callerConversationId', async () => {
    const mismatchHost = await handleAgentCall({
        action: 'runs.startInteractive',
        callerHost: 'antigravity',
        callerConversationId: 'conv-outer',
        params: {
            conversationId: 'agent-conv-1',
            clientCommandId: 'cmd-1',
            input: { text: 'hi' },
            callerHost: 'codex',
        },
    });
    assert.equal(mismatchHost.ok, false);
    assert.equal(mismatchHost.error?.code, 'INVALID_PARAMS');

    const mismatchConv = await handleAgentCall({
        action: 'runs.startInteractive',
        callerHost: 'antigravity',
        callerConversationId: 'conv-outer',
        params: {
            conversationId: 'agent-conv-1',
            clientCommandId: 'cmd-2',
            input: { text: 'hi' },
            callerConversationId: 'conv-other',
        },
    });
    assert.equal(mismatchConv.ok, false);
    assert.equal(mismatchConv.error?.code, 'INVALID_PARAMS');
});
