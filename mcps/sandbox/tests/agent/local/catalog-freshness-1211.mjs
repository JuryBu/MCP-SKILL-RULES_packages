import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.js';
import { MemoryCatalogPort } from '../../../src/agent-server/models/catalog.js';
import { createDelegationCatalog } from '../../../src/agent-server/models/delegation-catalog.js';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.js';
import { createProviderServices } from '../../../src/agent-server/providers/services.js';

const day = 86400000;
const modelId = 'demo-pro';
const profileId = 'chat';

function fixture(metadata = () => [{ id: modelId, context_window: 65536, max_output_tokens: 8192 }]) {
    let time = Date.now();
    let profile = { ...newProfile({ profileId, modelId, label: 'test', protocol: 'compatible_chat', baseUrl: 'https://catalog.invalid/v1' }), revision: 1 };
    const port = new MemoryCatalogPort();
    const requests = [];
    let status = 200;
    let block;
    const transport = { async request(request, signal) {
        assert.equal(request.method, 'GET');
        assert.equal(new URL(request.url).pathname, '/v1/models');
        requests.push(request.method);
        if (block) await block(signal);
        const body = status === 200 ? { data: metadata() }
            : { error: { message: 'private error payload' } };
        return { status, headers: {}, body: JSON.stringify(body) };
    } };
    const provider = createProviderServices({ transport, accountingPort: new MemoryAccountingPort(), catalogPort: port, now: () => time,
        profilePort: { get: async () => structuredClone(profile) } });
    return {
        provider, port, requests, advance: delta => { time += delta; }, now: () => time,
        change: delta => { profile = { ...profile, ...delta }; },
        setStatus: value => { status = value; }, block: action => { block = action; },
        read: (options = {}) => provider.getExecutionModel(profile, modelId, options),
    };
}

test('missing and expired snapshots refresh on demand while list and get stay offline', async () => {
    const sample = fixture();
    await assert.rejects(sample.provider.models.get(profileId, modelId), { code: 'E_MODEL_NOT_FOUND' });
    assert.equal((await sample.provider.models.list(profileId)).entries.length, 0);
    assert.equal(sample.requests.length, 0);
    const first = await sample.read();
    assert.equal(first.entry.contextWindow.value, 65536);
    sample.advance(day - 1);
    assert.equal((await sample.read()).catalog.catalogVersion, first.catalog.catalogVersion);
    sample.advance(1);
    assert.equal((await sample.provider.models.list(profileId)).catalog.freshness, 'expired');
    assert.equal((await sample.provider.models.get(profileId, modelId)).catalog.catalogVersion, first.catalog.catalogVersion);
    assert.equal(sample.requests.length, 1);
    const updated = await sample.read({ role: '主模型' });
    assert.notEqual(updated.catalog.catalogVersion, first.catalog.catalogVersion);
    assert.equal(sample.requests.length, 2);
    sample.change({ revision: 2 });
    assert.equal((await sample.read()).catalog.profileRevision, 2);
    assert.equal(sample.requests.length, 3);
});

test('earlier per-model expiry and independently selected delegation are checked', async () => {
    const sample = fixture();
    const original = await sample.read();
    const snapshot = structuredClone(original.catalog);
    snapshot.discoveryEntries[0].maxOutputTokens.expiresAt = new Date(sample.now() + 10).toISOString();
    await sample.port.publish(snapshot, snapshot.catalogVersion);
    sample.advance(10);
    const selected = await createDelegationCatalog(sample.provider, sample.now).resolve(profileId, modelId);
    assert.equal(selected.maxOutputTokens, 8192);
    assert.equal(sample.requests.length, 2);
    await assert.rejects(sample.read({ routeId: 'wrong-route' }), { code: 'E_MODEL_NOT_FOUND' });
    assert.equal(sample.requests.length, 2);
});

test('automatic partial refresh preserves valid sibling proofs but not a changed or expired contract', async () => {
    let window = 65536;
    const sample = fixture(() => [
        { id: modelId, context_window: 65536, max_output_tokens: 8192 },
        { id: 'summary', context_window: window, max_output_tokens: 8192 },
    ]);
    const sibling = async () => (await sample.provider.models.get(profileId, 'summary')).entry;
    const refreshFirstOnly = async () => {
        const current = await sample.port.read(profileId);
        current.discoveryEntries[0].maxOutputTokens.expiresAt = new Date(sample.now() + 1).toISOString();
        await sample.port.publish(current, current.catalogVersion);
        sample.advance(2);
        assert.ok(Date.parse((await sample.read()).entry.maxOutputTokens.expiresAt) > sample.now());
    };
    await sample.read();
    const original = await sibling();
    await refreshFirstOnly();
    assert.deepEqual(await sibling(), original);
    window = 32768;
    await refreshFirstOnly();
    const changed = await sibling();
    assert.equal(changed.contextWindow.value, window);
    assert.notDeepEqual(changed, original);
    sample.advance(day);
    await sample.read();
    const renewed = await sibling();
    assert.ok(Date.parse(renewed.contextWindow.expiresAt) > sample.now());
    sample.advance(1);
    await sample.provider.refreshModels(profileId);
    assert.notEqual((await sibling()).contextWindow.observedAt, renewed.contextWindow.observedAt);
    assert.equal(sample.requests.length, 5);
});

test('twenty waiters share one refresh and cancelling one does not cancel others', async () => {
    const sample = fixture();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    sample.block(async signal => {
        entered.resolve();
        await release.promise;
        assert.equal(signal.aborted, false);
    });
    const abort = new AbortController();
    const first = sample.read({ signal: abort.signal });
    const others = Array.from({ length: 19 }, () => sample.read());
    await entered.promise;
    abort.abort();
    await assert.rejects(first, { code: 'E_CANCELLED' });
    release.resolve();
    const answers = await Promise.all(others);
    assert.equal(new Set(answers.map(item => item.catalog.catalogVersion)).size, 1);
    assert.equal(sample.requests.length, 1);
});

test('failed refresh preserves catalogue, distinguishes roles, redacts remote errors and allows manual retry', async () => {
    const sample = fixture();
    const { catalog } = await sample.read();
    sample.advance(day);
    sample.setStatus(503);
    await assert.rejects(sample.read({ role: '主模型' }), error => {
        assert.equal(error.code, 'CONTEXT_CONFIG_INVALID');
        assert.match(error.message, /主模型 demo-pro.*自动刷新失败.*503/);
        assert.equal(error.details.expiresAt, catalog.expiresAt);
        assert.equal(error.details.autoRefreshError.httpStatus, 503);
        assert.doesNotMatch(JSON.stringify(error.details) + error.message, /private error/);
        return true;
    });
    await assert.rejects(sample.read({ role: '压缩模型' }), /压缩模型 demo-pro/);
    await assert.rejects(sample.read(), { code: 'E_CAPABILITY_UNKNOWN' });
    assert.equal(sample.requests.length, 4);
    assert.deepEqual(await sample.port.read(profileId), catalog);
    sample.setStatus(200);
    await sample.provider.refreshModels(profileId);
    assert.notEqual((await sample.read()).catalog.catalogVersion, catalog.catalogVersion);
    assert.equal(sample.requests.length, 5);
});

test('recovery after cooldown, disabled discovery and cancellation remain separate', async () => {
    const sample = fixture();
    sample.setStatus(401);
    await assert.rejects(sample.read(), /401/);
    sample.setStatus(200);
    sample.advance(15001);
    await sample.read();
    sample.advance(day);
    sample.change({ discovery: { enabled: false, pageSize: 100 } });
    await sample.read();
    await assert.rejects(sample.read({ signal: AbortSignal.abort() }), { code: 'E_CANCELLED' });
    assert.equal(sample.requests.length, 2);
});

test('profile changed in flight is not published and a new revision can retry', async () => {
    const sample = fixture();
    sample.block(async () => sample.change({ revision: 2 }));
    await assert.rejects(sample.read(), { code: 'MODEL_STALE' });
    assert.equal(await sample.port.read(profileId), null);
    assert.equal((await sample.read()).catalog.profileRevision, 2);
    assert.equal(sample.requests.length, 2);
});

test('an expired deadline or locally stopped profile never opens a connection', async () => {
    const sample = fixture();
    await assert.rejects(sample.read({ deadlineAt: new Date(sample.now() - 1).toISOString() }), { code: 'E_CAPABILITY_UNKNOWN' });
    sample.change({ dispatchPolicy: { enabled: false } });
    await assert.rejects(sample.read(), { code: 'E_PROFILE_DISABLED' });
    assert.equal(sample.requests.length, 0);
});

test('explicit token-count selection uses a private catalogue and never publishes global state', async () => {
    const sample = fixture();
    const { catalog } = await sample.read();
    sample.advance(day);
    const counted = await sample.read({ role: '计数模型', readOnly: true });
    assert.notEqual(counted.catalog.catalogVersion, catalog.catalogVersion);
    assert.deepEqual(await sample.port.read(profileId), catalog);
    assert.equal(sample.requests.length, 2);
});

async function concurrentPublication(renewParameter) {
    const sample = fixture();
    const { catalog } = await sample.read();
    sample.advance(day);
    const replacement = structuredClone(catalog);
    replacement.catalogVersion = 'manual-update';
    replacement.expiresAt = new Date(sample.now() + day).toISOString();
    for (const group of [replacement.entries, replacement.discoveryEntries]) {
        group[0].contextWindow.expiresAt = replacement.expiresAt;
        group[0].maxOutputTokens.expiresAt = replacement.expiresAt;
        if (renewParameter) group[0].parameters.maxOutputTokens.expiresAt = replacement.expiresAt;
    }
    sample.block(async () => sample.port.publish(replacement, catalog.catalogVersion));
    return { sample, replacement };
}

test('concurrent manual publish wins the race and is reused without another discovery', async () => {
    const { sample, replacement } = await concurrentPublication(true);
    assert.equal((await sample.read()).catalog.catalogVersion, replacement.catalogVersion);
    assert.equal(sample.requests.length, 2);
});

test('a concurrent update cannot hide an expired output parameter or cause repeated discovery', async () => {
    const { sample, replacement } = await concurrentPublication(false);
    await assert.rejects(sample.read(), { code: 'E_CAPABILITY_UNKNOWN' });
    await assert.rejects(sample.read(), { code: 'E_CAPABILITY_UNKNOWN' });
    assert.deepEqual(await sample.port.read(profileId), replacement);
    assert.equal(sample.requests.length, 2);
});

test('a frozen request and a pinned token count never start discovery after catalogue expiry', async () => {
    const sample = fixture();
    await sample.read();
    sample.advance(day);
    await assert.rejects(sample.provider.prepareRequest({profileId, modelId, profileRevision: 1}), {code: 'E_CAPABILITY_UNKNOWN'});
    await assert.rejects(sample.provider.prepareRequest({profileId, modelId, compressionDigest: true}), {code: 'E_CAPABILITY_UNKNOWN'});
    await assert.rejects(sample.provider.countRequestTokens(profileId, modelId, {}, undefined,
        new Date(sample.now() + day).toISOString(), {}, {conversationId: 'pinned', profileRevision: 1}), {code: 'E_CAPABILITY_UNKNOWN'});
    assert.equal(sample.requests.length, 1);
});
