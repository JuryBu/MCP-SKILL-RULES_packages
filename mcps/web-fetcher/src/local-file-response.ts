import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";

type ByteRange = { start: number; end: number } | "unsatisfiable";

function singleByteRange(header: string, size: number): ByteRange | undefined {
    const parts = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
    if (!parts || (!parts[1] && !parts[2])) return undefined;

    const length = BigInt(size);
    if (!parts[1]) {
        const suffix = BigInt(parts[2]);
        if (!suffix) return "unsatisfiable";
        if (!size) return undefined;
        return { start: suffix >= length ? 0 : Number(length - suffix), end: size - 1 };
    }

    const first = BigInt(parts[1]);
    const last = parts[2] ? BigInt(parts[2]) : undefined;
    if (last !== undefined && last < first) return undefined;
    if (first >= length) return "unsatisfiable";
    return { start: Number(first), end: last === undefined || last >= length ? size - 1 : Number(last) };
}

export async function sendLocalFile(
    request: IncomingMessage,
    response: ServerResponse,
    filePath: string,
    contentType: string,
): Promise<void> {
    const file = await open(filePath, "r");
    try {
        const stat = await file.stat();
        if (response.destroyed) return;
        if (!stat.isFile()) {
            response.writeHead(404).end("Not Found");
            return;
        }

        const { size } = stat;
        const range = request.method === "GET" && request.headers.range && request.headers["if-range"] === undefined
            ? singleByteRange(request.headers.range, size)
            : undefined;
        const headers = {
            "Accept-Ranges": "bytes",
            "Access-Control-Allow-Origin": "*",
            "Content-Type": contentType,
        };
        if (range === "unsatisfiable") {
            response.writeHead(416, { ...headers, "Content-Range": `bytes */${size}`, "Content-Length": 0 }).end();
            return;
        }

        const start = range?.start ?? 0;
        const end = range?.end ?? size - 1;
        response.writeHead(range ? 206 : 200, {
            ...headers,
            "Content-Length": end - start + 1,
            ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
        });
        if (request.method === "HEAD" || !size) {
            response.end();
            return;
        }

        const stream = file.createReadStream({ start, end });
        await pipeline(stream, response, { end: false });
        if (stream.bytesRead !== end - start + 1) response.destroy();
        else response.end();
    } finally {
        await file.close();
    }
}
