import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeResponse, parseRetryAfter, transportFailure } from '../../../src/agent-server/providers/http.js';
import { ProviderFault } from '../../../src/agent-server/providers/types.js';

const endpoints = {
    compatible_chat: 'https://api.deepseek.com/v1/chat/completions',
    openai_responses: 'https://api.openai.com/v1/responses',
    anthropic: 'https://api.anthropic.com/v1/messages',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/models/fixture:generateContent',
    progrok: 'https://fixture.invalid/v1/chat/completions',
};
const goEndpoint = 'https://opencode.ai/inference/go/openai/v1/chat/completions';

function inspectFault(status, body, protocol = 'compatible_chat', endpoint = endpoints[protocol], headers = { 'Retry-After': '3' }) {
    let fault;
    assert.throws(() => decodeResponse({ status, body, headers }, protocol, endpoint), error => {
        fault = error;
        return error instanceof ProviderFault;
    });
    assert.equal(fault.httpStatus, status);
    assert.equal(fault.rawResponse.body, body);
    return fault;
}

for (const status of [429, 500, 502, 503, 504, 529]) {
    test(`HTTP ${status}: generic JSON, HTML and empty errors across five protocols retain uncertain acceptance`, () => {
        for (const protocol of Object.keys(endpoints)) {
            for (const body of ['{"error":{"code":"upstream_unavailable"}}', '<html>Gateway unavailable</html>', '']) {
                const fault = inspectFault(status, body, protocol);
                const sample = `${protocol}, ${body || '(empty)'}`;
                assert.equal(fault.acceptance, 'unknown', sample);
                assert.equal(fault.code, status === 429 ? 'E_RATE_LIMIT' : 'E_PROVIDER_TEMPORARY', sample);
                assert.equal(fault.retryable, true, sample);
                assert.equal(fault.retryAfterMs, 3000, sample);
            }
        }
    });
}

test('explicit structured rate limiting does not require Retry-After to establish rejection', () => {
    const cases = [
        ['compatible_chat', { code: 'rate_limit_exceeded' }],
        ['openai_responses', { code: 'slow_down', type: 'rate_limit_error' }],
        ['anthropic', { type: 'rate_limit_error' }],
        ['gemini', { status: 'RESOURCE_EXHAUSTED', details: [
            { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED' },
        ] }],
        ['progrok', { code: 'rate_limit_exceeded' }],
    ];
    for (const [protocol, error] of cases) {
        const fault = inspectFault(429, JSON.stringify({ error }), protocol, endpoints[protocol], {});
        assert.equal(fault.code, 'E_RATE_LIMIT', protocol);
        assert.equal(fault.acceptance, 'rejected', protocol);
        assert.equal(fault.retryable, true, protocol);
        assert.equal(fault.retryAfterMs, undefined, protocol);
    }
});

test('only identified native overload releases a 5xx attempt and Gemini honors the longer delay', () => {
    const cases = [
        [503, 'openai_responses', { code: 'server_is_overloaded' }],
        [529, 'anthropic', { type: 'overloaded_error' }],
        [503, 'gemini', { code: 503, status: 'UNAVAILABLE', message: 'The model is overloaded', details: [
            { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '4.25s' },
        ] }],
    ];
    for (const [status, protocol, error] of cases) {
        const body = JSON.stringify({ error });
        const nativeFault = inspectFault(status, body, protocol);
        assert.equal(nativeFault.acceptance, 'rejected', protocol);
        assert.equal(nativeFault.retryable, true, protocol);
        assert.equal(nativeFault.retryAfterMs, protocol === 'gemini' ? 4250 : 3000, protocol);
        const gateway = inspectFault(status, body, protocol, 'https://gateway.invalid/v1/generate');
        assert.equal(gateway.acceptance, 'unknown', protocol);
        assert.equal(gateway.retryable, true, protocol);
    }
});

test('HTTP status or Retry-After cannot override real quotas, policy, auth or terminal refusal', () => {
    const cases = [
        [402, '', 'E_QUOTA'],
        [429, '{"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}', 'E_QUOTA'],
        [503, '{"code":"insufficient_balance","message":"credit account has no funds"}', 'E_QUOTA'],
        [503, '{"error":{"code":"credit_balance_exhausted"}}', 'E_QUOTA'],
        [503, '{"error":{"code":"content_policy_violation"}}', 'E_PROVIDER_POLICY'],
        [503, '{"error":{"code":"unsupported_country"}}', 'E_PROVIDER_POLICY'],
        [503, '{"error":{"code":"invalid_request_error"}}', 'E_PARAMETER_INVALID'],
        [503, '{"error":{"code":"invalid_api_key"}}', 'E_AUTH'],
        [429, '{"error":{"type":"rate_limit_error","code":"permission_denied"}}', 'E_AUTH'],
        [400, '{"error":{"code":"invalid_request_error"}}', 'E_PARAMETER_INVALID'],
        [401, '{"error":{"code":"invalid_api_key"}}', 'E_AUTH'],
        [403, '{"error":{"code":"unsupported_country"}}', 'E_PROVIDER_POLICY'],
    ];
    for (const [status, body, expected] of cases) {
        const fault = inspectFault(status, body);
        assert.equal(fault.code, expected, body);
        assert.equal(fault.retryable, false, body);
    }
    const goBody = '{"type":"error","error":{"type":"GoUsageLimitError"},"metadata":{"product":"go","limitName":"5 hour"}}';
    for (const headers of [{ 'retry-after': '60' }, {}]) {
        const fault = inspectFault(429, goBody, 'compatible_chat', goEndpoint, headers);
        assert.equal(fault.code, 'E_QUOTA');
        assert.equal(fault.acceptance, 'rejected');
        assert.equal(fault.retryable, false);
    }
});

test('Retry-After supports HTTP dates and does not discard an unrepresentably long delay', () => {
    const now = Date.parse('2026-12-17T07:35:00Z');
    assert.equal(parseRetryAfter('Thu, 17 Dec 2026 07:35:30 GMT', now), 30_000);
    assert.equal(parseRetryAfter('Thu, 17 Dec 2026 07:34:00 GMT', now), 0);
    assert.equal(parseRetryAfter('not-a-delay', now), undefined);
    assert.equal(parseRetryAfter('9'.repeat(320), now), Number.MAX_SAFE_INTEGER);
});

test('usage, direct output, and a nested provider response block retries regardless of HTTP status', () => {
    const error = { code: 'rate_limit_exceeded' };
    for (const evidence of [
        { usage: { prompt_tokens: 1 } }, { choices: [{ message: { content: '已经生成' } }] },
        { content: [{ type: 'text', text: '已经生成' }] },
        { response: { id: 'resp_fixture', usage: { input_tokens: 2 }, output: [{ type: 'message' }] } },
    ]) {
        for (const status of [429, 503]) {
            const fault = inspectFault(status, JSON.stringify({ error, ...evidence }));
            assert.equal(fault.acceptance, 'accepted', JSON.stringify(evidence));
            assert.equal(fault.retryable, false);
        }
    }
    const nestedUsage = inspectFault(429, JSON.stringify({ error: { ...error, usage: { prompt_tokens: 3 } } }));
    assert.equal(nestedUsage.acceptance, 'accepted');
    assert.equal(nestedUsage.retryable, false);
    assert.equal(nestedUsage.usage.inputTokens, 3);
});

test('only a known post-write, pre-header network interruption is an unknown reconnect candidate', () => {
    const telemetry = { observedByChannel: true, subPhase: 'awaiting_headers', bytesWritten: 100, elapsedMs: 100 };
    const error = new TypeError('synthetic fetch failed', { cause: Object.assign(new Error('synthetic reset'), { code: 'ECONNRESET' }) });
    const fault = transportFailure(error, { phase: 'fetch_invoked', telemetry });
    assert.equal(fault.code, 'E_RESULT_UNKNOWN');
    assert.equal(fault.acceptance, 'unknown');
    assert.equal(fault.retryable, true);
    assert.equal(fault.transportCause.subPhase, 'awaiting_headers');
    assert.equal(fault.transportCause.bytesWritten, 100);
    for (const overrides of [
        { aborted: true }, { timedOut: true }, { httpStatus: 200, phase: 'response_body' },
        { telemetry: { ...telemetry, observedByChannel: false } },
        { telemetry: { ...telemetry, bytesWritten: 0 } },
        { telemetry: { ...telemetry, subPhase: 'sending_request' } },
    ]) {
        assert.equal(transportFailure(error, { phase: 'fetch_invoked', telemetry, ...overrides }).retryable, false);
    }
});
