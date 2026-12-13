import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readUsageSummary } from '../../../src/agent-server/storage/usage.js';

test('public usage keeps estimates separate, scopes them to this conversation and supersedes them on reconciliation', () => {
    const database = new DatabaseSync(':memory:');
    try {
        database.exec(`CREATE TABLE charges (root_budget_id TEXT, quota_scope_id TEXT, execution_key TEXT,
            usage_revision INTEGER, component TEXT, amount_micros INTEGER, record_json TEXT, usage_json TEXT);
            CREATE TABLE reservations (root_budget_id TEXT, quota_scope_id TEXT, state TEXT);`);
        const insert = database.prepare('INSERT INTO charges VALUES (?,?,?,?,?,?,?,?)');
        const estimate = { kind: 'conservative_estimate', amountMicros: 139718, currency: 'USD' };
        const add = (root, key, revision, amount, value = estimate) => insert.run(root, 'test', key, revision, 'model_usage',
            amount, '{"currency":"USD"}', JSON.stringify({ settlement: { normalized: {}, conservativeEstimate: value } }));
        add('task', 'call-1', 1, null);
        add('other', 'call-2', 1, null);
        const read = () => readUsageSummary(database, { rootBudgetIds: ['task'] });
        assert.equal(read().amountStatus, 'unknown');
        assert.deepEqual(read().costs, []);
        assert.deepEqual(read().estimatedCosts, [{ currency: 'USD', amountMicros: 139718 }]);
        add('task', 'call-3', 1, null, { ...estimate, currency: 'XXX' });
        add('task', 'call-4', 1, 111159);
        assert.deepEqual(read().costs, [{ currency: 'USD', amountMicros: 111159 }]);
        assert.deepEqual(read().estimatedCosts, [{ currency: 'USD', amountMicros: 139718 }]);
        add('task', 'call-1', 2, 120000, null);
        assert.deepEqual(read().estimatedCosts ?? [], []);
        insert.run('task', 'test', 'temporary', 1, 'model_usage', null, '{"currency":"USD"}',
            JSON.stringify({ basis: 'incomplete', conservativeEstimateMicros: 139718 }));
        assert.deepEqual(read().estimatedCosts, [{ currency: 'USD', amountMicros: 139718 }]);
        assert.equal(read().amountStatus, 'partial');
    } finally { database.close(); }
});
