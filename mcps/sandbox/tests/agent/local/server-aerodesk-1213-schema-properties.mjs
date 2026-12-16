import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolSchemaCache, requireSupportedSchema, validateToolArguments } from '../../../src/agent-server/tools/schema-cache.ts';

const desktopTarget = {
    type: 'object',
    properties: {
        ref: { type: 'string' },
        image_id: { type: 'string' },
        x: { type: 'integer' },
        y: { type: 'integer' },
        window_id: { type: 'string' },
    },
    additionalProperties: false,
    oneOf: [
        { required: ['ref'], maxProperties: 1 },
        { required: ['image_id', 'x', 'y'], maxProperties: 3 },
        { required: ['window_id'], maxProperties: 1 },
    ],
};

function assertInvalid(value, schema) {
    assert.throws(() => validateToolArguments(value, schema), { code: 'INVALID_PARAMS' });
}

test('AeroDesk desktop_act_batch target schema admits the three exclusive target shapes', () => {
    const cache = new ToolSchemaCache();
    cache.put('aero-desk', 'desktop_act_batch', 'target-fixture', desktopTarget);
    const { schema } = cache.get('aero-desk', 'desktop_act_batch', 'target-fixture');
    const refTarget = { ref: '@s1:e1' };
    const pointTarget = { image_id: 'fixture-image', x: 10, y: 20 };
    const windowTarget = { window_id: 'fixture-window' };
    for (const target of [refTarget, pointTarget, windowTarget]) validateToolArguments(target, schema);
    for (const target of [
        { ...refTarget, x: 10 }, { ...windowTarget, image_id: 'fixture-image' },
        { ...pointTarget, ...refTarget }, { image_id: 'fixture-image', x: 10 },
        { ...pointTarget, x: 10.5 }, { ...pointTarget, extra: true }, { ref: false },
    ]) assertInvalid(target, schema);
});

test('object property counts use inclusive bounds without affecting non-objects', () => {
    const bounded = { minProperties: 1, maxProperties: 2 };
    requireSupportedSchema(bounded);
    for (const value of [{ first: null }, { first: null, second: false }, [], [1, 2, 3], 'text', null, true, 3]) {
        validateToolArguments(value, bounded);
    }
    assertInvalid({}, bounded);
    assertInvalid({ first: null, second: false, third: 0 }, bounded);

    const emptyOnly = { type: 'object', minProperties: 0, maxProperties: 0 };
    requireSupportedSchema(emptyOnly);
    validateToolArguments({}, emptyOnly);
    assertInvalid({ first: null }, emptyOnly);
    assertInvalid([], emptyOnly);

    const contradictory = { minProperties: 1, maxProperties: 0 };
    requireSupportedSchema(contradictory);
    assertInvalid({}, contradictory);
    assertInvalid({ first: null }, contradictory);
});

test('property count keywords require nonnegative safe integers', () => {
    for (const keyword of ['minProperties', 'maxProperties']) {
        requireSupportedSchema({ [keyword]: Number.MAX_SAFE_INTEGER });
        for (const invalid of [
            true, '1', null, undefined, [], {}, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1,
        ]) {
            assert.throws(() => requireSupportedSchema({ [keyword]: invalid }), {
                code: 'TOOL_CAPABILITY_UNVERIFIED', details: { keyword },
            });
        }
    }
});

test('nested oneOf counts matches after the property constraints have been applied', () => {
    const schema = {
        type: 'object',
        oneOf: [
            {
                required: ['target'],
                properties: { target: { type: 'object', oneOf: [
                    { maxProperties: 1 },
                    { minProperties: 1, maxProperties: 2 },
                ] } },
                additionalProperties: false,
            },
            {
                required: ['disabled'],
                properties: { disabled: { const: true } },
                additionalProperties: false,
            },
        ],
    };
    requireSupportedSchema(schema);
    for (const value of [{ target: {} }, { target: { first: null, second: false } }, { disabled: true }]) {
        validateToolArguments(value, schema);
    }
    for (const value of [
        { target: { first: null } }, { target: { first: null, second: false, third: 0 } },
        { disabled: false }, { target: {}, disabled: true },
    ]) assertInvalid(value, schema);
});

test('invalid counts and unsupported keywords still prevent caching nested schemas', () => {
    const cache = new ToolSchemaCache();
    for (const [invalid, keyword] of [
        [{ minProperties: '1' }, 'minProperties'],
        [{ maxProperties: -1 }, 'maxProperties'],
        [{ maxProperties: 1, patternProperties: {} }, 'patternProperties'],
    ]) {
        const schema = { properties: { target: { oneOf: [{ minProperties: 0 }, { oneOf: [invalid] }] } } };
        assert.throws(() => cache.put('aero-desk', 'invalid', 'target-fixture', schema), {
            code: 'TOOL_CAPABILITY_UNVERIFIED', details: { keyword },
        });
        assert.equal(cache.get('aero-desk', 'invalid'), undefined);
    }
});
