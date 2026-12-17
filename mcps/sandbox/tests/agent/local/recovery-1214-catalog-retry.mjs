import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.js';
import { MemoryCatalogPort } from '../../../src/agent-server/models/catalog.js';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.js';
import { transportFailure } from '../../../src/agent-server/providers/http.js';
import { createProviderServices } from '../../../src/agent-server/providers/services.js';

const profileId = 'catalog-recovery';
const modelId = 'test-model';
const metadata = (id = modelId) => ({ id, context_window: 65536, max_output_tokens: 8192 });
const page = (...models) => ({ data: models });
const response = (body, status = 200, headers = {}) => ({ status, headers, body: JSON.stringify(body) });

function fixture(handler, protocol = 'compatible_chat') {
    const profile = newProfile({ profileId, modelId, label: 'catalog test', protocol,
        baseUrl: protocol === 'progrok' ? 'http://127.0.0.1:41998/v1' : 'https://catalog.invalid/v1' });
    const port = new MemoryCatalogPort();
    const requests = [];
    let clockOffset = 0;
    const transport = { async request(request, signal) {
        assert.equal(request.method, 'GET');
        assert.equal(request.body, undefined);
        assert.notEqual(signal?.aborted, true);
        const call = { url: new URL(request.url), time: performance.now(), timeoutMs: request.timeoutMs, signal };
        requests.push(call);
        return handler(call, requests.length);
    } };
    const services = createProviderServices({ transport, accountingPort: new MemoryAccountingPort(), catalogPort: port,
        now: () => Date.now() + clockOffset,
        profilePort: { get: async () => structuredClone(profile) } });
    return { requests, stored: () => port.read(profileId), refresh: signal => services.refreshModels(profileId, signal),
        lookup: options => services.getExecutionModel(profile, modelId, options), advance: duration => { clockOffset += duration; } };
}

test('an interrupted second page retries the same cursor without publishing either partial result', async () => {
    const sample = fixture(async ({ url }, ordinal) => {
        if (ordinal === 1) return response(page(metadata('old-model')));
        assert.deepEqual(await sample.stored(), original);
        if (ordinal === 2) return response({ ...page(metadata()), has_more: true, next_cursor: 'page-two' });
        assert.equal(url.searchParams.get('after'), 'page-two');
        if (ordinal === 3) return response({}, 503);
        if (ordinal === 4) {
            throw transportFailure(Object.assign(new Error('fixture disconnect'), { code: 'ECONNRESET' }),
                { phase: 'response_body', httpStatus: 200 });
        }
        return response(page(metadata('new-sibling')));
    });
    const original = await sample.refresh();
    const updated = await sample.refresh();
    assert.deepEqual(sample.requests.map(({ url }) => url.searchParams.get('after')), [null, null, 'page-two', 'page-two', 'page-two']);
    assert.deepEqual(updated.entries.filter(entry => !entry.retired).map(entry => entry.modelId).sort(), ['new-sibling', modelId]);
    assert.deepEqual(await sample.stored(), updated);
    assert.ok(sample.requests[4].timeoutMs < sample.requests[3].timeoutMs);
});

for (const { protocol, status, body } of [
    { protocol: 'openai_responses', status: 500, body: page(metadata()) },
    { protocol: 'anthropic', status: 502, body: page(metadata()) },
    { protocol: 'gemini', status: 504, body: { models: [{ name: 'models/' + modelId }] } },
]) {
    test(`${protocol} models.refresh retries an HTTP ${status} on the same GET`, async () => {
        const sample = fixture((_call, ordinal) => ordinal === 1 ? { status, headers: {}, body: '<html>gateway</html>' } : response(body), protocol);
        assert.equal((await sample.refresh()).entries[0].modelId, modelId);
        assert.equal(sample.requests.length, 2);
        assert.equal(sample.requests[0].url.href, sample.requests[1].url.href);
    });
}

test('temporary 429 respects the Retry-After delay before retrying', async () => {
    const sample = fixture((_call, ordinal) => ordinal === 1
        ? response({ error: { code: 'rate_limit_exceeded' } }, 429, { 'Retry-After': '1' })
        : response(page(metadata())));
    await sample.refresh();
    assert.equal(sample.requests.length, 2);
    assert.ok(sample.requests[1].time - sample.requests[0].time >= 995);
});

test('a Retry-After HTTP date past the GET deadline is not shortened to fit', { timeout: 2500 }, async () => {
    const retryDate = new Date(Date.now() + 60_000).toUTCString();
    const sample = fixture(() => response({}, 503, { 'retry-after': retryDate }));
    await assert.rejects(sample.refresh(), /HTTP 503/);
    assert.equal(sample.requests.length, 1);
    assert.equal(await sample.stored(), null);
});

test('persistent failure has bounded shared retries, preserves the snapshot and keeps the automatic cooldown', async () => {
    let failing = false;
    const upstream = 'fixture upstream raw detail';
    const sample = fixture(() => failing ? response({ error: { message: upstream } }, 503) : response(page(metadata())));
    const original = await sample.refresh();
    failing = true;
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => sample.refresh()));
    for (const outcome of outcomes) {
        assert.equal(outcome.status, 'rejected');
        assert.match(outcome.reason.message, /HTTP 503.*未发布新目录/);
    }
    assert.equal(sample.requests.length, 4);
    assert.deepEqual(await sample.stored(), original);
    failing = false;
    const refreshed = await sample.refresh();
    assert.notEqual(refreshed.catalogVersion, original.catalogVersion);
    assert.equal(sample.requests.length, 5);
    sample.advance(86_400_000);
    failing = true;
    for (const role of ['主模型', '压缩模型']) {
        await assert.rejects(sample.lookup({ role }), error => {
            assert.equal(error.code, 'CONTEXT_CONFIG_INVALID');
            assert.equal(error.details.autoRefreshError.httpStatus, 503);
            assert.ok(error.message.includes(role));
            assert.doesNotMatch(error.message + JSON.stringify(error.details), new RegExp(upstream));
            return true;
        });
    }
    assert.equal(sample.requests.length, 8);
    assert.deepEqual(await sample.stored(), refreshed);
    failing = false;
    const recovered = await sample.refresh();
    assert.notEqual(recovered.catalogVersion, refreshed.catalogVersion);
    assert.equal((await sample.lookup()).catalog.catalogVersion, recovered.catalogVersion);
    assert.equal(sample.requests.length, 9);
});

test('authentication, permission and explicit hard quota are not retried even with Retry-After', async () => {
    for (const { status, error, code } of [
        { status: 401, error: { code: 'invalid_api_key' }, code: 'E_AUTH' },
        { status: 403, error: { code: 'permission_denied' }, code: 'E_AUTH' },
        { status: 402, error: { code: 'billing_hard_limit' }, code: 'E_QUOTA' },
        { status: 429, error: { code: 'insufficient_quota' }, code: 'E_QUOTA' },
        { status: 503, error: { code: 'project_spend_limit_exceeded' }, code: 'E_QUOTA' },
        { status: 429, error: { type: 'GoUsageLimitError' }, code: 'E_QUOTA' },
        { status: 429, error: { status: 'RESOURCE_EXHAUSTED', details: [
            { '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [{ quotaId: 'GenerateRequestsPerDayPerProject', quotaValue: '0' }] },
        ] }, code: 'E_QUOTA' },
    ]) {
        const sample = fixture(() => response({ error }, status, { 'retry-after': '0' }));
        await assert.rejects(sample.refresh(), { code });
        assert.equal(sample.requests.length, 1, 'HTTP ' + status + ' ' + JSON.stringify(error));
        assert.equal(await sample.stored(), null);
    }
});

test('invalid complete payloads and transport configuration errors are not transient', async () => {
    const invalid = fixture(() => response({ ...page(metadata()), has_more: true }));
    await assert.rejects(invalid.refresh(), { code: 'E_CATALOG_INCOMPLETE' });
    assert.equal(invalid.requests.length, 1);
    assert.equal(await invalid.stored(), null);
    const config = fixture(() => {
        throw transportFailure(Object.assign(new Error('fixture invalid certificate'), { code: 'CERT_HAS_EXPIRED' }),
            { phase: 'preflight' });
    });
    await assert.rejects(config.refresh(), { code: 'E_TRANSPORT_UNSENT' });
    assert.equal(config.requests.length, 1);
});

test('manual refresh waiters can cancel without cancelling the shared retry for someone else', async () => {
    const entered = Promise.withResolvers();
    const sample = fixture((_call, ordinal) => {
        if (ordinal > 1) return response(page(metadata()));
        entered.resolve();
        return response({}, 503);
    });
    const controller = new AbortController();
    const first = sample.refresh(controller.signal).then(value => ({ value }), error => ({ error }));
    const second = sample.refresh().then(value => ({ value }), error => ({ error }));
    await entered.promise;
    await nextTurn();
    controller.abort();
    assert.equal((await first).error?.code, 'E_CANCELLED');
    assert.equal((await second).value?.entries[0].modelId, modelId);
    assert.equal(sample.requests.length, 2);
});

test('the last waiter deadline stops backoff and preserves the previous directory', { timeout: 2500 }, async () => {
    const entered = Promise.withResolvers();
    const sample = fixture((_call, ordinal) => {
        if (ordinal === 1) return response(page(metadata()));
        entered.resolve();
        return response({}, 503, { 'retry-after': '5' });
    });
    const original = await sample.refresh();
    const deadline = new AbortController();
    const refreshing = assert.rejects(sample.refresh(deadline.signal), { code: 'E_CATALOG_TIMEOUT' });
    await entered.promise;
    await nextTurn();
    deadline.abort(new DOMException('fixture deadline expired', 'TimeoutError'));
    await refreshing;
    assert.equal(sample.requests[1].signal.aborted, true);
    assert.equal(sample.requests.length, 2);
    assert.deepEqual(await sample.stored(), original);
});

test('1.21.1 automatic refresh shares transient recovery and preserves separate waiter deadlines', async () => {
    const sample = fixture((_call, ordinal) => ordinal === 1 ? response({}, 503) : response(page(metadata())));
    const short = assert.rejects(sample.lookup({ deadlineAt: new Date(Date.now() + 30).toISOString() }), error => {
        assert.equal(error.details.autoRefreshError.code, 'E_CATALOG_TIMEOUT');
        return true;
    });
    const [first, second] = await Promise.all([sample.lookup(), sample.lookup(), short]);
    assert.equal(first.catalog.catalogVersion, second.catalog.catalogVersion);
    assert.equal(sample.requests.length, 2);
    assert.equal((await sample.lookup()).catalog.catalogVersion, first.catalog.catalogVersion);
    assert.equal(sample.requests.length, 2);
});

test('Progrok retries only the failed endpoint and still publishes joined metadata', async () => {
    for (const failed of ['/v1/models', '/v1/language-models']) {
        const entered = [];
        const sample = fixture(({ url }) => {
            const path = url.pathname;
            const seen = entered.includes(path);
            entered.push(path);
            if (path === failed && !seen) return response({}, 503);
            return path === '/v1/models' ? response(page({ id: modelId, context_length: 65536 }))
                : response({ models: [{ id: modelId, input_modalities: ['text', 'image'] }] });
        }, 'progrok');
        const updated = await sample.refresh();
        assert.equal(entered.filter(path => path === failed).length, 2);
        assert.equal(entered.filter(path => path !== failed).length, 1);
        assert.deepEqual(updated.entries[0].inputModalities.value, ['text', 'image']);
    }
});

test('Progrok optional 404 and 405 retain the primary catalog without retry', async () => {
    for (const status of [404, 405]) {
        const sample = fixture(({ url }) => url.pathname.endsWith('/language-models') ? response({}, status)
            : response(page({ id: modelId, context_length: 65536 })), 'progrok');
        const updated = await sample.refresh();
        assert.equal(updated.entries[0].contextWindow.value, 65536);
        assert.equal(updated.entries[0].inputModalities.status, 'unknown');
        assert.equal(sample.requests.length, 2);
    }
});

test('Progrok supplemental permission failure cancels a pending primary retry and publishes nothing', async () => {
    const sample = fixture(({ url }) => url.pathname.endsWith('/language-models')
        ? response({ error: { code: 'permission_denied' } }, 403) : response({}, 503, { 'retry-after': '2' }), 'progrok');
    await assert.rejects(sample.refresh(), { code: 'E_AUTH' });
    assert.equal(sample.requests.length, 2);
    assert.equal(sample.requests.find(({ url }) => url.pathname === '/v1/models').signal.aborted, true);
    assert.equal(await sample.stored(), null);
});
