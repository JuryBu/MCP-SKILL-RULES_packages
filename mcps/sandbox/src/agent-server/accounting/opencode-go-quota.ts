import { canonicalJson } from '../protocol.js';
import { objectValue } from '../providers/assemble.js';
import type { RecordedFailure } from '../providers/dispatch.js';
import { failureHasExecutionEvidence } from '../providers/failure-accounting.js';
import type { ProviderAttempt } from '../providers/types.js';

const goChatEndpoint = 'https://opencode.ai/inference/go/openai/v1/chat/completions';

export function trustedGoQuotaRetryAt(attempt: ProviderAttempt, failure: RecordedFailure, now = Date.now()): number | undefined {
    const raw = failure.rawResponse;
    if (attempt.snapshot.profile.protocol !== 'compatible_chat' || attempt.snapshot.endpoint !== goChatEndpoint
        || failure.error.code !== 'E_QUOTA' || failure.acceptance !== 'rejected' || failureHasExecutionEvidence(failure)
        || !raw || raw.httpStatus !== 429 || raw.parseError || raw.stream || raw.rawRef || !raw.body || !raw.json
        || raw.json.type !== 'error' || objectValue(raw.json.error)?.type !== 'GoUsageLimitError'
        || objectValue(raw.json.metadata)?.product !== 'go' || objectValue(raw.json.metadata)?.limitName !== '5 hour'
        || raw.json.id || raw.json.response || raw.json.content) return undefined;
    try {
        if (canonicalJson(JSON.parse(raw.body)) !== canonicalJson(raw.json)) return undefined;
    } catch { return undefined; }
    const headers = Object.entries(raw.headers ?? {}).filter(([name]) => name.toLowerCase() === 'retry-after');
    if (headers.length !== 1 || typeof headers[0][1] !== 'string') return undefined;
    const header = headers[0][1].trim();
    const responseDelay = failure.error.details?.retryAfterMs;
    if (typeof responseDelay !== 'number' || !Number.isSafeInteger(responseDelay) || responseDelay <= 0) return undefined;
    if (/^[0-9]+$/.test(header)) {
        const delay = Number(header) * 1000;
        const retryAt = now + delay;
        return delay === responseDelay && Number.isSafeInteger(retryAt) && Number.isFinite(new Date(retryAt).getTime()) ? retryAt : undefined;
    }
    if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(header)) return undefined;
    const retryAt = Date.parse(header);
    return Number.isSafeInteger(retryAt) && retryAt > 0 && new Date(retryAt).toUTCString() === header ? retryAt : undefined;
}
