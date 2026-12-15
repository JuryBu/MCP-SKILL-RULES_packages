import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { compressionRequestView, ProviderCompressionModelPort } from '../../../src/agent-server/context/server-adapter.ts';
import { validateCompressionResult } from '../../../src/agent-server/context/compaction.ts';
import { computeContextLimits, sealSummaryNode } from '../../../src/agent-server/context/index.ts';
import { createFixture, estimate } from './context-fixtures.mjs';
import { newProfile, MemoryProfilePort } from '../../../src/agent-server/profiles/profile-store.js';
import { createProviderServices } from '../../../src/agent-server/providers/services.js';
import { MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.js';
import { entryFromMetadata, MemoryCatalogPort } from '../../../src/agent-server/models/catalog.js';

const adapter = new ProviderCompressionModelPort({});
test('only official metered DeepSeek summaries ask for native JSON, preserving original quotes and the output limit', async () => {
    const service = createProviderServices({ accountingPort: new MemoryAccountingPort(), profilePort: new MemoryProfilePort(),
        catalogPort: new MemoryCatalogPort(), transport: { request: () => assert.fail('unexpected network request') } });
    const observed = new Date(Date.now() - 1000).toISOString();
    const expiresAt = new Date(Date.now() + 120000).toISOString();
    const body = JSON.stringify({ targets: [{ text: 'status={"ok":true}' }] });
    const view = compressionRequestView('compatible_chat', { reason: 'hard', chunk: { body, digestByteLimit: 32000 } });
    assert.equal(view.messages[1].content, body);
    assert.match(view.messages[0].content, /2400 characters/);
    assert.match(view.messages[0].content, /Escape double quotes/);
    const prepare = async (baseUrl, modelId, compressionDigest) => {
        const profile = { ...newProfile({ profileId: 'fixture', label: 'offline', protocol: 'compatible_chat', modelId, baseUrl }),
            revision: 1, quotaScopeId: 'fixture-account' };
        const entry = entryFromMetadata(profile, { id: modelId, context_window: 131072, max_output_tokens: 8192 }, observed, expiresAt);
        const evidence = value => ({ ...entry.contextWindow, value });
        entry.inputModalities = evidence(['text']);
        entry.outputModalities = evidence(['text']);
        entry.parameters.maxOutputTokens = evidence({ type: 'integer', min: 1, max: 8192, wirePath: 'max_tokens' });
        service.profiles.get = async () => profile;
        service.models.get = async () => ({ catalog: { catalogVersion: 'test', profileRevision: 1, expiresAt }, entry });
        service.ledger.read = async () => ({ budget: { maxOutputTokens: 8192, mode: 'metered', currency: 'XXX', deadlineAt: expiresAt } });
        const result = await service.prepareRequest({ profileId: profile.profileId, rootBudgetId: 'root', modelId, compressionDigest, view,
            inputTokenUpperBound: 6000, inputUpperBoundReliable: true, parameters: { maxOutputTokens: 8192 }, maxOutputTokens: 8192,
            inputModalities: ['text'], outputModalities: ['text'], versions: { conversationId: 'fixture', runId: 'run', roundId: 'round',
                stepId: 'step', actionId: 'action', runEpoch: 1, historyEpoch: 0, appendSeq: 1, viewRevision: 0,
                workspaceRevision: 0, toolSchemaHash: '', skillVersions: {}, attachmentManifestHash: '', nativeReplayHash: '' } });
        const wire = JSON.parse(result.snapshot.body);
        assert.equal(wire.max_tokens, 8192);
        assert.equal(wire.messages.at(-1).content, body);
        return wire.response_format;
    };
    const official = 'https://api.deepseek.com';
    assert.deepEqual(await prepare(official, 'deepseek-flash', true), { type: 'json_object' });
    assert.deepEqual(await prepare(official + '/v1', 'deepseek-v4-pro', true), { type: 'json_object' });
    assert.equal(await prepare(official, 'deepseek-flash', false), undefined);
    assert.equal(await prepare('https://mirror.invalid/v1', 'deepseek-flash', true), undefined);
    assert.equal(await prepare(official, 'other-model', true), undefined);
});

test('literal newlines in a digest preserve text, quoted commands and source checks without another call', () => {
    const request = { reason: 'hard', attemptId: 'initial', snapshot: { effectiveModelFingerprint: 'model' },
        chunk: { body: '{"semanticTail":{"continuesPreviousRequired":false}}', inputBodyHash: 'source', sourceSpans: [] } };
    const respond = (text, stop = 'completed') => adapter.result(request, { attemptId: 'initial', complete: true, stop: { kind: stop },
        toolCalls: [], problems: [], blocks: [{ type: 'text', text }] }, { bodyHash: 'fixture' }, true);
    const body = '改签 "8" 分钟\\\r\n\n\t保持原值\\n';
    const raw = JSON.stringify({ continuesPrevious: true, body, skeleton: 'index', title: 'title', unresolved: [] }, null, 2)
        .replace('\\r\\n\\n\\t', '\r\n\n\t');
    assert.throws(() => JSON.parse(raw), SyntaxError);
    const result = respond(raw);
    assert.equal(result.complete, true);
    assert.equal(result.digest.body, body);
    assert.equal(result.usage.validationRepairEligible, false);
    assert.equal(respond(raw, 'truncated').complete, false);
    assert.equal(respond(raw.replace('"continuesPrevious": true,', '')).complete, false);
    assert.equal(respond(raw.replace('保持', '\u0000保持')).complete, false);
    assert.equal(respond(raw.slice(0, -1)).complete, false);
});

test('a broken string around command JSON must not become a trusted digest', () => {
    const request = { reason: 'hard', attemptId: 'initial', snapshot: { effectiveModelFingerprint: 'model' },
        chunk: { body: '{"semanticTail":null}', inputBodyHash: 'source', sourceSpans: [] } };
    const malformed = '{"body":"output={"ok":true}","skeleton":"index","title":"test","unresolved":[]}';
    const result = adapter.result(request, { attemptId: 'initial', complete: true, stop: { kind: 'completed' },
        toolCalls: [], problems: [], blocks: [{ type: 'text', text: malformed }] }, { bodyHash: 'fixture' }, true);
    assert.equal(result.complete, false);
    assert.equal(result.usage.validationRepairEligible, true);
    assert.equal(result.digest.body, malformed);
});

test('a complete four-field reply cannot lose a previous segment: request and correction state both legal shapes', () => {
    const digest = { body: 'new facts', skeleton: 'new index', title: 'new', unresolved: [] };
    const body = JSON.stringify({ semanticTail: { body: 'prior facts', continuesPreviousRequired: false }, targets: [] });
    const request = { reason: 'hard', attemptId: 'initial', snapshot: { effectiveModelFingerprint: 'model' },
        chunk: { body, inputBodyHash: 'source', sourceSpans: [] } };
    const respond = value => adapter.result(request, { attemptId: request.attemptId, complete: true, stop: { kind: 'completed' },
        toolCalls: [], problems: [], blocks: [{ type: 'text', text: JSON.stringify(value) }] }, { bodyHash: 'fixture' }, true);
    const invalid = respond(digest);
    assert.equal(invalid.complete, false);
    assert.equal(invalid.usage.digestValidation, 'semantic tail continuation');
    assert.equal(invalid.usage.validationRepairEligible, true);
    const first = compressionRequestView('compatible_chat', request).messages;
    const repair = compressionRequestView('compatible_chat', { ...request, validationRepair: {
        previousAttemptId: request.attemptId, validationError: invalid.usage.digestValidation, previousResponse: invalid.digest.body,
    } }).messages;
    assert.deepEqual(repair.slice(0, 2), first);
    assert.equal(first[1].content, body);
    const correction = JSON.parse(repair.at(-1).content).validationRepair;
    assert.equal(correction.previousResponse, invalid.digest.body);
    assert.ok(first[0].content.endsWith(correction.requiredOutput));
    assert.match(correction.requiredOutput, /"continuesPrevious":true/);
    assert.match(correction.requiredOutput, /"continuesPrevious":false,"reorganizedTail":/);
    assert.equal(respond({ ...digest, continuesPrevious: false }).complete, false);
    assert.equal(respond({ ...digest, body: 'prior and new facts', continuesPrevious: true }).complete, true);
    const separate = respond({ ...digest, continuesPrevious: false, reorganizedTail: { ...digest, body: 'prior facts' } });
    assert.equal(separate.complete, true);
    assert.equal(separate.digest.reorganizedTail.body, 'prior facts');
});

test('the output contract distinguishes first, within-round and fold requests across protocols', () => {
    for (const protocol of ['compatible_chat', 'gemini', 'anthropic', 'openai_responses']) {
        const system = (reason, semanticTail) => {
            const view = compressionRequestView(protocol, { reason, chunk: { body: JSON.stringify({ semanticTail }) } });
            return view.system ?? view.systemInstruction?.parts[0].text ?? view.messages[0].content;
        };
        const first = system('background', null);
        assert.match(first, /"unresolved":\[\]/);
        assert.doesNotMatch(first, /continuesPrevious/);
        const continuation = system('hard', { continuesPreviousRequired: true });
        assert.match(continuation, /"continuesPrevious":true/);
        assert.doesNotMatch(continuation, /"continuesPrevious":false|reorganizedTail/);
        assert.doesNotMatch(system('fold', null), /"unresolved"|continuesPrevious/);
    }
});

function invalidResult(request, committed = true, patch = {}) {
    const target = JSON.parse(request.chunk.body).targets[0];
    return adapter.result(request, { attemptId: request.attemptId, complete: true, stop: { kind: 'completed' },
        toolCalls: [], problems: [], blocks: [{ type: 'text', text: JSON.stringify({ body: 'ordinary invalid digest',
            title: 'fixture', skeleton: 'fixture', unresolved: [{ quote: 'missing fixture quote',
                source: { itemId: target.span.itemId, blockId: target.span.blockId } }] }) }], ...patch }, { bodyHash: 'fixture' }, committed);
}

test('offline real failedResult keeps its source failure but is known complete', async () => {
    if (!process.env.KNOWN_INVALID_CANDIDATE) return;
    const candidate = JSON.parse(await readFile(process.env.KNOWN_INVALID_CANDIDATE, 'utf8'));
    const result = candidate.failedResult;
    assert.equal(candidate.state, 'failed');
    assert.equal(candidate.pendingRequest, null);
    assert.equal(candidate.chunks.length, 3);
    assert.equal(result.usage.reason, 'fold');
    assert.equal(result.usage.digestValidation, 'unresolved source ambiguous');
    assert.ok(candidate.validationRepair);
    const request = { attemptId: result.requestAttemptId, snapshot: candidate.snapshot,
        chunk: { inputBodyHash: result.inputBodyHash, sourceSpans: result.coverage.map(entry => entry.span) } };
    assert.throws(() => validateCompressionResult(request, result), error => error.code === 'CONTEXT_SOURCE_GAP'
        && error.mayHaveStarted === false && error.details.knownInvalidDigest === true);
    console.log(JSON.stringify({ candidateId: candidate.candidateId, attemptId: result.attemptId, reason: result.usage.reason,
        chunks: candidate.chunks.length, providerComplete: result.usage.providerComplete, providerStop: result.usage.providerStop,
        validationRepairEligible: result.usage.validationRepairEligible, apiRequests: 0 }));
});

test('original fold text accepts only presentation fields and grants no requirement authority', async () => {
    if (!process.env.KNOWN_INVALID_CANDIDATE) return;
    const candidate = JSON.parse(await readFile(process.env.KNOWN_INVALID_CANDIDATE, 'utf8'));
    const failed = candidate.failedResult;
    const request = { reason: 'fold', attemptId: failed.requestAttemptId, snapshot: candidate.snapshot,
        chunk: { inputBodyHash: failed.inputBodyHash, sourceSpans: failed.coverage.map(entry => entry.span) } };
    const response = { attemptId: failed.attemptId, complete: true, stop: { kind: 'completed' }, toolCalls: [], problems: [],
        blocks: [{ type: 'text', text: failed.digest.body }] };
    const result = adapter.result(request, response, { bodyHash: failed.usage.bodyHash }, true);
    assert.equal(result.complete, true);
    assert.equal(result.digest.body, JSON.parse(failed.digest.body).body);
    assert.deepEqual(result.digest.unresolved, []);
    assert.equal(result.digest.resolutions, undefined);
});

test('real batch requirement records and completed resolutions survive a fold with original failed provider text', async () => {
    if (!process.env.KNOWN_INVALID_CANDIDATE) return;
    const original = JSON.parse(await readFile(process.env.KNOWN_INVALID_CANDIDATE, 'utf8'));
    const value = createFixture({ rounds: 30, active: false });
    const nodes = Array.from({ length: 25 }, (_, index) => sealSummaryNode({ kind: 'batch', nodeId: `fold-child-${index}`,
        firstSeq: index * 2 + 1, lastSeq: index * 2 + 2, roundIds: [`round-${index + 1}`], sourceSpans: [],
        chunkIds: [], parentBatchIds: [], modelFingerprint: 'fixture', anchors: [], body: `ordinary child ${index}`,
        skeleton: 'child', title: 'child', unresolved: index === 3 ? original.batch.unresolved : [] }));
    value.port.capture.view = { revision: 1, historyEpoch: 1, coveredEndSeq: 50, nodes };
    value.port.capture.viewRevision = 1;
    value.model.onGenerate = async (request, _signal, result) => request.reason !== 'fold' ? result : adapter.result(request,
        { attemptId: request.attemptId, complete: true, stop: { kind: 'completed' }, toolCalls: [], problems: [],
            blocks: [{ type: 'text', text: original.failedResult.digest.body }] }, { bodyHash: 'fixture' }, true);
    const handle = await value.compactor.start({ conversationId: value.port.capture.conversationId, config: value.config,
        execution: value.port.capture.execution, reason: 'background' });
    const candidate = await handle.completion;
    assert.equal(candidate.state, 'ready');
    assert.equal(candidate.validationRepair, undefined);
    const fold = candidate.folds[0];
    assert.deepEqual(fold.unresolved, original.batch.unresolved);
    for (const child of fold.children) assert.equal(child.hash, nodes.find(node => node.nodeId === child.nodeId).hash);
    assert.ok(original.batch.unresolved.some(record => record.resolvedBy?.length));
    console.log(JSON.stringify({ inheritedOriginalBatchRecords: fold.unresolved.length,
        resolvedRecords: fold.unresolved.filter(record => record.resolvedBy?.length).length, children: fold.children.length, apiRequests: 0 }));
});

test('background known invalid stops after the single repair, preserves old view and permits fully estimated safe input', async () => {
    const value = createFixture();
    value.model.onGenerate = async request => invalidResult(request, true, {
        blocks: [{ type: 'text', text: JSON.stringify({ body: 'missing title', skeleton: 'index', unresolved: [] }) }],
    });
    const oldView = structuredClone(value.port.capture.view);
    const handle = await value.compactor.start({ conversationId: value.port.capture.conversationId,
        config: value.config, execution: value.port.capture.execution, reason: 'background' });
    const candidate = await handle.completion;
    assert.equal(value.model.calls.length, 2);
    assert.equal(candidate.state, 'failed');
    assert.equal(candidate.pendingRequest, null);
    assert.equal(candidate.error.details.knownInvalidDigest, true);
    assert.equal(value.compactor.hasLocalCompaction(candidate.conversationId), false);
    assert.equal(value.port.commits, 0);
    assert.deepEqual(value.port.capture.view, oldView);
    assert.equal((await value.compactor.context(candidate.conversationId)).scheduler.state, 'circuitBroken');
    const limits = computeContextLimits(value.config.model.contextWindow, value.config.model.maxOutputTokens, value.config.policy);
    let estimates = 0;
    const input = { conversationId: candidate.conversationId, config: value.config, execution: value.port.capture.execution,
        stepSeq: value.port.capture.stepSeq, limits, estimate: async () => { estimates++; return estimate(100); } };
    assert.equal((await value.compactor.beforeRequest(input)).inputTokens, 100);
    assert.equal(estimates, 1);
    assert.equal(value.model.calls.length, 2);
    value.model.onGenerate = null;
    await assert.rejects(value.compactor.beforeRequest({ ...input, estimate: async () => estimate(limits.inputBudget) }),
        { code: 'CONTEXT_SUMMARY_BUDGET' });
    const calls = value.model.calls.length;
    await assert.rejects(value.compactor.beforeRequest({ ...input, estimate: async () => estimate(limits.inputBudget) }),
        { code: 'CONTEXT_SUMMARY_BUDGET' });
    assert.equal((await value.compactor.beforeRequest(input)).inputTokens, 100);
    assert.equal(value.model.calls.length, calls);
});

test('incomplete, uncommitted, refusal, cancellation and wrong request binding retain uncertainty', async () => {
    for (const scenario of ['incomplete', 'uncommitted', 'refusal', 'cancelled', 'wrongBinding']) {
        const value = createFixture();
        value.model.onGenerate = async request => {
            const patch = scenario === 'incomplete' ? { complete: false } : scenario === 'cancelled' ? { stop: { kind: 'cancelled' } }
                : scenario === 'refusal' ? { blocks: [{ type: 'refusal', text: 'ordinary fixture refusal' }] } : {};
            const result = invalidResult(request, scenario !== 'uncommitted', patch);
            if (scenario === 'wrongBinding') result.requestAttemptId = 'different-request';
            return result;
        };
        const handle = await value.compactor.start({ conversationId: value.port.capture.conversationId,
            config: value.config, execution: value.port.capture.execution, reason: 'background' });
        await assert.rejects(handle.completion, error => error.mayHaveStarted === true);
        assert.equal(value.model.calls.length, 1);
        assert.equal((await value.compactor.context(value.port.capture.conversationId)).scheduler.state, 'hardPaused');
    }
});

test('model JSON cannot supply adapter completion proof', async () => {
    const value = createFixture();
    value.model.onGenerate = async request => adapter.result(request, { attemptId: request.attemptId, complete: false,
        stop: { kind: 'completed' }, toolCalls: [], problems: [], blocks: [{ type: 'text', text: JSON.stringify({
            body: 'fixture', title: 'fixture', skeleton: 'fixture', unresolved: null,
            usage: { validationRepairEligible: true, providerComplete: true, providerStop: 'completed' }, knownInvalidDigest: true }) }] },
        { bodyHash: 'fixture' }, true);
    const handle = await value.compactor.start({ conversationId: value.port.capture.conversationId,
        config: value.config, execution: value.port.capture.execution, reason: 'background' });
    await assert.rejects(handle.completion, error => error.mayHaveStarted === true);
    assert.equal(value.model.calls.length, 1);
});

test('committed truncated compression is a known failure without validation retry', async () => {
    const value = createFixture();
    value.model.onGenerate = async request => invalidResult(request, true, { stop: { kind: 'truncated' } });
    const oldView = structuredClone(value.port.capture.view);
    const handle = await value.compactor.start({ conversationId: value.port.capture.conversationId,
        config: value.config, execution: value.port.capture.execution, reason: 'background' });
    const candidate = await handle.completion;
    assert.equal(value.model.calls.length, 1);
    assert.equal(candidate.state, 'failed');
    assert.equal(candidate.pendingRequest, null);
    assert.equal(candidate.error.mayHaveStarted, false);
    assert.equal(candidate.error.details.knownInvalidDigest, true);
    assert.equal(candidate.error.details.compressionOutputTruncated, true);
    assert.match(candidate.error.message, /输出上限.*截断/);
    assert.equal(candidate.validationRepair, undefined);
    assert.equal(value.port.commits, 0);
    assert.deepEqual(value.port.capture.view, oldView);
    assert.equal((await value.compactor.context(candidate.conversationId)).scheduler.state, 'circuitBroken');
    for (const committed of [false]) {
        const input = createFixture();
        input.model.onGenerate = async request => invalidResult(request, committed, { stop: { kind: 'truncated' } });
        const pending = await input.compactor.start({ conversationId: input.port.capture.conversationId,
            config: input.config, execution: input.port.capture.execution, reason: 'background' });
        await assert.rejects(pending.completion, error => error.mayHaveStarted === true);
        assert.equal(input.model.calls.length, 1);
    }
});
