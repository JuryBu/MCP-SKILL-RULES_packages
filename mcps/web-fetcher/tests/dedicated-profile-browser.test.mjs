import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

async function renderFixture() {
    const action = location.pathname;
    const save = action === "/login";
    const clear = action === "/logout";
    if (save) {
        document.cookie = "theme=peach; Max-Age=1800; Path=/";
        localStorage.setItem("userPreference", "spring");
    } else if (clear) {
        document.cookie = "theme=; Max-Age=0; Path=/";
        localStorage.removeItem("userPreference");
    }
    const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open("wf23-app", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("records");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    const hasRecord = await new Promise((resolve, reject) => {
        const transaction = database.transaction("records", "readwrite");
        const store = transaction.objectStore("records");
        if (save) store.put("own record", "flag");
        if (clear) store.delete("flag");
        const record = store.get("flag");
        transaction.oncomplete = () => resolve(record.result === "own record");
        transaction.onabort = () => reject(transaction.error);
    });
    database.close();
    const values = [document.cookie.includes("theme=peach"), localStorage.getItem("userPreference") === "spring", hasRecord];
    const state = values.every(Boolean) ? "FIXTUREACTIVE" : values.some(Boolean) ? "PARTIAL" : "SIGNEDOUT";
    document.querySelector("article").textContent = state + " " + "Local fixture for testing a browser restart without an external account. ".repeat(6);
    document.body.id = "ready";
    await fetch("/ready/" + state);
}

function fixtureServer(events) {
    const waiting = new Set();
    return http.createServer((request, response) => {
        response.setHeader("Cache-Control", "no-store");
        if (request.url === "/barrier") {
            waiting.add(response);
            response.on("close", () => waiting.delete(response));
            return;
        }
        if (request.url.startsWith("/ready/")) {
            events.push(request.url.substring(7));
            response.end("ok");
            for (const pending of waiting) pending.end();
            return;
        }
        if (request.url === "/challenge") {
            response.setHeader("Content-Type", "text/html; charset=utf-8");
            return response.end('<title>Just a moment</title><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script>');
        }
        if (request.url.startsWith("/cdn-cgi/") || request.url === "/favicon.ico") return response.writeHead(204).end();
        const barrier = request.url === "/login" || request.url === "/fresh" ? '<img src="/barrier">' : "";
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end('<!doctype html><title>Not a real account</title><body>' + barrier +
            '<article></article><script>(' + renderFixture.toString() + ')()</script></body>');
    });
}

async function independentReopen() {
    const compiled = process.env.WEB_FETCHER_TEST_BUILD === "dist";
    const load = name => import(compiled ? "./dist/" + name + ".js" : "./src/" + name + ".ts");
    const { default: strict } = await import("node:assert/strict");
    const { chromium } = await import("playwright");
    const { Client: FixtureClient } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { McpServer: FixtureServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { InMemoryTransport: Transport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { registerAllLazyTools } = await load("tool-schemas");
    const { humanBrowserManager } = await load("human-browser/manager");
    let state = "";
    for await (const data of process.stdin) state += data;
    const { reference, origin, expectation, flags } = JSON.parse(state);
    strict.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const launch = chromium.launchPersistentContext.bind(chromium);
    chromium.launchPersistentContext = async (directory, settings) => {
        strict.equal(settings.headless, true);
        const current = await launch(directory, { ...settings, args: [...settings.args, ...flags], serviceWorkers: "block" });
        if (!compiled) await current.addInitScript(() => {
            Object.defineProperty(window, "__name", { value: target => target, configurable: true });
        });
        await current.route("**/*", route => {
            const url = route.request().url();
            if (url === "https://mail.google.com/") return route.fulfill({ status: 302, headers: { location: origin + "/state" } });
            return url.startsWith(origin + "/") ? route.continue() : route.abort();
        });
        return current;
    };
    const app = new FixtureServer({ name: "reopened", version: "1" });
    const { installToolConcurrency } = await load("tool-concurrency");
    installToolConcurrency(app);
    registerAllLazyTools(app);
    const client = new FixtureClient({ name: "independent", version: "1" });
    const [outbound, inbound] = Transport.createLinkedPair();
    await app.connect(inbound);
    await client.connect(outbound);
    try {
        const reply = await client.callTool({ name: "web_human_browser_open", arguments: reference });
        strict.notEqual(reply.structuredContent?.ok, false);
        const info = JSON.parse(reply.content[0].text.split("\n⏱")[0]);
        const { humanSessionId } = info;
        strict.equal(info.accountVerified, false);
        const page = humanBrowserManager.getPage(humanSessionId, info.pages[0].pageId, reference.ownerId);
        await page.waitForSelector("#ready");
        strict.equal((await page.textContent("article")).split(" ")[0], expectation);
        const close = await client.callTool({ name: "web_human_browser_close", arguments: { ownerId: reference.ownerId, humanSessionId } });
        strict.equal(JSON.parse(close.content[0].text.split("\n⏱")[0]).closed, true);
        console.log("reopen:" + expectation);
    } finally {
        await humanBrowserManager.closeAll();
        await client.close();
        await app.close();
    }
}

function jsonResult(result) {
    assert.notEqual(result.isError, true);
    assert.notEqual(result.structuredContent?.ok, false, result.structuredContent?.error?.code);
    return JSON.parse(result.content[0].text.split("\n⏱")[0]);
}

test("dedicated Google mode: native login command, same system browser, private MCP registration, restart and logout on loopback", {
    skip: process.env.WEB_FETCHER_LIVE_LOGIN_TEST !== "1", timeout: 225000,
}, async context => {
    const compiled = process.env.WEB_FETCHER_TEST_BUILD === "dist";
    const load = name => import(new URL(compiled ? "../dist/" + name + ".js" : "../src/" + name + ".ts", import.meta.url));
    const parent = os.tmpdir();
    const root = fs.mkdtempSync(path.join(parent, "wf-dedicated-live-"));
    const base = path.join(root, "private");
    process.env.WEB_FETCHER_PROFILE_BASE_DIR = base;
    for (const key of ["TEMP", "TMP", "TMPDIR"]) process.env[key] = root;
    const events = [];
    const fixture = fixtureServer(events);
    const launched = new Set();
    const directories = [];
    let manager;
    let client;
    let server;
    context.after(async () => {
        await manager?.closeAll();
        for (const child of launched) {
            if (child.exitCode === null && child.signalCode === null) {
                const done = once(child, "exit");
                child.kill();
                await done;
            }
        }
        await client?.close();
        await server?.close();
        fixture.closeAllConnections();
        fixture.close();
        assert.equal(path.dirname(root), parent);
        assert.match(path.basename(root), /^wf-dedicated-live-/);
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        assert.equal(fs.existsSync(root), false);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const origin = "http://127.0.0.1:" + fixture.address().port;
    const constants = await load("constants");
    assert.equal(constants.BROWSER_PROFILES_BASE_DIR, base);
    fs.mkdirSync(base, { recursive: true });
    const shared = [constants.COOKIES_BACKUP_FILE, constants.LOCALSTORAGE_BACKUP_FILE];
    for (const file of shared) {
        assert.equal(path.dirname(file), base);
        fs.writeFileSync(file, file === shared[0] ? "[]\n" : "{}\n");
    }
    const saved = shared.map(file => [fs.readFileSync(file, "utf8"), fs.statSync(file).mtimeMs]);
    const { registerAllLazyTools } = await load("tool-schemas");
    const { installToolConcurrency } = await load("tool-concurrency");
    const { listBackgroundTasks } = await load("background-tasks");
    const { sessionManager } = await load("session");
    manager = (await load("human-browser/manager")).humanBrowserManager;
    const openOwned = manager.open.bind(manager);
    let fallbackAttempts = 0;
    context.mock.method(manager, "open", params => {
        if (params.dedicatedProfile !== "google") {
            fallbackAttempts++;
            throw new Error("ordinary window forbidden by fixture");
        }
        return openOwned(params);
    });
    const { chromium } = await import("playwright");
    const { findChromePath } = await load("chrome-helper");
    const executable = findChromePath();
    assert.ok(executable);
    const flags = ["--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"];
    const spawn = childProcess.spawn.bind(childProcess);
    const launch = chromium.launchPersistentContext.bind(chromium);
    async function restart(reference, expectation) {
        const child = spawn(process.execPath, [...(compiled ? [] : ["--import", "tsx"]), "--input-type=module", "-e",
            "await (" + independentReopen.toString() + ")()"], { windowsHide: true, timeout: 54000 });
        launched.add(child);
        const done = once(child, "close");
        let output = "";
        let error = "";
        child.stdout.on("data", data => { output += data; });
        child.stderr.on("data", data => { error += data; });
        child.stdin.end(JSON.stringify({ reference, origin, expectation, flags }));
        const [code] = await done;
        assert.equal(code, 0, error.replace(/wf_google_[a-f0-9]{32}/g, "[reference]"));
        assert.equal(output.trim(), "reopen:" + expectation);
    }
    let entry = "/login";
    let target = "https://mail.google.com/";
    context.mock.method(childProcess, "spawn", (file, args, options) => {
        if (file !== executable || args.includes("--remote-debugging-pipe")) return spawn(file, args, options);
        assert.equal(args.at(-1), target);
        assert.ok(!args.some(arg => arg.startsWith("--remote-debugging")));
        const dir = args.find(arg => arg.startsWith("--user-data-dir=")).substring("--user-data-dir=".length);
        assert.ok(dir.startsWith(path.join(fs.realpathSync.native(base), "dedicated-profiles") + path.sep));
        directories.push(dir);
        const child = spawn(file, [...args.slice(0, -1), ...flags, "--headless=new", "--dump-dom", "--timeout=7000", origin + entry], { ...options, windowsHide: true });
        launched.add(child);
        return child;
    });
    let failNext = false;
    let chooseAccount = false;
    let loseConnection = false;
    let orphan;
    context.mock.method(chromium, "launchPersistentContext", async (dir, settings) => {
        assert.equal(settings.executablePath, executable);
        assert.equal(settings.headless, true);
        assert.ok(directories.includes(dir));
        const current = await launch(dir, { ...settings, args: [...settings.args, ...flags], serviceWorkers: "block" });
        if (loseConnection) {
            orphan = current;
            return { browser: () => ({ isConnected: () => false }), close: async () => { throw new Error("fixture disconnected before PID"); } };
        }
        if (!compiled) await current.addInitScript(() => {
            Object.defineProperty(window, "__name", { value: target => target, configurable: true });
        });
        await current.route("**/*", route => {
            const url = route.request().url();
            if (url === target) {
                if (failNext) {
                    failNext = false;
                    return route.abort();
                }
                return route.fulfill({ status: 302, headers: { location: origin + "/state" } });
            }
            if (chooseAccount && url.startsWith("https://accounts.google.com/")) {
                return route.fulfill({ status: 200, contentType: "text/html", body: "<title>Local challenge fixture</title><script>history.replaceState(null, '', '/v3/signin/accountchooser?continue=NOT_PUBLIC')</script>" });
            }
            return url.startsWith(origin + "/") ? route.continue() : route.abort();
        });
        return current;
    });
    client = new Client({ name: "isolated-fixture", version: "1" });
    server = new McpServer({ name: "fixture", version: "1" });
    installToolConcurrency(server);
    registerAllLazyTools(server);
    const [outbound, inbound] = InMemoryTransport.createLinkedPair();
    await server.connect(inbound);
    await client.connect(outbound);
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 33);
    assert.ok(tools.find(tool => tool.name === "web_login_browser").inputSchema.properties.dedicatedProfile);
    assert.ok(tools.find(tool => tool.name === "web_human_browser_open").inputSchema.properties.profileRef);
    const call = (name, args) => client.callTool({ name, arguments: args });
    const ownerId = "local-integration-fixture";
    const user = { ownerId, dedicatedProfile: "google" };
    const login = async () => {
        const loginParams = target === "https://mail.google.com/" ? user : { ...user, startUrl: target };
        const pending = (await call("web_login_browser", loginParams)).structuredContent;
        assert.ok(pending.taskId);
        assert.match(pending.profileRef, /^wf_google_[0-9a-f]{32}$/);
        const other = await call("web_login_browser", { taskId: pending.taskId, ownerId: "another" });
        assert.equal(other.structuredContent.error.code, "LOGIN_TASK_NOT_FOUND");
        const finish = await call("web_login_browser", { taskId: pending.taskId, ownerId, waitSeconds: 32 });
        assert.equal(finish.structuredContent.ok, true, finish.structuredContent.error?.code);
        assert.equal(finish.structuredContent.accountVerified, false);
        assert.equal(finish.structuredContent.profileRef, pending.profileRef);
        assert.deepEqual(finish.structuredContent.reopen, { ...loginParams, profileRef: pending.profileRef, headless: true });
        return finish.structuredContent.reopen;
    };
    const open = async (params, state) => {
        const response = await call("web_human_browser_open", params);
        const info = jsonResult(response);
        assert.equal(info.accountVerified, false);
        assert.equal(info.storageSync, "disabled");
        assert.equal(info.desktopSessionId, undefined);
        assert.equal(info.storageSnapshot, undefined);
        assert.equal(JSON.stringify(response).includes(params.profileRef), false);
        const reference = { ownerId, humanSessionId: info.humanSessionId };
        const pageId = info.pages[0].pageId;
        const page = manager.getPage(info.humanSessionId, pageId, ownerId);
        await page.waitForSelector("body#ready");
        assert.equal((await page.textContent("article")).split(" ")[0], state);
        return { reference, pageId, page };
    };
    const close = async reference => {
        const result = jsonResult(await call("web_human_browser_close", reference));
        assert.equal(result.closed, true);
        assert.equal(result.profileRetained, true);
        assert.equal(result.storageSync, "disabled");
    };
    const credentials = await login();
    assert.equal(events.at(-1), "FIXTUREACTIVE");
    const first = await open({ ...credentials, headless: undefined }, "FIXTUREACTIVE");
    const busy = await call("web_human_browser_open", credentials);
    assert.equal(busy.structuredContent.error.code, "PROFILE_BUSY");
    const detach = await call("web_human_browser_detach", first.reference);
    assert.equal(detach.structuredContent.error.code, "PROFILE_DETACH_UNSUPPORTED");
    const registered = jsonResult(await call("web_human_browser_register_page", { ...first.reference, pageId: first.pageId }));
    const { sessionId, pageOwnerId } = registered;
    assert.ok(pageOwnerId && pageOwnerId !== ownerId);
    const list = JSON.stringify(await call("web_list_sessions", { includeAllOwners: true, ownerId: "another" }));
    for (const privateString of [sessionId, pageOwnerId, first.reference.humanSessionId, origin, credentials.profileRef]) {
        assert.equal(list.includes(privateString), false);
    }
    const pipeline = { sessionId, steps: [{ action: "content" }], keepSession: true, compact: "full" };
    const denied = await call("web_pipeline", { ...pipeline, ownerId });
    assert.equal(JSON.stringify(denied).includes("FIXTUREACTIVE"), false);
    const content = await call("web_pipeline", { ...pipeline, ownerId: pageOwnerId });
    assert.match(content.content.map(block => block.text).join(""), /FIXTUREACTIVE/);
    await first.page.goto(origin + "/challenge");
    const challenge = await call("web_pipeline", { ...pipeline, ownerId: pageOwnerId, humanAssistance: "auto" });
    assert.notEqual(challenge.isError, true);
    assert.equal(challenge.structuredContent?.error?.code, "challenge_required", challenge.content[0].text.slice(0, 150));
    assert.equal(challenge.structuredContent.pageAccess.taskId, undefined);
    assert.equal(challenge.structuredContent.pageAccess.url, "");
    assert.equal(listBackgroundTasks("human-verification", pageOwnerId).length, 0);
    assert.equal(directories.length, 1);
    const replacement = await first.page.context().newPage();
    await first.page.close();
    await replacement.goto(origin + "/state");
    await replacement.waitForSelector("#ready");
    assert.match(await replacement.textContent("article"), /^FIXTUREACTIVE/);
    await close(first.reference);
    assert.equal(sessionManager.get(sessionId, pageOwnerId), null);
    loseConnection = true;
    try {
        const lost = await call("web_human_browser_open", credentials);
        assert.equal(lost.structuredContent?.error.code, "PROFILE_BROWSER_FAILED");
        assert.equal(orphan.browser().isConnected(), true);
        loseConnection = false;
        const conflict = await call("web_human_browser_open", credentials);
        assert.equal(conflict.structuredContent?.error?.code, "PROFILE_BUSY");
    } finally {
        loseConnection = false;
        await orphan?.close();
    }
    await restart(credentials, "FIXTUREACTIVE");
    chooseAccount = true;
    const choice = jsonResult(await call("web_human_browser_open", { ...credentials, startUrl: "https://accounts.google.com/" }));
    assert.equal(choice.accountVerified, false);
    assert.equal(choice.pages[0].landing, "account-selection");
    assert.equal(choice.pages[0].url, "https://accounts.google.com");
    assert.doesNotMatch(JSON.stringify(choice), /NOT_PUBLIC|Local challenge fixture/);
    const chooseRef = { ownerId, humanSessionId: choice.humanSessionId };
    const signIn = jsonResult(await call("web_human_browser_register_page", { ...chooseRef, pageId: choice.pages[0].pageId }));
    const blocked = await call("web_pipeline", { ...pipeline, sessionId: signIn.sessionId, ownerId: signIn.pageOwnerId });
    assert.equal(blocked.structuredContent.error.code, "login_required");
    assert.equal(blocked.structuredContent.pageAccess.landing, "account-selection");
    assert.doesNotMatch(JSON.stringify(blocked), /NOT_PUBLIC|Local challenge fixture|web_human_verification/);
    await close(chooseRef);
    chooseAccount = false;
    failNext = true;
    const failed = await call("web_human_browser_open", credentials);
    assert.equal(failed.structuredContent.error.code, "PROFILE_BROWSER_FAILED");
    const afterRestart = await open(credentials, "FIXTUREACTIVE");
    await afterRestart.page.goto(origin + "/logout");
    await afterRestart.page.waitForSelector("#ready");
    assert.match(await afterRestart.page.textContent("article"), /^SIGNEDOUT/);
    await close(afterRestart.reference);
    await restart(credentials, "SIGNEDOUT");
    entry = "/fresh";
    target = "https://mail.google.com/mail/u/1/";
    const fresh = await login();
    assert.notEqual(credentials.profileRef, fresh.profileRef);
    assert.notEqual(directories[0], directories[1]);
    assert.equal(events.at(-1), "SIGNEDOUT");
    assert.equal(fresh.startUrl, target);
    const unused = await open(fresh, "SIGNEDOUT");
    await close(unused.reference);
    assert.deepEqual(shared.map(file => [fs.readFileSync(file, "utf8"), fs.statSync(file).mtimeMs]), saved);
    assert.equal(manager.sessions.size, 0);
    assert.equal(fallbackAttempts, 0);
    assert.equal(sessionManager.list(undefined, { includeAllOwners: true }).length, 0);
    context.diagnostic("loopback " + (compiled ? "dist" : "src") + ": 33 lazy MCP tools; native command and new Node processes preserve three stores; private page, strong challenge with zero normal windows, simulated account selection, failure recovery, explicit logout, new profile, unchanged shared data and zero sessions");
});
