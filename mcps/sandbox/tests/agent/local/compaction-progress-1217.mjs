import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRunCompactionLines } from '../../../src/agent-server/rpc-failure-artifact.ts';
import { runCompactionStatusBadge, runProgressDetailLines } from '../../../src/agent-cli/run-view.ts';

const progress = { candidateId: 'sample', reason: 'background', completedChunks: 2, inFlight: false, stopNewChunks: false };

test('the progress badge does not disappear between requests and the detail names real candidate states', () => {
    for (const [state, words] of Object.entries({
        snapshotting: /准备/, generating: /压缩中/, ready: /就绪/, publishing: /正在应用/,
        published: /已生效|已发布/, unknown: /待核实/, failed: /失败/, discarded: /未采用/, cancelled: /已取消/,
    })) {
        const current = { ...progress, state };
        assert.match(runCompactionStatusBadge(current) ?? '', words);
        assert.match(formatRunCompactionLines(current).join(' '), words);
        assert.ok(!runProgressDetailLines({ compaction: current }).join(' ').includes(state));
    }
    assert.equal(runCompactionStatusBadge({}), undefined);
    assert.deepEqual(formatRunCompactionLines(undefined), []);
});

test('boolean work in progress counts one chunk, not a total; draining never claims to have finished', () => {
    const current = { ...progress, state: 'generating', inFlight: true, stopNewChunks: true };
    const badge = runCompactionStatusBadge(current);
    const detail = formatRunCompactionLines(current).join(' ');
    assert.match(badge, /收尾.*已完2块.*进行中1块/);
    assert.match(detail, /已完成 2 块.*进行中 1 块.*不再开始新分块/);
    assert.doesNotMatch(badge + detail, /2\s*\/\s*3|已生效|已发布/);
    assert.doesNotMatch(runCompactionStatusBadge({ ...current, inFlight: false }), /进行中1块/);
    assert.doesNotMatch(runCompactionStatusBadge({ ...current, state: 'unknown' }), /收尾|重试/);
});
