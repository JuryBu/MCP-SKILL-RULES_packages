import { AgentFault, canonicalJson } from '../protocol.js';
import type { JsonObject, JsonValue } from '../protocol.js';
import { normalizeUsage } from '../accounting/usage.js';
import { checkImageParameters, maxImagePromptLength, maxReferenceCharacters, maxReferenceImages, openAIImageMime } from '../models/openai-images.js';
import { inlineImageGeometry } from '../context/multimodal-image-geometry.js';
import { freezeOwned, objectValue, stringValue } from './assemble.js';
import { imageOutputBlock } from './openai-image-output.js';
import type { NativeBlock, NativeSendView, NormalizedResponse, RawProviderResponse, RequestSnapshot } from './types.js';

function verifyReference(value: JsonValue | undefined): asserts value is string {
    const header = typeof value === 'string' && value.length <= maxReferenceCharacters && /^data:(image\/(?:png|webp|jpeg));base64,/.exec(value);
    if (!header || typeof value !== 'string') throw new AgentFault('E_IMAGE_REFERENCE', '参考图必须为附件提供的 PNG、WebP 或 JPEG，单张编码后最多 20 MiB');
    const encoded = value.slice(header[0].length);
    if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || !inlineImageGeometry(encoded, header[1])) {
        throw new AgentFault('E_IMAGE_REFERENCE', '参考图编码、格式或尺寸无效');
    }
}

function verifyPrompt(prompt: JsonValue | undefined) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > maxImagePromptLength * 2
        || [...prompt].length > maxImagePromptLength) {
        throw new AgentFault('E_IMAGE_PROMPT', '请提供 1 至 32000 个字符的本轮生图说明');
    }
}

export function encodeImages(view: NativeSendView, modelId: string, parameters: JsonObject): JsonObject {
    if (view.protocol !== 'openai_responses' || view.stream || view.tools?.length || !view.input?.length
        || view.contents || view.messages || view.systemInstruction || view.system !== undefined) {
        throw new AgentFault('E_REQUEST_SCHEMA', 'Images 只处理本轮提示词和明确附带的图片，不支持对话工具、系统指令或流式发送');
    }
    checkImageParameters(parameters);
    const prompts: string[] = [];
    const images: JsonObject[] = [];
    for (const item of view.input) {
        if (item.role !== 'user' || !Array.isArray(item.content)) throw new AgentFault('E_REQUEST_SCHEMA', '生图只接收本轮用户输入');
        for (const value of item.content) {
            const part = objectValue(value);
            if (part?.type === 'input_text' && typeof part.text === 'string') prompts.push(part.text);
            else if (part?.type === 'input_image') {
                if (images.length >= maxReferenceImages) throw new AgentFault('E_IMAGE_REFERENCE_LIMIT', '每次编辑最多 16 张参考图');
                verifyReference(part.image_url);
                images.push({ image_url: part.image_url });
            } else throw new AgentFault('E_MODALITY_UNSUPPORTED', '生图只能使用文字和图片');
        }
    }
    const prompt = prompts.join('\n');
    verifyPrompt(prompt);
    return { model: modelId, prompt, ...parameters, ...(images.length ? { images } : {}) };
}

export function validateImages(snapshot: RequestSnapshot, body: JsonObject) {
    const { model, prompt, images, ...parameters } = body;
    if (model !== snapshot.modelId || snapshot.streaming || canonicalJson(parameters) !== canonicalJson(snapshot.effectiveParameters)
        || images !== undefined && (!Array.isArray(images) || !images.length || images.length > maxReferenceImages)) {
        throw new AgentFault('E_REQUEST_SCHEMA', '冻结的 Images 请求与模型、参数或参考图数量不符');
    }
    verifyPrompt(prompt);
    checkImageParameters(parameters);
    for (const value of Array.isArray(images) ? images : []) {
        const image = objectValue(value);
        if (!image || Object.keys(image).length !== 1) throw new AgentFault('E_IMAGE_REFERENCE', 'Images 只接受明确附带的原图');
        verifyReference(image.image_url);
    }
}

export function normalizeImagesResponse(attemptId: string, raw: RawProviderResponse, snapshot: RequestSnapshot): NormalizedResponse {
    const data = raw.json ?? {};
    const items = Array.isArray(data.data) ? data.data : [];
    const blocks: NativeBlock[] = [];
    const problems: string[] = [];
    if (data.error || !items.length || items.length !== (snapshot.effectiveParameters.n ?? 1)) problems.push('E_IMAGE_OUTPUT_COUNT');
    for (const [index, value] of items.slice(0, 10).entries()) {
        try {
            const item = objectValue(value);
            if (!item) throw new AgentFault('E_IMAGE_OUTPUT_ITEM', '图片结果不是对象');
            if (item.output_format !== undefined && data.output_format !== undefined
                && openAIImageMime(item.output_format) !== openAIImageMime(data.output_format)) {
                problems.push('E_IMAGE_OUTPUT_FORMAT');
            }
            const format = item.output_format ?? data.output_format;
            const block = imageOutputBlock(format === undefined ? item : { ...item, output_format: format }, blocks.length, 'data/' + index);
            if (snapshot.effectiveParameters.output_format && block.mime !== 'image/' + snapshot.effectiveParameters.output_format) {
                problems.push('E_IMAGE_OUTPUT_FORMAT');
            }
            blocks.push(block);
        } catch (error) {
            problems.push(error instanceof AgentFault ? error.code : 'E_IMAGE_OUTPUT_ITEM');
        }
    }
    const modelId = stringValue(data.model);
    if (modelId && modelId !== snapshot.modelId) problems.push('E_ROUTE_MISMATCH');
    return freezeOwned({ attemptId, providerRequestId: raw.headers?.['x-request-id'] ?? null,
        providerResponseId: stringValue(data.id), modelId, routeId: stringValue(data.provider), blocks,
        toolCalls: [], stop: { kind: problems.length ? 'unknown' : 'completed', native: { count: items.length } },
        usage: normalizeUsage('openai_responses', data.usage), raw, complete: items.length > 0 && !data.error,
        canExecuteTools: false, replayMessages: [], problems });
}
