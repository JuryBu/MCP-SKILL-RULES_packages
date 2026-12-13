import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { createProviderExecutor } from '../../../src/agent-server/execution.ts';
import { InputAttachmentService } from '../../../src/agent-server/media/input-attachments.ts';
import { dispatchInputAttachment } from '../../../src/agent-server/media/input-rpc.ts';
import { entryFromMetadata, modelScope } from '../../../src/agent-server/models/catalog.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { createAgentRuntime } from '../../../src/agent-server/runtime.ts';
import { MemoryStore } from '../../../src/agent-server/storage/memory.ts';
import { caller, conversationRecord, digest } from './conversation-lifecycle-fixtures.mjs';

const selection = (() => {
    const profile = newProfile({ profileId: 'reference-race-fixture', label: 'offline fixture',
        protocol: 'gemini', baseUrl: 'http://127.0.0.1:1/v1beta', modelId: 'fixture-model' });
    const observed = new Date().toISOString(), expires = new Date(Date.now() + 60000).toISOString();
    const entry = entryFromMetadata(profile, { name: 'models/fixture-model' }, observed, expires);
    entry.inputModalities = { value: ['text', 'image'], status: 'supported', source: 'verified_fixture',
        sourceRef: 'reference-race-fixture', observedAt: observed, expiresAt: expires,
        scope: modelScope(profile, entry.modelId, entry.routeId), version: 'fixture-v1', confidence: 'contract_checked' };
    return { profile, entry };
})();

async function fixture(run) {
    const root = await mkdtemp(join(resolve(tmpdir()), 'sandbox-reference-1210-'));
    const store = new MemoryStore();
    const attachments = new InputAttachmentService({ store, limits: { chunkBytes: 17 } });
    const files = [];
    try {
        for (const [index, colour] of [0x11, 0x78, 0xde].entries()) {
            const bytes = Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002024401003b', 'hex');
            bytes[13] = colour;
            const source = join(root, `synthetic-${index}.gif`);
            await writeFile(source, bytes);
            files.push({ source, bytes });
        }
        const conversations = ['first', 'second'].map(id => conversationRecord('temporary', id));
        await store.commitTransition({ expected: conversations.map(({ key }) => ({ key, revision: null })), records: conversations });
        await run({ attachments, files, store });
    } finally {
        await store.close();
        for (const { source } of files) await unlink(source);
        await rmdir(root);
    }
}

function request(context, conversationId, index, clientCommandId = `prepare-${index}`) {
    return { conversationId, clientCommandId, kind: 'file', source: context.files[index].source,
        expectedSha256: digest(context.files[index].bytes) };
}

async function prepare(context, conversationId, index, clientCommandId) {
    const result = await dispatchInputAttachment(context.attachments, 'conversations.references.prepare',
        request(context, conversationId, index, clientCommandId), caller);
    return result.reference;
}

async function render(context, conversationId, references, model = selection) {
    const view = await context.attachments.appendUser(conversationId, { protocol: 'gemini' }, { references }, model);
    return view.contents[0].parts.flatMap(part => part.inlineData ? [part.inlineData.data] : []);
}

function transpose(referenceId) {
    const index = referenceId.split('').findLastIndex((character, offset, characters) => offset > 11 && character !== characters[offset - 1]);
    assert.ok(index > 11);
    return referenceId.slice(0, index - 1) + referenceId[index] + referenceId[index - 1] + referenceId.slice(index + 1);
}

test('two conversations prepare the same three images in parallel without aliasing IDs or bytes', { timeout: 8000 }, async () => {
    await fixture(async context => {
        const [first, second] = await Promise.all(['first', 'second'].map(conversationId =>
            Promise.all(context.files.map((file, index) => prepare(context, conversationId, index)))));
        assert.equal(new Set([...first, ...second].map(reference => reference.referenceId)).size, 6);
        assert.deepEqual(first.map(reference => reference.sha256), second.map(reference => reference.sha256));
        for (const reference of [...first, ...second]) {
            assert.equal(reference.prepareState, 'ready');
            assert.equal(reference.revision, 1);
        }
        const bytes = context.files.map(file => file.bytes.toString('base64'));
        assert.deepEqual(await Promise.all([render(context, 'first', first), render(context, 'second', second)]), [bytes, bytes]);
        await assert.rejects(render(context, 'second', first),
            { code: 'E_ATTACHMENT_NOT_FOUND', details: { referenceId: first[0].referenceId } });
        const another = await prepare(context, 'first', 0, 'new-command-same-file');
        assert.notEqual(another.referenceId, first[0].referenceId);
        assert.equal(another.sha256, first[0].sha256);
        assert.deepEqual(await prepare(context, 'first', 0), first[0]);
        assert.deepEqual(await render(context, 'first', [another, first[0]]), [bytes[0], bytes[0]]);
    });
});

test('a mistyped reference ID is missing, and an exact ID alone uses the stored metadata', { timeout: 8000 }, async () => {
    await fixture(async context => {
        const [first, second, third] = await Promise.all(context.files.map((file, index) => prepare(context, 'first', index)));
        const referenceId = second.referenceId;
        const typo = transpose(referenceId);
        await assert.rejects(render(context, 'first', [first, { ...second, referenceId: typo }, third]),
            { code: 'E_ATTACHMENT_NOT_FOUND', details: { referenceId: typo } });
        const bytes = context.files.map(file => file.bytes.toString('base64'));
        assert.deepEqual(await render(context, 'first', [{ referenceId: first.referenceId }, { referenceId }, { referenceId: third.referenceId }]), bytes);
        for (const metadata of [{ sha256: first.sha256 }, { byteLength: 1 }, { mediaType: 'text/plain' },
            { revision: 2 }, { kind: 'conversation' }, { conversationId: 'second' }]) {
            await assert.rejects(render(context, 'first', [{ referenceId, ...metadata }]), { code: 'E_REFERENCE_CHANGED' });
        }
        for (const range of ['L1', '', null]) {
            await assert.rejects(render(context, 'first', [{ referenceId, range }]), { code: 'E_REFERENCE_RANGE' });
        }
        const granted = { ...selection, selectionSource: { readerConversationId: 'second',
            sources: [{ conversationId: 'first', references: [{ referenceId, sha256: second.sha256 }] }] } };
        await assert.rejects(render(context, 'second', [{ referenceId }]),
            { code: 'E_ATTACHMENT_NOT_FOUND', details: { referenceId } });
        assert.deepEqual(await render(context, 'second', [{ referenceId }], granted), [bytes[1]]);
        await assert.rejects(render(context, 'second', [{ referenceId }], {
            ...granted, selectionSource: { ...granted.selectionSource, readerConversationId: 'first' },
        }), { code: 'E_REFERENCE_GRANT_STALE' });
        await assert.rejects(render(context, 'second', [{ referenceId }], { ...granted,
            selectionSource: { readerConversationId: 'second',
                sources: [{ conversationId: 'first', references: [{ referenceId, sha256: first.sha256 }] }] },
        }), { code: 'E_REFERENCE_GRANT_STALE' });
    });
});

test('ID-only inputs preserve valid text line selections and reject out-of-bounds ones', { timeout: 8000 }, async () => {
    await fixture(async context => {
        const bytes = Buffer.from('line one\nline two\nline three');
        const reference = await context.attachments.prepareInline({ conversationId: 'first', clientCommandId: 'fixture-lines',
            mime: 'text/plain', sourceId: 'fixture-lines', expectedSha256: digest(bytes), bytes }, caller);
        const view = await context.attachments.appendUser('first', { protocol: 'gemini' },
            { references: [{ referenceId: reference.referenceId, range: 'L2-L2' }] }, selection);
        const text = view.contents[0].parts[0].text;
        assert.match(text, /line two/);
        assert.doesNotMatch(text, /line one|line three/);
        await assert.rejects(context.attachments.appendUser('first', { protocol: 'gemini' },
            { references: [{ referenceId: reference.referenceId, range: 'L2-L999' }] }, selection), { code: 'E_REFERENCE_RANGE' });
    });
});

test('runtime stops a mistyped ID before dispatch and sends original bytes for exact ID-only references', { timeout: 8000 }, async () => {
    await fixture(async context => {
        let requests = 0, dispatches = 0;
        const adapter = { protocol: 'gemini' };
        const executor = createProviderExecutor({
            async plan() { return { maxModelCalls: 1, toolNames: [], adapter, profile: selection.profile }; },
            async prepareView(execution) {
                const view = await context.attachments.appendUser(execution.snapshot.conversationId, { protocol: 'gemini' },
                    execution.content, selection, execution.signal);
                return { view, history: { historyEpoch: 1, appendSeq: 1, viewRevision: 0 } };
            },
            async prepareRequest(_execution, _selected, { view }) {
                requests++;
                assert.deepEqual(view.contents[0].parts.flatMap(part => part.inlineData ? [part.inlineData.data] : []),
                    context.files.map(file => file.bytes.toString('base64')));
                return { adapter, snapshot: {}, upperBound: null };
            },
            dispatcher: {
                async execute() {
                    dispatches++;
                    return { attemptId: randomUUID(), modelId: 'fixture-model', routeId: null, blocks: [], toolCalls: [],
                        complete: true, canExecuteTools: false, stop: { kind: 'completed', native: 'STOP' }, usage: { raw: null },
                        raw: { httpStatus: 200, headers: {}, body: '{}', json: {} }, replayMessages: [], problems: [] };
                },
            },
            async publish() { return []; },
            async release() { return 'not_needed'; },
        });
        const runtime = createAgentRuntime({ store: context.store, executor });
        try {
            const number = await runtime.dispatch('conversations.prepareTemporaryCreate', {}, caller);
            assert.equal(number.ok, true);
            const created = await runtime.dispatch('conversations.create',
                { clientCommandId: number.data.clientCommandId, retention: { mode: 'temporary' } }, caller);
            assert.equal(created.ok, true);
            const { conversationId, controlLeaseId, controlEpoch } = created.data;
            const references = await Promise.all(context.files.map((file, index) => prepare(context, conversationId, index)));
            const typo = transpose(references[1].referenceId);
            const run = async refs => {
                const started = await runtime.dispatch('runs.start', { conversationId, controlLeaseId, controlEpoch, clientCommandId: randomUUID(),
                    input: { references: refs },
                    budget: { costMode: 'estimated', currency: 'USD', maxModelCalls: 1, maxOutputTokens: 128, wallMs: 5000 },
                }, caller);
                assert.equal(started.ok, true, JSON.stringify(started));
                const query = { conversationId, runId: started.data.runId };
                for (let iteration = 0; iteration < 200; iteration++) {
                    const result = await runtime.dispatch('runs.get', query, caller);
                    assert.equal(result.ok, true);
                    if (['failed', 'succeeded', 'outcome_unknown', 'cancelled'].includes(result.data.state)) return result.data;
                    await nextTurn();
                }
                assert.fail('the offline runtime did not record a terminal result');
            };
            const failed = await run(references.map((reference, index) => index === 1 ? { ...reference, referenceId: typo } : reference));
            assert.equal(failed.state, 'failed', JSON.stringify(failed.failure));
            assert.equal(failed.failure.acceptance, 'not_sent');
            assert.equal(failed.failure.error.code, 'E_ATTACHMENT_NOT_FOUND');
            assert.deepEqual(failed.failure.error.details, { referenceId: typo });
            assert.equal(failed.effectState, 'none');
            assert.equal(requests + dispatches, 0);
            const succeeded = await run(references.map(({ referenceId }) => ({ referenceId })));
            assert.equal(succeeded.state, 'succeeded', JSON.stringify(succeeded.failure));
            assert.equal(requests, 1);
            assert.equal(dispatches, 1);
        } finally {
            await runtime.close();
        }
    });
});

test('a known manifest still being written is not confused with a missing ID', { timeout: 8000 }, async () => {
    await fixture(async context => {
        const commit = context.store.commitTransition.bind(context.store);
        const start = Promise.withResolvers(), finish = Promise.withResolvers();
        let heldDraft = false;
        context.store.commitTransition = async transition => {
            const result = await commit(transition);
            const manifest = transition.contents?.find(content => content.kind === 'input_attachment_manifest')?.value;
            if (!heldDraft && manifest?.state === 'preparing') {
                heldDraft = true;
                start.resolve(manifest.reference);
                await finish.promise;
            }
            return result;
        };
        const preparing = prepare(context, 'first', 0);
        try {
            const draft = await start.promise;
            await assert.rejects(render(context, 'first', [{ referenceId: draft.referenceId }]),
                { code: 'E_ATTACHMENT_NOT_READY', details: { referenceId: draft.referenceId } });
        } finally {
            finish.resolve();
            await preparing;
        }
        assert.deepEqual(await render(context, 'first', [await preparing]), [context.files[0].bytes.toString('base64')]);
    });
});

test('historical media references remain usable when a snapshot adds native storage metadata', { timeout: 8000 }, async () => {
    await fixture(async context => {
        const { bytes } = context.files[0], dataBase64 = bytes.toString('base64');
        const artifactId = `media:${digest('fixture-media')}`, attemptId = 'fixture-attempt', nativeRef = 'fixture-native';
        context.attachments = new InputAttachmentService({
            store: context.store,
            media: {
                async get(conversationId, requestedId) {
                    if (conversationId !== 'first' || requestedId !== artifactId) return undefined;
                    return { conversationId, artifactId, state: 'ready', mime: 'image/gif', sha256: digest(bytes),
                        byteLength: bytes.length, runId: 'fixture-run', attemptId, nativeRef };
                },
                async read({ conversationId, artifactId: requestedId, offset }) {
                    assert.equal(conversationId, 'first');
                    assert.equal(requestedId, artifactId);
                    assert.equal(offset, 0);
                    return { artifactId, offset, totalBytes: bytes.length, sha256: digest(bytes), dataBase64, nextOffset: null, complete: true };
                },
            },
            async readNativeSource(source) {
                assert.equal(source.attemptId, attemptId);
                return { protocol: 'gemini', modelId: 'fixture-model',
                    value: { complete: true, attemptId, blocks: [{ nativeRef, dataBase64 }] } };
            },
        });
        const reference = await context.attachments.get('first', artifactId);
        assert.equal(reference.nativeSource.snapshotConversationId, undefined);
        await context.store.commitTransition({ expected: [], contents: [{ conversationId: 'first', contentId: 'fixture-user-input',
            kind: 'user_input', value: { text: 'synthetic', references: [reference] }, indexHistory: false }] });
        const snapshot = await context.attachments.prepare({ conversationId: 'second', clientCommandId: 'copy-fixture-history',
            kind: 'conversation', source: 'first', range: 'content=fixture-user-input' }, caller);
        const stored = await context.attachments.get('second', artifactId);
        assert.equal(stored.nativeSource.snapshotConversationId, 'second');
        assert.deepEqual(await render(context, 'second', [{ referenceId: snapshot.referenceId }]), [dataBase64]);
        await assert.rejects(render(context, 'second', [{ referenceId: snapshot.referenceId, range: 'round=2' }]),
            { code: 'E_REFERENCE_RANGE' });
        await assert.rejects(render(context, 'second', [{ referenceId: artifactId,
            nativeSource: { ...reference.nativeSource, attemptId: 'different-attempt' } }]), { code: 'E_REFERENCE_CHANGED' });
        const third = conversationRecord('temporary', 'third');
        await context.store.commitTransition({ expected: [{ key: third.key, revision: null }], records: [third],
            contents: [{ conversationId: 'second', contentId: 'fixture-use-copied-media', kind: 'user_input',
                value: { text: 'synthetic', references: [stored] }, indexHistory: false }] });
        const nextSnapshot = await context.attachments.prepare({ conversationId: 'third', clientCommandId: 'copy-used-snapshot',
            kind: 'conversation', source: 'second', contentIds: ['fixture-use-copied-media'] }, caller);
        const recopy = await context.attachments.get('third', artifactId);
        assert.notEqual(stored.nativeSource.contentId, recopy.nativeSource.contentId);
        assert.equal(stored.nativeSource.sha256, recopy.nativeSource.sha256);
        assert.deepEqual(await render(context, 'third', [{ referenceId: nextSnapshot.referenceId }]), [dataBase64]);
        await assert.rejects(render(context, 'third', [stored]), { code: 'E_REFERENCE_CHANGED' });
    });
});

for (const [name, change, succeeds] of [
    ['same owner and history', { updatedAt: '2026-12-13T00:00:00Z' }, true],
    ['changed history generation', { historyEpoch: 2 }, false],
    ['changed history boundary', { appendSeq: 1 }, false],
    ['changed effective history', { viewRevision: 1 }, false],
    ['changed run generation', { runEpoch: 1 }, false],
    ['changed owner', { principalId: 'new-owner' }, false],
    ['changed policy', { policyRevision: 2 }, false],
]) {
    test(`manifest commit revision conflict: ${name}`, { timeout: 8000 }, async () => {
        await fixture(async context => {
            const commit = context.store.commitTransition.bind(context.store);
            let attempts = 0;
            context.store.commitTransition = async transition => {
                if (transition.contents?.some(content => content.kind === 'input_attachment_manifest') && ++attempts === 1) {
                    const { key } = transition.expected[0];
                    const previous = await context.store.getRecord(key);
                    await commit({ expected: [{ key, revision: previous.revision }],
                        records: [{ ...previous, revision: previous.revision + 1, value: { ...previous.value, ...change } }] });
                }
                return commit(transition);
            };
            if (succeeds) {
                const reference = await prepare(context, 'first', 0);
                assert.ok(attempts > 1);
                assert.deepEqual(await render(context, 'first', [reference]), [context.files[0].bytes.toString('base64')]);
            } else {
                await assert.rejects(prepare(context, 'first', 0), { code: 'REVISION_CONFLICT' });
                assert.equal(attempts, 1);
            }
        });
    });
}

test('an unknown storage result is never retried', { timeout: 8000 }, async () => {
    await fixture(async context => {
        const commit = context.store.commitTransition.bind(context.store);
        let manifests = 0;
        context.store.commitTransition = transition => {
            if (transition.contents?.some(content => content.kind === 'input_attachment_manifest')) {
                manifests++;
                throw new AgentFault('STORAGE_COMMIT_UNKNOWN', 'synthetic unknown write result', undefined, true);
            }
            return commit(transition);
        };
        await assert.rejects(prepare(context, 'first', 0), { code: 'STORAGE_COMMIT_UNKNOWN', mayHaveStarted: true });
        assert.equal(manifests, 1);
    });
});

test('repeated safe-looking revision bumps allow only one retry', { timeout: 8000 }, async () => {
    await fixture(async context => {
        const commit = context.store.commitTransition.bind(context.store);
        let attempts = 0;
        context.store.commitTransition = async transition => {
            if (transition.contents?.some(content => content.kind === 'input_attachment_manifest')) {
                attempts++;
                const { key } = transition.expected[0];
                const previous = await context.store.getRecord(key);
                await commit({ expected: [{ key, revision: previous.revision }],
                    records: [{ ...previous, revision: previous.revision + 1 }] });
            }
            return commit(transition);
        };
        await assert.rejects(prepare(context, 'first', 0), { code: 'REVISION_CONFLICT' });
        assert.equal(attempts, 2);
    });
});

test('a late prepare cannot revert an already returned reference to preparing', { timeout: 8000 }, async () => {
    await fixture(async context => {
        const route = new AsyncLocalStorage();
        const read = context.store.readContent.bind(context.store);
        const commit = context.store.commitTransition.bind(context.store);
        const firstDraft = Promise.withResolvers();
        const allowFirst = Promise.withResolvers();
        const lateSnapshot = Promise.withResolvers();
        const allowLate = Promise.withResolvers();
        const lateDraft = Promise.withResolvers();
        const allowFinish = Promise.withResolvers();
        let sawFirstDraft = false, sawLateSnapshot = false, sawLateDraft = false;
        context.store.readContent = async (conversationId, contentId) => {
            const value = await read(conversationId, contentId);
            if (route.getStore() === 'late' && conversationId === 'first' && contentId.startsWith('attachment:') && !sawLateSnapshot) {
                sawLateSnapshot = true;
                lateSnapshot.resolve(value);
                await allowLate.promise;
            }
            return value;
        };
        context.store.commitTransition = async transition => {
            const draft = transition.contents?.some(content => content.kind === 'input_attachment_manifest' && content.value.state === 'preparing');
            if (draft && route.getStore() === 'first' && !sawFirstDraft) {
                sawFirstDraft = true;
                firstDraft.resolve();
                await allowFirst.promise;
            }
            const result = await commit(transition);
            if (draft && route.getStore() === 'late' && !sawLateDraft) {
                sawLateDraft = true;
                lateDraft.resolve();
                await allowFinish.promise;
            }
            return result;
        };
        const first = route.run('first', () => prepare(context, 'first', 0));
        let late;
        try {
            await firstDraft.promise;
            late = route.run('late', () => prepare(context, 'first', 0));
            assert.equal(await lateSnapshot.promise, undefined);
            allowFirst.resolve();
            const reference = await first;
            allowLate.resolve();
            await Promise.race([lateDraft.promise, late]);
            assert.deepEqual(await render(context, 'first', [reference]), [context.files[0].bytes.toString('base64')]);
            allowFinish.resolve();
            assert.deepEqual(await late, reference);
        } finally {
            allowFirst.resolve();
            allowLate.resolve();
            allowFinish.resolve();
            await Promise.allSettled([first, late]);
        }
    });
});
