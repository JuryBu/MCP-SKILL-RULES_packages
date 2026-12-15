import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { MemoryStore } from '../../../src/agent-server/storage/memory.ts';
import { StoreCompactionPort } from '../../../src/agent-server/storage/context-port.ts';
import { contextContent, contextStateKey, initialContextState } from '../../../src/agent-server/storage/context-transactions.ts';
import { applyPublishedHistoryFeedback, feedbackSourceNodeIds, readHistoryFeedbackSnapshot,
    readHistoryFeedbackState, recordHistoryHit } from '../../../src/agent-server/context/feedback.ts';
import { createHistorySourcePort } from '../../../src/agent-server/context/sources.ts';
import { fitCompactionSummary, generateCompaction, prepareCompaction } from '../../../src/agent-server/context/compaction.ts';
import { renderSummary, renderSummaryView, sealSummaryNode, validateSummaryNodes } from '../../../src/agent-server/context/view.ts';
import { renderCommunicationWindow } from '../../../src/agent-server/context/communication-window.ts';
import { appendPlainUser, ContextService, injectSummaryText } from '../../../src/agent-server/context/service.ts';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.ts';
import { hashBytes, hashContext } from '../../../src/agent-server/context/config.ts';
import { conservativeTextTokens, totalContextTokens } from '../../../src/agent-server/context/budget.ts';
import { FixtureCompressionModel, FixturePort, execution, fixtureConfig } from './context-fixtures.mjs';

const conversationId = 'fixture-conversation';
const makeNode = ordinal => sealSummaryNode({ kind: 'batch', nodeId: `owned-summary-${ordinal}`, firstSeq: ordinal * 2 - 1,
    lastSeq: ordinal * 2, roundIds: [`round-${ordinal}`], sourceSpans: [], chunkIds: [], parentBatchIds: [],
    modelFingerprint: 'owned-feedback-model', anchors: [], unresolved: [], body: `BODY_FACT_${ordinal} ${'b'.repeat(240)}`,
    skeleton: `SKELETON_FACT_${ordinal}`, title: `TITLE_${ordinal}` });

async function seeded(store, policy = {}, historySize = 8, coveredRounds = 3, persistentHistory = false,
    textForRound = ordinal => `owned input ${ordinal}`) {
    const config = fixtureConfig({ policy: { stableHeadBatches: 1, stableTailBatches: 1, middleSkeletonBatches: 0,
        foldAfterBatches: 20, maxActiveNodes: 16, ...policy } });
    const raw = new FixturePort(config);
    for (let ordinal = 1; ordinal <= historySize; ordinal++) raw.appendRound(textForRound(ordinal), { active: ordinal === historySize,
        ...(persistentHistory ? { modelValue: { kind: 'model', protocol: 'compatible_chat', response: {
            attemptId: `persistent-fixture-${ordinal}`, modelId: 'context-fixture-model', complete: true, canExecuteTools: false, problems: [],
            blocks: [{ type: 'text', text: `fixture answer ${ordinal}`, nativeRef: `fixture-native-${ordinal}` }], toolCalls: [],
            replayMessages: [{ role: 'assistant', content: `fixture answer ${ordinal}` }],
            raw: { httpStatus: 200, headers: {}, body: `fixture answer ${ordinal}`, json: {} } } } } : {}) });
    raw.capture.stepSeq = 16;
    const lease = execution();
    const view = { revision: 1, historyEpoch: 1, coveredEndSeq: coveredRounds * 2,
        nodes: Array.from({ length: coveredRounds }, (_, index) => makeNode(index + 1)) };
    const viewContentId = randomUUID();
    const conversation = { conversationId, principalId: 'owned-feedback', state: 'open', retention: { mode: 'archive' },
        activeRunId: lease.runId, historyEpoch: 1, appendSeq: raw.capture.appendSeq, viewRevision: 1, workspaceRevision: 0,
        eventSeq: '0', historyRoot: raw.capture.historyRoot };
    const run = { conversationId, kind: lease.kind, runId: lease.runId, rootRunId: lease.rootBudgetId, rootBudgetId: lease.rootBudgetId,
        runEpoch: lease.runEpoch, state: 'running', activeRoundId: 'round-8', deadlineAt: lease.deadlineAt };
    const state = { ...initialContextState(), execution: lease, compressionGeneration: 'owned-feedback-generation',
        effectiveModelFingerprint: config.modelFingerprint, viewContentId };
    await store.commitTransition({ expected: [{ key: { conversationId, kind: 'conversation', id: conversationId }, revision: null },
        { key: { conversationId, kind: 'run', id: lease.runId }, revision: null }, { key: contextStateKey(conversationId), revision: null }],
        records: [{ key: { conversationId, kind: 'conversation', id: conversationId }, revision: 1, value: conversation },
            { key: { conversationId, kind: 'run', id: lease.runId }, revision: 1, value: run },
            { key: contextStateKey(conversationId), revision: 1, value: state }],
        contents: [contextContent(conversationId, viewContentId, 'context_view', view),
            ...[...raw.contents].map(([contentId, value]) => {
                const item = raw.items.find(entry => entry.contentId === contentId);
                return { ...contextContent(conversationId, contentId, 'owned_feedback_raw', value),
                    ...(persistentHistory ? { indexHistory: true, history: { view: 'raw', effective: true,
                        role: item.role, roundId: item.roundId, stepId: item.stepId, runId: item.runId, runEpoch: item.runEpoch,
                        ...(item.providerProtocol ? { providerProtocol: item.providerProtocol } : {}) } } : {}) };
            })] });
    const observed = new Proxy(store, { get(target, property) {
        if (property === 'readHistory') return async query => {
            const page = await raw.readHistory(query);
            const current = await target.getRecord({ conversationId, kind: 'conversation', id: conversationId });
            return { ...page, viewRevision: current.value.viewRevision };
        };
        if (property === 'readModelStepPairings') return async query => query.stepIds.map(() => 'complete');
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    const port = new StoreCompactionPort(observed);
    const sources = createHistorySourcePort(raw, { conversationId });
    return { store: observed, port, sources, config, lease, raw, view };
}

async function candidateFor(fixture, reason = 'background') {
    const current = await fixture.port.inspect(conversationId);
    const capture = await fixture.port.claim({ conversationId, expectedHistoryEpoch: current.historyEpoch,
        expectedViewRevision: current.viewRevision, expectedGeneration: current.compressionGeneration,
        compressionGeneration: randomUUID(), execution: fixture.lease });
    const candidate = await prepareCompaction({ port: fixture.port, sources: fixture.sources, capture,
        config: fixture.config, execution: fixture.lease, reason });
    await fixture.port.saveCandidate(candidate);
    const model = new FixtureCompressionModel();
    await generateCompaction({ candidate, priorView: capture.view, port: fixture.port, sources: fixture.sources,
        model, signal: new AbortController().signal });
    return { candidate, model };
}

async function publish(fixture, candidate) {
    return fixture.port.publishCandidate({ candidate, receiptKey: { principalId: 'owned-feedback', clientId: 'owned-feedback-test',
        conversationId, clientCommandId: randomUUID() } });
}

const hit = (store, hitId, target = { nodeId: 'owned-summary-2' }, currentStep = 16) => recordHistoryHit(store,
    { conversationId, historyEpoch: 1, currentStep, hitId, ...target });

test('legacy Record bootstrap reads only the latest K stored raw rounds and survives a fresh StorePort without a model or summary rewrite', async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store, {}, 80, 76);
        const pages = [];
        const contentIds = new Set();
        const observed = new Proxy(fixture.store, { get(target, property) {
            if (property === 'readHistory') return async query => { pages.push(query); return target.readHistory(query); };
            if (property === 'readArtifact') return async query => { contentIds.add(query.artifactId); return target.readArtifact(query); };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        } });
        const port = new StoreCompactionPort(observed);
        const before = await store.getRecord(contextStateKey(conversationId));
        const view = await port.ensureCommunicationWindow({ conversationId, policy: fixture.config.policy });
        assert.equal(view.communicationWindow.entries.length, 10);
        assert.deepEqual(view.communicationWindow.entries.map(entry => entry.roundIds), Array.from({ length: 10 }, (_, index) => [`round-${index + 67}`]));
        assert.equal(pages.length, 1);
        assert.ok(pages.every(query => query.direction === 'backward' && query.throughSeq === 152 && query.includeValues === false));
        assert.equal(view.communicationWindow.bootstrap.stoppedBy, 'window_full');
        assert.equal(view.communicationWindow.bootstrap.scannedItems, 50);
        assert.ok(view.communicationWindow.entries.every(entry => entry.originals.some(part => part.role === 'user' && part.text.startsWith('owned input '))));
        assert.ok([...contentIds].filter(id => /^(user|model)-\d+-content$/.test(id)).every(id => Number(id.split('-')[1]) >= 67 && Number(id.split('-')[1]) <= 76));
        assert.equal([...contentIds].filter(id => /^(user|model)-\d+-content$/.test(id)).length, 20);
        assert.ok(!JSON.stringify(view.communicationWindow).includes('BODY_FACT_'));
        const after = await store.getRecord(contextStateKey(conversationId));
        assert.equal(after.value.viewContentId, before.value.viewContentId);
        assert.equal(after.value.candidateId, before.value.candidateId);
        assert.deepEqual(view.nodes, fixture.view.nodes);
        pages.length = 0;
        const reopened = new StoreCompactionPort(observed);
        const reused = await reopened.ensureCommunicationWindow({ conversationId, policy: fixture.config.policy });
        assert.deepEqual(reused.communicationWindow, view.communicationWindow);
        assert.equal(pages.length, 0);
    } finally { await store.close(); }
});

test('legacy bootstrap keeps missing original gaps and bounded scan gaps without substituting the old summary', async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store);
        const missingId = 'user-3-content';
        const observed = new Proxy(fixture.store, { get(target, property) {
            if (property === 'readContent') return async (owner, id) => {
                if (id === missingId) throw Object.assign(new Error('fixture original is no longer stored'), { code: 'CONTENT_NOT_FOUND' });
                return target.readContent(owner, id);
            };
            if (property === 'readArtifact') return async query => {
                if (query.artifactId === missingId) throw Object.assign(new Error('fixture original is no longer stored'), { code: 'CONTENT_NOT_FOUND' });
                return target.readArtifact(query);
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        } });
        const port = new StoreCompactionPort(observed);
        const view = await port.ensureCommunicationWindow({ conversationId, policy: fixture.config.policy });
        const missing = view.communicationWindow.entries.find(entry => entry.roundIds.includes('round-3'));
        assert.ok(missing.gaps.some(gap => gap.contentId === missingId && gap.reason === 'original_unavailable'));
        assert.equal(view.communicationWindow.bootstrap.complete, false);
        assert.equal(view.communicationWindow.bootstrap.scanComplete, true);
        assert.ok(!JSON.stringify(view.communicationWindow).includes('BODY_FACT_'));
        const { bootstrapCommunicationWindow } = await import('../../../src/agent-server/context/communication-window.ts');
        const bounded = await bootstrapCommunicationWindow({ conversationId, historyEpoch: 1, viewRevision: 1, coveredEndSeq: 6,
            policy: fixture.config.policy, history: fixture.port, sources: fixture.sources, maxScanItems: 1 });
        assert.equal(bounded.bootstrap.complete, false);
        assert.equal(bounded.bootstrap.stoppedBy, 'scan_limit');
        assert.equal(bounded.bootstrap.scannedItems, 1);
        assert.ok(bounded.bootstrap.gaps.some(gap => gap.reason === 'scan_limit'));
        const absent = await bootstrapCommunicationWindow({ conversationId, historyEpoch: 1, viewRevision: 1, coveredEndSeq: 6,
            policy: fixture.config.policy, sources: fixture.sources, history: { readContent: fixture.port.readContent.bind(fixture.port),
                readHistory: async () => ({ items: [], hasMore: false, nextCursor: null, historyEpoch: 1, viewRevision: 1, appendSeq: 6 }) } });
        assert.equal(absent.bootstrap.complete, false);
        assert.ok(absent.bootstrap.gaps.some(gap => gap.code === 'RAW_HISTORY_UNAVAILABLE'));
    } finally { await store.close(); }
});

test('existing compiled SQLite worker persists raw bootstrap and a cold StorePort reuses it without rereading originals', async () => {
    const { openAgentStore } = await import('../../../dist/agent-server/storage/index.js');
    const root = await mkdtemp(join(tmpdir(), 'sandbox-context-i8-bootstrap-'));
    let store;
    try {
        store = await openAgentStore({ dataDir: join(root, 'store') });
        const fixture = await seeded(store, {}, 32, 28, true);
        let reads = 0;
        const observe = target => new Proxy(target, { get(owner, property) {
            if (property === 'readHistory') return async query => { if (query.direction === 'backward' && query.throughSeq === 56) reads++; return owner.readHistory(query); };
            const value = Reflect.get(owner, property, owner);
            return typeof value === 'function' ? value.bind(owner) : value;
        } });
        const port = new StoreCompactionPort(observe(store));
        const model = new FixtureCompressionModel();
        const service = new ContextService({ compaction: { port, sources: fixture.sources, model } });
        const built = await service.buildView({ conversationId, modelId: 'context-fixture-model', adapter: new CompatibleChatAdapter(),
            baseView: { protocol: 'compatible_chat', messages: [] }, context: { signal: new AbortController().signal,
                readHistory: query => store.readHistory({ ...query, conversationId }), readContent: contentId => store.readContent(conversationId, contentId) } });
        assert.match(built.view.messages[0].content, /Communication originals.*owned input 19/s);
        assert.equal(built.view.messages.at(-1).content, 'fixture answer 32');
        assert.equal(model.calls.length, 0);
        const first = await port.ensureCommunicationWindow({ conversationId, policy: fixture.config.policy });
        assert.equal(first.communicationWindow.entries.length, 10);
        assert.deepEqual(first.communicationWindow.entries.map(entry => entry.roundIds), Array.from({ length: 10 }, (_, index) => [`round-${index + 19}`]));
        assert.equal(reads, 1);
        assert.equal(first.communicationWindow.bootstrap.complete, true);
        await store.close();
        store = await openAgentStore({ dataDir: join(root, 'store') });
        reads = 0;
        const reopened = new StoreCompactionPort(observe(store));
        const second = await reopened.ensureCommunicationWindow({ conversationId, policy: fixture.config.policy });
        assert.deepEqual(second.communicationWindow, first.communicationWindow);
        assert.equal(reads, 0);
        assert.equal((await reopened.inspect(conversationId)).view.communicationWindow.hash, first.communicationWindow.hash);
    } finally {
        await store?.close();
        assert.equal(dirname(resolve(root)), resolve(tmpdir()));
        assert.ok(resolve(root).startsWith(join(resolve(tmpdir()), 'sandbox-context-i8-bootstrap-')));
        await rm(root, { recursive: true });
    }
});

test('real MemoryStore revoke retains the unknown attempt and concurrent old callbacks cannot replace the new candidate pointer', async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store);
        const original = await candidateFor(fixture);
        const pendingRequest = original.model.calls[0];
        const unknown = { ...structuredClone(original.candidate), state: 'unknown', pendingRequest,
            error: { code: 'CONTEXT_ATTEMPT_UNKNOWN', message: 'ordinary retained fixture attempt', mayHaveStarted: true, attemptId: pendingRequest.attemptId } };
        await fixture.port.saveCandidate(unknown);
        await fixture.port.saveCandidate({ ...structuredClone(unknown), state: 'generating' });
        assert.equal((await fixture.port.getCandidate(conversationId, unknown.candidateId)).state, 'unknown');
        const revoked = { ...structuredClone(unknown), publicationRevoked: { reason: 'hard_takeover',
            revokedAt: new Date().toISOString(), pendingAttemptId: pendingRequest.attemptId } };
        await fixture.port.revokeCandidatePublication(revoked);
        const retained = await fixture.port.getCandidate(conversationId, unknown.candidateId);
        assert.equal(retained.state, 'unknown');
        assert.equal(retained.pendingRequest.attemptId, pendingRequest.attemptId);
        assert.deepEqual(retained.error, unknown.error);
        await fixture.port.revokeCandidatePublication({ ...structuredClone(original.candidate), pendingRequest: null,
            state: 'discarded', error: null, publicationRevoked: revoked.publicationRevoked });
        assert.deepEqual(await fixture.port.getCandidate(conversationId, unknown.candidateId), retained);
        assert.equal((await fixture.port.inspect(conversationId)).candidateId, null);
        const next = await candidateFor(fixture);
        assert.notEqual(next.candidate.candidateId, unknown.candidateId);
        const callbacks = await Promise.allSettled([
            fixture.port.saveCandidate({ ...structuredClone(unknown), state: 'ready' }),
            fixture.port.revokeCandidatePublication(revoked),
            fixture.port.saveCandidate(structuredClone(next.candidate)),
        ]);
        assert.ok(callbacks.every(result => result.status === 'fulfilled'));
        const current = await fixture.port.inspect(conversationId);
        assert.equal(current.candidateId, next.candidate.candidateId);
        assert.equal(current.viewRevision, 1);
        assert.deepEqual(await fixture.port.getCandidate(conversationId, unknown.candidateId), retained);
        assert.equal((await fixture.port.getCandidate(conversationId, next.candidate.candidateId)).state, 'ready');
        await assert.rejects(publish(fixture, { ...retained, state: 'ready' }), /撤销|候选|代次|资格|来源/);
        assert.equal((await fixture.port.inspect(conversationId)).candidateId, next.candidate.candidateId);
        const resolved = { ...structuredClone(retained), pendingRequest: null, state: 'discarded', error: null,
            publicationRevoked: { ...retained.publicationRevoked, resolution: { attemptId: pendingRequest.attemptId, status: 'notAccepted' } } };
        await fixture.port.revokeCandidatePublication(resolved);
        assert.equal((await fixture.port.getCandidate(conversationId, unknown.candidateId)).pendingRequest, null);
        await fixture.port.revokeCandidatePublication(revoked);
        assert.equal((await fixture.port.getCandidate(conversationId, unknown.candidateId)).state, 'discarded');
        assert.equal((await fixture.port.inspect(conversationId)).candidateId, next.candidate.candidateId);
    } finally { await store.close(); }
});

test('explicit useful marks persist idempotently without changing the stable view; reads do not mark', async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store);
        const before = await fixture.port.inspect(conversationId);
        const stable = renderSummary(before.view.nodes, fixture.config.policy).text;
        assert.equal((await readHistoryFeedbackState(store, { conversationId, historyEpoch: 1 })).feedbackRevision, 0);
        assert.equal((await readHistoryFeedbackState(store, { conversationId, historyEpoch: 1 })).feedbackRevision, 0);
        const first = await hit(store, 'owned-hit-1');
        const replay = await hit(store, 'owned-hit-1', { nodeId: 'owned-summary-2' }, 18);
        assert.equal(first.hitCount, 1);
        assert.equal(replay.hitCount, 1);
        assert.equal(replay.replayed, true);
        const after = await fixture.port.inspect(conversationId);
        assert.deepEqual(after.view, before.view);
        assert.equal(after.viewRevision, before.viewRevision);
        assert.equal(renderSummary(after.view.nodes, fixture.config.policy).text, stable);
        const state = await readHistoryFeedbackState(store, { conversationId, historyEpoch: 1, nodeId: 'owned-summary-2' });
        assert.equal(state.target.hitCount, 1);
        assert.equal(state.pending, true);
        assert.equal(state.appliedFeedbackRevision, 0);
    } finally { await store.close(); }
});

test('concurrent useful marks preserve both counts and the latest step', async () => {
    const store = new MemoryStore();
    try {
        await seeded(store);
        await Promise.all([hit(store, 'owned-hit-left', undefined, 18), hit(store, 'owned-hit-right', undefined, 16)]);
        const state = await readHistoryFeedbackState(store, { conversationId, historyEpoch: 1, nodeId: 'owned-summary-2' });
        assert.equal(state.target.hitCount, 2);
        assert.equal(state.target.lastHitStep, 18);
        assert.equal(state.feedbackRevision, 2);
    } finally { await store.close(); }
});

for (const reason of ['background', 'hard']) test(`${reason} publication applies late marks and reaches the actual chat serializer`, async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store);
        await hit(store, `owned-${reason}-early`);
        const { candidate } = await candidateFor(fixture, reason);
        assert.equal(candidate.snapshot.historyFeedback.entries[0].hitCount, 1);
        assert.ok(candidate.chunks.some(chunk => chunk.digest.body));
        await hit(store, `owned-${reason}-late`);
        await publish(fixture, candidate);
        const current = await fixture.port.inspect(conversationId);
        validateSummaryNodes(current.view.nodes);
        const selected = current.view.nodes.find(node => node.nodeId === 'owned-summary-2');
        assert.equal(selected.historyFeedback.hitCount, 2);
        assert.equal(selected.historyFeedback.level, 'body');
        const rendered = renderSummary(current.view.nodes, fixture.config.policy);
        assert.ok(rendered.text.includes('BODY_FACT_2'));
        const send = appendPlainUser(injectSummaryText({ protocol: 'compatible_chat' }, rendered.text), 'continue owned task');
        const encoded = new CompatibleChatAdapter().encode(send, 'owned-feedback-model', {});
        assert.ok(JSON.stringify(encoded).includes('BODY_FACT_2'));
        const state = await readHistoryFeedbackState(store, { conversationId, historyEpoch: 1, nodeId: selected.nodeId });
        assert.equal(state.pending, false);
        assert.equal(state.appliedFeedbackRevision, 2);
    } finally { await store.close(); }
});

test('raw round marks enter the next batch and fold retains original useful node and round marks', async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store, { foldAfterBatches: 3, maxActiveNodes: 3, keepCompleteRounds: 3 });
        await hit(fixture.store, 'owned-original-node');
        await hit(fixture.store, 'owned-old-round', { roundId: 'round-2' });
        await hit(fixture.store, 'owned-raw-round', { roundId: 'round-4' });
        const { candidate } = await candidateFor(fixture);
        assert.ok(candidate.snapshot.historyFeedback.entries.some(entry => entry.target.id === 'round-4'));
        await publish(fixture, candidate);
        const capture = await fixture.port.inspect(conversationId);
        const folded = capture.view.nodes.find(node => node.kind === 'fold');
        assert.ok(folded);
        assert.ok(feedbackSourceNodeIds(folded).includes('owned-summary-2'));
        assert.equal(folded.historyFeedback.hitCount, 2);
        assert.equal(folded.historyFeedback.level, 'body');
        const rawBatch = capture.view.nodes.find(node => node.roundIds.includes('round-4'));
        assert.notEqual(rawBatch.nodeId, folded.nodeId);
        assert.equal(rawBatch.historyFeedback.hitCount, 1);
        await hit(fixture.store, 'owned-mark-after-fold', { nodeId: 'owned-summary-2' }, 20);
        const snapshot = await readHistoryFeedbackSnapshot(store, { conversationId, historyEpoch: 1, nodes: capture.view.nodes });
        const next = applyPublishedHistoryFeedback(capture.view, snapshot, 20);
        assert.equal(next.nodes.find(node => node.nodeId === folded.nodeId).historyFeedback.hitCount, 3);
        validateSummaryNodes(next.nodes);
    } finally { await store.close(); }
});

test('folded raw round shares exactly the three hits of its members and none from the retained tail', async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store, { foldAfterBatches: 3, maxActiveNodes: 3 });
        await hit(fixture.store, 'owned-original-node');
        await hit(fixture.store, 'owned-old-round', { roundId: 'round-2' });
        await hit(fixture.store, 'owned-raw-round', { roundId: 'round-4' });
        const { candidate } = await candidateFor(fixture);
        await publish(fixture, candidate);
        const { view } = await fixture.port.inspect(conversationId);
        const folded = view.nodes.find(node => node.kind === 'fold');
        assert.deepEqual(folded.roundIds, ['round-2', 'round-3', 'round-4']);
        assert.equal(folded.historyFeedback.hitCount, 3);
        assert.ok(folded.children.some(child => child.firstSeq === 7));
        for (const child of folded.children) {
            const archived = await fixture.port.readSummary({ conversationId, historyEpoch: view.historyEpoch,
                nodeId: child.nodeId, hash: child.hash });
            assert.equal(archived?.nodeId, child.nodeId);
            assert.equal(archived?.hash, child.hash);
            assert.equal(archived.firstSeq, child.firstSeq);
            assert.equal(archived.lastSeq, child.lastSeq);
        }
        assert.equal(view.nodes.at(-1).historyFeedback, undefined);
        validateSummaryNodes(view.nodes);
    } finally { await store.close(); }
});

test('old ready fold archives a newly compressed child by exact identity without calling the model again', async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store, { foldAfterBatches: 3, maxActiveNodes: 3 });
        const { candidate, model } = await candidateFor(fixture);
        const legacy = structuredClone(candidate);
        delete legacy.snapshot.foldLayout;
        const prior = await fixture.port.inspect(conversationId);
        const unseen = legacy.folds[0].children.find(child => !prior.view.nodes.some(node => node.hash === child.hash));
        assert.ok(unseen);
        await fixture.port.saveCandidate(legacy);
        const attempts = model.calls.length;
        await publish(fixture, legacy);
        const archived = await fixture.port.readSummary({ conversationId, historyEpoch: 1, nodeId: unseen.nodeId, hash: unseen.hash });
        assert.equal(archived?.hash, unseen.hash);
        assert.equal(model.calls.length, attempts);
    } finally { await store.close(); }
});

test('a useful mark racing the publication commit is included after the normal revision retry', async () => {
    const store = new MemoryStore();
    try {
        const fixture = await seeded(store);
        await hit(store, 'owned-race-before');
        const { candidate, model } = await candidateFor(fixture);
        let injected = false;
        const racing = new Proxy(fixture.store, { get(target, property) {
            if (property === 'commitTransition') return async transition => {
                if (!injected && transition.events?.some(event => event.type === 'context.published')) {
                    injected = true;
                    await hit(store, 'owned-race-during-commit');
                }
                return target.commitTransition(transition);
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        } });
        fixture.port = new StoreCompactionPort(racing);
        const generated = model.calls.length;
        await publish(fixture, candidate);
        assert.equal(injected, true);
        assert.equal(model.calls.length, generated);
        const capture = await fixture.port.inspect(conversationId);
        assert.equal(capture.view.nodes.find(node => node.nodeId === 'owned-summary-2').historyFeedback.hitCount, 2);
        assert.equal(capture.view.historyFeedbackRevision, 2);
    } finally { await store.close(); }
});

test('a tight budget exhausts ordinary tiers before reducing an explicitly useful body', () => {
    const policy = fixtureConfig({ policy: { stableHeadBatches: 1, stableTailBatches: 1, middleSkeletonBatches: 0 } }).policy;
    const nodes = [1, 2, 3].map(makeNode);
    const view = applyPublishedHistoryFeedback({ historyEpoch: 1, revision: 1, coveredEndSeq: 6, nodes },
        { historyEpoch: 1, revision: 1, entries: [{ target: { kind: 'node', id: nodes[1].nodeId }, hitCount: 2,
            lastHitStep: 20, feedbackRevision: 1 }] }, 20);
    const desired = view.nodes.map((node, index) => {
        if (index === 1) return node;
        const { hash: _previousHash, ...content } = node;
        return sealSummaryNode({ ...content, body: node.title, skeleton: node.title });
    });
    const budget = renderSummary(desired, policy, Number.MAX_SAFE_INTEGER, text => text.length).tokens;
    const rendered = renderSummary(view.nodes, policy, budget, text => text.length);
    assert.ok(rendered.tokens <= budget);
    assert.equal(rendered.levels.find(entry => entry.nodeId === nodes[1].nodeId).level, 'body');
    assert.ok(rendered.text.includes('BODY_FACT_2'));
});

test('legacy nodes keep their exact prefix, unresolved clauses survive tier changes and the budget remains hard', () => {
    const policy = fixtureConfig({ policy: { stableHeadBatches: 1, stableTailBatches: 1, middleSkeletonBatches: 0 } }).policy;
    const nodes = [1, 2, 3].map(makeNode);
    const legacy = { historyEpoch: 1, revision: 1, coveredEndSeq: 6, nodes };
    assert.equal(applyPublishedHistoryFeedback(legacy, { historyEpoch: 1, revision: 0, entries: [] }, 20), legacy);
    const unresolved = { id: 'owned-unresolved', quote: '保持尚未完成的37毫秒要求', source: { itemId: 'owned-source', blockId: 'text',
        startByte: 0, endByte: 1, sha256: 'owned', blockHash: 'owned', purpose: 'target' } };
    const { hash: _previousHash, ...content } = nodes[1];
    nodes[1] = sealSummaryNode({ ...content, unresolved: [unresolved] });
    const view = applyPublishedHistoryFeedback({ ...legacy, nodes }, { historyEpoch: 1, revision: 1,
        entries: [{ target: { kind: 'node', id: nodes[1].nodeId }, hitCount: 3, lastHitStep: 20, feedbackRevision: 1 }] }, 20);
    const rendered = renderSummary(view.nodes, policy, 1100, text => text.length);
    assert.ok(rendered.tokens <= 1100);
    assert.ok(rendered.text.includes(unresolved.quote));
    assert.throws(() => renderSummary(view.nodes, policy, 20, text => text.length), error => error.code === 'CONTEXT_SUMMARY_BUDGET');
    const snapshot = { historyEpoch: 1, revision: 1, entries: [{ target: { kind: 'node', id: nodes[1].nodeId },
        hitCount: 3, lastHitStep: 20, feedbackRevision: 1 }] };
    const aged = applyPublishedHistoryFeedback(view, snapshot, 1000);
    assert.equal(aged.nodes[1].historyFeedback.level, 'skeleton');
    assert.ok(renderSummary(aged.nodes, policy).text.includes(unresolved.quote));
});

test('long raw communication fits a small shared summary budget and keeps the published prefix after SQLite reopen', async () => {
    const { openAgentStore } = await import('../../../dist/agent-server/storage/index.js');
    const root = await mkdtemp(join(tmpdir(), 'sandbox-context-i8-window-budget-'));
    let store;
    try {
        store = await openAgentStore({ dataDir: join(root, 'store') });
        const longOriginal = '主人原文里的具体事实、纠正和未完工作需要保留。'.repeat(2200);
        const fixture = await seeded(store, { keepCompleteRounds: 1, taskPlanManaged: true }, 14, 10, true,
            ordinal => ordinal <= 12 ? `original round ${ordinal}: ${longOriginal} END_${ordinal}` : `recent raw tail ${ordinal}`);
        await fixture.port.ensureCommunicationWindow({ conversationId, policy: fixture.config.policy });
        const current = await fixture.port.inspect(conversationId);
        const capture = await fixture.port.claim({ conversationId, expectedHistoryEpoch: current.historyEpoch,
            expectedViewRevision: current.viewRevision, expectedGeneration: current.compressionGeneration,
            compressionGeneration: randomUUID(), execution: fixture.lease });
        const candidate = await prepareCompaction({ port: fixture.port, sources: fixture.sources, capture,
            config: fixture.config, execution: fixture.lease, reason: 'hard' });
        const budget = 4096;
        const adapter = new CompatibleChatAdapter();
        candidate.snapshot = { ...candidate.snapshot, requestBudget: { target: 5000, inputBudget: 6000, summaryBudget: budget,
            fixedInputTokens: 100, nativeViewHash: 'fixture-window-budget', modelId: 'context-fixture-model', adapterVersion: adapter.version } };
        await fixture.port.saveCandidate(candidate);
        const model = new FixtureCompressionModel();
        model.onGenerate = (request, signal, result) => {
            const tail = JSON.parse(request.chunk.body).semanticTail;
            return tail ? { ...result, digest: { ...result.digest, continuesPrevious: Boolean(tail.continuesPreviousRequired),
                ...(!tail.continuesPreviousRequired ? { reorganizedTail: { body: tail.body, skeleton: tail.skeleton, title: tail.title } } : {}) } } : result;
        };
        await generateCompaction({ candidate, priorView: capture.view, port: fixture.port, sources: fixture.sources, model,
            signal: new AbortController().signal });
        assert.equal(candidate.state, 'ready');
        assert.equal(candidate.nextView.communicationWindow.entries.length, 10);
        assert.ok(conservativeTextTokens(renderCommunicationWindow(candidate.nextView.communicationWindow)) > budget);
        assert.throws(() => renderSummary(candidate.nextView.nodes, fixture.config.policy,
            Math.max(0, budget - conservativeTextTokens(renderCommunicationWindow(candidate.nextView.communicationWindow)))), /超过预算/);
        const rawWindow = structuredClone(candidate.nextView.communicationWindow);
        const rawPart = rawWindow.entries.flatMap(entry => entry.originals).find(part => part.role === 'user');
        const rawContent = await store.readContent(conversationId, rawPart.retrieval.contentId);
        assert.ok(rawContent.text.length > 40_000);
        assert.equal(rawPart.sha256, hashBytes(rawContent.text));
        const rendered = renderSummaryView(candidate.nextView, fixture.config.policy, budget);
        assert.ok(rendered.tokens <= budget);
        assert.match(rendered.text, /BODY_FACT_1/);
        assert.notEqual(rendered.communicationRendering.mode, 'originals');
        assert.match(rendered.communicationRendering.text, /original index|original excerpt|originals indexed/);
        const excerpts = renderSummaryView({ ...candidate.nextView, renderedLevels: undefined, communicationRendering: undefined }, fixture.config.policy, 12000);
        assert.equal(excerpts.communicationRendering.mode, 'excerpts');
        assert.ok(excerpts.tokens <= 12000);
        assert.deepEqual(candidate.nextView.communicationWindow, rawWindow);
        let measuredText;
        const fitted = await fitCompactionSummary({ snapshot: candidate.snapshot, nodes: candidate.nextView.nodes,
            coveredEndSeq: candidate.nextView.coveredEndSeq, summaryBudget: budget, communicationWindow: rawWindow,
            estimateCompaction: async (snapshot, summary) => {
                measuredText = summary.text;
                return { estimate: { rules: 0, schema: 0, native: summary.tokens + 100, summary: 0, retained: 0, media: 0, protocol: 0, confidence: 'conservative' },
                    nativeViewHash: hashContext(summary.text), modelId: 'context-fixture-model', adapterVersion: adapter.version };
            } });
        assert.equal(fitted.rendered.text, measuredText);
        assert.equal(fitted.rendered.text, rendered.text);
        const requestInput = target => ({ conversationId, modelId: 'context-fixture-model', adapter,
            policy: fixture.config.policy, baseView: { protocol: 'compatible_chat', messages: [] }, context: {
                signal: new AbortController().signal, readHistory: query => target.readHistory({ ...query, conversationId }),
                readContent: contentId => target.readContent(conversationId, contentId) } });
        const measured = await new ContextService().createCompactionEstimator(requestInput(store), fixture.lease)(candidate.snapshot,
            { coveredEndSeq: candidate.nextView.coveredEndSeq, text: fitted.rendered.text, tokens: fitted.rendered.tokens });
        assert.ok(totalContextTokens(measured.estimate) > fitted.rendered.tokens);
        await publish(fixture, candidate);
        const state = await store.getRecord(contextStateKey(conversationId));
        const published = await store.readContent(conversationId, state.value.viewContentId);
        assert.deepEqual(published.communicationWindow, rawWindow);
        assert.equal(published.communicationRendering.text, rendered.communicationRendering.text);
        const build = async target => new ContextService().buildView({ ...requestInput(target), summaryView: published });
        const first = await build(store);
        assert.equal(first.view.messages[0].content, renderSummaryView(published, fixture.config.policy, budget).text);
        assert.equal(hashContext(first.view), measured.nativeViewHash);
        assert.equal(first.view.messages.at(-1).content, 'fixture answer 14');
        await store.close();
        store = await openAgentStore({ dataDir: join(root, 'store') });
        const coldState = await store.getRecord(contextStateKey(conversationId));
        const coldView = await store.readContent(conversationId, coldState.value.viewContentId);
        assert.deepEqual(coldView, published);
        const replay = await build(store);
        assert.equal(replay.view.messages[0].content, first.view.messages[0].content);
        assert.deepEqual(coldView.communicationWindow, rawWindow);
        const original = await store.readContent(conversationId, rawPart.retrieval.contentId);
        assert.equal(hashBytes(original.text), rawPart.sha256);
        console.log(JSON.stringify({ summaryBudget: budget, sentSummaryTokens: conservativeTextTokens(first.view.messages[0].content),
            rawCommunicationTokens: conservativeTextTokens(renderCommunicationWindow(rawWindow)), renderingMode: published.communicationRendering.mode,
            prefixHash: hashBytes(first.view.messages[0].content), rawWindowHash: rawWindow.hash, sqliteColdReopen: true, actualProviderRequests: 0 }));
    } finally {
        await store?.close();
        assert.equal(dirname(resolve(root)), resolve(tmpdir()));
        assert.ok(resolve(root).startsWith(join(resolve(tmpdir()), 'sandbox-context-i8-window-budget-')));
        await rm(root, { recursive: true });
    }
});

test('existing compiled SQLite worker keeps source feedback and published tiers across a normal store cold reopen', async () => {
    const { openAgentStore } = await import('../../../dist/agent-server/storage/index.js');
    const root = await mkdtemp(join(tmpdir(), 'sandbox-context-history-feedback-'));
    let store;
    let before;
    try {
        store = await openAgentStore({ dataDir: join(root, 'store') });
        const fixture = await seeded(store);
        await hit(store, 'owned-sqlite-one');
        await hit(store, 'owned-sqlite-two');
        const { candidate } = await candidateFor(fixture, 'hard');
        await publish(fixture, candidate);
        before = await readHistoryFeedbackState(store, { conversationId, historyEpoch: 1, nodeId: 'owned-summary-2' });
        const state = await store.getRecord(contextStateKey(conversationId));
        const viewBefore = await store.readContent(conversationId, state.value.viewContentId);
        await store.close();
        store = await openAgentStore({ dataDir: join(root, 'store') });
        assert.deepEqual(await readHistoryFeedbackState(store, { conversationId, historyEpoch: 1, nodeId: 'owned-summary-2' }), before);
        const coldState = await store.getRecord(contextStateKey(conversationId));
        const coldView = await store.readContent(conversationId, coldState.value.viewContentId);
        assert.deepEqual(coldView, viewBefore);
        assert.equal(coldView.nodes.find(node => node.nodeId === 'owned-summary-2').historyFeedback.level, 'body');
        const replay = await hit(store, 'owned-sqlite-two');
        assert.equal(replay.replayed, true);
        assert.equal(replay.hitCount, 2);
        console.log(JSON.stringify({ sqliteWorker: 'existing-compiled-dist', feedbackModules: 'source-ts', coldReopen: true,
            actualProviderRequests: 0, feedbackRevision: before.feedbackRevision, viewHash: hashContext(coldView) }));
    } finally {
        await store?.close();
        assert.equal(dirname(resolve(root)), resolve(tmpdir()));
        await rm(root, { recursive: true });
    }
});
