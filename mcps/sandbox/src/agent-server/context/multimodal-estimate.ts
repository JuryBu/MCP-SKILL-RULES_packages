import type { NativeSendView, ProviderProtocol } from '../providers/types.js';
import { inlineImageGeometry, MAX_INLINE_IMAGE_BYTES } from './multimodal-image-geometry.js';

type PathKey = string | number;
type Path = readonly PathKey[];
type ObjectFields = Record<string, unknown>;
type MediaSlot = { path: Path; encoding?: 'base64' | 'data-url'; data?: unknown; mime?: unknown };
type Mask = Map<PathKey, Mask | null>;

const MAX_NATIVE_MEDIA_NESTING = 8;
const MAX_IMAGES_PER_VIEW = 256;
const MAX_BASE64_CHARACTERS = Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4;
const IMAGE_BASE_TOKENS = 256;
const IMAGE_PATCH_SIDE = 16;
const TOKENS_PER_IMAGE_PATCH = 2;
const mediaType = /^(?:(?:input_|output_)?(?:image|audio|video|file|document)(?:_url|_data)?|image_generation_call)$/;

function fields(value: unknown): ObjectFields | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectFields : undefined;
}

function chatImage(part: ObjectFields, path: Path): MediaSlot {
    const image = fields(part.image_url);
    return image ? { path: [...path, 'image_url', 'url'], encoding: 'data-url', data: image.url }
        : { path: [...path, 'image_url'], encoding: 'data-url', data: part.image_url };
}

function typedMedia(part: ObjectFields, path: Path, protocol: ProviderProtocol): MediaSlot | undefined {
    const type = part.type;
    if (type === undefined && ['image_url', 'input_audio', 'audio_url', 'video_url'].some(key => Object.hasOwn(part, key))) {
        return { path };
    }
    if (typeof type !== 'string' || !mediaType.test(type)) return undefined;
    if ((protocol === 'compatible_chat' || protocol === 'progrok') && type === 'image_url') return chatImage(part, path);
    if (protocol === 'openai_responses') {
        if ((type === 'input_image' || type === 'output_image') && part.file_id == null) {
            return { path: [...path, 'image_url'], encoding: 'data-url', data: part.image_url };
        }
        if (type === 'image_generation_call') {
            const format = part.output_format;
            if (format !== undefined && typeof format !== 'string') return { path };
            const mime = format === undefined ? undefined : format.includes('/') ? format : `image/${format}`;
            return { path: [...path, 'result'], encoding: 'base64', data: part.result, mime };
        }
    }
    if (protocol === 'anthropic' && type === 'image') {
        const source = fields(part.source);
        if (source?.type === 'base64' && typeof source.media_type === 'string') {
            return { path: [...path, 'source', 'data'], encoding: 'base64', data: source.data, mime: source.media_type };
        }
    }
    return { path };
}

function* nativeParts(parts: unknown, path: Path, protocol: ProviderProtocol, depth = 0): IterableIterator<MediaSlot> {
    if (!Array.isArray(parts) || !parts.length) return;
    if (depth > MAX_NATIVE_MEDIA_NESTING) { yield { path }; return; }
    for (const [index, value] of parts.entries()) {
        const part = fields(value);
        if (!part) continue;
        const partPath = [...path, index];
        if (protocol === 'gemini') {
            const inlineKey = 'inlineData' in part ? 'inlineData' : 'inline_data';
            if ('fileData' in part || 'file_data' in part || ('inlineData' in part && 'inline_data' in part)) {
                yield { path: partPath };
            } else if (inlineKey in part) {
                const inline = fields(part[inlineKey]);
                const mime = inline?.mimeType ?? inline?.mime_type;
                yield typeof mime === 'string' ? { path: [...partPath, inlineKey, 'data'], encoding: 'base64', data: inline?.data, mime }
                    : { path: partPath };
            }
            for (const key of ['functionResponse', 'function_response']) {
                yield* nativeParts(fields(part[key])?.parts, [...partPath, key, 'parts'], protocol, depth + 1);
            }
        } else {
            const slot = typedMedia(part, partPath, protocol);
            if (slot) yield slot;
            if (protocol === 'anthropic' && part.type === 'tool_result') {
                yield* nativeParts(part.content, [...partPath, 'content'], protocol, depth + 1);
            }
        }
    }
}

function* nativeMedia(value: unknown): IterableIterator<MediaSlot> {
    const view = fields(value), protocol = view?.protocol;
    if (!view) return;
    if (protocol === 'gemini') {
        yield* nativeParts(fields(view.systemInstruction)?.parts, ['systemInstruction', 'parts'], protocol);
        if (Array.isArray(view.contents)) for (const [index, content] of view.contents.entries()) {
            yield* nativeParts(fields(content)?.parts, ['contents', index, 'parts'], protocol);
        }
    } else if (protocol === 'openai_responses') {
        if (Array.isArray(view.input)) for (const [index, item] of view.input.entries()) {
            const entry = fields(item);
            if (!entry) continue;
            const path = ['input', index];
            if (entry.type === 'function_call_output') yield* nativeParts(entry.output, [...path, 'output'], protocol);
            else if (entry.type === 'message' || (entry.type === undefined && typeof entry.role === 'string')) {
                yield* nativeParts(entry.content, [...path, 'content'], protocol);
            } else {
                const slot = typedMedia(entry, path, protocol);
                if (slot) yield slot;
            }
        }
    } else if (protocol === 'compatible_chat' || protocol === 'progrok' || protocol === 'anthropic') {
        if (protocol === 'anthropic') yield* nativeParts(view.system, ['system'], protocol);
        if (Array.isArray(view.messages)) for (const [index, value] of view.messages.entries()) {
            const message = fields(value);
            if (!message) continue;
            yield* nativeParts(message.content, ['messages', index, 'content'], protocol);
            if (protocol === 'anthropic' || message.role !== 'assistant') continue;
            if (message.audio != null) yield { path: ['messages', index, 'audio'] };
            if (Array.isArray(message.images)) for (const [partIndex, value] of message.images.entries()) {
                const path = ['messages', index, 'images', partIndex];
                const part = fields(value);
                yield (part && typedMedia(part, path, protocol)) || { path };
            }
        }
    }
}

export function nativeViewHasMedia(value: unknown): boolean {
    return nativeMedia(value).next().done !== true;
}

export function countNativeViewMedia(view: NativeSendView, limit: number): number {
    const slots = nativeMedia(view);
    let count = 0;
    while (count < limit && !slots.next().done) count += 1;
    return count;
}

function applyMask(value: unknown, mask: Mask): unknown {
    if (Array.isArray(value)) return value.map((entry, index) => {
        const branch = mask.get(index);
        return branch === null ? '' : branch ? applyMask(entry, branch) : entry;
    });
    const result = { ...fields(value) };
    for (const [key, branch] of mask) result[key] = branch === null ? '' : applyMask(result[key], branch);
    return result;
}

function maskSlot(mask: Mask, path: Path): void {
    let branch = mask;
    for (const key of path.slice(0, -1)) {
        const next = branch.get(key);
        if (next === null) return;
        if (next) branch = next;
        else { const created: Mask = new Map(); branch.set(key, created); branch = created; }
    }
    branch.set(path[path.length - 1], null);
}

export function withoutNativeMediaPayloads(view: NativeSendView): NativeSendView {
    const mask: Mask = new Map();
    for (const slot of nativeMedia(view)) maskSlot(mask, slot.path);
    return mask.size ? applyMask(view, mask) as NativeSendView : view;
}

function imagePayload(slot: MediaSlot, remaining: number): { data: string; mime: unknown } | null {
    if (typeof slot.data !== 'string') return null;
    if (slot.encoding === 'base64') return slot.data.length <= remaining ? { data: slot.data, mime: slot.mime } : null;
    if (slot.encoding !== 'data-url') return null;
    const comma = slot.data.slice(0, 270).indexOf(',');
    if (comma < 0 || slot.data.length - comma - 1 > remaining) return null;
    const match = /^data:(image\/.+);base64$/i.exec(slot.data.slice(0, comma));
    return match ? { mime: match[1], data: slot.data.slice(comma + 1) } : null;
}

export function measureNativeImagePayloads(view: NativeSendView): { textView: NativeSendView; media: number } | null {
    const mask: Mask = new Map();
    let images = 0, media = 0, remaining = MAX_BASE64_CHARACTERS;
    for (const slot of nativeMedia(view)) {
        if (++images > MAX_IMAGES_PER_VIEW) return null;
        const payload = imagePayload(slot, remaining);
        if (!payload) return null;
        const size = inlineImageGeometry(payload.data, payload.mime);
        if (!size) return null;
        remaining -= payload.data.length;
        media += size.frames * (IMAGE_BASE_TOKENS + TOKENS_PER_IMAGE_PATCH
            * Math.ceil(size.width / IMAGE_PATCH_SIDE) * Math.ceil(size.height / IMAGE_PATCH_SIDE));
        maskSlot(mask, slot.path);
    }
    return { textView: mask.size ? applyMask(view, mask) as NativeSendView : view, media };
}
