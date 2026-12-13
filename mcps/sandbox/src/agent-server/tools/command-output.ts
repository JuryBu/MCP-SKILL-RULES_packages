export type CommandOutputEncoding = 'auto' | 'utf8' | 'gb18030' | 'utf16le';

interface DecodedCommandOutput {
    text: string;
    encoding: Exclude<CommandOutputEncoding, 'auto'> | null;
    status: 'valid' | 'candidate' | 'unresolved';
    source: 'explicit' | 'bom' | 'strict_utf8' | 'windows_legacy_candidate' | 'raw_bytes';
    previewEncoding?: Exclude<CommandOutputEncoding, 'auto'>;
}

export function decodeCommandOutput(base64: string, requested: CommandOutputEncoding = 'auto', platform = process.platform): DecodedCommandOutput {
    const bytes = Buffer.from(base64, 'base64');
    const decode = (encoding: Exclude<CommandOutputEncoding, 'auto'>) => new TextDecoder(
        encoding === 'utf16le' ? 'utf-16le' : encoding, { fatal: true }).decode(bytes);
    if (requested !== 'auto') {
        try { return { text: decode(requested), encoding: requested, status: 'valid', source: 'explicit' }; }
        catch {
            const candidate = decodeCommandOutput(base64, 'auto', platform);
            const hint = '[指定的 ' + requested + ' 无法解码，原始输出已保存在 Base64 字段。';
            if (candidate.encoding && candidate.status !== 'unresolved' && !candidate.text.includes('\0')) {
                return { text: hint + '下方为 ' + candidate.encoding + ' 候选预览，核对后可直接重解原字节，无需重跑命令]\n' + candidate.text,
                    encoding: requested, status: 'unresolved', source: 'explicit', previewEncoding: candidate.encoding };
            }
            return { text: hint + '请核对程序编码后重解原字节]', encoding: requested, status: 'unresolved', source: 'explicit' };
        }
    }
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        try { return { text: decode('utf16le'), encoding: 'utf16le', status: 'valid', source: 'bom' }; } catch {}
    }
    try { return { text: decode('utf8'), encoding: 'utf8', status: 'valid', source: 'strict_utf8' }; } catch {}
    if (platform === 'win32') {
        try { return { text: decode('gb18030'), encoding: 'gb18030', status: 'candidate', source: 'windows_legacy_candidate' }; } catch {}
    }
    return { text: '[原始输出已保存在Base64字段中，自动解码未确定编码，请核对程序编码后重解原字节]',
        encoding: null, status: 'unresolved', source: 'raw_bytes' };
}
