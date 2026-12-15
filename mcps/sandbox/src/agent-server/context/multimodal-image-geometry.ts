import { crc32 } from 'node:zlib';
import { normalizeMime } from '../media/validation.js';

const MAX_IMAGE_SIDE = 16_384;
const MAX_IMAGE_PIXELS = 64 * 1024 * 1024;
const MAX_IMAGE_FRAMES = 256;
const MAX_CONTAINER_PARTS = 8192;
export const MAX_INLINE_IMAGE_BYTES = 32 * 1024 * 1024;

interface ImageGeometry { width: number; height: number; frames: number }

function geometry(width: number, height: number, frames = 1): ImageGeometry | null {
    return width > 0 && height > 0 && width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE
        && frames > 0 && frames <= MAX_IMAGE_FRAMES && width * height * frames <= MAX_IMAGE_PIXELS
        ? { width, height, frames } : null;
}

function pngGeometry(bytes: Buffer): ImageGeometry | null {
    if (bytes.length < 45 || bytes.readBigUInt64BE(0) !== 0x89504e470d0a1a0an
        || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
    const size = geometry(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    const bitDepth = bytes[24], color = bytes[25];
    const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
    if (!size || !depths[color]?.includes(bitDepth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) return null;
    let offset = 8, dataBytes = 0, zlibHeader = 0, hasPalette = false, dataEnded = false;
    for (let chunk = 0; chunk < MAX_CONTAINER_PARTS && offset + 12 <= bytes.length; chunk++) {
        const length = bytes.readUInt32BE(offset);
        const payload = offset + 8, end = payload + length;
        if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return null;
        const type = bytes.toString('latin1', offset + 4, payload);
        if (type === 'IEND') return length === 0 && end + 4 === bytes.length && dataBytes >= 8
            && (color !== 3 || hasPalette) && zlibHeader % 31 === 0 && (zlibHeader & 0x0f20) === 0x0800
            && (zlibHeader >>> 12) <= 7 ? size : null;
        if (type === 'IDAT') {
            if (dataEnded) return null;
            for (let index = 0; index < length && dataBytes + index < 2; index++) {
                zlibHeader = (zlibHeader << 8) | bytes[payload + index];
            }
            dataBytes += length;
        } else {
            if (dataBytes) dataEnded = true;
            if (type === 'PLTE') {
                if (dataBytes || hasPalette || !length || length > 768 || length % 3 || color === 0 || color === 4
                    || (color === 3 && length / 3 > 2 ** bitDepth)) return null;
                hasPalette = true;
            } else if (type === 'IHDR' ? offset !== 8 : !/^[a-z][A-Za-z]{3}$/.test(type)
                || type === 'acTL' || type === 'fcTL' || type === 'fdAT') return null;
        }
        offset = end + 4;
    }
    return null;
}

function jpegScanEnd(bytes: Buffer, start: number): number {
    let offset = start, hasData = false;
    while (offset < bytes.length) {
        const prefix = bytes.indexOf(0xff, offset);
        if (prefix < 0) break;
        if (prefix > offset) hasData = true;
        offset = prefix + 1;
        while (bytes[offset] === 0xff) offset++;
        const marker = bytes[offset];
        if (marker === 0) { hasData = true; offset++; continue; }
        if (marker >= 0xd0 && marker <= 0xd7) { offset++; continue; }
        return hasData ? prefix : -1;
    }
    return -1;
}

function jpegGeometry(bytes: Buffer): ImageGeometry | null {
    if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return null;
    let offset = 2, size: ImageGeometry | null = null, hasQuantization = false, hasHuffman = false;
    const components = new Set<number>(), scanned = new Set<number>();
    for (let segment = 0; segment < MAX_CONTAINER_PARTS && offset < bytes.length; segment++) {
        if (bytes[offset++] !== 0xff) return null;
        while (bytes[offset] === 0xff) offset++;
        const marker = bytes[offset++];
        if (marker === 0xd9) return components.size === scanned.size && offset === bytes.length ? size : null;
        if (offset + 2 > bytes.length) return null;
        const length = bytes.readUInt16BE(offset), payload = offset + 2, end = offset + length;
        if (length < 2 || end > bytes.length) return null;
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
            if (size || length < 11 || (bytes[payload] !== 8 && (marker === 0xc0 || bytes[payload] !== 12))) return null;
            size = geometry(bytes.readUInt16BE(payload + 3), bytes.readUInt16BE(payload + 1));
            const count = bytes[payload + 5];
            if (!size || count < 1 || count > 4 || length !== 8 + 3 * count) return null;
            for (let index = payload + 6; index < end; index += 3) {
                const sampling = bytes[index + 1];
                if (components.has(bytes[index]) || (sampling >>> 4) < 1 || (sampling >>> 4) > 4
                    || (sampling & 15) < 1 || (sampling & 15) > 4 || bytes[index + 2] > 3) return null;
                components.add(bytes[index]);
            }
        } else if (marker === 0xdb) {
            let table = payload;
            while (table < end) {
                const spec = bytes[table++];
                if ((spec >>> 4) > 1 || (spec & 15) > 3) return null;
                table += (spec >>> 4) === 0 ? 64 : 128;
            }
            if (table !== end || length < 67) return null;
            hasQuantization = true;
        } else if (marker === 0xc4) {
            let table = payload;
            while (table + 17 <= end) {
                const spec = bytes[table++];
                if ((spec >>> 4) > 1 || (spec & 15) > 3) return null;
                let symbols = 0, available = 1;
                for (let level = 0; level < 16; level++) {
                    const count = bytes[table++];
                    symbols += count;
                    available = 2 * available - count;
                    if (available < 0) return null;
                }
                if (!symbols || symbols > 256) return null;
                table += symbols;
            }
            if (table !== end || length < 20) return null;
            hasHuffman = true;
        } else if (marker === 0xda) {
            const count = bytes[payload];
            if (!size || !hasQuantization || !hasHuffman || !count || count > components.size || length !== 6 + 2 * count) return null;
            const scan = new Set<number>();
            for (let index = payload + 1; index < end - 3; index += 2) {
                const spec = bytes[index + 1];
                if (!components.has(bytes[index]) || scan.has(bytes[index]) || (spec >>> 4) > 3 || (spec & 15) > 3) return null;
                scan.add(bytes[index]);
                scanned.add(bytes[index]);
            }
            offset = jpegScanEnd(bytes, end);
            if (offset < 0) return null;
            continue;
        } else if (marker === 0xdd ? length !== 4 : marker !== 0xfe && !(marker >= 0xe0 && marker <= 0xef)) return null;
        offset = end;
    }
    return null;
}

function gifTableBytes(flags: number): number {
    return (flags & 128) ? 3 * (2 << (flags & 7)) : 0;
}

function gifSubBlocks(bytes: Buffer, start: number): number {
    let offset = start;
    while (offset < bytes.length) {
        const length = bytes[offset++];
        if (!length) return offset;
        offset += length;
    }
    return -1;
}

function gifRasterEnd(bytes: Buffer, start: number, minimumBits: number, pixels: number, colors: number): number {
    const clear = 1 << minimumBits, endCode = clear + 1, phrases = new Uint16Array(4096);
    let offset = start, bits = 0, buffer = 0, codeBits = minimumBits + 1, nextCode = endCode + 1;
    let previous = 0, decoded = 0, ended = false;
    while (offset < bytes.length) {
        const length = bytes[offset++];
        if (!length) return ended && decoded === pixels ? offset : -1;
        const end = offset + length;
        if (end > bytes.length || ended) return -1;
        while (offset < end && !ended) {
            buffer |= bytes[offset++] << bits;
            bits += 8;
            while (bits >= codeBits) {
                const code = buffer & ((1 << codeBits) - 1);
                buffer >>>= codeBits;
                bits -= codeBits;
                if (code === clear) { codeBits = minimumBits + 1; nextCode = endCode + 1; previous = 0; continue; }
                if (code === endCode) { ended = true; break; }
                const span = code < clear ? Number(code < colors)
                    : code < nextCode ? phrases[code] : code === nextCode && previous ? previous + 1 : 0;
                if (!span || (decoded += span) > pixels) return -1;
                if (previous && nextCode < phrases.length) {
                    phrases[nextCode++] = previous + 1;
                    if (nextCode === (1 << codeBits) && codeBits < 12) codeBits++;
                }
                previous = span;
            }
        }
        if (ended && offset !== end) return -1;
    }
    return -1;
}

function gifGeometry(bytes: Buffer): ImageGeometry | null {
    if (bytes.length < 14 || !['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return null;
    const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8);
    if (!geometry(width, height)) return null;
    const globalTable = gifTableBytes(bytes[10]);
    let offset = 13 + globalTable, frames = 0;
    for (let block = 0; block < MAX_CONTAINER_PARTS && offset < bytes.length; block++) {
        const marker = bytes[offset++];
        if (marker === 0x3b) return offset === bytes.length ? geometry(width, height, frames) : null;
        if (marker === 0x21) {
            if (offset >= bytes.length) return null;
            const label = bytes[offset++];
            if (label === 0xf9 && (bytes[offset] !== 4 || bytes[offset + 5] !== 0)) return null;
            offset = gifSubBlocks(bytes, offset);
        } else if (marker === 0x2c && offset + 9 <= bytes.length) {
            const frameWidth = bytes.readUInt16LE(offset + 4), frameHeight = bytes.readUInt16LE(offset + 6);
            const localTable = gifTableBytes(bytes[offset + 8]);
            if (!frameWidth || !frameHeight || bytes.readUInt16LE(offset) + frameWidth > width
                || bytes.readUInt16LE(offset + 2) + frameHeight > height || !(globalTable || localTable)
                || !geometry(width, height, ++frames)) return null;
            offset += 9 + localTable;
            const codeSize = bytes[offset++];
            if (!(codeSize >= 2 && codeSize <= 8)) return null;
            offset = gifRasterEnd(bytes, offset, codeSize, frameWidth * frameHeight, (localTable || globalTable) / 3);
        } else return null;
        if (offset < 0) return null;
    }
    return null;
}

interface WebpChunk { type: string; length: number; payload: number; end: number; next: number }

function webpChunk(bytes: Buffer, offset: number, limit: number): WebpChunk | null {
    if (offset + 8 > limit) return null;
    const length = bytes.readUInt32LE(offset + 4), payload = offset + 8, end = payload + length, next = end + (length & 1);
    return next <= limit && (next === end || bytes[end] === 0)
        ? { type: bytes.toString('latin1', offset, offset + 4), length, payload, end, next } : null;
}

function webpFrameGeometry(bytes: Buffer, chunk: WebpChunk): ImageGeometry | null {
    const { type, payload, length } = chunk;
    if (type === 'VP8 ' && length >= 11) {
        const tag = bytes.readUIntLE(payload, 3);
        if ((tag & 1) || (tag >>> 5) === 0 || (tag >>> 5) + 10 > length
            || bytes.readUIntBE(payload + 3, 3) !== 0x9d012a) return null;
        return geometry(bytes.readUInt16LE(payload + 6) & 0x3fff, bytes.readUInt16LE(payload + 8) & 0x3fff);
    }
    if (type === 'VP8L' && length >= 6 && bytes[payload] === 0x2f) {
        const bits = bytes.readUInt32LE(payload + 1);
        if ((bits >>> 29) === 0) return geometry((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    return null;
}

function webpAnimatedFrame(bytes: Buffer, chunk: WebpChunk, canvas: ImageGeometry): boolean {
    if (chunk.length < 24) return false;
    const { payload, end } = chunk;
    const width = bytes.readUIntLE(payload + 6, 3) + 1, height = bytes.readUIntLE(payload + 9, 3) + 1;
    if (bytes.readUIntLE(payload, 3) * 2 + width > canvas.width || bytes.readUIntLE(payload + 3, 3) * 2 + height > canvas.height
        || (bytes[payload + 15] & 0xfc)) return false;
    let frame = webpChunk(bytes, payload + 16, end);
    if (frame?.type === 'ALPH' && frame.length > 0) frame = webpChunk(bytes, frame.next, end);
    const size = frame && webpFrameGeometry(bytes, frame);
    return frame?.next === end && size?.width === width && size?.height === height;
}

function webpGeometry(bytes: Buffer): ImageGeometry | null {
    if (bytes.length < 20 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP'
        || bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
    let canvas: ImageGeometry | null = null, still: ImageGeometry | null = null;
    let animated = false, hasAnimationHeader = false, frames = 0, offset = 12;
    for (let count = 0; count < MAX_CONTAINER_PARTS && offset < bytes.length; count++) {
        const chunk = webpChunk(bytes, offset, bytes.length);
        if (!chunk) return null;
        const { type, length, payload } = chunk;
        if (type === 'VP8X') {
            if (offset !== 12 || length !== 10 || (bytes.readUInt32BE(payload) & 0xc1ffffff) !== 0) return null;
            canvas = geometry(bytes.readUIntLE(payload + 4, 3) + 1, bytes.readUIntLE(payload + 7, 3) + 1);
            if (!canvas) return null;
            animated = (bytes[payload] & 2) !== 0;
        } else if (type === 'VP8 ' || type === 'VP8L') {
            if (animated || still) return null;
            still = webpFrameGeometry(bytes, chunk);
            if (!still || (canvas && (still.width !== canvas.width || still.height !== canvas.height))) return null;
        } else if (type === 'ANIM') {
            if (!animated || hasAnimationHeader || length !== 6) return null;
            hasAnimationHeader = true;
        } else if (type === 'ANMF') {
            if (!canvas || !hasAnimationHeader || !geometry(canvas.width, canvas.height, ++frames)
                || !webpAnimatedFrame(bytes, chunk, canvas)) return null;
        }
        offset = chunk.next;
    }
    if (offset !== bytes.length) return null;
    return animated && canvas ? geometry(canvas.width, canvas.height, frames) : still;
}

const parsers: Record<string, (bytes: Buffer) => ImageGeometry | null> = {
    'image/png': pngGeometry, 'image/jpeg': jpegGeometry, 'image/jpg': jpegGeometry, 'image/gif': gifGeometry, 'image/webp': webpGeometry,
};

export function inlineImageGeometry(data: string, mime: unknown): ImageGeometry | null {
    if (data.length < 12 || data.length > Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4) return null;
    let type: string | undefined;
    if (mime !== undefined) {
        try { type = normalizeMime(mime).split(';', 1)[0]; } catch { return null; }
        if (!Object.hasOwn(parsers, type)) return null;
    }
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    const unpadded = data.length - padding, remainder = unpadded % 4;
    if (remainder === 1 || (padding && data.length % 4) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
        || Math.floor(unpadded * 3 / 4) > MAX_INLINE_IMAGE_BYTES) return null;
    if (remainder) {
        const tail = data.slice(unpadded - remainder, unpadded);
        if (Buffer.from(tail, 'base64').toString('base64').replace(/=+$/, '') !== tail) return null;
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length !== Math.floor(unpadded * 3 / 4)) return null;
    if (type) return parsers[type](bytes);
    return pngGeometry(bytes) ?? jpegGeometry(bytes) ?? gifGeometry(bytes) ?? webpGeometry(bytes);
}
