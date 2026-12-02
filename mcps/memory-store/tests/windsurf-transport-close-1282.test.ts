import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createWindsurfLsTransport } from "../src/windsurf-client.js";

test("Windsurf LS keeps short connections, bounded responses and useful errors", async context => {
    const requests: { connection?: string; token?: string; port?: number; data: unknown }[] = [];
    let cancelRequested = false;
    const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push({
            connection: request.headers.connection,
            token: request.headers["x-codeium-csrf-token"] as string | undefined,
            port: request.socket.remotePort,
            data,
        });
        if (data.fixture === "missing") {
            response.writeHead(404).end("not found");
        } else if (data.fixture === "cancel") {
            response.write('{"waiting":');
            cancelRequested = true;
        } else if (data.fixture === "deadline") {
            response.write('{"waiting":');
        } else if (data.fixture === "incomplete") {
            response.writeHead(200, { "content-length": 100 });
            response.write('{"result":');
            setImmediate(() => response.destroy());
        } else {
            response.end(JSON.stringify({ title: "长对话" }));
        }
    });
    context.after(async () => {
        await new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const call = createWindsurfLsTransport({ pid: process.pid, port: address.port, csrfToken: "fixture-only" });
    const method = "GetAllCascadeTrajectories";
    assert.deepEqual(await call(method, { title: "中文" }, { timeoutMs: 2000 }), { title: "长对话" });
    assert.deepEqual(await call(method, {}, { timeoutMs: 2000 }), { title: "长对话" });
    assert.deepEqual(requests.map(entry => [entry.connection, entry.token, entry.data]), [
        ["close", "fixture-only", { title: "中文" }],
        ["close", "fixture-only", {}],
    ]);
    assert.notEqual(requests[0]!.port, requests[1]!.port);
    await assert.rejects(call(method, { fixture: "missing" }, { timeoutMs: 2000 }), { statusCode: 404, message: /HTTP 404/u });
    await assert.rejects(call(method, {}, { timeoutMs: 2000, maxResponseBytes: 8 }), { code: "WSF_RESPONSE_BYTE_BUDGET" });
    await assert.rejects(call(method, { fixture: "cancel" }, {
        timeoutMs: 2000,
        shouldCancel: () => cancelRequested,
        cancelMessage: "cancelled by fixture",
    }), /cancelled by fixture/u);
    await assert.rejects(call(method, { fixture: "deadline" }, {
        timeoutMs: 300,
        timeoutMessage: "deadline reached",
    }), /deadline reached/u);
    await assert.rejects(call(method, { fixture: "incomplete" }, { timeoutMs: 2000 }),
        (error: Error) => /closed before it completed|ended before it completed|aborted|socket hang up/u.test(error.message));
    assert.deepEqual(await call(method, {}, { timeoutMs: 2000 }), { title: "长对话" });
});
