import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";

const compiled = process.env.WEB_FETCHER_TEST_BUILD === "dist";
const { serveDirectory, stopServer, isMultiFileProject } = await import(compiled ? "../dist/local-server.js" : "../src/local-server.ts");

function request(port, resource, headers = {}, method = "GET") {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: "127.0.0.1", port, path: resource, method, headers, agent: false }, res => {
            const chunks = [];
            res.on("data", chunk => chunks.push(chunk));
            res.once("error", reject);
            res.once("end", () => resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.once("error", reject);
        req.setTimeout(5000, () => req.destroy(new Error("local read timed out")));
        req.end();
    });
}

test("local file service supports media positioning without changing full responses", { timeout: 30000 }, async suite => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-range-unit-"));
    const site = path.join(root, "site");
    fs.mkdirSync(site);
    const audio = Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 251));
    const resource = "/demo%20clip.mp3?revision=2";
    fs.writeFileSync(path.join(site, "demo clip.mp3"), audio);
    fs.writeFileSync(path.join(site, "index.html"), "<h1>Local</h1>");
    fs.writeFileSync(path.join(site, "main.mjs"), "export default 1;");
    fs.writeFileSync(path.join(site, "style.css"), "body { color: red; }");
    fs.writeFileSync(path.join(site, "empty.wav"), "");
    fs.writeFileSync(path.join(root, "other.mp3"), "not served");
    try {
        const { port } = await serveDirectory(site);
        const read = (range, file = resource) => request(port, file, { Range: range });
        await suite.test("whole media and ordinary relative assets keep MIME, length and CORS", async () => {
            assert.ok(isMultiFileProject(path.join(site, "index.html")));
            assert.equal((await serveDirectory(site)).port, port);
            for (const [file, mime] of [["/", "text/html"], ["/main.mjs", "application/javascript"], ["/style.css", "text/css"], [resource, "audio/mpeg"]]) {
                const result = await request(port, file);
                assert.equal(result.code, 200);
                assert.equal(result.headers["content-type"].split(";")[0], mime);
                assert.equal(result.headers["access-control-allow-origin"], "*");
                assert.equal(Number(result.headers["content-length"]), result.body.length);
                assert.equal(result.headers["content-range"], undefined);
            }
            assert.deepEqual((await request(port, resource)).body, audio);
        });
        await suite.test("audio and video MIME types are preserved for partial requests", async () => {
            for (const [extension, mime] of [
                ["M4A", "audio/mp4"], ["aac", "audio/aac"], ["flac", "audio/flac"], ["wav", "audio/wav"],
                ["opus", "audio/ogg"], ["ogg", "audio/ogg"], ["oga", "audio/ogg"], ["webm", "video/webm"],
                ["m4v", "video/mp4"], ["ogv", "video/ogg"], ["mp4", "video/mp4"],
            ]) {
                fs.writeFileSync(path.join(site, "sound." + extension), audio);
                const result = await read("bytes=0-0", "/sound." + extension);
                assert.equal(result.code, 206);
                assert.equal(result.headers["content-type"], mime);
                assert.equal(result.body.length, 1);
            }
        });
        await suite.test("closed, open-ended and suffix requests have exact inclusive bounds and bytes", async () => {
            for (const [value, start, end] of [
                ["bytes=0-", 0, 1023], ["bytes=0-0", 0, 0], ["bytes=512-519", 512, 519],
                ["bytes=1000-", 1000, 1023], ["bytes=-16", 1008, 1023], ["bytes=-1025", 0, 1023],
                ["bytes=1019-9000", 1019, 1023], ["BYTES=001-002", 1, 2],
                ["bytes=1023-99999999999999999999", 1023, 1023],
            ]) {
                const result = await read(value);
                assert.equal(result.code, 206, value);
                assert.equal(result.headers["content-type"], "audio/mpeg");
                assert.equal(result.headers["accept-ranges"], "bytes");
                assert.equal(result.headers["access-control-allow-origin"], "*");
                assert.equal(result.headers["content-range"], "bytes " + start + "-" + end + "/1024");
                assert.equal(Number(result.headers["content-length"]), end - start + 1);
                assert.deepEqual(result.body, audio.subarray(start, end + 1));
            }
        });
        await suite.test("unsatisfiable byte positions report the full length and have no body", async () => {
            for (const range of ["bytes=1024-", "bytes=2000-3000", "bytes=-0", "bytes=99999999999999999999-"]) {
                const result = await read(range);
                assert.equal(result.code, 416, range);
                assert.equal(result.headers["content-range"], "bytes */1024");
                assert.equal(result.headers["content-length"], "0");
                assert.equal(result.body.length, 0);
            }
            const zero = await read("bytes=0-", "/empty.wav");
            assert.equal(zero.code, 416);
            assert.equal(zero.headers["content-range"], "bytes */0");
            const suffix = await read("bytes=-1", "/empty.wav");
            assert.equal(suffix.code, 200);
            assert.equal(suffix.headers["content-range"], undefined);
            assert.equal(suffix.body.length, 0);
            const full = await request(port, "/empty.wav");
            assert.equal(full.code, 200);
            assert.equal(full.body.length, 0);
        });
        await suite.test("HEAD describes the full GET without starting a body", async () => {
            const result = await request(port, resource, { Range: "bytes=0-1" }, "HEAD");
            assert.equal(result.code, 200);
            assert.equal(result.headers["accept-ranges"], "bytes");
            assert.equal(result.headers["content-range"], undefined);
            assert.equal(result.headers["content-length"], "1024");
            assert.equal(result.body.length, 0);
        });
        await suite.test("unrecognized, invalid, multi-range and unverifiable If-Range requests fall back to full GET", async () => {
            for (const range of ["units=1-2", "bytes=bad", "bytes=-", "bytes=25-24", "bytes=1-2,4-7"]) {
                const result = await read(range);
                assert.equal(result.code, 200);
                assert.deepEqual(result.body, audio);
            }
            const stale = await request(port, resource, { Range: "bytes=10-15", "If-Range": '"old"' });
            assert.equal(stale.code, 200);
            assert.deepEqual(stale.body, audio);
        });
        await suite.test("missing and out-of-root files are still refused even with Range", async () => {
            assert.equal((await read("bytes=0-", "/missing.mp3")).code, 404);
            assert.equal((await read("bytes=0-", "/%2e%2e/other.mp3")).code, 403);
        });
        await suite.test("bad URL paths return 400 while query text is ignored and the server stays usable", async () => {
            for (const invalid of ["/bad%escape", "/%00", "/%e0%a4"]) {
                assert.equal((await read("bytes=0-8", invalid)).code, 400);
            }
            const next = await read("bytes=0-8", "/demo%20clip.mp3?literal=%");
            assert.equal(next.code, 206);
            assert.deepEqual(next.body, audio.subarray(0, 9));
        });
        const probe = await fs.promises.open(path.join(site, "index.html"), "r");
        const handlePrototype = Object.getPrototypeOf(probe);
        await probe.close();
        await suite.test("a truncated file aborts the promised response instead of leaving a client waiting", async context => {
            const target = path.join(site, "shrinking.mp3");
            fs.writeFileSync(target, audio);
            const createStream = handlePrototype.createReadStream;
            context.mock.method(handlePrototype, "createReadStream", function (options) {
                fs.truncateSync(target, 8);
                return createStream.call(this, options);
            });
            await assert.rejects(read("bytes=0-1023", "/shrinking.mp3"), { code: "ECONNRESET" });
        });
        await suite.test("an interrupted large transfer closes the file descriptor and the next seek works", async context => {
            const spy = context.mock.method(handlePrototype, "createReadStream");
            const large = path.join(site, "large.mp4");
            fs.writeFileSync(large, "initial");
            fs.truncateSync(large, 8 * 1024 * 1024);
            const req = http.get({ hostname: "127.0.0.1", port, path: "/large.mp4", headers: { Range: "bytes=0-" }, agent: false });
            const [response] = await once(req, "response");
            await once(response, "data");
            response.destroy();
            assert.equal(spy.mock.callCount(), 1);
            const { this: handle, result: stream } = spy.mock.calls[0];
            if (!stream.closed) await new Promise(resolve => stream.once("close", resolve));
            assert.equal(handle.fd, -1);
            assert.equal(stream.closed, true);
            const last = await read("bytes=-1", "/large.mp4");
            assert.equal(last.code, 206);
            assert.equal(last.body.length, 1);
            assert.equal(last.headers["content-range"], "bytes 8388607-8388607/8388608");
            fs.unlinkSync(large);
            assert.deepEqual((await read("bytes=4-9")).body, audio.subarray(4, 10));
        });
        await suite.test("a stalled client cannot keep a media handle open indefinitely", { timeout: 8000 }, async context => {
            const idleSite = path.join(root, "stalled");
            fs.mkdirSync(idleSite);
            const media = path.join(idleSite, "paused.mp4");
            fs.writeFileSync(media, "");
            fs.truncateSync(media, 32 * 1024 * 1024);
            const setIdleLimit = http.Server.prototype.setTimeout;
            const timer = context.mock.method(http.Server.prototype, "setTimeout", function () {
                return setIdleLimit.call(this, 400);
            });
            const spy = context.mock.method(handlePrototype, "createReadStream");
            const endpoint = await serveDirectory(idleSite);
            let req;
            try {
                assert.equal(timer.mock.calls[0].arguments[0], 600000);
                req = http.get({ hostname: "127.0.0.1", port: endpoint.port, path: "/paused.mp4", agent: false });
                const [client] = await once(req, "response");
                client.pause();
                const { this: handle, result: stream } = spy.mock.calls[0];
                const deadline = Date.now() + 4500;
                while (!stream.closed && Date.now() < deadline) await pause(25);
                assert.equal(stream.closed, true);
                assert.equal(handle.fd, -1);
                assert.ok(stream.bytesRead < fs.statSync(media).size);
            } finally {
                req?.destroy();
                stopServer(idleSite);
            }
        });
    } finally {
        stopServer(site);
        fs.rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 100 });
    }
});
