import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProviderNetwork } from '../../../src/agent-server/providers/network.ts';
import { runCompactionStatusBadge, runProgressDetailLines } from '../../../src/agent-cli/run-view.ts';

test('a loopback request should not need to inspect the system proxy and a nonlocal route still can', async () => {
    let inspected = 0;
    const options = { env: {}, platform: 'win32', get windowsProxySettings() {
        inspected++;
        return { enabled: true, server: '127.0.0.1:3128', override: 'internal.invalid', pacConfigured: false };
    } };
    const network = createProviderNetwork(options);
    try {
        for (const host of ['localhost', '127.0.0.1', '[::1]', 'host.localhost']) {
            assert.equal(network.routeFor(`http://${host}:8080`).reason, 'loopback');
        }
        assert.equal(inspected, 0);
        const before = network.routeFor('http://127.0.0.1');
        assert.equal(network.routeFor('https://internal.invalid').reason, 'no_proxy');
        assert.equal(network.routeFor('https://remote.invalid').source, 'windows_system');
        assert.equal(inspected, 1);
        assert.deepEqual(network.routeFor('http://127.0.0.1'), before);
    } finally { await network.close(); }
});

test('environment proxy diagnostics survive the local fast path and changes to the supplied env', async () => {
    const env = { ALL_PROXY: 'http://localhost:3129' };
    const network = createProviderNetwork({ env, platform: 'linux' });
    try {
        delete env.ALL_PROXY;
        for (const protocol of ['http:', 'https:']) {
            assert.deepEqual(network.routeFor(`${protocol}//localhost`), {
                route: 'direct', reason: 'loopback', source: 'ALL_PROXY', proxyConfigured: true,
            });
            assert.equal(network.routeFor(`${protocol}//remote.invalid`).source, 'ALL_PROXY');
        }
    } finally { await network.close(); }
});

test('the badge never invents completed or running chunks from invalid counts', () => {
    const chunk = { candidateId: 'sample', state: 'generating' };
    assert.equal(runCompactionStatusBadge({ ...chunk, state: 'pending', stopNewChunks: true }), '压缩收尾中');
    assert.equal(runCompactionStatusBadge({ ...chunk, state: 'pending', stopNewChunks: false }), '后台压缩中');
    for (const invalid of [-1, 1.8, Infinity, Number.MAX_SAFE_INTEGER + 1, NaN]) {
        const badge = runCompactionStatusBadge({ ...chunk, completedChunks: invalid, inFlight: invalid });
        assert.equal(badge, '后台压缩中');
    }
    assert.match(runCompactionStatusBadge({ ...chunk, completedChunks: 0, inFlight: true }), /已完0块.*进行中1块/);
    assert.match(runCompactionStatusBadge({ ...chunk, completedChunks: 12, inFlight: 3 }), /已完12块.*在途3块/);
});

test('stream wait preserves zero but never reports negative or fractional heartbeats', () => {
    const report = (count, ms) => runProgressDetailLines({ streamProgress: { stalled: true, keepAliveCount: count, keepAliveOnlyMs: ms } }).join(' ');
    for (const count of [-1, 1.8, Number.MAX_SAFE_INTEGER + 1, NaN]) {
        assert.doesNotMatch(report(count, -3), /\d+ 次|\d+ 秒/u);
    }
    assert.match(report(0, 3200), /3 秒.*0 次/u);
});
