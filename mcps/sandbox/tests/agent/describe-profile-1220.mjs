import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import test from 'node:test';
import { claimControl, requireControl } from '../../src/agent-server/controller.ts';
import { MemoryCatalogPort, ModelCatalog } from '../../src/agent-server/models/catalog.ts';
import { MemoryProfilePort } from '../../src/agent-server/profiles/profile-store.ts';
import { parseSecretImport } from '../../src/agent-server/profiles/secret-import.ts';
import { createProfileModelService } from '../../src/agent-server/profiles/service.ts';
import { describeMethodSpec, METHOD_SPECS, validateParams } from '../../src/agent-server/protocol.ts';
import { presentAgentResult } from '../../src/tools/agent.ts';

function describe(method) {
    const params = validateParams('server.describeMethod', { method });
    return describeMethodSpec(params.method);
}

function fixture() {
    const owner = { principalId: 'test-principal', clientId: 'test-client' };
    const lease = claimControl(undefined, null, owner, false, Date.now());
    const service = createProfileModelService({
        profilePort: new MemoryProfilePort(),
        catalog: new ModelCatalog(new MemoryCatalogPort()),
        refreshModels: async () => assert.fail('description examples must not perform discovery or call a provider'),
    });
    return {
        withLease: params => ({ ...params, controlLeaseId: lease.value.controlLeaseId, controlEpoch: lease.value.controlEpoch }),
        invoke: async (method, params, client = owner) => service.handle(method, validateParams(method, params), {
            client, async authorizeGlobalWrite(actor, submitted) { requireControl(lease, submitted, actor, Date.now()); },
        }),
    };
}

const fromWire = value => JSON.parse(JSON.stringify(value));

test('provider descriptions are discoverable, complete within MCP transport budget, and leave old advice intact', () => {
    const roots = ['profiles.put', 'profiles.validate', 'profiles.importSecret', 'models.declare'];
    const sections = new Set();
    for (const method of roots) {
        const data = describe(method);
        assert.equal(data.method, method);
        for (const section of data.usage.more ?? []) sections.add(section);
    }
    for (const method of [...roots, ...sections]) {
        const data = describe(method);
        const envelope = presentAgentResult({ ok: true, data }, { action: 'server.describeMethod' });
        const bytes = Buffer.byteLength(JSON.stringify(envelope));
        assert.ok(bytes <= 10 * 1024, method + ': MCP envelope ' + bytes + ' bytes');
        assert.deepEqual(JSON.parse(envelope.content[0].text), envelope.structuredContent);
        if (sections.has(method)) {
            assert.equal(data.method, method.split('#')[0]);
            assert.equal(data.section, method.split('#')[1]);
            assert.equal(Object.hasOwn(METHOD_SPECS, method), false);
        }
    }
    assert.deepEqual(describe('profiles.put').fields.controlLeaseId,
        { type: 'string', required: false, minLength: 1, maxLength: 256, requiredForWrite: true });
    const interactive = describe('runs.startInteractive');
    assert.ok(interactive.fields.input && interactive.fields.onTerminalEvent);
    assert.equal(interactive.usage.disableTerminalEventExample.onTerminalEvent.enabled, false);
    assert.match(describe('models.get').usage.note, /imageGeneration/);
    assert.throws(() => describe('models.declare#not-a-section'), { code: 'METHOD_NOT_AVAILABLE' });
    assert.throws(() => describe('not-a-method'), { code: 'METHOD_NOT_AVAILABLE' });
});

test('profile shape, route requirements, and optional fields follow the real profile validator', async () => {
    const { invoke } = fixture();
    const { fields, usage } = describe('profiles.validate');
    const checked = await invoke('profiles.validate', fromWire(usage.example));
    assert.equal(checked.valid, true);
    assert.equal(checked.networkPerformed, false);
    assert.equal(checked.profile.quotaLimitId, null);
    assert.equal(fields.profile.type, 'object');
    assert.equal(fields.profile.strict, true);
    const profileFields = fields.profile.fields;
    assert.equal(profileFields.credentialRef.required, true);
    assert.equal(profileFields.credentialRef.nullable, true);
    assert.equal(profileFields.credentialGeneration.integer, true);
    assert.deepEqual(profileFields.routePolicy.fields.kind.enumValues, ['direct', 'pinned_aggregator']);
    assert.deepEqual(profileFields.routePolicy.fields.allowFallbacks.enumValues, [false]);
    assert.deepEqual(profileFields.routePolicy.fields.provider.requiredWhen, { kind: ['pinned_aggregator'] });
    const optionalFields = describe(profileFields.dispatchPolicy.describeWith).fields;
    assert.equal(optionalFields.dispatchPolicy.fields.maxCumulativeCost.fields.amountMicros.max, Number.MAX_SAFE_INTEGER);
    assert.equal(optionalFields.information.fields.lastTestedAt.nullable, true);

    const complete = { ...usage.example.profile, quotaLimitId: 'demo-limit', information: { purpose: 'test' }, dispatchPolicy: { enabled: false } };
    assert.deepEqual(Object.keys((await invoke('profiles.validate', { profile: complete })).profile).sort(), Object.keys(profileFields).sort());
    for (const [name, metadata] of Object.entries(profileFields)) {
        const profile = fromWire(complete);
        delete profile[name];
        if (metadata.required) await assert.rejects(invoke('profiles.validate', { profile }), { code: 'E_PROFILE_INVALID' }, name);
        else assert.equal((await invoke('profiles.validate', { profile })).valid, true, name);
    }
    const checkRoute = routePolicy => invoke('profiles.validate', { profile: { ...complete, routePolicy } });
    const pinned = { ...complete.routePolicy, kind: 'pinned_aggregator', provider: 'demo', requireParameters: true };
    assert.equal((await checkRoute(pinned)).valid, true);
    await assert.rejects(checkRoute({ ...pinned, provider: undefined }), { code: 'E_ROUTE_UNVERIFIED' });
    await assert.rejects(checkRoute({ ...pinned, requireParameters: false }), { code: 'E_ROUTE_UNVERIFIED' });
    await assert.rejects(checkRoute({ ...pinned, allowFallbacks: true }), { code: 'E_PROFILE_INVALID' });
    await assert.rejects(checkRoute({ ...pinned, allowedModels: [] }), { code: 'E_MODEL_CONFLICT' });
    await assert.rejects(invoke('profiles.validate', { profile: { ...complete, credentialRef: 'test-ref' } }), { code: 'E_PROFILE_INVALID' });
});

test('profiles.put examples create and update complete profiles without moving authorization or version checks', async () => {
    const { withLease, invoke } = fixture();
    const initial = describe('profiles.put');
    const create = fromWire(initial.usage.example);
    const update = fromWire(describe(initial.usage.updateExample).usage.example);
    assert.equal(create.expectedRevision, 0);
    assert.equal(create.profile.credentialRef, null);
    assert.equal(create.profile.credentialGeneration, 0);
    assert.deepEqual(validateParams('profiles.put', { ...create, profile: { bad: true } }).profile, { bad: true });
    await assert.rejects(invoke('profiles.put', { ...create, profile: { bad: true } }), { code: 'CONTROL_REQUIRED' });
    await assert.rejects(invoke('profiles.put', withLease(create), { principalId: 'test-principal', clientId: 'wrong-client' }),
        { code: 'CONTROL_REQUIRED' });
    await assert.rejects(invoke('profiles.put', withLease({ ...create, profile: { bad: true } })), { code: 'E_PROFILE_INVALID' });
    const created = await invoke('profiles.put', withLease(create));
    assert.equal(created.profile.revision, 1);
    const current = (await invoke('profiles.get', { profileId: create.profile.profileId })).profile;
    assert.equal(current.revision, update.expectedRevision);
    await assert.rejects(invoke('profiles.put', withLease({
        ...update, profile: { ...update.profile, credentialRef: 'test-ref', credentialGeneration: 1 },
    })), { code: 'E_CREDENTIAL_CHANNEL' });
    await assert.rejects(invoke('profiles.put', withLease({
        ...update, profile: { ...update.profile, quotaScopeId: 'other-scope' },
    })), { code: 'E_QUOTA_SCOPE_CONFLICT' });
    const updated = await invoke('profiles.put', withLease(update));
    assert.equal(updated.profile.label, update.profile.label);
    assert.equal(updated.profile.revision, 2);
    await assert.rejects(invoke('profiles.put', withLease({
        ...update, clientCommandId: 'stale-update',
    })), { code: 'E_PROFILE_CONFLICT' });
});

test('secret import documents field conditions without serializing any source value or changing error paths', async () => {
    const { invoke, withLease } = fixture();
    const data = describe('profiles.importSecret');
    assert.deepEqual(data.fields.format.enumValues, ['plain', 'env', 'json']);
    assert.deepEqual(data.fields.field.requiredWhen, { format: ['env', 'json'] });
    assert.deepEqual(data.fields.field.forbiddenWhen, { format: ['plain'] });
    const env = validateParams(data.method, fromWire(data.usage.example));
    const plain = validateParams(data.method, fromWire(data.usage.updateExample));
    assert.equal(win32.isAbsolute(env.sourcePath), true);
    assert.equal(env.format, 'env');
    assert.equal(plain.format, 'plain');
    assert.equal(Object.hasOwn(plain, 'field'), false);
    assert.equal(Object.hasOwn(env, 'secret'), false);
    assert.throws(() => validateParams(data.method, { ...env, secret: 'test-fixture-only' }), { code: 'INVALID_PARAMS' });
    await assert.rejects(invoke(data.method, { ...env, controlLeaseId: undefined }), { code: 'CONTROL_REQUIRED' });
    await assert.rejects(invoke(data.method, withLease(env)), { code: 'E_SECRET_BACKEND' });
    const fixtureValue = 'test-fixture-only';
    for (const source of [
        { bytes: Buffer.from(env.field + '=' + fixtureValue), format: env.format, field: env.field },
        { bytes: Buffer.from(fixtureValue), format: plain.format },
        { bytes: Buffer.from(JSON.stringify({ sample: fixtureValue })), format: 'json', field: 'sample' },
    ]) {
        const parsed = parseSecretImport(source.bytes, source.format, source.field);
        assert.equal(parsed.toString('utf8'), fixtureValue);
        parsed.fill(0);
        source.bytes.fill(0);
    }
    assert.throws(() => parseSecretImport(Buffer.from(fixtureValue), 'plain', env.field), { code: 'E_SECRET_SOURCE_PARSE' });
    assert.throws(() => parseSecretImport(Buffer.from('{}'), 'json'), { code: 'E_SECRET_SOURCE_FIELD' });
    assert.throws(() => parseSecretImport(Buffer.from(env.field + '=' + fixtureValue), 'env'), { code: 'E_SECRET_SOURCE_FIELD' });
    assert.equal(JSON.stringify(data).includes(fixtureValue), false);
});

test('models.declare examples publish and replace a real memory catalog entry and preserve evidence gates', async () => {
    const { withLease, invoke } = fixture();
    await invoke('profiles.put', withLease(describe('profiles.put').usage.example));
    const data = describe('models.declare');
    assert.equal(data.fields.expectedCatalogVersion.nullable, true);
    assert.equal(data.fields.expectedCatalogVersion.required, true);
    const fullEntry = describe(data.fields.entry.describeWith);
    assert.equal(fullEntry.fields.contextWindow.value.integer, true);
    assert.equal(fullEntry.fields.maxInputTokens.required, false);
    const evidence = describe(fullEntry.definitions.Evidence.describeWith);
    assert.deepEqual(evidence.fields.source.enumValues, ['manual', 'verified_fixture']);
    assert.deepEqual(evidence.fields.confidence.enumValues, ['declared', 'contract_checked']);
    assert.equal(evidence.fields.scope.fields.routeId.nullable, true);
    const parameter = describe(fullEntry.fields.parameters.values.value.describeWith);
    assert.deepEqual(parameter.fields.schema.requiredWhen, { type: ['object', 'array'] });
    const price = describe(fullEntry.fields.pricing.value.describeWith);
    assert.equal(price.fields.output.nullable, true);
    assert.equal(new RegExp(parameter.fields.wirePath.pattern).test('options.output_size'), true);
    assert.equal(new RegExp(parameter.fields.wirePath.pattern).test('options/output_size'), false);
    for (const name of ['inputByModality', 'inputCacheReadByModality']) {
        assert.equal(price.fields[name].values.min, 0);
        assert.equal(price.fields[name].values.integer, true);
    }

    const create = fromWire(data.usage.example);
    const update = fromWire(describe(data.usage.updateExample).usage.example);
    assert.equal(create.expectedCatalogVersion, null);
    assert.equal((await invoke('models.list', { profileId: create.profileId })).catalogVersion, null);
    assert.deepEqual(validateParams('models.declare', { ...create, entry: {} }).entry, {});
    await assert.rejects(invoke('models.declare', { ...create, entry: {} }), { code: 'CONTROL_REQUIRED' });
    await assert.rejects(invoke('models.declare', withLease({ ...create, entry: {} })), { code: 'E_MODEL_INVALID' });
    const published = await invoke('models.declare', withLease(create));
    assert.equal(published.entry.modelId, create.entry.modelId);
    assert.equal(published.entry.pricing.value, null);
    update.expectedCatalogVersion = (await invoke('models.list', { profileId: create.profileId })).catalogVersion;
    assert.equal(update.expectedCatalogVersion, published.catalogVersion);
    const updated = await invoke('models.declare', withLease(update));
    assert.notEqual(updated.catalogVersion, published.catalogVersion);
    assert.equal(updated.entry.displayName, update.entry.displayName);
    await assert.rejects(invoke('models.declare', withLease({ ...update, clientCommandId: 'stale-model-update' })), { code: 'E_CATALOG_CONFLICT' });

    const attempt = fromWire({ ...update, expectedCatalogVersion: updated.catalogVersion });
    attempt.entry.tools.source = 'api';
    await assert.rejects(invoke('models.declare', withLease(attempt)), { code: 'E_DECLARATION_SOURCE' });
    attempt.entry.tools.source = 'manual';
    attempt.entry.tools.scope.endpoint = 'https://other.invalid';
    await assert.rejects(invoke('models.declare', withLease(attempt)), { code: 'E_EVIDENCE_SCOPE' });
});
