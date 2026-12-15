import { createHash } from 'node:crypto';
import { canonicalJsonByteChunks } from '../media/payload-codec.js';
import type { NormalizedResponse } from '../providers/types.js';

interface RawObjectIdentity {
    hash: string;
    bytes: number;
}

export function providerRawArtifactId(attemptId: string): string {
    return `provider-raw:${attemptId}`;
}

export function providerJsonIdentity(value: unknown): RawObjectIdentity {
    const checksum = createHash('sha256');
    let bytes = 0;
    for (const chunk of canonicalJsonByteChunks(value, { maxBytes: 256 * 1024 * 1024 })) {
        checksum.update(chunk);
        bytes += chunk.length;
    }
    return { hash: checksum.digest('hex'), bytes };
}

export function hotProviderResponseFromObject(response: NormalizedResponse, original?: RawObjectIdentity): NormalizedResponse {
    if (!response.raw || !response.attemptId || (response.raw.body === undefined && response.raw.json === undefined)) return response;
    const { body, json: _json, ...raw } = response.raw;
    const identity = original ?? providerJsonIdentity(response.raw);
    const bodyText = typeof body === 'string' ? body : '';
    return { ...response, raw: { ...raw, rawRef: { artifactId: providerRawArtifactId(response.attemptId),
        objectHash: identity.hash, bodySha256: createHash('sha256').update(bodyText).digest('hex'),
        bodyBytes: Buffer.byteLength(bodyText), totalRawBytes: identity.bytes } } };
}

export function hotProviderResponse(response: NormalizedResponse): NormalizedResponse {
    return hotProviderResponseFromObject(response);
}
