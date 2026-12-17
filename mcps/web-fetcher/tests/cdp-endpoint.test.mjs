import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
    CdpAttachError,
    defaultUserDataDirForChannel,
    formatCdpAttachErrorResult,
    readDevToolsActivePortFile,
    resolveCdpEndpoint,
    sanitizeCdpEndpointForDisplay,
    sanitizeTargetUrlForDiagnostics,
} from "../src/cdp-endpoint.ts";

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "wf-cdp-endpoint-test-"));
const servers = new Set();

after(async () => {
    for (const srv of servers) {
        await new Promise(resolve => srv.close(resolve));
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
});

async function startServer(handler) {
    const srv = http.createServer(handler);
    servers.add(srv);
    await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
    return { srv, port: srv.address().port };
}

async function getUnusedPort() {
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

test("rejects missing target params without blind scanning", async () => {
    await assert.rejects(
        () => resolveCdpEndpoint({}),
        (err) => err instanceof CdpAttachError && err.details.code === "INVALID_PARAMS",
    );
});

test("rejects conflicting endpoint port and explicit port param", async () => {
    await assert.rejects(
        () => resolveCdpEndpoint({ endpoint: "ws://127.0.0.1:9222/devtools/browser/abc", port: 9223 }),
        (err) => err instanceof CdpAttachError && err.details.code === "INVALID_PARAMS",
    );
    await assert.rejects(
        () => resolveCdpEndpoint({ endpoint: "http://127.0.0.1:9222", port: 9223 }),
        (err) => err instanceof CdpAttachError && err.details.code === "INVALID_PARAMS",
    );
    await assert.rejects(
        () => resolveCdpEndpoint({ endpoint: "chrome", browser: "msedge" }),
        (err) => err instanceof CdpAttachError && err.details.code === "INVALID_PARAMS",
    );
});

test("resolves cross-platform default userDataDir honoring CHROME_CONFIG_HOME > XDG_CONFIG_HOME on Linux", () => {
    assert.equal(
        defaultUserDataDirForChannel("chrome", "win32", { LOCALAPPDATA: "C:\\FakeLocal" }),
        path.join("C:\\FakeLocal", "Google", "Chrome", "User Data"),
    );
    assert.equal(
        defaultUserDataDirForChannel("msedge", "win32", { LOCALAPPDATA: "C:\\FakeLocal" }),
        path.join("C:\\FakeLocal", "Microsoft", "Edge", "User Data"),
    );
    assert.equal(
        defaultUserDataDirForChannel("chrome", "darwin", { HOME: "/Users/demo" }),
        path.join("/Users/demo", "Library", "Application Support", "Google", "Chrome"),
    );
    assert.equal(
        defaultUserDataDirForChannel("chrome", "linux", {
            HOME: "/home/demo",
            XDG_CONFIG_HOME: "/tmp/xdg",
        }),
        path.join("/tmp/xdg", "google-chrome"),
    );
    assert.equal(
        defaultUserDataDirForChannel("chrome", "linux", {
            HOME: "/home/demo",
            XDG_CONFIG_HOME: "/tmp/xdg",
            CHROME_CONFIG_HOME: "/tmp/chrome-cfg",
        }),
        path.join("/tmp/chrome-cfg", "google-chrome"),
    );
});

test("resolves legacy HTTP /json/version endpoint with defaultSyncStorage=true", async () => {
    const { port } = await startServer((req, res) => {
        if (req.url === "/json/version") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/legacy-uuid-12345678` }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    const resolved = await resolveCdpEndpoint({ port });
    assert.equal(resolved.connectionMode, "legacy-http");
    assert.equal(resolved.wsEndpoint, `ws://127.0.0.1:${port}/devtools/browser/legacy-uuid-12345678`);
    assert.equal(resolved.displayEndpoint, `http://127.0.0.1:${port}`);
    assert.equal(resolved.fromDevToolsActivePort, false);
    assert.equal(resolved.defaultSyncStorage, true);
    assert.equal(resolved.port, port);
});

test("falls back to matching DevToolsActivePort when /json/version returns 404 (Chrome M144+/159 built-in mode)", async () => {
    const { port } = await startServer((_req, res) => {
        res.writeHead(404);
        res.end("Not Found");
    });

    const fakeLocal = path.join(tempRoot, "win-local-404");
    const chromeDir = path.join(fakeLocal, "Google", "Chrome", "User Data");
    await fs.mkdir(chromeDir, { recursive: true });
    await fs.writeFile(
        path.join(chromeDir, "DevToolsActivePort"),
        `${port}\r\n/devtools/browser/e3c87bca-e903-46d7-86dd-c7338e35e817\r\n`,
        "utf8",
    );

    const resolved = await resolveCdpEndpoint({
        port,
        platform: "win32",
        env: { LOCALAPPDATA: fakeLocal },
    });
    assert.equal(resolved.connectionMode, "devtools-active-port");
    assert.equal(resolved.wsEndpoint, `ws://127.0.0.1:${port}/devtools/browser/e3c87bca-e903-46d7-86dd-c7338e35e817`);
    assert.equal(resolved.displayEndpoint, `ws://127.0.0.1:${port}/devtools/browser/e3c87bca...`);
    assert.equal(resolved.channel, "chrome");
    assert.equal(resolved.fromDevToolsActivePort, true);
    assert.equal(resolved.defaultSyncStorage, false);
});

test("returns HTTP_DISCOVERY_UNAVAILABLE when /json/version returns 404 and no matching DevToolsActivePort port exists", async () => {
    const { port } = await startServer((_req, res) => {
        res.writeHead(404);
        res.end();
    });

    const fakeLocal = path.join(tempRoot, "win-local-mismatch");
    const chromeDir = path.join(fakeLocal, "Google", "Chrome", "User Data");
    await fs.mkdir(chromeDir, { recursive: true });
    // Mismatched port in DevToolsActivePort must NOT be silently substituted!
    await fs.writeFile(
        path.join(chromeDir, "DevToolsActivePort"),
        `${port + 1}\n/devtools/browser/other-uuid\n`,
        "utf8",
    );

    await assert.rejects(
        () => resolveCdpEndpoint({ port, platform: "win32", env: { LOCALAPPDATA: fakeLocal } }),
        (err) => err instanceof CdpAttachError && err.details.code === "HTTP_DISCOVERY_UNAVAILABLE",
    );
});

test("resolves explicit browser channel and userDataDir from DevToolsActivePort with defaultSyncStorage=false", async () => {
    const dir = path.join(tempRoot, "custom-profile");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "DevToolsActivePort"), "9222\n/devtools/browser/11223344-5566-7788-9900-aabbccddeeff\n", "utf8");

    const fromDir = await resolveCdpEndpoint({ userDataDir: dir });
    assert.equal(fromDir.connectionMode, "devtools-active-port");
    assert.equal(fromDir.port, 9222);
    assert.equal(fromDir.defaultSyncStorage, false);
    assert.equal(fromDir.displayEndpoint, "ws://127.0.0.1:9222/devtools/browser/11223344...");

    // browser + port hits legacy HTTP /json/version first (equivalent to endpoint="http://..." + browser)
    const { port: legacyPort } = await startServer((req, res) => {
        if (req.url === "/json/version") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${legacyPort}/devtools/browser/combo-legacy` }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    const comboLegacy = await resolveCdpEndpoint({ browser: "chrome", port: legacyPort });
    assert.equal(comboLegacy.connectionMode, "legacy-http");
    assert.equal(comboLegacy.defaultSyncStorage, false);

    // Mismatched explicit port with userDataDir on a 404 server is rejected without substituting port 9222
    const { port: port404 } = await startServer((_req, res) => { res.writeHead(404); res.end(); });
    await assert.rejects(
        () => resolveCdpEndpoint({ userDataDir: dir, port: port404 }),
        (err) => err instanceof CdpAttachError && err.details.code === "HTTP_DISCOVERY_UNAVAILABLE",
    );
});

test("validates malformed DevToolsActivePort files as DEVTOOLS_ACTIVE_PORT_INVALID", async () => {
    const emptyDir = path.join(tempRoot, "bad-empty");
    await fs.mkdir(emptyDir, { recursive: true });
    await fs.writeFile(path.join(emptyDir, "DevToolsActivePort"), "   \n", "utf8");
    await assert.rejects(
        () => readDevToolsActivePortFile(emptyDir),
        (err) => err instanceof CdpAttachError && err.details.code === "DEVTOOLS_ACTIVE_PORT_INVALID",
    );

    const badPortDir = path.join(tempRoot, "bad-port");
    await fs.mkdir(badPortDir, { recursive: true });
    await fs.writeFile(path.join(badPortDir, "DevToolsActivePort"), "not-a-port\n/devtools/browser/abc\n", "utf8");
    await assert.rejects(
        () => readDevToolsActivePortFile(badPortDir),
        (err) => err instanceof CdpAttachError && err.details.code === "DEVTOOLS_ACTIVE_PORT_INVALID",
    );
});

test("resolves direct ws:// endpoint as direct-ws with defaultSyncStorage=false and reports unreachable port cleanly", async () => {
    const ws = await resolveCdpEndpoint({
        endpoint: "ws://127.0.0.1:9222/devtools/browser/abcdef01-2345-6789-abcd-ef0123456789?token=secret",
    });
    assert.equal(ws.connectionMode, "direct-ws");
    assert.equal(ws.defaultSyncStorage, false);
    assert.equal(ws.fromDevToolsActivePort, false);
    assert.equal(ws.displayEndpoint, "ws://127.0.0.1:9222/devtools/browser/abcdef01...");
    assert.ok(!ws.displayEndpoint.includes("secret"));

    const deadPort = await getUnusedPort();
    await assert.rejects(
        () => resolveCdpEndpoint({ port: deadPort }),
        (err) => err instanceof CdpAttachError && err.details.code === "ENDPOINT_UNREACHABLE",
    );
});

test("sanitizes endpoints/target URLs and formats structured Markdown errors without isError=true", () => {
    assert.equal(
        sanitizeCdpEndpointForDisplay("ws://user:pass@127.0.0.1:9222/devtools/browser/e3c87bca-e903-46d7-86dd-c7338e35e817?key=1#frag"),
        "ws://127.0.0.1:9222/devtools/browser/e3c87bca...",
    );
    assert.equal(
        sanitizeTargetUrlForDiagnostics("https://forum.example.test/t/topic/1001?secret=abc#post_2"),
        "https://forum.example.test/t/topic/1001",
    );
    assert.equal(
        sanitizeTargetUrlForDiagnostics("file:///C:/Users/Alice/Desktop/secret-passwords.pdf"),
        "file:",
    );
    assert.equal(
        sanitizeTargetUrlForDiagnostics("data:text/html;base64,U0VDUkVUX1RPS0VO"),
        "data:",
    );

    const err = new CdpAttachError({
        code: "APPROVAL_TIMEOUT",
        category: "timeout",
        retryable: true,
        message: "Allow remote debugging? 等待浏览器远程调试握手超时（45 秒）。",
        hint: "请切到 Chrome 点击【允许】后重试。",
        channel: "chrome",
        port: 9222,
        connectionMode: "devtools-active-port",
    });
    const formatted = formatCdpAttachErrorResult(err, Date.now() - 12);
    assert.equal("isError" in formatted, false);
    assert.equal(formatted.structuredContent.ok, false);
    assert.equal(formatted.structuredContent.error.code, "APPROVAL_TIMEOUT");
    assert.equal(formatted.structuredContent.error.retryable, true);
    assert.match(formatted.structuredContent.error.message, /Allow remote debugging\?/);
    assert.match(formatted.content[0].text, /APPROVAL_TIMEOUT/);
    assert.match(formatted.content[0].text, /允许/);
});

test("rejects SSRF/cross-host/cross-port webSocketDebuggerUrl from /json/version and prefers freshest DevToolsActivePort across channels", async () => {
    const { port: hijackPort } = await startServer((req, res) => {
        if (req.url === "/json/version") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://evil.attacker.invalid:9999/devtools/browser/hijack" }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await assert.rejects(
        () => resolveCdpEndpoint({ port: hijackPort }),
        (err) => err instanceof CdpAttachError && err.details.code === "PROTOCOL_ERROR",
    );

    // Multi-channel same-port fallback: stale chrome DevToolsActivePort must NOT shadow fresher msedge DevToolsActivePort
    const { port: dualPort } = await startServer((_req, res) => {
        res.writeHead(404);
        res.end();
    });
    const fakeLocal = path.join(tempRoot, "local-multi-channel");
    const chromeDir = path.join(fakeLocal, "Google", "Chrome", "User Data");
    const edgeDir = path.join(fakeLocal, "Microsoft", "Edge", "User Data");
    await fs.mkdir(chromeDir, { recursive: true });
    await fs.mkdir(edgeDir, { recursive: true });
    const chromeFile = path.join(chromeDir, "DevToolsActivePort");
    const edgeFile = path.join(edgeDir, "DevToolsActivePort");
    await fs.writeFile(chromeFile, `${dualPort}\n/devtools/browser/stale-chrome-id\n`, "utf8");
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(chromeFile, past, past);
    await fs.writeFile(edgeFile, `${dualPort}\n/devtools/browser/fresh-edge-id\n`, "utf8");

    const resolved = await resolveCdpEndpoint({ port: dualPort, platform: "win32", env: { LOCALAPPDATA: fakeLocal } });
    assert.equal(resolved.channel, "msedge");
    assert.match(resolved.wsEndpoint, /fresh-edge-id$/);

    // AbortSignal immediately aborts hung /json/version probe
    const { port: slowPort } = await startServer((_req, _res) => { /* intentionally hang */ });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("caller-cancelled")), 80);
    const t0 = Date.now();
    await assert.rejects(
        () => resolveCdpEndpoint({ port: slowPort, probeTimeoutMs: 5000, signal: ac.signal }),
        (err) => err instanceof CdpAttachError && err.details.code === "CONNECT_TIMEOUT",
    );
    assert.ok(Date.now() - t0 < 1500, "aborted /json/version probe must fail swiftly");
});

test("startHumanVerification refuses implicit single-page fallback when storageSync is disabled and pageId is omitted", async () => {
    const { humanBrowserManager } = await import("../src/human-browser/manager.ts");
    const { startHumanVerification } = await import("../src/assisted-verification.ts");
    const { waitForBackgroundTask } = await import("../src/background-tasks.ts");

    const origDescribe = humanBrowserManager.describe;
    const origGetPage = humanBrowserManager.getPage;
    let getPageCalled = false;
    humanBrowserManager.describe = async (humanSessionId, ownerId) => ({
        humanSessionId,
        ownerId: ownerId ?? "single-page-guard-owner",
        desktopSessionId: "desktop_mock",
        source: "cdp-attach",
        storageSync: "disabled",
        createdAt: Date.now(),
        lastAccess: Date.now(),
        alive: true,
        pages: [{
            humanSessionId,
            pageId: "human_page_private_only",
            url: "https://private-bank.example/",
            alive: true,
        }],
    });
    humanBrowserManager.getPage = () => {
        getPageCalled = true;
        return null;
    };

    try {
        const started = startHumanVerification({
            url: "https://forum.example.test/t/topic/1001",
            ownerId: "single-page-guard-owner",
            humanSessionId: "human_mock_private_only",
        });
        const finalTask = await waitForBackgroundTask(started.id, 5, "single-page-guard-owner");
        assert.ok(finalTask);
        assert.equal(finalTask.status, "error");
        assert.match(String(finalTask.error ?? ""), /pageId/);
        assert.equal(getPageCalled, false, "must never read or attach to the sole remaining private tab when pageId is omitted");
    } finally {
        humanBrowserManager.describe = origDescribe;
        humanBrowserManager.getPage = origGetPage;
    }
});
