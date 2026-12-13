import { AgentFault } from '../protocol.js';
import type { ProviderProfile, NativeSendView } from '../providers/types.js';
import type { ModelEntry, ParameterSpec } from './catalog.js';
import { evidenceFreshness } from './catalog-state.js';
import { standardImageRates } from './google-image-rate.js';
import type { Evidence } from './evidence.js';
import { DEFAULT_INPUT_ATTACHMENT_LIMITS } from '../media/input-types.js';
import { objectValue } from '../providers/assemble.js';

const sourceRef = 'https://aistudio.google.com/docs/image-generation';
const observedAt = '2026-12-13T07:48:00.000Z';
const common = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const wide = [...common, '1:4', '4:1', '1:8', '8:1'];
const fusion = { maxReferenceImages: 14, referenceLimits: { objects: 10, characters: 4 }, aspectRatios: wide };

interface ImageSpec {
    sourceRef?: string;
    aspectRatiosPartial?: boolean;
    maxReferenceImages?: number;
    recommendedReferenceImages?: number;
    referenceLimits?: { objects: number; characters: number; style?: number };
    imageSizes: string[];
    aspectRatios: string[];
    inputModalities: string[];
}

const specifications = new Map<string, ImageSpec>([
    ['gemini-nano-banana-3', { ...fusion, imageSizes: ['1K', '2K', '4K', '8K'], inputModalities: ['text', 'image', 'video'] }],
    ['gemini-nano-banana-2.1', { ...fusion, imageSizes: ['1K', '2K', '4K'], inputModalities: ['text', 'image', 'video', 'pdf'] }],
    ['gemini-3.1-flash-image', { ...fusion, imageSizes: ['512', '1K', '2K', '4K'], inputModalities: ['text', 'image', 'video', 'pdf'] }],
    ['gemini-3.1-flash-lite-image', { imageSizes: ['1K'], aspectRatios: common, aspectRatiosPartial: true,
        inputModalities: ['text', 'image', 'video', 'pdf'], sourceRef: 'https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image' }],
    ['gemini-3-pro-image', { maxReferenceImages: 14, referenceLimits: { objects: 6, characters: 5, style: 3 },
        imageSizes: ['1K', '2K', '4K'], aspectRatios: common, inputModalities: ['text', 'image'] }],
    ['gemini-2.5-flash-image', { recommendedReferenceImages: 3, imageSizes: ['1K'], aspectRatios: common, inputModalities: ['text', 'image'] }],
]);

export function directGoogle(profile: ProviderProfile): boolean {
    return profile.protocol === 'gemini' && profile.routePolicy.kind === 'direct'
        && /^https:\/\/generativelanguage\.googleapis\.com(?::443)?\/v1(?:beta)?\/?$/.test(profile.baseUrl);
}

function imageSpec(profile: ProviderProfile, entry: ModelEntry, now: number): ImageSpec | undefined {
    if (!directGoogle(profile) || entry.protocol !== 'gemini' || entry.retired || entry.routeId !== null
        || entry.rawMetadata.name !== 'models/' + entry.modelId || now < Date.parse(observedAt)
        || !Array.isArray(entry.rawMetadata.supportedGenerationMethods)
        || !entry.rawMetadata.supportedGenerationMethods.includes('generateContent')) return;
    for (const evidence of [entry.contextWindow, entry.maxOutputTokens]) {
        if (evidence.status !== 'supported' || evidenceFreshness(evidence, now) !== 'current'
            || evidence.scope.endpoint !== profile.baseUrl.replace(/\/+$/, '') || evidence.scope.modelId !== entry.modelId
            || evidence.scope.routeId !== null) return;
    }
    return specifications.get(entry.modelId);
}

export function imageGeneration(profile: ProviderProfile, entry: ModelEntry, now: number) {
    const spec = imageSpec(profile, entry, now);
    if (!spec) return;
    const required = ['aspectRatio', 'responseModalities', ...(spec.imageSizes.length > 1 ? ['imageSize'] : [])];
    const refreshRequired = required.some(name => entry.parameters[name]?.status !== 'supported'
        || evidenceFreshness(entry.parameters[name], now) !== 'current')
        || [entry.inputModalities, entry.outputModalities].some(item => item.status !== 'supported'
            || !item.value?.includes('image') || evidenceFreshness(item, now) !== 'current');
    const standardRates = standardImageRates(entry.modelId, now);
    return { ...structuredClone(spec), outputModalities: ['text', 'image'], sourceRef: spec.sourceRef ?? sourceRef, observedAt, refreshRequired,
        ...(standardRates ? { standardRates } : {}),
        expiresAt: new Date(Math.min(Date.parse(entry.contextWindow.expiresAt), Date.parse(entry.maxOutputTokens.expiresAt))).toISOString(),
        defaultAttachmentBytes: DEFAULT_INPUT_ATTACHMENT_LIMITS.maxViewBytes };
}

export function enrichGoogleImage(profile: ProviderProfile, entry: ModelEntry, now: number): ModelEntry | undefined {
    const spec = imageSpec(profile, entry, now);
    if (!spec || entry.contextWindow.source !== 'api' || entry.maxOutputTokens.source !== 'api'
        || entry.contextWindow.value !== entry.rawMetadata.inputTokenLimit || entry.maxOutputTokens.value !== entry.rawMetadata.outputTokenLimit) return;
    const expiresAt = new Date(Math.min(Date.parse(entry.contextWindow.expiresAt), Date.parse(entry.maxOutputTokens.expiresAt))).toISOString();
    const document = <Value>(value: Value | null): Evidence<Value> => ({ value, source: 'official_doc', sourceRef: spec.sourceRef ?? sourceRef, observedAt,
        expiresAt, scope: entry.contextWindow.scope, status: 'supported', version: 'google-image-2026-12-13', confidence: 'declared' });
    const parameters = { ...entry.parameters };
    const assign = (name: string, spec: ParameterSpec) => {
        if (!parameters[name] || parameters[name].status === 'unknown') parameters[name] = document(spec);
    };
    assign('aspectRatio', { type: 'string', enum: [...spec.aspectRatios], wirePath: 'generationConfig.imageConfig.aspectRatio' });
    if (spec.imageSizes.length > 1) assign('imageSize', { type: 'string', enum: [...spec.imageSizes], default: '1K',
        wirePath: 'generationConfig.imageConfig.imageSize' });
    assign('responseModalities', { type: 'array', default: ['TEXT', 'IMAGE'], wirePath: 'generationConfig.responseModalities',
        schema: { type: 'array', enum: [['IMAGE'], ['TEXT', 'IMAGE']], minItems: 1, maxItems: 2,
            items: { type: 'string', enum: ['TEXT', 'IMAGE'] } } });
    if (entry.modelId === 'gemini-nano-banana-3' || entry.modelId === 'gemini-nano-banana-2.1') {
        if (entry.rawMetadata.thinking === true) assign('thinkingLevel', { type: 'string', enum: ['MINIMAL', 'MEDIUM', 'HIGH'],
            ...(entry.modelId === 'gemini-nano-banana-2.1' ? { default: 'MEDIUM' } : {}), wirePath: 'generationConfig.thinkingConfig.thinkingLevel' });
    }
    if (entry.modelId === 'gemini-nano-banana-3' && parameters.maxOutputTokens?.source === 'api') {
        parameters.maxOutputTokens = { ...document<ParameterSpec>(null), status: 'unsupported', confidence: 'contract_checked' };
    }
    return { ...entry, parameters,
        inputModalities: entry.inputModalities.status === 'unknown' ? document([...spec.inputModalities]) : entry.inputModalities,
        outputModalities: entry.outputModalities.status === 'unknown' ? document(['text', 'image']) : entry.outputModalities,
        tools: entry.tools.status === 'unknown' ? document(false) : entry.tools,
        streaming: entry.streaming.status === 'unknown' ? document(true) : entry.streaming };
}

export function checkImageCount(profile: ProviderProfile, entry: ModelEntry, view: NativeSendView, now: number): void {
    const maximum = imageSpec(profile, entry, now)?.maxReferenceImages;
    if (!maximum || view.protocol !== 'gemini') return;
    let count = 0;
    for (const content of view.contents ?? []) {
        if (!Array.isArray(content.parts)) continue;
        for (const value of content.parts) {
            const part = objectValue(value);
            const data = objectValue(part?.inlineData ?? part?.inline_data ?? part?.fileData ?? part?.file_data);
            const mime = data?.mimeType ?? data?.mime_type;
            if (typeof mime === 'string' && /^image\//i.test(mime)) count++;
        }
    }
    if (count > maximum) throw new AgentFault('E_IMAGE_REFERENCE_LIMIT',
        `随这次对话发送的图片共${count}张，${entry.modelId}最多接收${maximum}张。请减少参考图或另开对话，原图都保留着。`,
        { modelId: entry.modelId, count, maximum, acceptance: 'not_sent' });
}
