import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { AgentFault } from '../protocol.js';

export const COLD_PROVIDER_RAW_KIND = 'provider_raw_response';
export const COLD_PROVIDER_RAW_CODEC = 'zstd-v1';
const MIN_COMPRESSION_BYTES = 32 * 1024;
const ZSTD_WINDOW_LOG = 22;

function errorCode(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function compressColdProviderRaw(bytes: Buffer): Buffer | undefined {
    if (bytes.length < MIN_COMPRESSION_BYTES || typeof zlib.zstdCompressSync !== 'function') return undefined;
    const maxOutputLength = Math.floor(bytes.length * 4 / 5);
    try {
        const compressed = zlib.zstdCompressSync(bytes, { maxOutputLength, params: {
            [zlib.constants.ZSTD_c_compressionLevel]: 1,
            [zlib.constants.ZSTD_c_windowLog]: ZSTD_WINDOW_LOG,
        } });
        return compressed.length <= maxOutputLength ? compressed : undefined;
    } catch (error) {
        if (errorCode(error) !== 'ERR_BUFFER_TOO_LARGE') throw error;
        return undefined;
    }
}

export function decompressColdProviderRaw(stored: Buffer, rawBytes: number, hash: string): Buffer {
    if (typeof zlib.zstdDecompressSync !== 'function') {
        throw new AgentFault('STORAGE_CODEC_UNAVAILABLE', '当前 Node 不支持读取 zstd-v1 对象', { hash });
    }
    try {
        const decoded = zlib.zstdDecompressSync(stored, { maxOutputLength: rawBytes, params: {
            [zlib.constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG,
        } });
        if (decoded.length !== rawBytes || createHash('sha256').update(decoded).digest('hex') !== hash) throw new Error('raw hash');
        return decoded;
    } catch (error) {
        if (errorCode(error) === 'ERR_BUFFER_TOO_LARGE' || errorCode(error) === 'ZSTD_error_frameParameter_windowTooLarge') {
            throw new AgentFault('STORAGE_DECOMPRESS_LIMIT', '压缩对象超过声明的原件大小或解压窗口上限', { hash, rawBytes });
        }
        throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '压缩对象的原件大小或哈希校验失败', { hash });
    }
}
