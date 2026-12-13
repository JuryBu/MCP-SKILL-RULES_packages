import { localTime, modelToolSupport } from './ui-workflow.js';

export interface ModelPickerEntry {
    modelId: string;
    routeId: string | null;
    alternateRoutes: string[];
    hasDistinctRoutes: boolean;
    displayName: string;
    label: string;
    detail: string;
    toolSupported: boolean;
    toolLabel: string;
    raw: Record<string, unknown>;
}

export interface ModelPickerCatalogSummary {
    total: number;
    freshness: string;
    observedAtText: string;
    headerLine: string;
    items: ModelPickerEntry[];
}

function extractFamilyVersionScore(text: string): number {
    // Parse family + major.minor generically so newer generations (e.g. gemini-3.9, deepseek-v4.2, gpt-6.3, claude-5.5) always sort above older ones
    const families: Array<{ pattern: RegExp; base: number; majorStep: number; minorStep: number }> = [
        { pattern: /gemini[- ](\d+)(?:\.(\d+))?/i, base: 180, majorStep: 200, minorStep: 22 },
        { pattern: /deepseek[- ]v(\d+)(?:\.(\d+))?/i, base: 180, majorStep: 200, minorStep: 22 },
        { pattern: /\bgpt[- ](\d+)(?:\.(\d+))?/i, base: 120, majorStep: 140, minorStep: 18 },
        { pattern: /\bclaude[- ](?:opus|sonnet|haiku)[- ](\d+)(?:\.(\d+))?/i, base: 160, majorStep: 145, minorStep: 18 },
        { pattern: /\bglm[- ](\d+)(?:\.(\d+))?/i, base: 160, majorStep: 145, minorStep: 18 },
        { pattern: /\bkimi[- ]k(\d+)(?:\.(\d+))?/i, base: 280, majorStep: 190, minorStep: 22 },
        { pattern: /\bqwen(\d+)(?:\.(\d+))?/i, base: 180, majorStep: 180, minorStep: 20 },
        { pattern: /\bminimax[- ]m(\d+)(?:\.(\d+))?/i, base: 180, majorStep: 180, minorStep: 20 },
        { pattern: /\bgrok[- ](\d+)(?:\.(\d+))?/i, base: 180, majorStep: 170, minorStep: 20 },
        { pattern: /\bstep[- ](\d+)(?:\.(\d+))?/i, base: 140, majorStep: 145, minorStep: 18 },
        { pattern: /\bmimo[- ]v(\d+)(?:\.(\d+))?/i, base: 200, majorStep: 240, minorStep: 25 },
        { pattern: /\bo(\d+)(?:\.(\d+))?\b/i, base: 260, majorStep: 120, minorStep: 15 },
    ];
    let best = 0;
    for (const family of families) {
        const match = family.pattern.exec(text);
        if (!match) continue;
        const major = Math.min(20, Number.parseInt(match[1] ?? '0', 10) || 0);
        const minor = Math.min(20, Number.parseInt(match[2] ?? '0', 10) || 0);
        best = Math.max(best, family.base + major * family.majorStep + minor * family.minorStep);
    }
    if (best === 0 && /\bdeepseek-(?:flash|chat|reasoner|r1)\b/i.test(text)) best = 860;
    return best;
}

function modelPriorityScore(entry: Record<string, unknown>, currentModelId?: string, defaultModelId?: string): number {
    const id = String(entry.modelId ?? '').toLowerCase();
    const display = String(entry.displayName ?? id).toLowerCase();
    const text = `${id} ${display}`;
    let score = 0;

    // Currently active or profile default model always stays on top
    if (currentModelId && String(entry.modelId) === currentModelId) score += 10_000;
    if (defaultModelId && String(entry.modelId) === defaultModelId) score += 5_000;

    // Models with confirmed tool support are preferred for agent tasks
    const tools = modelToolSupport(entry);
    if (tools.supported) score += 1_500;

    // Strictly demote non-chat / specialized media models below general text/agent chat models
    const isNonChatUtility = /\b(embedding|tts|transcribe|aqa|robotics|lyria|genie|live-translate|native-audio|computer-use|decision|veo|imagen)\b/.test(text);
    const isImageModel = /(?:^|[-_\s])(nano-banana|image)(?:$|[-_\s])/.test(text);
    if (isNonChatUtility) return score - 2_000;
    if (isImageModel) {
        const imgVer = /(?:nano[- ]banana|gemini)[-_ ](\d+)(?:\.(\d+))?/.exec(text);
        const imgBoost = imgVer ? (Number.parseInt(imgVer[1] ?? '0', 10) * 30 + Number.parseInt(imgVer[2] ?? '0', 10) * 5) : 0;
        return score - 1_000 + imgBoost;
    }

    score += extractFamilyVersionScore(text);

    // Slight tiebreaker: non-preview stable slightly ahead of preview
    if (!/\bpreview\b/.test(text)) score += 15;
    return score;
}

export function extractImageGenerationSpec(entry: Record<string, unknown>): Record<string, unknown> | null {
    const raw = entry.imageGeneration;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (obj.status === 'supported' && obj.value && typeof obj.value === 'object' && !Array.isArray(obj.value)) {
        return { ...(obj.value as Record<string, unknown>), sourceRef: (obj.value as Record<string, unknown>).sourceRef ?? obj.sourceRef, observedAt: (obj.value as Record<string, unknown>).observedAt ?? obj.observedAt };
    }
    if (obj.status === 'unsupported' || obj.status === 'unknown') return null;
    return obj;
}

export function formatImageGenerationSummary(entry: Record<string, unknown>): string {
    const spec = extractImageGenerationSpec(entry);
    if (!spec) return '';
    const parts: string[] = [];
    const maxRefs = typeof spec.maxReferenceImages === 'number' ? spec.maxReferenceImages : null;
    const recRefs = typeof spec.recommendedReferenceImages === 'number' ? spec.recommendedReferenceImages : null;
    if (maxRefs !== null) parts.push(`最多${maxRefs}参考图`);
    else if (recRefs !== null) parts.push(`建议${recRefs}参考图`);
    const sizes = Array.isArray(spec.imageSizes) ? spec.imageSizes.filter(s => typeof s === 'string') : [];
    if (sizes.length) parts.push(sizes.join('/'));
    return parts.length ? ` · 生图(${parts.join('·')})` : ' · 支持生图';
}

export function formatImageGenerationLines(entry: Record<string, unknown>): string[] {
    const spec = extractImageGenerationSpec(entry);
    if (!spec) return [];
    const lines: string[] = [];
    const limits = spec.referenceLimits && typeof spec.referenceLimits === 'object' && !Array.isArray(spec.referenceLimits)
        ? spec.referenceLimits as Record<string, unknown> : undefined;
    const subParts: string[] = [];
    if (limits) {
        if (typeof limits.characters === 'number') subParts.push(`角色最多 ${limits.characters} 张`);
        if (typeof limits.objects === 'number') subParts.push(`物品最多 ${limits.objects} 张`);
        if (typeof limits.style === 'number') subParts.push(`风格最多 ${limits.style} 张`);
    }
    const refParts: string[] = [];
    if (typeof spec.maxReferenceImages === 'number') {
        refParts.push(`最多 ${spec.maxReferenceImages} 张${subParts.length ? `（其中${subParts.join('、')}）` : ''}`);
    } else if (subParts.length) {
        refParts.push(subParts.join('、'));
    }
    if (typeof spec.recommendedReferenceImages === 'number' && spec.recommendedReferenceImages !== spec.maxReferenceImages) {
        refParts.push(`建议不超过 ${spec.recommendedReferenceImages} 张`);
    }
    if (refParts.length) lines.push(`参考图：${refParts.join(' · ')}`);
    const sizes = Array.isArray(spec.imageSizes) ? spec.imageSizes.filter(s => typeof s === 'string') : [];
    const ratios = Array.isArray(spec.aspectRatios) ? spec.aspectRatios.filter(s => typeof s === 'string') : [];
    if (sizes.length) lines.push(`支持分辨率：${sizes.join(' / ')}`);
    if (ratios.length) lines.push(`支持宽高比（${ratios.length} 种${spec.aspectRatiosPartial === true ? '，官方仅列出部分比例' : ''}）：${ratios.join(', ')}`);
    if (typeof spec.defaultAttachmentBytes === 'number' && Number.isFinite(spec.defaultAttachmentBytes)) {
        lines.push(`本次材料合计默认上限 ${(spec.defaultAttachmentBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MiB（含编码和文字）`);
    }
    if (spec.refreshRequired === true) {
        lines.push('当前目录缺少部分参数，请先刷新模型列表');
    }
    const src = [
        typeof spec.sourceRef === 'string' && spec.sourceRef ? `来源 ${spec.sourceRef}` : '',
        typeof spec.observedAt === 'string' && spec.observedAt ? `核验 ${localTime(spec.observedAt)}` : '',
        typeof spec.expiresAt === 'string' && spec.expiresAt ? `有效至 ${localTime(spec.expiresAt)}` : '',
    ].filter(Boolean);
    if (src.length) lines.push(`规格依据：${src.join(' · ')}`);
    return lines;
}

export function buildModelPickerCatalog(
    rawEntries: Record<string, unknown>[],
    options: {
        freshness: string;
        observedAt?: unknown;
        currentModelId?: string;
        defaultModelId?: string;
        preserveOrderWhenSmall?: boolean;
    },
): ModelPickerCatalogSummary {
    const active = rawEntries.filter(entry => entry.retired !== true);

    // Collapse multiple route entries for the same modelId into a single selectable default entry
    // because interactive chat routes by profileId + modelId only; surface alternate routeIds in detail.
    const groupedByModelId = new Map<string, { primary: Record<string, unknown>; firstIndex: number; alternateRoutes: string[] }>();
    active.forEach((entry, index) => {
        const modelId = String(entry.modelId ?? '');
        const route = typeof entry.routeId === 'string' && entry.routeId.trim() ? entry.routeId.trim() : null;
        const existing = groupedByModelId.get(modelId);
        if (!existing) {
            groupedByModelId.set(modelId, { primary: entry, firstIndex: index, alternateRoutes: [] });
            return;
        }
        const existingRoute = typeof existing.primary.routeId === 'string' && existing.primary.routeId.trim() ? existing.primary.routeId.trim() : null;
        if (existingRoute !== null && route === null) {
            // Prefer explicit default (no routeId) entry as primary; demote previous primary route to alternateRoutes
            if (!existing.alternateRoutes.includes(existingRoute)) existing.alternateRoutes.push(existingRoute);
            existing.primary = entry;
        } else if (route !== null && route !== existingRoute && !existing.alternateRoutes.includes(route)) {
            existing.alternateRoutes.push(route);
        }
    });

    const deduplicated = Array.from(groupedByModelId.values());

    // Count displayName collisions across distinct selectable models only
    const displayCounts = new Map<string, number>();
    for (const { primary } of deduplicated) {
        const name = String(primary.displayName ?? primary.modelId ?? '');
        displayCounts.set(name, (displayCounts.get(name) ?? 0) + 1);
    }

    // Preserve original index as stable tiebreaker; keep fixture order when catalog is tiny and unscored
    const indexed = deduplicated.map(({ primary, firstIndex, alternateRoutes }) => ({
        entry: primary,
        index: firstIndex,
        alternateRoutes,
        score: modelPriorityScore(primary, options.currentModelId, options.defaultModelId),
    }));

    const hasDifferentiatingScore = indexed.some(item => item.score !== indexed[0]?.score);
    if (hasDifferentiatingScore) {
        indexed.sort((left, right) => right.score - left.score || left.index - right.index);
    }

    const items: ModelPickerEntry[] = indexed.map(({ entry, alternateRoutes }) => {
        const modelId = String(entry.modelId ?? '');
        const routeId = typeof entry.routeId === 'string' && entry.routeId.trim() ? entry.routeId.trim() : null;
        const hasDistinctRoutes = alternateRoutes.length > 0;
        const displayName = String(entry.displayName ?? modelId);
        const duplicate = (displayCounts.get(displayName) ?? 0) > 1;
        const tools = modelToolSupport(entry);
        let label = displayName;
        if (duplicate && displayName !== modelId) {
            label = `${displayName} [${modelId}]`;
        } else if (!hasDistinctRoutes && routeId) {
            label = `${displayName} [路由:${routeId}]`;
        }
        const currentTag = options.currentModelId === modelId ? '当前 · ' : options.defaultModelId === modelId ? '默认 · ' : '';
        const routeHint = hasDistinctRoutes
            ? (routeId
                ? ` · 按模型ID默认路由（可见路由：${[routeId, ...alternateRoutes].join('/')}）`
                : ` · 仅用默认路由（另见备用：${alternateRoutes.join('/')}）`)
            : routeId ? ` · 路由 ${routeId}` : '';
        const imageHint = formatImageGenerationSummary(entry);
        return {
            modelId,
            routeId,
            alternateRoutes,
            hasDistinctRoutes,
            displayName,
            label,
            detail: `${currentTag}${modelId} · ${tools.label}${imageHint}${routeHint}`,
            toolSupported: tools.supported,
            toolLabel: tools.label,
            raw: entry,
        };
    });

    const freshnessLabel = ({
        current: '目录当前有效',
        expired: '目录已过期，可刷新后继续',
        future: '目录时间超前，请核对',
        missing: '尚无目录',
        unknown: '目录时间可在详情查看',
    } as Record<string, string>)[options.freshness] ?? options.freshness;

    const observedAtText = typeof options.observedAt === 'string' ? localTime(options.observedAt) : '';
    const headerLine = [
        `共 ${items.length} 个可用模型`,
        freshnessLabel,
        observedAtText ? `拉取：${observedAtText}` : '',
        '直接打字筛选',
    ].filter(Boolean).join(' · ');

    return { total: items.length, freshness: options.freshness, observedAtText, headerLine, items };
}
