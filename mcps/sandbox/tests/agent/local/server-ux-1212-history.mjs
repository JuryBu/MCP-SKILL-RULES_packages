import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { sealSummaryNode } from '../../../src/agent-server/context/view.ts';
import { AgentFault, canonicalJson } from '../../../src/agent-server/protocol.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';

const minBudget = 4096;
const conversationId = 'owned-history';
const artifactId = 'original-content';
const mixedText = '本地正文🍁"\\\n\r\t\u0000\ud800及后续内容。';
const hash = value => createHash('sha256').update(value).digest('hex');
const encodedBytes = page => Buffer.byteLength(JSON.stringify(page));

function toolFixture(history) {
    const calls = [];
    const context = { conversationId, runId: 'owned-run', runEpoch: 1, roots: [], signal: new AbortController().signal };
    const router = new ToolRouter({ history: {
        readHistory: async () => assert.fail('单原件读取不应扫描历史列表'),
        inspect: async () => assert.fail('原件读取不应加载摘要视图'),
        ...history,
        ...(history.readArtifact ? { readArtifact: async query => {
            calls.push(query);
            return history.readArtifact(query);
        } } : {}),
    } });
    return { calls, execute: (args, overrides) => router.execute('history_read', args, { ...context, ...overrides }) };
}

async function read(fixture, args) {
    const result = await fixture.execute(args);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.ok(encodedBytes(result.data) <= args.maxBytes, `${encodedBytes(result.data)} > ${args.maxBytes}`);
    return result.data;
}

function artifactFixture(bytes) {
    const sha256 = hash(bytes);
    return toolFixture({ async readArtifact(query) {
        if (query.conversationId !== conversationId || query.artifactId !== artifactId) throw new AgentFault('NOT_FOUND', '找不到会话原件');
        if (query.offset > bytes.length) throw new AgentFault('INVALID_PARAMS', '偏移超过原件');
        const end = Math.min(bytes.length, query.offset + query.maxBytes);
        return { artifactId, mime: 'application/json', offset: query.offset, totalBytes: bytes.length, sha256,
            dataBase64: bytes.subarray(query.offset, end).toString('base64'),
            complete: end === bytes.length, nextOffset: end === bytes.length ? null : end };
    } });
}

function summaryFixture(body, { archive = false, roundIds = ['owned-round'] } = {}) {
    const node = sealSummaryNode({ kind: 'batch', nodeId: 'owned-summary', firstSeq: 1, lastSeq: roundIds.length, roundIds,
        sourceSpans: [], chunkIds: [], parentBatchIds: [], modelFingerprint: 'owned-fixture', anchors: [],
        unresolved: [], body, skeleton: '摘要骨架', title: '摘要标题' });
    const capture = { conversationId, historyEpoch: 1, appendSeq: roundIds.length, viewRevision: 1,
        rounds: [{ roundId: roundIds[0], roundNumber: 1 }],
        view: { historyEpoch: 1, nodes: archive ? [] : [node] } };
    const tool = toolFixture({ inspect: async () => capture, ...(archive ? { async readSummary(query) {
        assert.equal(query.conversationId, conversationId);
        assert.equal(query.historyEpoch, capture.historyEpoch);
        return query.nodeId === node.nodeId && (query.hash === undefined || query.hash === node.hash) ? node : null;
    } } : {}) });
    return { ...tool, node };
}

test('a 4096-byte artifact reply uses the budget for body instead of returning 256 bytes', async context => {
    const bytes = Buffer.from(canonicalJson({ text: 'plain original '.repeat(500) }));
    const fixture = artifactFixture(bytes);
    const page = await read(fixture, { artifactId, maxBytes: minBudget });
    const bodyBytes = Buffer.from(page.dataBase64, 'base64').length;
    context.diagnostic(`bodyBytes=${bodyBytes}, encodedBytes=${encodedBytes(page)}`);
    assert.ok(bodyBytes > 1200, `only ${bodyBytes} body bytes in a ${encodedBytes(page)} byte reply`);
    assert.ok(encodedBytes(page) >= minBudget - 8);
    assert.deepEqual(fixture.calls.map(query => [query.conversationId, query.artifactId, query.offset]), [[conversationId, artifactId, 0]]);
    assert.equal(page.coverage.endByte, bodyBytes);
    assert.equal(page.nextOffset, bodyBytes);
    assert.equal(page.sha256, hash(bytes));
});

test('a complete artifact may fit without the continuation metadata that would make a shorter page overflow', async () => {
    const bytes = Buffer.from(canonicalJson({ text: 'a'.repeat(1550) }));
    const fixture = artifactFixture(bytes);
    const page = await read(fixture, { artifactId, maxBytes: minBudget });
    assert.equal(page.complete, true);
    assert.equal(page.nextRead, null);
    assert.equal(page.coverage.complete, true);
    assert.deepEqual(Buffer.from(page.dataBase64, 'base64'), bytes);
    const shorter = bytes.subarray(0, -1);
    assert.ok(encodedBytes({ ...page, dataBase64: shorter.toString('base64'), text: shorter.toString('utf8'),
        complete: false, nextOffset: shorter.length, coverage: { startByte: 0, endByte: shorter.length, complete: false },
        nextRead: { tool: 'history_read', arguments: { artifactId, offset: shorter.length, maxBytes: minBudget } } }) > minBudget);
});

test('the maximum reply budget needs only one bounded read even for a large artifact', async () => {
    const maxBytes = 262144;
    const totalBytes = 80 * 1024 * 1024;
    const fixture = toolFixture({ async readArtifact(query) {
        assert.equal(query.conversationId, conversationId);
        assert.equal(query.offset, 0);
        assert.ok(query.maxBytes < maxBytes / 2, `unbounded artifact read: ${query.maxBytes}`);
        const source = Buffer.alloc(query.maxBytes, 'a');
        source.write('{"text":"');
        return { artifactId, mime: 'application/json', offset: 0, totalBytes, sha256: 'f'.repeat(64),
            dataBase64: source.toString('base64'), nextOffset: source.length, complete: false };
    } });
    const page = await read(fixture, { artifactId, maxBytes });
    assert.equal(fixture.calls.length, 1);
    assert.ok(encodedBytes(page) >= maxBytes - 8);
    assert.equal(page.totalBytes, totalBytes);
    assert.equal(page.nextOffset, Buffer.from(page.dataBase64, 'base64').length);
});

test('escaped UTF-8 artifact pages preserve exact base64, text offsets, continuation and permissions', async () => {
    const bytes = Buffer.from(canonicalJson({ text: mixedText.repeat(320) }));
    const fixture = artifactFixture(bytes);
    const offset = bytes.indexOf(Buffer.from('🍁')) + 1;
    const parts = [];
    const text = [];
    let args = { artifactId, offset, maxBytes: minBudget };
    let expectedOffset = offset;
    do {
        const page = await read(fixture, args);
        const part = Buffer.from(page.dataBase64, 'base64');
        assert.equal(page.coverage.startByte, expectedOffset);
        assert.equal(page.coverage.endByte, expectedOffset + part.length);
        assert.equal(page.coverage.complete, false);
        const skipped = expectedOffset === offset ? 3 : 0;
        assert.equal(page.textSkippedLeadingBytes, skipped);
        assert.equal(page.textStartByte, expectedOffset + skipped);
        assert.ok(!page.text.includes('\ufffd'));
        assert.equal(page.text, part.subarray(skipped).toString('utf8'));
        parts.push(part);
        text.push(page.text);
        expectedOffset += part.length;
        args = page.nextRead?.arguments;
        assert.equal(page.complete, args === undefined);
        assert.equal(page.nextOffset, args ? expectedOffset : null);
        if (args) {
            assert.deepEqual(page.nextRead, { tool: 'history_read', arguments: { artifactId, offset: expectedOffset, maxBytes: minBudget } });
            assert.ok(encodedBytes(page) >= minBudget - 16, `underfilled artifact: ${encodedBytes(page)} bytes`);
            assert.notEqual(bytes[expectedOffset] & 0xc0, 0x80);
        }
    } while (args);
    assert.deepEqual(Buffer.concat(parts), bytes.subarray(offset));
    assert.equal(text.join(''), bytes.subarray(offset + 3).toString('utf8'));
    const eof = await read(fixture, { artifactId, offset: bytes.length, maxBytes: minBudget });
    assert.equal(eof.complete, true);
    assert.equal(eof.dataBase64, '');
    assert.equal((await fixture.execute({ artifactId, offset: bytes.length + 1, maxBytes: minBudget })).error.code, 'INVALID_PARAMS');
    assert.equal((await fixture.execute({ artifactId, maxBytes: minBudget }, { conversationId: 'another-conversation' })).error.code, 'NOT_FOUND');
    assert.equal((await fixture.execute({ artifactId, maxBytes: minBudget - 1 })).error.code, 'INVALID_PARAMS');
});

test('current and archived summary cursors use the full encoded budget and restore the same canonical UTF-8 bytes', async context => {
    for (const archive of [false, true]) {
        const fixture = summaryFixture(archive ? 'x'.repeat(16383) + '🍁' + mixedText.repeat(240) : mixedText.repeat(240), { archive });
        const original = canonicalJson(fixture.node);
        const fragments = [];
        let offset = 0;
        let cursor;
        do {
            const page = await read(fixture, { summaryId: 'summary:owned-summary', maxBytes: minBudget, ...(cursor ? { cursor } : {}) });
            assert.equal(page.offset, offset);
            assert.equal(page.payloadHash, hash(original));
            assert.equal(page.source, archive ? 'summary_archive' : 'current_view');
            assert.deepEqual(page.sourceRoundIds, fixture.node.roundIds);
            assert.equal(page.originalRead.arguments.startRound, 1);
            assert.ok(!page.text.includes('\ufffd'));
            fragments.push(page.text);
            offset += Buffer.byteLength(page.text);
            assert.equal(page.coverage.endByte, offset);
            cursor = page.nextCursor;
            if (cursor) {
                assert.equal(JSON.parse(Buffer.from(cursor, 'base64url')).version, archive ? 2 : 1);
                if (fragments.length === 1) context.diagnostic(`archive=${archive}, bodyBytes=${offset}, encodedBytes=${encodedBytes(page)}`);
                assert.ok(encodedBytes(page) >= minBudget - 16, `underfilled summary: ${encodedBytes(page)} bytes`);
            }
        } while (cursor);
        assert.equal(fragments.join(''), original);
    }
});

test('summary cursors saved by the former fixed-byte paging still resume at the same byte', async () => {
    for (const archive of [false, true]) {
        const fixture = summaryFixture(mixedText.repeat(150), { archive });
        const bytes = Buffer.from(canonicalJson(fixture.node));
        const payloadHash = hash(bytes);
        let offset = Math.floor((minBudget - 2048) / 6);
        while ((bytes[offset] & 0xc0) === 0x80) offset--;
        const oldCursor = archive ? { kind: 'summary', version: 2, conversationId, historyEpoch: 1,
            nodeId: fixture.node.nodeId, nodeHash: fixture.node.hash, payloadHash, offset } :
            { kind: 'summary', version: 1, fingerprint: hash(canonicalJson([conversationId, 1, 1, fixture.node.nodeId,
                fixture.node.hash, payloadHash])), offset };
        const page = await read(fixture, { summaryId: fixture.node.nodeId, maxBytes: minBudget,
            cursor: Buffer.from(JSON.stringify(oldCursor)).toString('base64url') });
        assert.equal(page.offset, offset);
        assert.equal(page.text, bytes.subarray(offset, page.coverage.endByte).toString('utf8'));
        assert.ok(page.coverage.endByte > offset);
    }
});

test('oversized summary metadata returns the actual minimum retry budget without losing any source rounds', async context => {
    const roundIds = Array.from({ length: 230 }, (_entry, index) => `original-round-${String(index).padStart(28, '0')}`);
    const fixture = summaryFixture(mixedText.repeat(250), { archive: true, roundIds });
    const args = { summaryId: 'owned-summary', maxBytes: minBudget };
    const rejected = await fixture.execute(args);
    assert.equal(rejected.ok, false, `actual oversized success payload: ${rejected.data && encodedBytes(rejected.data)} bytes`);
    assert.equal(rejected.error.code, 'FRAME_TOO_LARGE');
    const { requiredBytes } = rejected.error.details;
    context.diagnostic(`maxBytes=${minBudget}, requiredBytes=${requiredBytes}`);
    assert.ok(requiredBytes >= 10000 && requiredBytes < 12000);
    const stillRejected = await fixture.execute({ ...args, maxBytes: requiredBytes - 1 });
    assert.equal(stillRejected.error.code, 'FRAME_TOO_LARGE');
    assert.equal(stillRejected.error.details.requiredBytes, requiredBytes);
    const page = await read(fixture, { ...args, maxBytes: requiredBytes });
    assert.equal(encodedBytes(page), requiredBytes);
    assert.equal(page.text, '{');
    assert.deepEqual(page.sourceRoundIds, roundIds);
    assert.equal(page.coverage.endByte, 1);
});
