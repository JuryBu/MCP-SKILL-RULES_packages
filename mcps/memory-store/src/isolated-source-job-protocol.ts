import type { Readable, Writable } from "node:stream";
import { deserialize, serialize } from "node:v8";

export const isolatedSourceJobMarker = "--memory-store-isolated-source-job";
export const isolatedSourceMaxFrameBytes = 16 * 1024 * 1024;
const headerBytes = 8;
const signature = 0x314a534d;

export function isIsolatedSourceJobWorker(): boolean {
    return process.argv.includes(isolatedSourceJobMarker);
}

export function createIsolatedSourceFrameWriter(stream: Writable): (message: unknown) => Promise<void> {
    const write = stream.write.bind(stream);
    return async (message: unknown) => {
        if (stream.destroyed || stream.writableEnded) throw new Error("Isolated source protocol output is closed");
        const body = serialize(message);
        if (body.byteLength > isolatedSourceMaxFrameBytes) throw new Error("Isolated source frame exceeds its byte limit");
        if (stream.writableLength + headerBytes + body.byteLength > 2 * (headerBytes + isolatedSourceMaxFrameBytes)) {
            throw new Error("Isolated source protocol output queue exceeds its byte limit");
        }
        const header = Buffer.allocUnsafe(headerBytes);
        header.writeUInt32LE(signature, 0);
        header.writeUInt32LE(body.byteLength, 4);
        const frame = Buffer.concat([header, body], headerBytes + body.byteLength);
        await new Promise<void>((resolve, reject) => write(frame, error => error ? reject(error) : resolve()));
    };
}

export function reserveIsolatedSourceProtocolOutput(stdout: Writable, stderr: Writable): (message: unknown) => Promise<void> {
    const send = createIsolatedSourceFrameWriter(stdout);
    stdout.write = stderr.write.bind(stderr);
    return send;
}

export function readIsolatedSourceFrames(stream: Readable, onFrame: (message: unknown) => void,
    onFailure: (error: Error) => void, onEnd: () => void = () => {}): void {
    const header = Buffer.allocUnsafe(headerBytes);
    let headerUsed = 0;
    let body: Buffer | undefined;
    let bodyUsed = 0;
    let failed = false;
    const fail = (error: unknown): void => {
        if (failed) return;
        failed = true;
        body = undefined;
        onFailure(error instanceof Error ? error : new Error(String(error)));
    };
    stream.on("data", (chunk: Buffer) => {
        if (failed) return;
        try {
            if (!Buffer.isBuffer(chunk)) throw new Error("Isolated source protocol requires binary input");
            let offset = 0;
            while (offset < chunk.byteLength) {
                if (!body) {
                    const count = Math.min(headerBytes - headerUsed, chunk.byteLength - offset);
                    chunk.copy(header, headerUsed, offset, offset + count);
                    headerUsed += count;
                    offset += count;
                    if (headerUsed !== headerBytes) continue;
                    if (header.readUInt32LE(0) !== signature) throw new Error("Unexpected isolated source protocol output");
                    const length = header.readUInt32LE(4);
                    if (length === 0 || length > isolatedSourceMaxFrameBytes) throw new Error("Invalid isolated source frame length");
                    body = Buffer.allocUnsafe(length);
                    bodyUsed = 0;
                }
                const count = Math.min(body.byteLength - bodyUsed, chunk.byteLength - offset);
                chunk.copy(body, bodyUsed, offset, offset + count);
                bodyUsed += count;
                offset += count;
                if (bodyUsed === body.byteLength) {
                    const message: unknown = deserialize(body);
                    body = undefined;
                    headerUsed = 0;
                    onFrame(message);
                }
            }
        } catch (error) { fail(error); }
    });
    stream.once("error", fail);
    stream.once("end", () => {
        if (failed) return;
        if (headerUsed !== 0 || body) fail(new Error("Isolated source protocol ended mid-frame"));
        else onEnd();
    });
}
