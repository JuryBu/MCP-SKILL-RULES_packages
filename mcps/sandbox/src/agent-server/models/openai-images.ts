import { AgentFault } from '../protocol.js';
import type { JsonObject } from '../protocol.js';
import type { ProviderProfile } from '../providers/types.js';
import { SERVER_INPUT_VIEW_BYTES } from '../media/input-types.js';
import type { ModelEntry, ParameterSpec } from './catalog.js';
import { evidenceFreshness } from './catalog-state.js';
import type { Evidence } from './evidence.js';
import type { PriceEntry } from '../accounting/usage.js';

const observedAt = '2027-01-01T19:13:00.000Z';
const sourceRef = 'https://developers.openai.com/api/docs/guides/image-generation';
export const openAIImageModels: readonly string[] = Object.freeze(['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare']);
export const maxReferenceCharacters = 20_971_520;
export const maxReferenceImages = 16;
export const maxImagePromptLength = 32_000;
const formats = ['png', 'jpeg', 'webp', 'gif'];
const imageFormats = new Map([
    ['png', 'image/png'], ['image/png', 'image/png'],
    ['jpeg', 'image/jpeg'], ['jpg', 'image/jpeg'], ['image/jpeg', 'image/jpeg'], ['image/jpg', 'image/jpeg'],
    ['webp', 'image/webp'], ['image/webp', 'image/webp'],
    ['gif', 'image/gif'], ['image/gif', 'image/gif'],
]);

export function openAIImageMime(format: unknown): string | undefined {
    return typeof format === 'string' && format.length <= 32 ? imageFormats.get(format.toLowerCase()) : undefined;
}

const choices = (wirePath: string, values: string[]): ParameterSpec => ({ type: 'string', enum: values, wirePath });
const integer = (wirePath: string, min: number, max: number): ParameterSpec => ({ type: 'integer', min, max, wirePath });
const options: Record<string, ParameterSpec> = {
    background: choices('background', ['transparent', 'opaque', 'auto']),
    quality: choices('quality', ['auto', 'low', 'medium', 'high', 'xhigh', 'max']),
    complexity: choices('complexity', ['low', 'medium', 'high']),
    size: { type: 'string', wirePath: 'size' },
    output_format: choices('output_format', formats),
    output_compression: integer('output_compression', 0, 100),
    moderation: choices('moderation', ['auto', 'low']),
    n: integer('n', 1, 10),
    frame_count: integer('frame_count', 2, 16),
    frame_duration_ms: integer('frame_duration_ms', 1, 655350),
};

export function imageDefaults(defaults: JsonObject): JsonObject {
    if (['tools', 'tool_choice', 'imageGeneration'].some(name => Object.hasOwn(defaults, name))) {
        throw new AgentFault('E_PARAMETER_CONFLICT', '生图的配置默认值不允许设置工具');
    }
    return Object.fromEntries(Object.entries(defaults).filter(([name]) => Object.hasOwn(options, name)));
}

export function officialResponses(profile: ProviderProfile): boolean {
    return profile.protocol === 'openai_responses' && profile.routePolicy.kind === 'direct'
        && /^https:\/\/api\.openai\.com\/v1(?:\/responses)?\/?$/.test(profile.baseUrl);
}

export function isOpenAIImageModel(profile: ProviderProfile, modelId: string): boolean {
    return officialResponses(profile) && openAIImageModels.includes(modelId);
}

export function openAIImageEntry(profile: ProviderProfile, entry: ModelEntry, now: number): ModelEntry | undefined {
    if (!isOpenAIImageModel(profile, entry.modelId) || entry.protocol !== profile.protocol || entry.routeId !== null
        || entry.retired || entry.rawMetadata.id !== entry.modelId || now < Date.parse(observedAt)
        || !profile.routePolicy.allowedModels.includes(entry.modelId)) return;
    const { scope, expiresAt } = entry.contextWindow;
    if (scope.endpoint !== profile.baseUrl.replace(/\/+$/, '') || scope.modelId !== entry.modelId || scope.routeId !== null
        || evidenceFreshness(entry.contextWindow, now) !== 'current') return;
    const document = <Value>(value: Value, reference = sourceRef): Evidence<Value> => ({ value, status: 'supported', scope, source: 'official_doc',
        sourceRef: reference, observedAt, expiresAt, version: 'openai-images-2027-01-02', confidence: 'declared' });
    const fill = <Value>(field: Evidence<Value>, value: Value, reference = sourceRef): Evidence<Value> =>
        field.status === 'unknown' && field.source === 'api' && !field.conflicts?.length ? document(value, reference) : field;
    const parameters = { ...entry.parameters };
    for (const [name, spec] of Object.entries(options)) {
        const reference = name === 'quality' ? 'https://developers.openai.com/api/docs/guides/image-prompting' : sourceRef;
        parameters[name] = parameters[name] ? fill(parameters[name], spec, reference) : document(spec, reference);
    }
    return { ...entry, parameters, inputModalities: fill(entry.inputModalities, ['text', 'image']),
        outputModalities: fill(entry.outputModalities, ['image']), streaming: fill(entry.streaming, false), tools: fill(entry.tools, false) };
}

export function describeOpenAIImages(entry: ModelEntry, now: number, standardRates?: PriceEntry) {
    const refreshRequired = [entry.inputModalities, entry.outputModalities].some(field => field.status !== 'supported'
        || !field.value?.includes('image') || evidenceFreshness(field, now) !== 'current');
    return { api: 'images', sourceRef, observedAt, expiresAt: entry.contextWindow.expiresAt, refreshRequired,
        inputModalities: ['text', 'image'], outputModalities: ['image'], outputFormats: [...formats],
        maxReferenceImages, maxPromptCharacters: maxImagePromptLength, maxImages: 10, costMode: 'metered',
        defaultAttachmentBytes: SERVER_INPUT_VIEW_BYTES, maxReferenceCharacters, ...(standardRates ? { standardRates } : {}),
        guidance: '只发送本轮提示和明确附带的参考图；无图生成，有图编辑。要改上一张，请把原图作为附件传回。透明底用 background=transparent 和 PNG 或 WebP。GIF 需要预览权限。' };
}

export function checkImageParameters(parameters: JsonObject): void {
    for (const [name, value] of Object.entries(parameters)) {
        if (!Object.hasOwn(options, name)) throw new AgentFault('E_PARAMETER_UNSUPPORTED', 'Images 不接受参数 ' + name);
        const spec = options[name];
        const valid = spec.type === 'integer' ? typeof value === 'number' && Number.isSafeInteger(value) && value >= spec.min! && value <= spec.max!
            : typeof value === 'string' && (!spec.enum || spec.enum.includes(value));
        if (!valid) throw new AgentFault('E_PARAMETER_INVALID', 'Images 参数不符合范围：' + name);
    }
    const { output_format: format = 'png', background, size } = parameters;
    if (background === 'transparent' && format !== 'png' && format !== 'webp') {
        throw new AgentFault('E_PARAMETER_INVALID', '透明背景请选择 PNG 或 WebP');
    }
    if (parameters.output_compression !== undefined && format !== 'jpeg' && format !== 'webp') {
        throw new AgentFault('E_PARAMETER_INVALID', '只有 JPEG 和 WebP 可设置压缩率');
    }
    if (format !== 'gif' && (parameters.frame_count !== undefined || parameters.frame_duration_ms !== undefined)) {
        throw new AgentFault('E_PARAMETER_INVALID', '帧数和帧间隔只适用于 GIF');
    }
    if (size !== undefined && size !== 'auto') {
        const match = /^([1-9]\d{1,3})x([1-9]\d{1,3})$/.exec(String(size));
        const width = Number(match?.[1]);
        const height = Number(match?.[2]);
        if (!match || width % 16 || height % 16 || Math.max(width, height) > 3840 || width * height > 3840 * 2160
            || Math.max(width, height) > 3 * Math.min(width, height)) {
            throw new AgentFault('E_PARAMETER_INVALID', '图片尺寸用 auto 或宽x高（如 1024x1536），两边须为 16 的倍数，比例在 1:3 至 3:1 之间，最长边 3840，总像素不超过 3840×2160');
        }
    }
}

export function hostedImageTool(profile: ProviderProfile, modelId: string, requested: unknown): JsonObject {
    if (!officialResponses(profile) || isOpenAIImageModel(profile, modelId)
        || !requested || typeof requested !== 'object' || Array.isArray(requested)) {
        throw new AgentFault('E_PARAMETER_UNSUPPORTED', '请在官方 Responses 主模型的单次请求上设置 imageGeneration 对象');
    }
    const { model, action, ...settings } = requested as JsonObject;
    if (typeof model !== 'string' || !isOpenAIImageModel(profile, model) || !profile.routePolicy.allowedModels.includes(model)) {
        throw new AgentFault('E_ROUTE_UNVERIFIED', '生图工具须明确选择当前配置允许的图片模型');
    }
    if (action !== undefined && action !== 'auto' && action !== 'generate' && action !== 'edit') {
        throw new AgentFault('E_PARAMETER_INVALID', '生图动作请选择 generate、edit 或 auto');
    }
    if (settings.n !== undefined || settings.output_format === 'gif') {
        throw new AgentFault('E_PARAMETER_UNSUPPORTED', '多图或 GIF 请直接选图片模型调用 Images 接口');
    }
    checkImageParameters(settings);
    return { type: 'image_generation', model, ...(action === undefined ? {} : { action }), ...settings };
}
