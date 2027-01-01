import { inlineImageGeometry } from '../context/multimodal-image-geometry.js';
import { DEFAULT_MEDIA_LIMITS } from '../media/types.js';
import { openAIImageMime } from '../models/openai-images.js';
import { AgentFault } from '../protocol.js';
import type { JsonObject } from '../protocol.js';
import { mediaBlock } from './assemble.js';
import type { NativeBlock } from './types.js';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function imageMime(encoded: string): string | undefined {
    const prefix = Buffer.from(encoded.slice(0, 16), 'base64');
    if (prefix.subarray(0, 8).equals(pngSignature)) return 'image/png';
    if (prefix[0] === 255 && prefix[1] === 216 && prefix[2] === 255) return 'image/jpeg';
    const gif = prefix.toString('latin1', 0, 6);
    if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
    if (prefix.toString('latin1', 0, 4) === 'RIFF' && prefix.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    return undefined;
}

export function imageOutputBlock(item: JsonObject, index: number, nativeRef: string): NativeBlock {
    const responses = item.type === 'image_generation_call';
    if (!responses && item.type !== undefined) throw new AgentFault('E_IMAGE_OUTPUT_ITEM', '不是可识别的 OpenAI 图像结果项');
    if ((responses || item.status !== undefined) && item.status !== 'completed') {
        throw new AgentFault('E_IMAGE_OUTPUT_INCOMPLETE', '图像生成尚未返回最终结果');
    }
    const encoded = responses ? item.result : item.b64_json;
    if (typeof encoded !== 'string' || !encoded.length) throw new AgentFault('MEDIA_PAYLOAD_MISSING', '图像结果缺少原始字节');
    const maxBytes = DEFAULT_MEDIA_LIMITS.maxBlockBytes;
    const paddedLimit = Math.ceil(maxBytes / 3) * 4;
    const padding = encoded.length === paddedLimit ? (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0) : 0;
    if (encoded.length > paddedLimit || Math.floor((encoded.length - padding) * 3 / 4) > maxBytes) {
        throw new AgentFault('MEDIA_CONTENT_LIMIT', '图像超过单块字节上限', { maxBytes });
    }
    const format = item.output_format;
    const declared = openAIImageMime(format);
    if (format !== undefined && !declared) throw new AgentFault('MEDIA_MIME_UNSUPPORTED', '只接受 PNG、JPEG、WebP 或 GIF 光栅图');
    const mime = imageMime(encoded);
    if (!mime || declared && mime !== declared) throw new AgentFault('MEDIA_MIME_MISMATCH', '图像原字节与可用图像格式不一致');
    if (!inlineImageGeometry(encoded, mime)) throw new AgentFault('E_MEDIA_INVALID', '图像编码、容器结构或尺寸无效');

    const id = typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item.id) ? item.id : undefined;
    const native: JsonObject = { ...(responses ? { type: 'image_generation_call', status: 'completed' } : {}),
        ...(id ? { id } : {}), output_format: mime.slice('image/'.length) };
    const dataBase64 = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');
    return mediaBlock(native, { index, candidateIndex: 0, nativeRef, mime, dataBase64 });
}
