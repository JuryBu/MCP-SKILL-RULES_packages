import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { OPTION_TYPES, parseArguments } from '../../../src/agent-cli/arguments.ts';
import { COMMAND_SPECS, commandEffect, commandMetadata, executeCommand, parseBudget, parseCommand } from '../../../src/agent-cli/commands.ts';
import { emitResult, main, resolveExecExitCode } from '../../../src/agent-cli/main.ts';
import { formatConflictDiagnosticLines, formatServerInfoLines, formatUsageOverviewLines } from '../../../src/agent-cli/results.ts';
import { interactiveResultLines } from '../../../src/agent-cli/ui-results.ts';
import { InteractiveCli } from '../../../src/agent-cli/ui.ts';
import { cancelExecution, waitForExecution } from '../../../src/agent-cli/watch.ts';
import { EventEmitter } from 'node:events';
import { AppliedEventCursor } from '../../../src/agent-client/events.ts';
import { MemoryCatalogPort, ModelCatalog, resolveParameters, validateCapabilities } from '../../../src/agent-server/models/catalog.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { PROVIDER_RPC_SIGNATURES } from '../../../src/agent-server/profiles/rpc-signatures.ts';
import { METHOD_SPECS } from '../../../src/agent-server/protocol.ts';

function captureStreams() {
    const stdout = [];
    const stderr = [];
    return {
        stdout,
        stderr,
        streams: {
            stdin: Readable.from([]),
            stdout: new Writable({ write(chunk, _enc, done) { stdout.push(chunk.toString()); done(); } }),
            stderr: new Writable({ write(chunk, _enc, done) { stderr.push(chunk.toString()); done(); } }),
            cwd: process.cwd(),
        },
    };
}

function mockContext(handler) {
    const calls = [];
    return {
        calls,
        cwd: process.cwd(),
        readInput: async () => undefined,
        client: {
            dataDir: process.cwd(),
            async request(method, params = {}, options) {
                calls.push({ method, params: structuredClone(params), options });
                return handler ? await handler(method, params, options) : { ok: true, data: {} };
            },
        },
    };
}

test('COMMAND_SPECS option registration and metadata invariants remain intact', () => {
    for (const spec of COMMAND_SPECS) {
        for (const [optName, optType] of Object.entries(spec.argsSchema.options)) {
            assert.ok(optName in OPTION_TYPES && typeof optType === 'string',
                `CLI command "${spec.name}" option "--${optName}" missing from OPTION_TYPES`);
        }
    }
    for (const cmd of commandMetadata().commands) {
        if (cmd.method && METHOD_SPECS[cmd.method]) {
            assert.equal(cmd.mutates, METHOD_SPECS[cmd.method].writes, cmd.name);
        }
    }
});

test('export --format accepts markdown|jsonl while exec --format accepts text|jsonl without leaking format to RPC', async () => {
    const ctx = mockContext((method, params) => {
        const parsed = METHOD_SPECS[method].schema.parse(params);
        if (method === 'conversations.create') return { ok: true, data: { conversationId: 'conv-fmt-1' } };
        return { ok: true, data: parsed };
    });

    const exportMd = parseCommand(parseArguments(['export', 'conv-1', '--format', 'markdown', '--last-rounds', '5']));
    await executeCommand(exportMd, ctx);
    assert.equal(ctx.calls.at(-1).method, 'conversations.export');
    assert.equal(ctx.calls.at(-1).params.format, 'markdown');
    assert.equal(ctx.calls.at(-1).params.lastRounds, 5);

    const exportJsonl = parseCommand(parseArguments(['export', 'conv-1', '--format', 'jsonl']));
    await executeCommand(exportJsonl, ctx);
    assert.equal(ctx.calls.at(-1).params.format, 'jsonl');

    const exportDefault = parseCommand(parseArguments(['export', 'conv-1']));
    await executeCommand(exportDefault, ctx);
    assert.equal(ctx.calls.at(-1).params.format, undefined);

    assert.throws(() => parseCommand(parseArguments(['export', 'conv-1', '--format', 'text'])), /markdown\|jsonl/);
    assert.throws(() => parseCommand(parseArguments(['exec', '--text', 'hi', '--format', 'markdown'])), /text\|jsonl/);

    // Verify main() CLI gate rejects invalid per-command format with exitCode 2
    const cap1 = captureStreams();
    assert.equal(await main(['export', 'conv-1', '--format', 'text', '--json'], cap1.streams), 2);
    assert.equal(JSON.parse(cap1.stdout.join('')).error.code, 'E_CLI_USAGE');

    const cap2 = captureStreams();
    assert.equal(await main(['exec', '--text', 'hi', '--format', 'markdown', '--json'], cap2.streams), 2);
    assert.equal(JSON.parse(cap2.stdout.join('')).error.code, 'E_CLI_USAGE');

    // exec --format jsonl must NOT pass format into strict runs.startInteractive / runs.start RPC params
    const execJsonl = parseCommand(parseArguments(['exec', '--conversation', 'conv-1', '--text', 'hello', '--format', 'jsonl']));
    await executeCommand(execJsonl, { ...ctx, readInput: async () => 'hello' });
    assert.equal(ctx.calls.at(-1).method, 'runs.startInteractive');
    assert.equal(Object.hasOwn(ctx.calls.at(-1).params, 'format'), false);
});

test('exec and runs start route to runs.startInteractive without budget, while explicit budget strictly uses runs.start without 4096 truncation', async () => {
    const ctx = mockContext((method, params) => {
        const parsed = METHOD_SPECS[method].schema.parse(params);
        if (method === 'conversations.create') return { ok: true, data: { conversationId: 'conv-auto-1' } };
        return { ok: true, data: { conversationId: parsed.conversationId ?? 'conv-auto-1', runId: 'run-1', state: 'queued' } };
    });

    // 1. exec without conversation or budget -> conversations.create + runs.startInteractive
    const execAuto = parseCommand(parseArguments(['exec', '--text', '交互提问']));
    assert.equal(commandEffect(execAuto).method, 'runs.startInteractive');
    await executeCommand(execAuto, { ...ctx, readInput: async () => '交互提问' });
    assert.equal(ctx.calls[0].method, 'conversations.create');
    assert.equal(ctx.calls[1].method, 'runs.startInteractive');
    assert.equal(Object.hasOwn(ctx.calls[1].params, 'budget'), false);

    // 2. runs start without budget -> runs.startInteractive
    const runStartInteractive = parseCommand(parseArguments(['runs', 'start', 'conv-2', '--text', '免预算交互']));
    assert.equal(commandEffect(runStartInteractive).method, 'runs.startInteractive');
    await executeCommand(runStartInteractive, { ...ctx, readInput: async () => '免预算交互' });
    assert.equal(ctx.calls.at(-1).method, 'runs.startInteractive');
    assert.equal(ctx.calls.at(-1).params.conversationId, 'conv-2');
    assert.equal(Object.hasOwn(ctx.calls.at(-1).params, 'budget'), false);

    // 3. Explicit subcommand runs start-interactive and alias ask
    for (const argv of [
        ['runs', 'start-interactive', 'conv-3', '--text', '显式按量'],
        ['ask', 'conv-3', '--text', '快捷按量'],
    ]) {
        const cmd = parseCommand(parseArguments(argv));
        assert.equal(cmd.spec.name, 'runs start-interactive');
        await executeCommand(cmd, { ...ctx, readInput: async () => argv.at(-1) });
        assert.equal(ctx.calls.at(-1).method, 'runs.startInteractive');
        assert.equal(Object.hasOwn(ctx.calls.at(-1).params, 'budget'), false);
    }
    await assert.rejects(
        executeCommand(parseCommand(parseArguments(['ask', '--text', '缺会话'])), { ...ctx, readInput: async () => '缺会话' }),
        error => error.code === 'E_CLI_USAGE' && /conversationId|exec/.test(error.message),
    );

    // 4. Hard budget via --budget JSON: strictly uses runs.start, preserves quotaLimitId, and does NOT inject maxOutputTokens=4096
    const hardBudgetJson = JSON.stringify({ costMode: 'hard', currency: 'USD', maxCostMicros: 500_000, quotaLimitId: 'ql-usd' });
    const execHard = parseCommand(parseArguments(['exec', '--conversation', 'conv-hard', '--text', '严格预算', '--budget', hardBudgetJson]));
    assert.equal(commandEffect(execHard).method, 'runs.start');
    await executeCommand(execHard, { ...ctx, readInput: async () => '严格预算' });
    const hardCall = ctx.calls.at(-1);
    assert.equal(hardCall.method, 'runs.start');
    assert.equal(hardCall.params.budget.costMode, 'hard');
    assert.equal(hardCall.params.budget.quotaLimitId, 'ql-usd');
    assert.equal(hardCall.params.budget.maxCostMicros, 500_000);
    assert.equal(hardCall.params.budget.maxOutputTokens, undefined);

    // 5. Hard budget via --max-usd / --max-cny + --quota-limit-id: strictly uses runs.start with exact micros
    const runUsd = parseCommand(parseArguments(['runs', 'start', 'conv-usd', '--text', '美元限额', '--max-usd', '0.29', '--quota-limit-id', 'ql-usd']));
    await executeCommand(runUsd, { ...ctx, readInput: async () => '美元限额' });
    assert.equal(ctx.calls.at(-1).method, 'runs.start');
    assert.equal(ctx.calls.at(-1).params.budget.currency, 'USD');
    assert.equal(ctx.calls.at(-1).params.budget.maxCostMicros, 290_000);
    assert.equal(ctx.calls.at(-1).params.budget.quotaLimitId, 'ql-usd');
    assert.equal(ctx.calls.at(-1).params.budget.maxOutputTokens, undefined);

    const runCny = parseCommand(parseArguments(['runs', 'start', 'conv-cny', '--text', '人民币限额', '--max-cny', '1.25', '--quota-limit-id', 'ql-cny', '--max-output-tokens', '16384']));
    await executeCommand(runCny, { ...ctx, readInput: async () => '人民币限额' });
    assert.equal(ctx.calls.at(-1).method, 'runs.start');
    assert.equal(ctx.calls.at(-1).params.budget.currency, 'CNY');
    assert.equal(ctx.calls.at(-1).params.budget.maxCostMicros, 1_250_000);
    assert.equal(ctx.calls.at(-1).params.budget.maxOutputTokens, 16384);

    // 6. --interactive combined with any budget option MUST fail closed (never silently drop budget cap)
    const conflictCmd = parseCommand(parseArguments(['exec', '--conversation', 'conv-1', '--text', '冲突', '--interactive', '--max-usd', '1', '--quota-limit-id', 'ql-1']));
    await assert.rejects(executeCommand(conflictCmd, { ...ctx, readInput: async () => '冲突' }), error => error.code === 'E_CLI_USAGE');

    // 7. parseBudget direct contract: no 4096 injection for hard mode, BUDGET_REQUIRED guidance when empty, BUDGET_UNBOUNDED for estimated without maxOutputTokens
    assert.throws(() => parseBudget(parseArguments(['runs', 'start'])), error => error.code === 'BUDGET_REQUIRED' && /runs start-interactive/.test(error.message));
    assert.throws(() => parseBudget(parseArguments(['runs', 'start', '--cost-mode', 'estimated'])), error => error.code === 'BUDGET_UNBOUNDED');
    const parsedHard = parseBudget(parseArguments(['runs', 'start', '--max-cost-micros', '100', '--currency', 'USD', '--quota-limit-id', 'ql-1']));
    assert.equal(parsedHard.maxOutputTokens, undefined);
    assert.equal(parsedHard.quotaLimitId, 'ql-1');
    assert.throws(() => parseBudget(parseArguments(['runs', 'start', '--max-usd', '-1'])), error => error.code === 'E_CLI_USAGE');
    assert.throws(() => parseBudget(parseArguments(['runs', 'start', '--max-usd', '0.1234567'])), error => error.code === 'E_CLI_USAGE');
});

test('usage defaults to usage.overview with readable rendering and preserves budgets.get compatibility', async () => {
    const overviewPayload = {
        asOf: '2026-12-15T12:00:00.000Z',
        profileId: 'prof-1',
        account: {
            status: 'reported',
            source: 'DeepSeek',
            observedAt: '2026-12-15T11:59:00.000Z',
            scope: 'provider_account',
            isAvailable: true,
            balances: [{ currency: 'CNY', available: '42.50', toppedUp: '50.00', granted: '0.00', totalUsed: '7.50' }],
        },
        conversation: {
            inputTokens: 4000,
            outputTokens: 1000,
            cachedInputTokens: 2000,
            cacheStatus: 'known',
            tokensStatus: 'known',
            inputTokensStatus: 'known',
            totalTokens: 5000,
            costs: [{ currency: 'CNY', amountMicros: 25000 }],
            amountStatus: 'known',
        },
        providerUsage: {
            scope: 'local_tool',
            profileId: 'prof-1',
            costs: [{ currency: 'CNY', amountMicros: 120000 }],
            amountStatus: 'known',
        },
    };
    const ctx = mockContext((method, params) => {
        METHOD_SPECS[method].schema.parse(params);
        if (method === 'usage.overview') return { ok: true, data: overviewPayload };
        if (method === 'runs.get') return { ok: true, data: { runId: params.runId, rootRunId: 'root-from-run' } };
        if (method === 'budgets.get') return { ok: true, data: { rootBudgetId: params.rootBudgetId, spentMicros: 100 } };
        return { ok: true, data: {} };
    });

    // 1. Default usage -> usage.overview
    const basic = parseCommand(parseArguments(['usage']));
    assert.equal(commandEffect(basic).method, 'usage.overview');
    const basicExec = await executeCommand(basic, ctx);
    assert.equal(basicExec.method, 'usage.overview');
    assert.deepEqual(ctx.calls.at(-1).params, {});

    // 2. With --conversation-id & --profile-id
    const scoped = parseCommand(parseArguments(['usage', '--conversation-id', 'conv-u1', '--profile-id', 'prof-1']));
    const scopedExec = await executeCommand(scoped, ctx);
    assert.equal(scopedExec.method, 'usage.overview');
    assert.deepEqual(ctx.calls.at(-1).params, { conversationId: 'conv-u1', profileId: 'prof-1' });

    // 3. Human-readable CLI output vs --json output
    const humanCap = captureStreams();
    assert.equal(await emitResult(humanCap.streams, scopedExec, false), 0);
    const humanOut = humanCap.stdout.join('');
    assert.match(humanOut, /本对话 5000 token/);
    assert.match(humanOut, /缓存率 50\.0%/);
    assert.match(humanOut, /CNY 余额 42\.50/);
    assert.doesNotMatch(humanOut, /^\s*\{/);

    const jsonCap = captureStreams();
    assert.equal(await emitResult(jsonCap.streams, scopedExec, true), 0);
    assert.equal(JSON.parse(jsonCap.stdout.join('')).method, 'usage.overview');

    // 4. Backward compatibility: --root-budget-id routes to budgets.get
    const legacyBudget = parseCommand(parseArguments(['usage', '--root-budget-id', 'rb-legacy']));
    assert.equal(commandEffect(legacyBudget).method, 'budgets.get');
    const legacyExec = await executeCommand(legacyBudget, ctx);
    assert.equal(legacyExec.method, 'budgets.get');
    assert.deepEqual(ctx.calls.at(-1).params, { rootBudgetId: 'rb-legacy' });

    // 5. Backward compatibility: --run-id + --conversation resolves rootRunId -> budgets.get
    const legacyRun = parseCommand(parseArguments(['usage', '--run-id', 'run-child', '--conversation', 'conv-u1']));
    const legacyRunExec = await executeCommand(legacyRun, ctx);
    assert.equal(legacyRunExec.method, 'budgets.get');
    assert.deepEqual(ctx.calls.at(-1).params, { rootBudgetId: 'root-from-run' });

    // 6. Conflicting --profile & --profile-id rejected
    await assert.rejects(executeCommand(parseCommand(parseArguments(['usage', '--profile', 'p1', '--profile-id', 'p2'])), ctx),
        error => error.code === 'E_CLI_USAGE');
});

test('model set auto-fills expectedRevision when omitted and respects explicit revision flags', async () => {
    const ctx = mockContext((method, params) => {
        const parsed = METHOD_SPECS[method].schema.parse(params);
        if (method === 'conversations.get') return { ok: true, data: { conversationId: parsed.conversationId, revision: 7 } };
        return { ok: true, data: { conversationId: parsed.conversationId, revision: Number(parsed.expectedRevision) + 1, options: parsed.options } };
    });

    // 1. Omitted revision -> fetches conversations.get and fills expectedRevision=7
    const autoCmd = parseCommand(parseArguments(['model', 'set', '--conversation', 'conv-m1', '--profile', 'p-1', '--model', 'm-1']));
    const autoRes = await executeCommand(autoCmd, ctx);
    assert.equal(autoRes.result.ok, true);
    assert.equal(ctx.calls[0].method, 'conversations.get');
    assert.equal(ctx.calls[1].method, 'conversations.update');
    assert.equal(ctx.calls[1].params.expectedRevision, 7);
    assert.equal(ctx.calls[1].params.options.profileId, 'p-1');
    assert.equal(ctx.calls[1].params.options.modelId, 'm-1');

    // 2. Explicit --expected-revision -> does NOT fetch conversations.get, strictly sends caller value
    ctx.calls.length = 0;
    const explicitCmd = parseCommand(parseArguments(['model', 'set', '--conversation', 'conv-m1', '--profile', 'p-2', '--model', 'm-2', '--expected-revision', '4']));
    await executeCommand(explicitCmd, ctx);
    assert.equal(ctx.calls.length, 1);
    assert.equal(ctx.calls[0].method, 'conversations.update');
    assert.equal(ctx.calls[0].params.expectedRevision, 4);

    // 3. Explicit --revision -> strictly sends caller value
    ctx.calls.length = 0;
    const legacyRevCmd = parseCommand(parseArguments(['model', 'set', '--conversation', 'conv-m1', '--profile', 'p-3', '--model', 'm-3', '--revision', '9']));
    await executeCommand(legacyRevCmd, ctx);
    assert.equal(ctx.calls.length, 1);
    assert.equal(ctx.calls[0].params.expectedRevision, 9);

    // 4. Conflicting --revision and --expected-revision rejected
    await assert.rejects(
        executeCommand(parseCommand(parseArguments(['model', 'set', '--conversation', 'conv-m1', '--profile', 'p-1', '--model', 'm-1', '--revision', '4', '--expected-revision', '5'])), ctx),
        error => error.code === 'E_CLI_USAGE',
    );
});

test('model declare simple flag helper expands valid manual ModelEntry without fabricating limits or free pricing, and stays compatible with --entry/--params', async () => {
    const compatProfile = newProfile({
        profileId: 'relay-prof',
        label: 'Relay Provider',
        protocol: 'compatible_chat',
        baseUrl: 'https://relay.example.invalid/v1/',
        modelId: 'relay-chat-1',
    });
    const geminiProfile = newProfile({
        profileId: 'gemini-prof',
        label: 'Gemini Relay',
        protocol: 'gemini',
        baseUrl: 'https://gemini-relay.example.invalid/v1beta',
        modelId: 'gemini-custom',
    });
    const profiles = new Map([[compatProfile.profileId, compatProfile], [geminiProfile.profileId, geminiProfile]]);
    const catalog = new ModelCatalog(new MemoryCatalogPort());
    const calls = [];
    const client = {
        dataDir: process.cwd(),
        async request(method, params) {
            calls.push({ method, params: structuredClone(params) });
            const parsed = PROVIDER_RPC_SIGNATURES[method].parse(params);
            if (method === 'profiles.get') return { ok: true, data: { profile: profiles.get(parsed.profileId) } };
            if (method === 'models.list') return { ok: true, data: await catalog.list(parsed.profileId, parsed.cursor, parsed.limit) };
            if (method === 'models.declare') {
                const profile = profiles.get(parsed.profileId);
                const snapshot = await catalog.declare(profile, parsed.entry, parsed.expectedCatalogVersion);
                return { ok: true, data: { catalogVersion: snapshot.catalogVersion, entry: snapshot.entries.find(e => e.modelId === parsed.entry.modelId) } };
            }
            throw new Error('unexpected method: ' + method);
        },
    };
    const run = argv => executeCommand(parseCommand(parseArguments(argv)), { client, cwd: process.cwd(), readInput: async () => undefined });

    // 1. Simple mode on empty catalog -> auto-fetches expectedCatalogVersion=null and declares valid ModelEntry
    const first = await run([
        'model', 'declare',
        '--profile', compatProfile.profileId,
        '--model', 'relay-chat-1',
        '--context-window', '128000',
        '--max-output', '16384',
        '--tools',
        '--streaming',
        '--input-modalities', 'text,image',
        '--output-modalities', 'text',
        '--ttl-days', '90',
    ]);
    assert.equal(first.result.ok, true);
    const entry = first.result.data.entry;
    assert.equal(entry.modelId, 'relay-chat-1');
    assert.equal(entry.protocol, 'compatible_chat');
    assert.equal(entry.contextWindow.source, 'manual');
    assert.equal(entry.contextWindow.confidence, 'declared');
    assert.equal(entry.contextWindow.value, 128000);
    assert.deepEqual(entry.contextWindow.scope, { endpoint: 'https://relay.example.invalid/v1', modelId: 'relay-chat-1', routeId: null });
    assert.equal(entry.maxOutputTokens.value, 16384);
    assert.equal(entry.tools.status, 'supported');
    assert.equal(entry.tools.value, true);
    assert.equal(entry.streaming.status, 'supported');
    assert.equal(entry.streaming.value, true);
    assert.deepEqual(entry.inputModalities.value, ['text', 'image']);
    assert.deepEqual(entry.outputModalities.value, ['text']);
    assert.equal(entry.parameters.maxOutputTokens.value.wirePath, 'max_tokens');
    assert.equal(entry.parameters.maxOutputTokens.value.max, 16384);
    // Iron rule: pricing MUST remain unknown/null, never fabricated as 0/free
    assert.equal(entry.pricing.status, 'unknown');
    assert.equal(entry.pricing.value, null);
    // Validate that the declared entry is actually executable by catalog validators
    assert.doesNotThrow(() => validateCapabilities(entry, compatProfile, {
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        usesTools: true,
        inputTokenUpperBound: 1000,
        maxOutputTokens: 8192,
    }));
    assert.deepEqual(resolveParameters(entry, compatProfile, { maxOutputTokens: 8192 }), { max_tokens: 8192 });

    // 2. Second declaration on existing catalog auto-resolves current catalogVersion and leaves omitted --tools/--streaming as unknown
    const second = await run([
        'model', 'declare',
        '--profile', compatProfile.profileId,
        '--model', 'relay-chat-2',
        '--context-window', '65536',
        '--max-output', '4096',
    ]);
    assert.equal(second.result.ok, true);
    const secondEntry = second.result.data.entry;
    assert.equal(secondEntry.tools.status, 'unknown');
    assert.equal(secondEntry.tools.value, null);
    assert.equal(secondEntry.streaming.status, 'unknown');
    assert.equal(secondEntry.streaming.value, null);
    assert.equal(secondEntry.pricing.status, 'unknown');
    assert.equal(secondEntry.pricing.value, null);

    // 3. Gemini protocol generates generationConfig.maxOutputTokens + separate contextLimitMode
    const gem = await run([
        'model', 'declare',
        '--profile', geminiProfile.profileId,
        '--model', 'gemini-custom',
        '--context-window', '1048576',
        '--max-output', '65536',
        '--tools=false',
    ]);
    assert.equal(gem.result.ok, true);
    assert.equal(gem.result.data.entry.parameters.maxOutputTokens.value.wirePath, 'generationConfig.maxOutputTokens');
    assert.equal(gem.result.data.entry.contextLimitMode, 'separate');
    assert.equal(gem.result.data.entry.tools.status, 'supported');
    assert.equal(gem.result.data.entry.tools.value, false);

    // 4. Iron rule: missing --context-window or --max-output MUST reject instead of fabricating defaults
    await assert.rejects(run(['model', 'declare', '--profile', compatProfile.profileId, '--model', 'm-bad', '--max-output', '4096']),
        error => error.code === 'E_CLI_USAGE' && /context-window/.test(error.message));
    await assert.rejects(run(['model', 'declare', '--profile', compatProfile.profileId, '--model', 'm-bad', '--context-window', '32768']),
        error => error.code === 'E_CLI_USAGE' && /max-output/.test(error.message));

    // 5. Full --entry mode works and auto-fills expectedCatalogVersion; --params mode with explicit version skips models.list
    const fullEntry = structuredClone(entry);
    fullEntry.modelId = 'relay-full-entry';
    fullEntry.displayName = 'Relay Full Entry';
    for (const key of ['contextWindow', 'maxOutputTokens', 'inputModalities', 'outputModalities', 'tools', 'streaming', 'pricing']) {
        fullEntry[key].scope.modelId = 'relay-full-entry';
    }
    fullEntry.parameters.maxOutputTokens.scope.modelId = 'relay-full-entry';

    const viaEntry = await run(['model', 'declare', '--profile', compatProfile.profileId, '--entry', JSON.stringify(fullEntry)]);
    assert.equal(viaEntry.result.ok, true);
    assert.equal(viaEntry.result.data.entry.modelId, 'relay-full-entry');

    // Mixing --entry with simple flags is rejected
    await assert.rejects(
        run(['model', 'declare', '--profile', compatProfile.profileId, '--entry', JSON.stringify(fullEntry), '--context-window', '32768']),
        error => error.code === 'E_CLI_USAGE',
    );

    // Explicit --params with expectedCatalogVersion does not call extra models.list
    calls.length = 0;
    const viaParams = await run([
        'model', 'declare',
        '--profile', compatProfile.profileId,
        '--params', JSON.stringify({ expectedCatalogVersion: viaEntry.result.data.catalogVersion, entry: fullEntry }),
    ]);
    assert.equal(viaParams.result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'models.declare');
});

test('info renders new instance and per-bucket run counts cleanly and degrades gracefully on 1.21.1 responses', async () => {
    // 1. New 1.21.2 server.info payload
    const richInfo = {
        protocolVersion: 1,
        serverVersion: '1.21.2',
        serverInstanceId: 'srv-inst-20261215',
        pid: 42190,
        startedAt: '2026-12-15T08:30:00.000Z',
        accepting: true,
        activeRunCount: 2,
        pendingApprovalCount: 1,
        unknownRunCount: 1,
        pausedRunCount: 3,
        trackedRunCount: 7,
        controlLeaseMs: 90_000,
        methods: ['server.info', 'runs.start', 'runs.startInteractive'],
        capabilities: { executor: true, automaticModelExecution: true, terminalEventNotify: true },
    };
    const richLines = formatServerInfoLines(richInfo);
    assert.ok(richLines);
    const richText = richLines.join('\n');
    assert.match(richText, /Agent Server v1\.21\.2/);
    assert.match(richText, /srv-inst-20261215/);
    assert.match(richText, /PID 42190/);
    assert.match(richText, /启动时间/);
    assert.match(richText, /活跃 2 · 待批准 1 · 结果待核实 1 · 已暂停 3 · 跟踪总计 7/);
    assert.match(richText, /已注册方法 3 个/);

    const richCap = captureStreams();
    assert.equal(await emitResult(richCap.streams, { method: 'server.info', result: { ok: true, data: richInfo } }, false), 0);
    assert.match(richCap.stdout.join(''), /srv-inst-20261215/);
    assert.match(richCap.stdout.join(''), /跟踪总计 7/);

    // JSON mode stays raw structured JSON
    const richJsonCap = captureStreams();
    assert.equal(await emitResult(richJsonCap.streams, { method: 'server.info', result: { ok: true, data: richInfo } }, true), 0);
    assert.equal(JSON.parse(richJsonCap.stdout.join('')).data.serverInstanceId, 'srv-inst-20261215');

    // Interactive view also uses formatted info lines
    const interactiveRich = interactiveResultLines({ method: 'server.info', result: { ok: true, data: richInfo } }).join('\n');
    assert.match(interactiveRich, /srv-inst-20261215/);
    assert.match(interactiveRich, /待批准 1/);

    // 2. Legacy 1.21.1 server.info payload without new fields -> graceful fallback, no undefined/NaN
    const legacyInfo = {
        protocolVersion: 1,
        serverVersion: '1.21.1',
        accepting: true,
        activeRunCount: 0,
        controlLeaseMs: 90_000,
        capabilities: { executor: false },
    };
    const legacyText = formatServerInfoLines(legacyInfo).join('\n');
    assert.match(legacyText, /Agent Server v1\.21\.1/);
    assert.match(legacyText, /运行统计：活跃 0$/m);
    assert.doesNotMatch(legacyText, /undefined|NaN|实例信息/);
});

test('CONTROL_CONFLICT and STALE_RUN_EPOCH errors render holder, remaining seconds, epoch diagnostics, and actionable commands', async () => {
    const now = Date.parse('2026-12-15T10:00:00.000Z');
    const controlErr = {
        code: 'CONTROL_CONFLICT',
        message: '当前控制租约由另一个客户端持有',
        retryable: false,
        mayHaveStarted: false,
        details: {
            holderClientId: 'client-other-77',
            holderCallerHost: 'codex',
            remainingSeconds: 58,
            controlEpoch: 4,
            expiresAt: '2026-12-15T10:00:58.000Z',
            conversationId: 'conv-lock-1',
        },
    };
    const controlLines = formatConflictDiagnosticLines(controlErr, now).join('\n');
    assert.match(controlLines, /client-other-77/);
    assert.match(controlLines, /codex/);
    assert.match(controlLines, /当前控制代次：4/);
    assert.match(controlLines, /约 58 秒后到期/);
    assert.match(controlLines, /--observe/);
    assert.match(controlLines, /sandbox_agent control claim --conversation conv-lock-1 --takeover/);

    // Legacy CONTROL_CONFLICT (only controlEpoch + expiresAt) computes remaining seconds safely
    const legacyControlLines = formatConflictDiagnosticLines({
        code: 'CONTROL_CONFLICT',
        message: '当前控制租约由另一个客户端持有',
        details: { controlEpoch: 2, expiresAt: '2026-12-15T10:00:35.000Z' },
    }, now).join('\n');
    assert.match(legacyControlLines, /当前控制代次：2/);
    assert.match(legacyControlLines, /约 35 秒后到期/);
    assert.doesNotMatch(legacyControlLines, /undefined|NaN/);

    // emitResult (non-JSON) includes diagnostic guidance on stderr and preserves exitCode 8
    const errCap = captureStreams();
    assert.equal(await emitResult(errCap.streams, { method: 'server.claimControl', result: { ok: false, error: controlErr } }, false), 8);
    assert.match(errCap.stderr.join(''), /CONTROL_CONFLICT/);
    assert.match(errCap.stderr.join(''), /client-other-77/);
    assert.match(errCap.stderr.join(''), /--takeover/);

    // STALE_RUN_EPOCH diagnostics
    const staleErr = {
        code: 'STALE_RUN_EPOCH',
        message: '执行代次已经变化，请查询原执行',
        retryable: false,
        mayHaveStarted: false,
        details: {
            currentRunEpoch: 6,
            expectedRunEpoch: 5,
            runId: 'run-stale-1',
            conversationId: 'conv-stale-1',
            state: 'paused',
        },
    };
    const staleLines = formatConflictDiagnosticLines(staleErr, now).join('\n');
    assert.match(staleLines, /当前执行代次：6/);
    assert.match(staleLines, /请求携带代次：5/);
    assert.match(staleLines, /当前状态：paused/);
    assert.match(staleLines, /sandbox_agent runs get run-stale-1 --conversation conv-stale-1/);
    assert.match(staleLines, /--run-epoch 6/);

    // Interactive error output also surfaces diagnostics
    const interactiveStale = interactiveResultLines({ method: 'runs.cancel', result: { ok: false, error: staleErr } }).join('\n');
    assert.match(interactiveStale, /当前执行代次：6/);
    assert.match(interactiveStale, /--run-epoch 6/);

    // formatUsageOverviewLines returns undefined safely on incomplete payloads
    assert.equal(formatUsageOverviewLines({}), undefined);
});

test('cancelExecution & exec exit codes freeze visible epoch without fetching newer epoch and preserve exit 7 for unknown results', async () => {
    // 1. cancelExecution never calls runs.get before runs.cancel and sends the exact frozen epoch (8, not 9)
    const calls = [];
    const client = {
        async request(method, params) {
            calls.push({ method, params: structuredClone(params) });
            if (method === 'runs.cancel') {
                return { ok: false, error: { code: 'STALE_RUN_EPOCH', message: 'epoch changed', details: { currentRunEpoch: 9, expectedRunEpoch: params.expectedRunEpoch } } };
            }
            return { ok: true, data: { state: 'running', runEpoch: 9 } };
        },
    };
    const stale = await cancelExecution(client, 'conv-c1', 'run-c1', 5000, { expectedRunEpoch: 8 });
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'STALE_RUN_EPOCH');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'runs.cancel');
    assert.equal(calls[0].params.expectedRunEpoch, 8);

    // Missing expectedRunEpoch refuses to silently fetch latest
    calls.length = 0;
    const missing = await cancelExecution(client, 'conv-c1', 'run-c1', 5000);
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'STALE_RUN_EPOCH');
    assert.equal(calls.length, 0);

    // 2. waitForExecution ignores in-flight runs.get returning epoch=9 after abort fires at visible epoch=8
    let visibleEpoch = 8;
    const abort = new AbortController();
    let releaseInFlightGet;
    const fakeMonitorClient = Object.assign(new EventEmitter(), {
        eventCursor: new AppliedEventCursor(),
        async subscribeEvents() { return { ok: true, data: { subscriptionId: 'sub-1' } }; },
        async unsubscribeEvents() { return { ok: true, data: {} }; },
        async readEvents() { return { ok: true, data: { events: [], hasMore: false, nextCursor: 'c1' } }; },
        async ackEvents() { return { ok: true, data: {} }; },
        async request(method) {
            if (method === 'conversations.get') return { ok: true, data: { conversationId: 'conv-c1' }, eventCursor: 'c0' };
            if (method === 'runs.get') {
                return await new Promise(resolve => { releaseInFlightGet = resolve; });
            }
            return { ok: true, data: {} };
        },
    });
    const waitPromise = waitForExecution(fakeMonitorClient, 'conv-c1', 'run-c1', {
        signal: abort.signal,
        onRunObserved(run) {
            if (!abort.signal.aborted && typeof run.runEpoch === 'number') visibleEpoch = run.runEpoch;
        },
    });
    while (!releaseInFlightGet) await new Promise(r => setTimeout(r, 10));
    // Press Ctrl+C while in-flight runs.get is unresolved -> freeze epoch at 8
    const frozenAtPress = visibleEpoch;
    abort.abort();
    releaseInFlightGet({ ok: true, data: { state: 'running', runEpoch: 9, cleanupState: 'pending' } });
    await waitPromise;
    assert.equal(frozenAtPress, 8);
    assert.equal(visibleEpoch, 8, 'In-flight runs.get returning epoch 9 MUST NOT overwrite visible epoch 8 after abort');

    // 3. Exit code contract: cancelled+released+resultStatus='unknown' MUST stay exit 7 (not 130); normal known cancel stays 130
    const unknownCancelled = { ok: true, data: { state: 'cancelled', cleanupState: 'released', resultStatus: 'unknown', waitEnded: true } };
    assert.equal(resolveExecExitCode(unknownCancelled, { isExec: true, cancelRequested: false, forcedFrontendExit: false }), 7);
    assert.equal(resolveExecExitCode(unknownCancelled, { isExec: true, cancelRequested: true, forcedFrontendExit: false, signalExitCode: 130 }), 7);

    const normalCancelled = { ok: true, data: { state: 'cancelled', cleanupState: 'released', resultStatus: 'cancelled' } };
    assert.equal(resolveExecExitCode(normalCancelled, { isExec: true, cancelRequested: false, forcedFrontendExit: false }), 130);
    assert.equal(resolveExecExitCode(normalCancelled, { isExec: true, cancelRequested: true, forcedFrontendExit: false, signalExitCode: 130 }), 130);
});

test('InteractiveCli cancelRun & leaveCurrentConversation freeze displayed runEpoch and abort before writing on epoch/view change', async () => {
    const writes = [];
    const client = Object.assign(new EventEmitter(), {
        dataDir: process.cwd(),
        getControlLease: () => undefined,
        releaseControl: async () => ({ ok: true, data: {} }),
        async request(method, params) {
            if (method === 'runs.get') {
                return { ok: true, data: { runId: params.runId, runEpoch: 9, state: 'running', phase: 'thinking' } };
            }
            writes.push({ method, params: structuredClone(params) });
            return { ok: false, error: { code: 'STALE_RUN_EPOCH', message: 'epoch changed' } };
        },
    });
    const ui = new InteractiveCli({ words: [], options: { plain: true } }, client, captureStreams().streams);
    try {
        ui.conversation = { conversationId: 'conv-ui-1', retention: { mode: 'archive' }, historyEpoch: 0 };
        ui.run = { runId: 'run-ui-1', runEpoch: 8, state: 'running', phase: 'thinking' };
        // cancelRun sees epoch=8 on screen, fresh returns epoch=9 -> MUST stop without sending runs.cancel
        await ui.cancelRun(false);
        assert.equal(writes.length, 0, 'cancelRun MUST NOT replace epoch 8 with fresh epoch 9');
        assert.equal(ui.run.runEpoch, 9);

        // leaveCurrentConversation sends the exact screen epoch=8 to runs.cancel (not fetching 9 first)
        ui.run = { runId: 'run-ui-1', runEpoch: 8, state: 'running', phase: 'thinking' };
        const left = await ui.leaveCurrentConversation('close', true);
        assert.equal(left, false);
        assert.equal(writes.length, 1);
        assert.equal(writes[0].method, 'runs.cancel');
        assert.equal(writes[0].params.expectedRunEpoch, 8);
    } finally {
        await ui.finish(0);
    }
});

test('Review B M5/L4: interactive rejects --params.budget, --interactive=false does not bypass budget, and budget flag conflicts reject', async () => {
    const ctx = mockContext((method, params) => ({ ok: true, data: { method, params } }));

    // 1. runs start-interactive rejects budget embedded in --params instead of silently deleting it
    await assert.rejects(
        executeCommand(parseCommand(parseArguments([
            'runs', 'start-interactive',
            '--conversation', 'conv-b1',
            '--params', JSON.stringify({ budget: { maxCostMicros: 500000 } }),
        ])), ctx),
        error => error.code === 'E_CLI_USAGE' && /budget|预算/i.test(error.message),
    );

    // 2. exec --interactive=false without budget MUST NOT silently fall back to runs.startInteractive
    const nonInteractiveExec = parseCommand(parseArguments(['exec', '--conversation', 'conv-b2', '--interactive=false', '--text', 'hello']));
    await assert.rejects(
        executeCommand(nonInteractiveExec, ctx),
        error => error.code === 'E_CLI_USAGE',
    );

    // 3. Conflicting --max-usd and --budget.maxCostMicros rejected instead of silent override
    assert.throws(
        () => parseBudget(parseArguments(['--max-usd', '1', '--budget', JSON.stringify({ maxCostMicros: 500000 })])),
        error => error.code === 'E_CLI_USAGE' && /maxCostMicros|max-usd|max-cny|冲突|预算/i.test(error.message),
    );
    await assert.rejects(
        executeCommand(parseCommand(parseArguments([
            'runs', 'start',
            '--conversation', 'conv-b3',
            '--text', 'hello',
            '--max-usd', '1',
            '--budget', JSON.stringify({ maxCostMicros: 500000 }),
        ])), { ...ctx, readInput: async () => ({ text: 'hello' }) }),
        error => error.code === 'E_CLI_USAGE' && /maxCostMicros|max-usd|max-cny|冲突|预算/i.test(error.message),
    );
});
