import type { SqlDatabase, SqlValue } from './internal.js';
import type { ObjectFiles } from './objects.js';
import { AgentFault } from '../protocol.js';
import { summarizeUsageField, summarizeCacheRate } from '../accounting/usage-summary.js';
import type { UsageMetric } from '../accounting/usage-summary.js';
import type { ModalityUsage, NormalizedUsage } from '../accounting/usage.js';

const MAX_UNKNOWN_CHARGE_SNAPSHOT_READS = 256;
const estimatedChargeComponents = "component IN ('model_usage', 'image_generation')";
const conservativeEstimateJson = `COALESCE(
    ${['$.settlement.conservativeEstimate', '$.conservativeEstimate', '$.settlement.estimate', '$.estimate'].map(path =>
        `CASE WHEN json_extract(usage_json,'${path}.kind') = 'conservative_estimate' THEN json_extract(usage_json,'${path}') END`).join(',\n    ')},
    CASE WHEN json_extract(usage_json,'$.basis') = 'incomplete' AND json_type(usage_json,'$.conservativeEstimateMicros') = 'integer'
        THEN json_object('kind','conservative_estimate','currency',json_extract(record_json,'$.currency'),
            'amountMicros',json_extract(usage_json,'$.conservativeEstimateMicros')) END)`;
const validEstimate = `COALESCE(json_extract(estimate,'$.currency') = currency
    AND currency GLOB '[A-Z][A-Z][A-Z]' AND currency <> 'XXX'
    AND json_type(estimate,'$.amountMicros') = 'integer'
    AND json_extract(estimate,'$.amountMicros') BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}, 0)`;

export interface UnknownModelCharge {
    attemptId: string;
    component?: 'image_generation';
    modelId: string | null;
    baseUrl: string | null;
    protocol: string | null;
    routePolicyKind: string | null;
    recordedAt: string | null;
    usage: NormalizedUsage;
}

export interface UsageSummaryMetrics {
    input: UsageMetric;
    output: UsageMetric;
    total: UsageMetric;
    cacheRead: UsageMetric;
    cacheRate: ReturnType<typeof summarizeCacheRate>;
}

function emptyMetrics(): UsageSummaryMetrics {
    return { input: summarizeUsageField([], 'inputTokens'), output: summarizeUsageField([], 'outputTokens'),
        total: summarizeUsageField([], 'totalTokens'), cacheRead: summarizeUsageField([], 'cacheReadTokens'),
        cacheRate: summarizeCacheRate([]) };
}

function readMetrics(database: SqlDatabase, where: string, values: SqlValue[]): UsageSummaryMetrics {
    const tokenField = (field: string) => `CASE WHEN json_type(usage,'$.${field}') IN ('integer','real') THEN json_extract(usage,'$.${field}') END`;
    const statement = database.prepare(`WITH normalized AS (
        SELECT quota_scope_id,execution_key,usage_revision,
        COALESCE(json_extract(usage_json,'$.normalized'),json_extract(usage_json,'$.settlement.normalized'),usage_json,'{}') AS usage
        FROM charges WHERE ${where} AND component = 'model_usage'
    ), unique_usage AS (
        SELECT usage,ROW_NUMBER() OVER (PARTITION BY quota_scope_id,execution_key ORDER BY usage_revision DESC) AS position
        FROM normalized
    ), projected AS (
        SELECT json_object('inputTokens',${tokenField('inputTokens')},
            'outputTokens',${tokenField('outputTokens')},'totalTokens',${tokenField('totalTokens')},
            'cacheReadTokens',${tokenField('cacheReadTokens')},'cacheWriteTokens',${tokenField('cacheWriteTokens')},
            'inputIncludesCache',CASE WHEN json_extract(usage,'$.inputIncludesCache') = 1 THEN 1 ELSE 0 END,
            'issues',json((SELECT json_group_array(DISTINCT value) FROM json_each(usage,'$.issues')
                WHERE value IN ('partial_stream_usage','progrok_total_token_bucket_mismatch','cache_read_exceeds_input','input_bucket_mismatch')))) AS metric_usage
        FROM unique_usage WHERE position = 1
    ) SELECT metric_usage,COUNT(*) AS requests FROM projected GROUP BY metric_usage`);
    if (!statement.iterate) throw new AgentFault('STORAGE_UNAVAILABLE', 'SQLite未提供有界用量统计读取接口');
    const metrics = emptyMetrics();
    const overflow = new Set<string>();
    let rateComplete = true;
    const fields = { input: 'inputTokens', output: 'outputTokens', total: 'totalTokens', cacheRead: 'cacheReadTokens' } as const;
    for (const row of statement.iterate(...values)) {
        const usage = JSON.parse(String(row.metric_usage)) as NormalizedUsage;
        const requests = Number(row.requests);
        for (const key of ['input', 'output', 'total', 'cacheRead'] as const) {
            const metric = summarizeUsageField([usage], fields[key]);
            const target = metrics[key];
            const previousRequests = target.reportedRequests + target.missingRequests;
            const complete = (previousRequests === 0 || target.status === 'known') && metric.status === 'known';
            target.reportedRequests += metric.reportedRequests * requests;
            target.missingRequests += metric.missingRequests * requests;
            if (metric.value !== null) {
                const total = (target.value ?? 0) + metric.value * requests;
                if (!Number.isSafeInteger(total)) overflow.add(key);
                target.value = overflow.has(key) ? null : total;
            }
            target.status = overflow.has(key) || !target.reportedRequests ? 'unknown' : complete ? 'known' : 'partial';
        }
        const rate = summarizeCacheRate([usage]);
        metrics.cacheRate.cachedTokens += rate.cachedTokens * requests;
        metrics.cacheRate.inputTokens += rate.inputTokens * requests;
        metrics.cacheRate.reportedRequests += rate.reportedRequests * requests;
        metrics.cacheRate.missingRequests += rate.missingRequests * requests;
        if (rate.missingRequests || usage.issues.some(issue => ['partial_stream_usage','cache_read_exceeds_input','input_bucket_mismatch'].includes(issue))) rateComplete = false;
    }
    const rate = metrics.cacheRate;
    const rateKnown = Number.isSafeInteger(rate.cachedTokens) && Number.isSafeInteger(rate.inputTokens)
        && rate.reportedRequests > 0 && rate.inputTokens > 0;
    rate.value = rateKnown ? rate.cachedTokens / rate.inputTokens : null;
    rate.status = !rateKnown ? 'unknown' : rateComplete ? 'known' : 'partial';
    return metrics;
}

export interface UsageQuery {
    rootBudgetIds?: string[];
    quotaScopeId?: string;
    includeUnknownModelCharges?: boolean;
}

export interface UsageSummary {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    totalTokens: number;
    costs: { currency: string; amountMicros: number }[];
    estimatedCosts?: { currency: string; amountMicros: number }[];
    unknownModelCharges?: UnknownModelCharge[];
    amountStatus: 'known' | 'partial' | 'unknown';
    tokensStatus: 'known' | 'partial' | 'unknown';
    cacheStatus: 'known' | 'partial' | 'unknown';
    metrics: UsageSummaryMetrics;
}

export function emptyUsageSummary(): UsageSummary {
    return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
        costs: [], amountStatus: 'known', tokensStatus: 'known', cacheStatus: 'known', metrics: emptyMetrics() };
}

function nonEmptyString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function nullableSafeInt(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseNormalizedUsage(rawText: unknown, imageTool: boolean): NormalizedUsage | null {
    if (typeof rawText !== 'string' || !rawText) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(rawText); } catch { return null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const issues = Array.isArray(obj.issues) ? obj.issues.filter((item): item is string => typeof item === 'string') : [];
    const outputTokenDetails = obj.outputTokenDetails && typeof obj.outputTokenDetails === 'object' && !Array.isArray(obj.outputTokenDetails)
        ? obj.outputTokenDetails as Record<string, number>
        : null;
    const isTemporaryFeeUsage = Object.hasOwn(obj, 'priceFingerprint');
    const inputIncludesCache = obj.inputIncludesCache !== undefined
        ? (obj.inputIncludesCache === true || obj.inputIncludesCache === 1)
        : isTemporaryFeeUsage || imageTool;
    const modality = (sourceField: string, textField: string, imageField: string, totalField: string): ModalityUsage => {
        const textTokens = nullableSafeInt(obj[textField]);
        const imageTokens = nullableSafeInt(obj[imageField]);
        const totalTokens = nullableSafeInt(obj[totalField]);
        if (textTokens === null && imageTokens === null) return { tokens: null, status: 'unknown', sourceField, totalTokens, issues: [] };
        const tokens = { ...(textTokens !== null ? { text: textTokens } : {}), ...(imageTokens !== null ? { image: imageTokens } : {}) };
        const matchingTotal = textTokens !== null && imageTokens !== null && textTokens + imageTokens === totalTokens;
        return { tokens, status: matchingTotal ? 'known' : 'partial', sourceField, totalTokens,
            issues: !matchingTotal && totalTokens !== null && textTokens !== null && imageTokens !== null ? ['modality_bucket_mismatch'] : [] };
    };
    return {
        inputTokens: nullableSafeInt(obj.inputTokens),
        inputUncachedTokens: nullableSafeInt(obj.inputUncachedTokens),
        outputTokens: nullableSafeInt(obj.outputTokens),
        cacheReadTokens: nullableSafeInt(obj.cacheReadTokens),
        cacheWriteTokens: nullableSafeInt(obj.cacheWriteTokens),
        reasoningTokens: nullableSafeInt(obj.reasoningTokens),
        totalTokens: nullableSafeInt(obj.totalTokens),
        inputIncludesCache,
        outputIncludesReasoning: obj.outputIncludesReasoning !== false && obj.outputIncludesReasoning !== 0,
        providerCostMicros: nullableSafeInt(obj.providerCostMicros),
        providerCostCurrency: nonEmptyString(obj.providerCostCurrency),
        raw: (obj.raw ?? null) as NormalizedUsage['raw'],
        issues,
        outputTokenDetails,
        ...(imageTool ? { modalityUsage: {
            input: modality('tool_usage.image_gen.input_tokens_details', 'inputTextTokens', 'inputImageTokens', 'inputTokens'),
            output: modality('tool_usage.image_gen.output_tokens_details', 'outputTextTokens', 'outputImageTokens', 'outputTokens'),
            cacheRead: modality('tool_usage.image_gen.cached_tokens_details', 'cacheReadTextTokens', 'cacheReadImageTokens', 'cacheReadTokens'),
        } } : {}),
    };
}

interface SnapshotMeta {
    modelId: string | null;
    imageModelId: string | null;
    baseUrl: string | null;
    protocol: string | null;
    routePolicyKind: string | null;
    frozenAt: string | null;
}

function readUnknownModelCharges(
    database: SqlDatabase,
    where: string,
    values: SqlValue[],
    files?: ObjectFiles | null,
): UnknownModelCharge[] {
    const columns = new Set(
        database.prepare('PRAGMA table_info(charges)').all().map(row => String(row.name)),
    );
    if (!columns.has('attempt_id')) return [];
    const tables = new Set(
        database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('server_state', 'provider_attempt_journal')`)
            .all().map(row => String(row.name)),
    );
    const hasServerState = tables.has('server_state');
    const hasJournal = tables.has('provider_attempt_journal');
    const rows = database.prepare(`WITH latest AS (
        SELECT attempt_id, component, amount_micros,
            json_extract(record_json,'$.currency') AS currency,
            COALESCE(json_extract(usage_json,'$.normalized'), json_extract(usage_json,'$.settlement.normalized'), usage_json, '{}') AS normalized_json,
            json_extract(usage_json,'$.frozenAt') AS frozen_at,
            json_extract(usage_json,'$.componentModelId') AS component_model_id,
            ${conservativeEstimateJson} AS estimate,
            ROW_NUMBER() OVER (PARTITION BY quota_scope_id,execution_key,component ORDER BY usage_revision DESC) AS position
        FROM charges WHERE ${where} AND ${estimatedChargeComponents}
    ) SELECT latest.attempt_id, latest.component, latest.normalized_json, latest.frozen_at, latest.component_model_id,
        ${hasServerState
            ? `json_extract(owner.value_json,'$.modelId') AS owner_model_id,
        json_extract(owner.value_json,'$.observedAt') AS owner_observed_at,
        json_extract(owner.value_json,'$.baseUrl') AS owner_base_url,
        json_extract(owner.value_json,'$.protocol') AS owner_protocol,
        json_extract(owner.value_json,'$.routePolicyKind') AS owner_route_policy_kind`
            : `NULL AS owner_model_id, NULL AS owner_observed_at, NULL AS owner_base_url, NULL AS owner_protocol, NULL AS owner_route_policy_kind`},
        ${hasJournal ? `journal.snapshot_object_hash AS snapshot_object_hash` : `NULL AS snapshot_object_hash`}
    FROM latest
    ${hasServerState ? `LEFT JOIN server_state owner ON owner.kind = 'providerAttemptProfile' AND owner.id = latest.attempt_id` : ''}
    ${hasJournal ? `LEFT JOIN provider_attempt_journal journal ON journal.attempt_id = latest.attempt_id` : ''}
    WHERE latest.position = 1 AND latest.amount_micros IS NULL AND NOT ${validEstimate}`).all(...values);

    const snapshotCache = new Map<string, SnapshotMeta | null>();
    const results: UnknownModelCharge[] = [];
    for (const row of rows) {
        const imageTool = row.component === 'image_generation';
        const usage = parseNormalizedUsage(row.normalized_json, imageTool);
        if (!usage) continue;
        let modelId = nonEmptyString(imageTool ? row.component_model_id : row.owner_model_id);
        let baseUrl = nonEmptyString(row.owner_base_url);
        let protocol = nonEmptyString(row.owner_protocol);
        let routePolicyKind = nonEmptyString(row.owner_route_policy_kind);
        let recordedAt = nonEmptyString(row.frozen_at) ?? nonEmptyString(row.owner_observed_at);
        const snapshotHash = nonEmptyString(row.snapshot_object_hash);
        if ((!modelId || !baseUrl || !protocol || !routePolicyKind) && files && snapshotHash) {
            let meta = snapshotCache.get(snapshotHash);
            if (meta === undefined && snapshotCache.size < MAX_UNKNOWN_CHARGE_SNAPSHOT_READS) {
                try {
                    const snapshot = files.read(database, snapshotHash) as {
                        modelId?: unknown;
                        frozenAt?: unknown;
                        effectiveParameters?: { imageGeneration?: { model?: unknown } };
                        profile?: { baseUrl?: unknown; protocol?: unknown; routePolicy?: { kind?: unknown } };
                    } | null;
                    meta = snapshot && typeof snapshot === 'object' ? {
                        modelId: nonEmptyString(snapshot.modelId),
                        imageModelId: nonEmptyString(snapshot.effectiveParameters?.imageGeneration?.model),
                        baseUrl: nonEmptyString(snapshot.profile?.baseUrl),
                        protocol: nonEmptyString(snapshot.profile?.protocol),
                        routePolicyKind: nonEmptyString(snapshot.profile?.routePolicy?.kind),
                        frozenAt: nonEmptyString(snapshot.frozenAt),
                    } : null;
                } catch {
                    meta = null;
                }
                snapshotCache.set(snapshotHash, meta);
            }
            if (meta) {
                modelId ??= imageTool ? meta.imageModelId : meta.modelId;
                baseUrl ??= meta.baseUrl;
                protocol ??= meta.protocol;
                routePolicyKind ??= meta.routePolicyKind;
                recordedAt ??= meta.frozenAt;
            }
        }
        results.push({
            attemptId: String(row.attempt_id),
            ...(imageTool ? { component: 'image_generation' as const } : {}),
            modelId,
            baseUrl,
            protocol,
            routePolicyKind,
            recordedAt,
            usage,
        });
    }
    return results;
}

export function readUsageSummary(database: SqlDatabase, query: UsageQuery, files?: ObjectFiles | null): UsageSummary {
    if (query.rootBudgetIds?.length === 0) return emptyUsageSummary();
    const clauses: string[] = [];
    const values: SqlValue[] = [];
    if (query.rootBudgetIds) {
        clauses.push('root_budget_id IN (SELECT value FROM json_each(?))');
        values.push(JSON.stringify([...new Set(query.rootBudgetIds)]));
    }
    if (query.quotaScopeId) {
        clauses.push('quota_scope_id = ?');
        values.push(query.quotaScopeId);
    }
    const where = clauses.length ? clauses.join(' AND ') : '1 = 1';
    const amounts = database.prepare(`SELECT json_extract(record_json,'$.currency') AS currency,
        SUM(amount_micros) AS amount FROM charges WHERE ${where} AND amount_micros IS NOT NULL
        GROUP BY json_extract(record_json,'$.currency')`).all(...values);
    const unknownCharges = database.prepare(`SELECT COUNT(*) AS count FROM charges
        WHERE ${where} AND amount_micros IS NULL`).get(...values);
    const estimatedCosts = Number(unknownCharges?.count) ? database.prepare(`WITH latest AS (
        SELECT amount_micros, json_extract(record_json,'$.currency') AS currency,
            ${conservativeEstimateJson} AS estimate,
            ROW_NUMBER() OVER (PARTITION BY quota_scope_id,execution_key,component ORDER BY usage_revision DESC) AS position
        FROM charges WHERE ${where} AND ${estimatedChargeComponents}
    ) SELECT currency, TOTAL(json_extract(estimate,'$.amountMicros')) AS amount FROM latest
        WHERE position = 1 AND amount_micros IS NULL AND ${validEstimate}
        GROUP BY currency`).all(...values).map(row => ({ currency: String(row.currency), amountMicros: Number(row.amount) }))
        .filter(item => Number.isSafeInteger(item.amountMicros)) : [];
    const unknownModelCharges = query.includeUnknownModelCharges === true && Number(unknownCharges?.count) > 0
        ? readUnknownModelCharges(database, where, values, files)
        : undefined;
    const pending = database.prepare(`SELECT COUNT(*) AS count FROM reservations
        WHERE ${where} AND state IN ('reserved','dispatched','unknown','unsettled')`).get(...values);
    const tokens = database.prepare(`WITH normalized AS (
        SELECT quota_scope_id,execution_key,usage_revision,
        COALESCE(json_extract(usage_json,'$.normalized'),json_extract(usage_json,'$.settlement.normalized'),usage_json,'{}') AS usage
        FROM charges WHERE ${where} AND component = 'model_usage'
    ), unique_usage AS (
        SELECT usage,ROW_NUMBER() OVER (PARTITION BY quota_scope_id,execution_key ORDER BY usage_revision DESC) AS position
        FROM normalized
    ) SELECT COUNT(*) AS count,
        SUM(COALESCE(json_extract(usage,'$.inputTokens'),0)
            + CASE WHEN json_extract(usage,'$.inputIncludesCache') = 0
                THEN COALESCE(json_extract(usage,'$.cacheReadTokens'),0) + COALESCE(json_extract(usage,'$.cacheWriteTokens'),0) ELSE 0 END) AS input_tokens,
        SUM(COALESCE(json_extract(usage,'$.outputTokens'),0)) AS output_tokens,
        SUM(CASE WHEN json_extract(usage,'$.outputIncludesReasoning') = 0
            THEN COALESCE(json_extract(usage,'$.reasoningTokens'),0) ELSE 0 END) AS additional_reasoning_tokens,
        SUM(COALESCE(json_extract(usage,'$.cacheReadTokens'),0)) AS cached_tokens,
        SUM(CASE WHEN json_extract(usage,'$.cacheReadTokens') IS NULL THEN 1 ELSE 0 END) AS unknown_cache_tokens,
        SUM(CASE WHEN json_extract(usage,'$.inputTokens') IS NULL OR json_extract(usage,'$.outputTokens') IS NULL THEN 1 ELSE 0 END) AS unknown_tokens
        FROM unique_usage WHERE position = 1`).get(...values);
    const costs = amounts.map(row => ({ currency: String(row.currency ?? 'XXX'), amountMicros: Number(row.amount ?? 0) }));
    const inputTokens = Number(tokens?.input_tokens ?? 0);
    const outputTokens = Number(tokens?.output_tokens ?? 0);
    const unknown = Number(unknownCharges?.count ?? 0) + Number(pending?.count ?? 0) > 0;
    const metrics = readMetrics(database, where, values);
    const tokenStatuses = [metrics.input.status, metrics.output.status, metrics.total.status];
    return { inputTokens, outputTokens, cachedInputTokens: Number(tokens?.cached_tokens ?? 0), totalTokens: inputTokens + outputTokens + Number(tokens?.additional_reasoning_tokens ?? 0),
        costs, ...(estimatedCosts.length ? { estimatedCosts } : {}),
        ...(unknownModelCharges?.length ? { unknownModelCharges } : {}),
        amountStatus: unknown ? costs.length ? 'partial' : 'unknown' : 'known',
        tokensStatus: tokenStatuses.every(status => status === 'known') ? 'known' : tokenStatuses.every(status => status === 'unknown') ? 'unknown' : 'partial',
        cacheStatus: metrics.cacheRead.status, metrics };
}
