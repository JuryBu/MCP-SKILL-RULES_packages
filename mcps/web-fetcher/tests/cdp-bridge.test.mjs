import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { after, test } from "node:test";
import { chromium } from "playwright";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CdpAttachError, formatCdpAttachErrorResult } from "../src/cdp-endpoint.ts";
import { connectControlledCdp } from "../src/cdp-bridge.ts";
import { installToolConcurrency } from "../src/tool-concurrency.ts";
import { registerAllLazyTools } from "../src/tool-schemas.ts";
import { RuntimeLifecycle } from "../src/runtime-status.ts";

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "wf-cdp-bridge-test-"));
const cleanupCallbacks = [];

after(async () => {
    for (const fn of cleanupCallbacks.reverse()) {
        await Promise.resolve().then(fn).catch(() => undefined);
    }
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
});

async function getUnusedPort() {
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

function acceptWebSocketUpgrade(req, socket) {
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
}

function closeServer(srv, sockets = []) {
    for (const s of sockets) {
        try { s.destroy(); } catch { /* ignore */ }
    }
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    return new Promise(resolve => srv.close(() => resolve()));
}

test("maps Chrome Allow-dialog Cancel (HTTP 403 with non-ended sensitive body) to non-retryable PERMISSION_DENIED with zero leak and strictly 1 upgrade attempt", async () => {
    let attempts = 0;
    let sawPerMessageDeflate = false;
    let sawOriginHeader = false;
    const heldSockets = new Set();
    const secretMarker = "SECRET_UPSTREAM_BODY_MARKER_XYZ_98765";
    const srv = http.createServer((_req, res) => {
        res.writeHead(404);
        res.end();
    });
    srv.on("upgrade", (req, socket) => {
        attempts++;
        heldSockets.add(socket);
        if (req.headers["sec-websocket-extensions"]) sawPerMessageDeflate = true;
        if (req.headers.origin) sawOriginHeader = true;
        // Write HTTP 403 with a sensitive body marker and intentionally NEVER end the response/socket
        socket.write(
            `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${secretMarker.length + 50}\r\n\r\n${secretMarker}`,
        );
        socket.on("close", () => heldSockets.delete(socket));
        socket.on("error", () => {});
    });
    await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(() => closeServer(srv, heldSockets));

    const port = srv.address().port;
    const userDir = path.join(tempRoot, "profile-403");
    await fs.mkdir(userDir, { recursive: true });
    await fs.writeFile(path.join(userDir, "DevToolsActivePort"), `${port}\n/devtools/browser/403-uuid-12345678\n`, "utf8");

    const t0 = Date.now();
    let caught;
    try {
        await connectControlledCdp({ userDataDir: userDir, timeoutMs: 4000 });
        assert.fail("expected PERMISSION_DENIED");
    } catch (err) {
        caught = err;
    }
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `must fail immediately on 403 headers without waiting for response end, got ${elapsed}ms`);
    assert.ok(caught instanceof CdpAttachError);
    assert.equal(caught.details.code, "PERMISSION_DENIED");
    assert.equal(caught.details.category, "permission");
    assert.equal(caught.details.retryable, false);

    const formatted = formatCdpAttachErrorResult(caught, t0);
    assert.equal("isError" in formatted, false);
    assert.equal(formatted.structuredContent.ok, false);
    assert.equal(formatted.structuredContent.error.code, "PERMISSION_DENIED");
    assert.equal(formatted.structuredContent.error.retryable, false);
    const serialized = JSON.stringify({ message: caught.message, details: caught.details, formatted });
    assert.ok(!serialized.includes(secretMarker), "upstream error body must never leak into message, details, or Markdown output");
    assert.ok(!serialized.includes("403-uuid-12345678"), "raw browser UUID must never leak");
    assert.equal(attempts, 1, "must never issue a second probe WebSocket that triggers duplicate Allow prompts");
    assert.equal(sawPerMessageDeflate, false, "must not send Sec-WebSocket-Extensions permessage-deflate");
    assert.equal(sawOriginHeader, false, "must not send Origin header rejected by Chrome CDP");
});

test("maps pending Allow dialog (unanswered TCP/HTTP upgrade) to APPROVAL_TIMEOUT within bounded deadline and closes socket", async () => {
    let attempts = 0;
    let serverSocketClosed = false;
    const pendingSockets = new Set();
    const srv = net.createServer(socket => {
        attempts++;
        pendingSockets.add(socket);
        socket.on("data", () => { /* simulate Chrome waiting for user click on Allow dialog */ });
        socket.on("close", () => { pendingSockets.delete(socket); serverSocketClosed = true; });
    });
    await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(() => closeServer(srv, pendingSockets));

    const port = srv.address().port;
    const userDir = path.join(tempRoot, "profile-pending");
    await fs.mkdir(userDir, { recursive: true });
    await fs.writeFile(path.join(userDir, "DevToolsActivePort"), `${port}\n/devtools/browser/pending-uuid-12345678\n`, "utf8");

    const t0 = Date.now();
    await assert.rejects(
        () => connectControlledCdp({ userDataDir: userDir, timeoutMs: 1100 }),
        (err) => err instanceof CdpAttachError && err.details.code === "APPROVAL_TIMEOUT",
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 950 && elapsed < 3000, `expected ~1100ms timeout, got ${elapsed}ms`);
    assert.equal(attempts, 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(serverSocketClosed, true, "upstream socket must be physically closed after timeout");
});

test("terminates cleanly on silent WS 101 peer without Playwright closeAndWait 120s deadlock and physically closes upstream socket", async () => {
    let upstreamSocketEnded = false;
    let upstreamSocketClosed = false;
    const srv = http.createServer((_req, res) => {
        res.writeHead(404);
        res.end();
    });
    const silentSockets = new Set();
    srv.on("upgrade", (req, socket) => {
        silentSockets.add(socket);
        acceptWebSocketUpgrade(req, socket);
        // Intentionally silent: ignores all CDP commands AND ignores Close frames!
        socket.on("data", () => {});
        socket.on("end", () => { upstreamSocketEnded = true; });
        socket.on("error", () => {});
        socket.on("close", () => { silentSockets.delete(socket); upstreamSocketClosed = true; });
    });
    await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(() => closeServer(srv, silentSockets));

    const port = srv.address().port;
    const t0 = Date.now();
    await assert.rejects(
        () => connectControlledCdp({
            endpoint: `ws://127.0.0.1:${port}/devtools/browser/silent-uuid-12345678`,
            timeoutMs: 1200,
        }),
        (err) => err instanceof CdpAttachError && err.details.code === "CONNECT_TIMEOUT",
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3000, `must exit swiftly instead of Playwright closeAndWait deadlock, got ${elapsed}ms`);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(upstreamSocketEnded || upstreamSocketClosed, true, "silent upstream socket must receive close/FIN and terminate from client side");
});

test("maps dead DevToolsActivePort to STALE_DEVTOOLS_ACTIVE_PORT", async () => {
    const deadPort = await getUnusedPort();
    const userDir = path.join(tempRoot, "profile-stale");
    await fs.mkdir(userDir, { recursive: true });
    await fs.writeFile(path.join(userDir, "DevToolsActivePort"), `${deadPort}\n/devtools/browser/stale-uuid-12345678\n`, "utf8");

    await assert.rejects(
        () => connectControlledCdp({ userDataDir: userDir, timeoutMs: 3000 }),
        (err) => err instanceof CdpAttachError && err.details.code === "STALE_DEVTOOLS_ACTIVE_PORT",
    );
});

async function findSystemChromePath() {
    const candidates = process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
            path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
        ]
        : process.platform === "darwin"
            ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
            : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (await fs.access(candidate).then(() => true, () => false)) return candidate;
    }
    return undefined;
}
const chromePath = await findSystemChromePath();
const hasSystemChrome = Boolean(chromePath);

test(
    "isolated real Chrome 159: attaches via DevToolsActivePort, skips busy renderer tab via grace window, preserves healthy tab, and frame-capture proves 0 Browser.setDownloadBehavior / 0 Browser.close sent upstream",
    { skip: !hasSystemChrome, timeout: 45_000 },
    async () => {
        const httpSrv = http.createServer((req, res) => {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            if (req.url?.startsWith("/busy")) {
                res.end("<!doctype html><title>Busy Tab</title><script>setTimeout(()=>{for(;;){}},120)</script>");
            } else {
                res.end("<!doctype html><title>Healthy Real Chrome 159</title><h1>Bridge Verified OK</h1>");
            }
        });
        await new Promise(resolve => httpSrv.listen(0, "127.0.0.1", resolve));
        cleanupCallbacks.push(() => closeServer(httpSrv));
        const webPort = httpSrv.address().port;

        const profileDir = path.join(tempRoot, "real-chrome-159");
        await fs.mkdir(profileDir, { recursive: true });
        const proc = spawn(chromePath, [
            `--user-data-dir=${profileDir}`,
            "--remote-debugging-port=0",
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
            "--site-per-process",
            `http://127.0.0.1:${webPort}/healthy`,
        ], { stdio: "ignore" });
        cleanupCallbacks.push(async () => {
            if (proc.exitCode === null) proc.kill();
            await new Promise(resolve => setTimeout(resolve, 400));
        });

        const dtpFile = path.join(profileDir, "DevToolsActivePort");
        let raw = "";
        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline) {
            raw = await fs.readFile(dtpFile, "utf8").catch(() => "");
            if (raw.trim().includes("\n")) break;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.ok(raw.trim().includes("\n"), "Chrome must write DevToolsActivePort");
        const [portLine, wsPathLine] = raw.trim().split(/\r?\n/).map(s => s.trim());
        const realWsUrl = `ws://127.0.0.1:${portLine}${wsPathLine}`;

        // Build a transparent raw-socket WS tap proxy to record every CDP method actually sent to Chrome
        // without routing large 4MB Chrome->Client frames through undici WebSocket's frame size limits.
        const recordedMethods = [];
        let tapUpgradeCount = 0;
        const tapSockets = new Set();
        const tapSrv = http.createServer((_req, res) => {
            // Simulate Chrome M144+/159 built-in mode: /json/version returns 404
            res.writeHead(404);
            res.end();
        });
        tapSrv.on("upgrade", (req, clientSock, clientHead) => {
            tapUpgradeCount++;
            tapSockets.add(clientSock);
            const upstreamKey = crypto.randomBytes(16).toString("base64");
            const upstreamReq = http.request({
                host: "127.0.0.1",
                port: Number(portLine),
                path: wsPathLine,
                method: "GET",
                headers: {
                    Connection: "Upgrade",
                    Upgrade: "websocket",
                    "Sec-WebSocket-Version": "13",
                    "Sec-WebSocket-Key": upstreamKey,
                },
            });

            let upstreamSock = null;
            let closed = false;
            const pendingToUpstream = [];
            let buf = Buffer.alloc(0);
            let fragOpcode = 0;
            let fragChunks = [];

            const teardown = () => {
                if (closed) return;
                closed = true;
                tapSockets.delete(clientSock);
                if (upstreamSock) tapSockets.delete(upstreamSock);
                if (!clientSock.destroyed) clientSock.destroy();
                if (upstreamSock && !upstreamSock.destroyed) upstreamSock.destroy();
            };

            const recordClientFrames = (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                while (buf.length >= 2) {
                    const fin = (buf[0] & 0x80) !== 0;
                    const opcode = buf[0] & 0x0f;
                    const masked = (buf[1] & 0x80) !== 0;
                    let len = buf[1] & 0x7f;
                    let off = 2;
                    if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
                    else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
                    const mlen = masked ? 4 : 0;
                    if (buf.length < off + mlen + len) return;
                    const mask = masked ? buf.subarray(off, off + 4) : null;
                    const payload = Buffer.from(buf.subarray(off + mlen, off + mlen + len));
                    buf = buf.subarray(off + mlen + len);
                    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                    if (opcode >= 0x8) continue;
                    const effectiveOpcode = opcode === 0x0 ? fragOpcode : opcode;
                    if (opcode !== 0x0) {
                        fragOpcode = opcode;
                        fragChunks = [];
                    }
                    if (effectiveOpcode === 0x1) {
                        fragChunks.push(payload);
                        if (fin) {
                            const text = Buffer.concat(fragChunks).toString("utf8");
                            fragChunks = [];
                            fragOpcode = 0;
                            try {
                                const parsed = JSON.parse(text);
                                if (typeof parsed.method === "string") recordedMethods.push(parsed.method);
                            } catch {}
                        }
                    } else if (fin) {
                        fragChunks = [];
                        fragOpcode = 0;
                    }
                }
            };

            const forwardClientBytes = (chunk) => {
                if (!chunk || chunk.length === 0) return;
                recordClientFrames(chunk);
                if (upstreamSock && !upstreamSock.destroyed) {
                    upstreamSock.write(chunk);
                } else {
                    pendingToUpstream.push(chunk);
                }
            };

            // Strictly process clientHead BEFORE registering 'data' so bytes never reorder if pipelined
            if (clientHead && clientHead.length > 0) {
                forwardClientBytes(clientHead);
            }
            clientSock.on("data", forwardClientBytes);
            clientSock.on("close", teardown);
            clientSock.on("error", teardown);

            upstreamReq.on("upgrade", (_upRes, sock, upHead) => {
                upstreamSock = sock;
                tapSockets.add(sock);
                acceptWebSocketUpgrade(req, clientSock);
                if (upHead && upHead.length > 0 && !clientSock.destroyed) {
                    clientSock.write(upHead);
                }
                for (const pending of pendingToUpstream.splice(0)) {
                    if (!sock.destroyed) sock.write(pending);
                }
                // Pipe raw Chrome->Client bytes directly without any intermediate JS WebSocket frame limit
                sock.pipe(clientSock);
                sock.on("error", teardown);
                sock.on("close", teardown);
            });
            upstreamReq.on("response", (res) => {
                res.resume();
                teardown();
            });
            upstreamReq.on("error", teardown);
            upstreamReq.end();
        });
        await new Promise(resolve => tapSrv.listen(0, "127.0.0.1", resolve));
        cleanupCallbacks.push(() => closeServer(tapSrv, tapSockets));
        const tapPort = tapSrv.address().port;

        // Write a DevToolsActivePort pointing at the 404-on-HTTP tap server
        const tapProfileDir = path.join(tempRoot, "tap-profile-159");
        await fs.mkdir(tapProfileDir, { recursive: true });
        await fs.writeFile(path.join(tapProfileDir, "DevToolsActivePort"), `${tapPort}\n${wsPathLine}\n`, "utf8");

        // Open a separate-origin busy tab (localhost vs 127.0.0.1) so its renderer hangs while healthy tab stays responsive
        const seedBrowser = await chromium.connectOverCDP(realWsUrl, { timeout: 10_000 });
        const busyPage = await seedBrowser.contexts()[0].newPage();
        await busyPage.goto(`http://localhost:${webPort}/busy?secretToken=should-be-redacted`);
        await new Promise(resolve => setTimeout(resolve, 350));
        await seedBrowser.close();

        // First prove the negative control: raw Playwright 1.58.2 connectOverCDP times out on this busy tab
        await assert.rejects(
            () => chromium.connectOverCDP(realWsUrl, { timeout: 1800 }),
            /Timeout/i,
        );

        // Now attach via connectControlledCdp using port fallback (HTTP 404 -> matching DevToolsActivePort)
        const t0 = Date.now();
        const conn = await connectControlledCdp({
            port: tapPort,
            userDataDir: tapProfileDir,
            timeoutMs: 12_000,
            initPageGraceMs: 1200,
        });
        const attachElapsed = Date.now() - t0;
        try {
            assert.equal(tapUpgradeCount, 1, "must establish strictly 1 upstream WS connection");
            assert.equal(conn.connectionMode, "devtools-active-port");
            assert.equal(conn.defaultSyncStorage, false);
            assert.equal(conn.diagnostics.preservedBrowserDefaults, true);
            assert.equal(conn.diagnostics.fromDevToolsActivePort, true);
            assert.ok(attachElapsed < 6000, `controlled attach should finish swiftly, got ${attachElapsed}ms`);

            // Healthy tab is live and fully readable via Playwright Page
            const livePages = conn.browser.contexts().flatMap(ctx => ctx.pages()).filter(p => !p.isClosed());
            assert.equal(livePages.length, 1);
            assert.equal(await livePages[0].title(), "Healthy Real Chrome 159");
            assert.equal(await livePages[0].locator("h1").textContent(), "Bridge Verified OK");

            // Busy tab was skipped with sanitized URL (no query secret) and recorded in diagnostics
            assert.equal(conn.diagnostics.skippedTargets.length, 1);
            assert.equal(conn.diagnostics.skippedTargets[0].reason, "unresponsive-during-attach");
            assert.equal(conn.diagnostics.skippedTargets[0].url, `http://localhost:${webPort}/busy`);
            assert.ok(!JSON.stringify(conn.diagnostics).includes("should-be-redacted"));

            // Large-payload pass-through check (4MB response across zero-reparse fast path)
            const bigStr = await livePages[0].evaluate(() => "Z".repeat(4 * 1024 * 1024));
            assert.equal(bigStr.length, 4 * 1024 * 1024);

            // Explicit negative proof: attempting Browser.close (including >4KB padded payload) or Browser.setDownloadBehavior via browser CDP session is intercepted and never reaches Chrome
            const browserCdp = await conn.browser.newBrowserCDPSession();
            // Positive sanity check for len===126 (>4KB) frame recording in tapSrv
            await browserCdp.send("Target.getTargets", { filter: [{ type: "page", exclude: false }], pad: "p".repeat(4200) }).catch(() => {});
            await browserCdp.send("Browser.setDownloadBehavior", { behavior: "deny", downloadPath: "x".repeat(4200) });
            await assert.rejects(
                () => browserCdp.send("Browser.close", { pad: "x".repeat(4200) }),
                /Browser\.close is blocked/i,
            );
            await browserCdp.detach().catch(() => {});
        } finally {
            await conn.dispose();
            await conn.dispose(); // idempotent check
        }

        // Frame-level proof: preserveBrowserDefaults=true suppressed Browser.setDownloadBehavior and blocked Browser.close
        assert.ok(recordedMethods.includes("Browser.getVersion"), "sanity check: frame tap observed small CDP commands");
        assert.ok(recordedMethods.includes("Target.getTargets"), "sanity check: frame tap observed >4KB (len===126) CDP commands");
        assert.equal(recordedMethods.includes("Browser.setDownloadBehavior"), false, "must NOT send Browser.setDownloadBehavior to personal Chrome");
        assert.equal(recordedMethods.includes("Browser.close"), false, "bridge must block Browser.close and dispose() must NEVER send it to external Chrome");

        // End-to-end MCP tool pipeline proof: RuntimeLifecycle idle wakeup + lazy registerAllLazyTools + attach -> register_page -> web_fetch_page -> detach
        const isolatedAuthDir = path.join(tempRoot, "isolated-mcp-auth");
        const prevProfileDir = process.env.WEB_FETCHER_PROFILE_BASE_DIR;
        process.env.WEB_FETCHER_PROFILE_BASE_DIR = isolatedAuthDir;
        const stateFile = path.join(tempRoot, "runtime-e2e-state.json");
        await fs.writeFile(stateFile, JSON.stringify({
            schemaVersion: 1,
            instanceId: "prev-instance",
            pid: 999999,
            parentPid: process.ppid,
            state: "sleeping",
            reason: "idle-timeout",
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            updatedAt: new Date(Date.now() - 10_000).toISOString(),
            startupMs: 120,
            previousExit: null,
        }), "utf8");
        const lifecycle = new RuntimeLifecycle(stateFile, { alive: () => false });
        lifecycle.ready();

        const mcpServer = new McpServer({ name: "cdp-e2e-test", version: "7.5.1" });
        installToolConcurrency(mcpServer);
        registerAllLazyTools(mcpServer);
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const mcpClient = new Client({ name: "cdp-e2e-client", version: "1" });
        await mcpServer.connect(serverTransport);
        await mcpClient.connect(clientTransport);

        const e2eOwner = "cdp-e2e-real-chrome-159";
        try {
            // 1. Business error (missing params) must NOT be marked isError and must NOT consume RuntimeLifecycle idle-wakeup notice
            const badRaw = await mcpClient.callTool({ name: "web_human_browser_attach", arguments: { ownerId: e2eOwner } });
            const badDecorated = lifecycle.decorate(badRaw);
            assert.notEqual(badDecorated.isError, true);
            assert.equal(badDecorated.structuredContent?.ok, false);
            assert.equal(badDecorated.structuredContent?.error?.code, "INVALID_PARAMS");
            assert.equal(badDecorated._meta?.webFetcherLifecycle?.resumedFromIdle, false);

            // 2. Real MCP attach via 404 HTTP port fallback -> DevToolsActivePort -> real Chrome 159
            const attachRaw = await mcpClient.callTool({
                name: "web_human_browser_attach",
                arguments: { port: tapPort, userDataDir: tapProfileDir, ownerId: e2eOwner, timeoutMs: 12_000 },
            });
            const attachDecorated = lifecycle.decorate(attachRaw);
            assert.notEqual(attachDecorated.isError, true);
            assert.equal(attachDecorated._meta?.webFetcherLifecycle?.resumedFromIdle, true, "first genuine success should emit idle-wakeup once");
            const attachPayload = JSON.parse(attachRaw.content[0].text.replace(/\s*⏱[\s\S]*$/, ""));
            assert.equal(attachPayload.storageSync, "disabled");
            assert.equal(attachPayload.connectionMode, "devtools-active-port");
            assert.equal(attachPayload.pages.length, 1);
            const targetPageId = attachPayload.pages[0].pageId;

            // 3. Omitting pageId on storageSync=disabled must return structured business error without isError
            const regMissing = await mcpClient.callTool({
                name: "web_human_browser_register_page",
                arguments: { humanSessionId: attachPayload.humanSessionId, ownerId: e2eOwner },
            });
            assert.notEqual(regMissing.isError, true);
            assert.equal(regMissing.structuredContent?.ok, false);
            assert.equal(regMissing.structuredContent?.error?.code, "PAGE_ID_REQUIRED");

            // 4. Register explicit pageId and fetch live page content via web_fetch_page(sessionId)
            const regOk = await mcpClient.callTool({
                name: "web_human_browser_register_page",
                arguments: { humanSessionId: attachPayload.humanSessionId, pageId: targetPageId, ownerId: e2eOwner },
            });
            assert.notEqual(regOk.isError, true);
            const regPayload = JSON.parse(regOk.content[0].text.replace(/\s*⏱[\s\S]*$/, ""));
            const fetched = await mcpClient.callTool({
                name: "web_fetch_page",
                arguments: { sessionId: regPayload.sessionId, ownerId: e2eOwner, outputMode: "full" },
            });
            assert.notEqual(fetched.isError, true);
            const fetchedText = fetched.content.filter(c => c.type === "text").map(c => c.text).join("\n");
            assert.match(fetchedText, /Bridge Verified OK/);

            // 5. Detach leaves Chrome alive and creates zero shared storage backup writes
            const detached = await mcpClient.callTool({
                name: "web_human_browser_detach",
                arguments: { humanSessionId: attachPayload.humanSessionId, ownerId: e2eOwner },
            });
            assert.notEqual(detached.isError, true);
            const backupCreated = await fs.access(path.join(isolatedAuthDir, "cookies-backup.json")).then(() => true, () => false);
            assert.equal(backupCreated, false, "external attach must not write cookies-backup.json");
        } finally {
            if (prevProfileDir === undefined) delete process.env.WEB_FETCHER_PROFILE_BASE_DIR;
            else process.env.WEB_FETCHER_PROFILE_BASE_DIR = prevProfileDir;
            await mcpClient.close().catch(() => {});
            await mcpServer.close().catch(() => {});
        }

        // External Chrome process MUST remain alive after dispose() and detach
        assert.equal(proc.exitCode, null, "dispose() must never terminate external Chrome process");
    },
);

test("skips a partially-hung page that replies to its first init command then stalls on remaining commands", async () => {
    const sockets = new Set();
    let detachedSentUpstream = 0;
    const srv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    srv.on("upgrade", (req, sock) => {
        sockets.add(sock);
        const key = req.headers["sec-websocket-key"];
        const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);

        const sendFrame = (obj) => {
            const payload = Buffer.from(JSON.stringify(obj), "utf8");
            const len = payload.length;
            const header = len < 126
                ? Buffer.from([0x81, len])
                : Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]);
            if (!sock.destroyed && sock.writable) sock.write(Buffer.concat([header, payload]));
        };

        let buf = Buffer.alloc(0);
        let partialReplied = false;
        sock.on("data", chunk => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length >= 2) {
                const opcode = buf[0] & 0x0f;
                const masked = (buf[1] & 0x80) !== 0;
                let len = buf[1] & 0x7f;
                let off = 2;
                if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
                const mlen = masked ? 4 : 0;
                if (buf.length < off + mlen + len) return;
                const mask = masked ? buf.subarray(off, off + 4) : null;
                const payload = Buffer.from(buf.subarray(off + mlen, off + mlen + len));
                buf = buf.subarray(off + mlen + len);
                if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                if (opcode !== 0x1) continue;
                const msg = JSON.parse(payload.toString("utf8"));

                if (!msg.sessionId) {
                    if (msg.method === "Browser.getVersion") {
                        sendFrame({ id: msg.id, result: { product: "Chrome/159.0.0.0", userAgent: "Chrome/159.0.0.0" } });
                    } else if (msg.method === "Target.setAutoAttach") {
                        sendFrame({
                            method: "Target.attachedToTarget",
                            params: {
                                sessionId: "S_PARTIAL_HANG",
                                targetInfo: { targetId: "T_PARTIAL", type: "page", title: "Partial Hang", url: "https://slow.example/hang?secret=1", attached: true, browserContextId: "BC1" },
                                waitingForDebugger: false,
                            },
                        });
                        sendFrame({ id: msg.id, result: {} });
                    } else if (msg.method === "Target.detachFromTarget") {
                        detachedSentUpstream++;
                        sendFrame({ method: "Target.detachedFromTarget", params: { sessionId: msg.params?.sessionId, targetId: "T_PARTIAL" } });
                        sendFrame({ id: msg.id, result: {} });
                    } else {
                        sendFrame({ id: msg.id, result: {} });
                    }
                    continue;
                }

                // Reply ONLY to the very first init command on S_PARTIAL_HANG, then stall all remaining commands
                if (msg.sessionId === "S_PARTIAL_HANG" && !partialReplied) {
                    partialReplied = true;
                    sendFrame({ id: msg.id, sessionId: msg.sessionId, result: {} });
                }
            }
        });
        sock.on("close", () => sockets.delete(sock));
        sock.on("error", () => {});
    });
    await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(() => closeServer(srv, sockets));
    const port = srv.address().port;

    const t0 = Date.now();
    const conn = await connectControlledCdp({
        endpoint: `ws://127.0.0.1:${port}/devtools/browser/partial-hang`,
        timeoutMs: 4000,
        initPageGraceMs: 350,
    });
    const elapsed = Date.now() - t0;
    try {
        assert.ok(elapsed < 2200, `partial-hang page must be skipped within grace window, got ${elapsed}ms`);
        assert.equal(conn.diagnostics.skippedTargets.length, 1);
        assert.equal(conn.diagnostics.skippedTargets[0].url, "https://slow.example/hang");
        assert.equal(detachedSentUpstream, 1);
    } finally {
        await conn.dispose();
    }
});

test("enforces RFC 6455 frame validation (rejects RSV1 and >125B ping) and handles fragmented frames", async () => {
    const sockets = new Set();
    let serverSawUpstreamCloseOnBadRsv = false;
    let serverSawUpstreamCloseOnBigPing = false;
    let serverSawPongOnBigPing = false;
    let mode = "bad-rsv";

    const srv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    srv.on("upgrade", (req, sock) => {
        sockets.add(sock);
        const key = req.headers["sec-websocket-key"];
        const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        const curMode = mode;
        const markClosed = () => {
            if (curMode === "bad-rsv") serverSawUpstreamCloseOnBadRsv = true;
            if (curMode === "big-ping") serverSawUpstreamCloseOnBigPing = true;
        };
        sock.on("end", () => {
            markClosed();
            sock.destroy();
        });
        sock.on("close", () => {
            sockets.delete(sock);
            markClosed();
        });
        sock.on("error", () => {});

        if (curMode === "bad-rsv") {
            // Drain incoming close frame so Node emits "end"/"close" on half-open upgrade socket
            sock.resume();
            // Send illegal RSV1=1 (0xC1) frame immediately after 101 (also exercises upgrade head coalescing)
            sock.write(Buffer.from([0xc1, 0x02, 0x7b, 0x7d]));
        } else if (curMode === "big-ping") {
            // Send illegal 200-byte Ping control frame (>125 bytes violates RFC 6455 §5.5)
            sock.on("data", chunk => {
                if (chunk.length >= 2 && (chunk[0] & 0x0f) === 0x0a) serverSawPongOnBigPing = true;
            });
            const payload = Buffer.alloc(200, 0x41);
            sock.write(Buffer.concat([Buffer.from([0x89, 126, 0x00, 200]), payload]));
        } else if (curMode === "fragmented") {
            // Send valid 2-fragment Browser.getVersion response after receiving request
            let buf = Buffer.alloc(0);
            sock.on("data", chunk => {
                buf = Buffer.concat([buf, chunk]);
                while (buf.length >= 2) {
                    const opcode = buf[0] & 0x0f;
                    const masked = (buf[1] & 0x80) !== 0;
                    let len = buf[1] & 0x7f;
                    let off = 2;
                    if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
                    const mlen = masked ? 4 : 0;
                    if (buf.length < off + mlen + len) return;
                    const mask = masked ? buf.subarray(off, off + 4) : null;
                    const payload = Buffer.from(buf.subarray(off + mlen, off + mlen + len));
                    buf = buf.subarray(off + mlen + len);
                    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                    if (opcode !== 0x1) continue;
                    const msg = JSON.parse(payload.toString("utf8"));
                    const body = msg.method === "Browser.getVersion"
                        ? JSON.stringify({ id: msg.id, result: { product: "Chrome/159.0.0.0", userAgent: "Chrome/159.0.0.0" } })
                        : JSON.stringify({ id: msg.id, result: {} });
                    const raw = Buffer.from(body, "utf8");
                    const mid = Math.max(1, Math.floor(raw.length / 2));
                    const p1 = raw.subarray(0, mid);
                    const p2 = raw.subarray(mid);
                    // Fragment 1: FIN=0, opcode=0x1; Fragment 2: FIN=1, opcode=0x0
                    sock.write(Buffer.concat([Buffer.from([0x01, p1.length]), p1, Buffer.from([0x80, p2.length]), p2]));
                }
            });
        }
    });
    await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(() => closeServer(srv, sockets));
    const port = srv.address().port;

    mode = "bad-rsv";
    await assert.rejects(() => connectControlledCdp({ endpoint: `ws://127.0.0.1:${port}/devtools/browser/rsv`, timeoutMs: 2500 }));
    await new Promise(r => setTimeout(r, 120));
    assert.equal(serverSawUpstreamCloseOnBadRsv, true, "illegal RSV1 frame must close upstream connection");

    mode = "big-ping";
    await assert.rejects(() => connectControlledCdp({ endpoint: `ws://127.0.0.1:${port}/devtools/browser/ping`, timeoutMs: 2500 }));
    await new Promise(r => setTimeout(r, 120));
    assert.equal(serverSawUpstreamCloseOnBigPing, true, "illegal >125B Ping control frame must close upstream connection");
    assert.equal(serverSawPongOnBigPing, false, "must never echo illegal >125B Ping as Pong");

    mode = "fragmented";
    const conn = await connectControlledCdp({ endpoint: `ws://127.0.0.1:${port}/devtools/browser/frag`, timeoutMs: 3000 });
    try {
        assert.equal(conn.browser.isConnected(), true);
    } finally {
        await conn.dispose();
    }
});
