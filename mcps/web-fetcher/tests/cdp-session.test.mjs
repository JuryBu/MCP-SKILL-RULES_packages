import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { after, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { mkdtemp, readdir, rmdir } from "node:fs/promises";
import { rmdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const profile = await mkdtemp(path.join(os.tmpdir(), "wf-cdp-test-"));
process.env.WEB_FETCHER_PROFILE_BASE_DIR = profile;
after(async () => {
    assert.deepEqual(await readdir(profile), []);
    await rmdir(profile);
});

const { DesktopManager } = await import("../src/desktop/manager.ts");
const { HumanBrowserManager } = await import("../src/human-browser/manager.ts");
const { boundedPageRead } = await import("../src/desktop/cdp-session.ts");
const { addStorageIssue, mergeStorageSnapshots } = await import("../src/storage-snapshot.ts");
const { sessionManager } = await import("../src/session.ts");
const { CdpAttachError } = await import("../src/cdp-endpoint.ts");
const { runWithRequestContext } = await import("../src/request-context.ts");
const ownerId = "fixture-owner";

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { resolve, promise };
}

function fixture(testContext, mode = "devtools-active-port", cleanupProfile) {
    const counts = { connections: 0, releases: 0, storage: 0, reads: 0, closes: 0 };
    const recordClose = async () => { counts.closes++; };
    const pages = ["chosen", "busy"].map(label => ({
        isClosed: () => false,
        url: () => `https://fixture.invalid/${label}?hidden=PRIVATE-MARKER#PRIVATE-MARKER`,
        title: async () => { counts.reads++; return label; },
        evaluate: async () => { counts.reads++; return {}; },
        close: recordClose,
    }));
    const context = Object.assign(new EventEmitter(), {
        pages: () => pages,
        cookies: async () => { counts.storage++; return []; },
        close: recordClose,
    });
    let connected = true;
    const browser = Object.assign(new EventEmitter(), {
        isConnected: () => connected,
        contexts: () => [context],
        close: recordClose,
    });
    const disconnect = () => {
        if (!connected) return;
        connected = false;
        browser.emit("disconnected");
    };
    const connection = {
        browser, connectionMode: mode, endpoint: "ws://127.0.0.1", port: 12345, defaultSyncStorage: false,
        diagnostics: {
            connectionMode: mode, displayEndpoint: "ws://127.0.0.1", fromDevToolsActivePort: mode === "devtools-active-port",
            skippedTargets: [{ url: "PRIVATE-MARKER", title: "PRIVATE-MARKER", reason: "unresponsive-during-attach" }],
        },
        dispose: async () => { counts.releases++; disconnect(); },
    };
    const connect = async params => {
        counts.connections++;
        assert.equal(params.preserveBrowserDefaults, true);
        return connection;
    };
    const desktop = new DesktopManager(connect);
    const human = new HumanBrowserManager(connect, desktop, cleanupProfile);
    testContext.after(async () => {
        await human.closeAll();
        await desktop.closeAll();
        assert.equal(counts.closes, 0);
        assert.equal(browser.listenerCount("disconnected"), 0);
    });
    return { browser, connection, context, counts, desktop, disconnect, human, pages };
}

for (const mode of ["devtools-active-port", "direct-ws"]) {
    test(`${mode}: one connection, explicit page, no storage or background page access`, async testContext => {
        const { counts, desktop, human, pages } = fixture(testContext, mode);
        const request = mode === "direct-ws" ? { endpoint: "ws://fixture.invalid/devtools/browser/PRIVATE-MARKER" } : { browser: "chrome" };
        const info = await human.attach({ ...request, ownerId });
        const { desktopSessionId, humanSessionId } = info;
        assert.equal(info.storageSync, "disabled");
        assert.equal(info.storageSnapshot, undefined);
        assert.equal(info.diagnostics.skippedTargets.length, 1);
        const windows = await desktop.listWindows(desktopSessionId, ownerId);
        assert.equal(windows.length, 2);
        assert.doesNotMatch(JSON.stringify({ info, windows }), /PRIVATE-MARKER/);
        assert.equal(await desktop.close(desktopSessionId, "other-owner"), false);
        assert.equal(await human.close(humanSessionId, "other-owner"), false);
        await assert.rejects(human.registerPage(humanSessionId, undefined, ownerId), /pageId/);
        await assert.rejects(human.registerPage(humanSessionId, info.pages[0].pageId, "other-owner"), /ownerId/);
        const logged = [];
        const logger = testContext.mock.method(console, "error", (...args) => { logged.push(args.join(" ")); });
        const registered = await human.registerPage(humanSessionId, info.pages[0].pageId, ownerId);
        const desktopPage = await desktop.registerWindow(desktopSessionId, windows[0].windowId, ownerId);
        logger.mock.restore();
        assert.doesNotMatch(logged.join(" "), /PRIVATE-MARKER/);
        assert.ok(!("page" in desktopPage.window));
        assert.equal(sessionManager.get(registered.sessionId, ownerId), pages[0]);
        assert.equal(sessionManager.get(desktopPage.sessionId, ownerId), pages[0]);
        assert.equal(await desktop.close(desktopSessionId, ownerId), true);
        assert.equal(sessionManager.get(desktopPage.sessionId, ownerId), null);
        assert.equal(counts.releases, 0);
        assert.equal(human.getPage(humanSessionId, info.pages[0].pageId, ownerId), pages[0]);
        assert.deepEqual(await Promise.all([human.detach(humanSessionId, ownerId), human.close(humanSessionId, ownerId)]), [true, true]);
        assert.equal(sessionManager.get(registered.sessionId, ownerId), null);
        assert.deepEqual(counts, { connections: 1, releases: 1, storage: 0, reads: 0, closes: 0 });
    });
}

test("standalone desktop owns its transport; a closed page cannot stay registered", async testContext => {
    const { counts, desktop, pages } = fixture(testContext);
    const info = await desktop.connectCdp({ port: 12345, ownerId });
    const { desktopSessionId, windows } = info;
    const registered = await desktop.registerWindow(desktopSessionId, windows[0].windowId, ownerId);
    assert.equal(sessionManager.get(registered.sessionId, ownerId), pages[0]);
    pages.shift();
    const remaining = await desktop.listWindows(desktopSessionId, ownerId);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].windowId, windows[1].windowId);
    assert.equal(sessionManager.get(registered.sessionId, ownerId), null);
    await Promise.all([desktop.close(desktopSessionId, ownerId), desktop.close(desktopSessionId, ownerId)]);
    assert.equal(counts.releases, 1);
    assert.equal(counts.connections, 1);
});

for (const surface of ["human", "desktop"]) {
    test(`${surface}: enumeration error releases unpublished handles`, async testContext => {
        const { context, desktop, human, counts } = fixture(testContext);
        context.pages = () => { throw new Error("synthetic enumeration failure"); };
        await assert.rejects(surface === "human" ? human.attach({ ownerId, port: 12345 }) : desktop.connectCdp({ ownerId, port: 12345 }), /enumeration/);
        assert.equal(counts.releases, 1);
        assert.equal(desktop.sessions.size + human.sessions.size, 0);
    });

    test(`${surface}: late connection after cancellation cannot register over a fresh session`, async testContext => {
        const old = fixture(testContext);
        const fresh = fixture(testContext);
        const controller = new AbortController();
        const delayed = deferred();
        let attempts = 0;
        const connect = async () => ++attempts === 1 ? delayed.promise : fresh.connection;
        const desktop = new DesktopManager(connect);
        const human = new HumanBrowserManager(connect, desktop);
        const attach = params => surface === "human" ? human.attach(params) : desktop.connectCdp(params);
        const params = { ownerId, port: 12345, signal: controller.signal };
        const pending = attach(params);
        controller.abort();
        await assert.rejects(pending, { name: "AbortError" });
        try {
            const next = await attach({ ownerId, port: 12345 });
            delayed.resolve(old.connection);
            await turn();
            assert.equal(attempts, 2);
            assert.equal(old.counts.releases, 1);
            assert.equal(fresh.counts.releases, 0);
            assert.deepEqual([...desktop.sessions.keys()], [next.desktopSessionId]);
            assert.deepEqual([...human.sessions.keys()], surface === "human" ? [next.humanSessionId] : []);
            const windows = await desktop.listWindows(next.desktopSessionId, ownerId);
            const registered = await desktop.registerWindow(next.desktopSessionId, windows[0].windowId, ownerId);
            assert.equal(sessionManager.get(registered.sessionId, ownerId), fresh.pages[0]);
            if (surface === "human") assert.equal((await human.describe(next.humanSessionId, ownerId)).alive, true);
        } finally {
            await human.closeAll();
            await desktop.closeAll();
        }
        assert.equal(fresh.counts.releases, 1);
        assert.equal(desktop.sessions.size + human.sessions.size, 0);
    });
}

test("permission denial survives unchanged, with no second connection or orphan", async testContext => {
    const { desktop } = fixture(testContext);
    const denied = new CdpAttachError({ code: "PERMISSION_DENIED", category: "permission", retryable: false, message: "denied", hint: "stop" });
    let attempts = 0;
    const human = new HumanBrowserManager(async () => { attempts++; throw denied; }, desktop);
    await assert.rejects(human.attach({ port: 12345, ownerId }), error => error === denied);
    assert.equal(attempts, 1);
    assert.equal(desktop.sessions.size + human.sessions.size, 0);
});

test("an expired request cannot start another connection", async testContext => {
    const { counts, desktop } = fixture(testContext);
    await assert.rejects(runWithRequestContext({ ownerId, timeoutMs: 1 }, () => desktop.connectCdp({ ownerId, port: 12345 })),
        error => error.details?.code === "CONNECT_TIMEOUT" || error.code === "request_deadline_exceeded");
    assert.equal(counts.connections, 0);
});

test("public legacy desktop only lists sanitized metadata, including refresh and registration", async testContext => {
    const { connection, desktop, pages, counts } = fixture(testContext, "legacy-http");
    connection.defaultSyncStorage = true;
    const info = await desktop.connectCdp({ ownerId, port: 12345 });
    assert.equal(info.diagnostics.defaultSyncStorage, false);
    assert.equal(info.windows.length, 2);
    assert.equal(info.windows[0].url, "https://fixture.invalid/chosen");
    pages[1].url = () => "https://PRIVATE-MARKER@fixture.invalid/changed?key=PRIVATE-MARKER#PRIVATE-MARKER";
    const windows = await desktop.listWindows(info.desktopSessionId, ownerId);
    assert.equal(windows[1].url, "https://fixture.invalid/changed");
    const registered = await desktop.registerWindow(info.desktopSessionId, windows[0].windowId, ownerId);
    assert.equal(sessionManager.get(registered.sessionId, ownerId), pages[0]);
    assert.doesNotMatch(JSON.stringify({ info, windows, registered }), /PRIVATE-MARKER/);
    assert.equal(sessionManager.list(ownerId)[0].url, "https://fixture.invalid/chosen");
    assert.equal(sessionManager.list("other-owner").length, 0);
    pages[0].url = () => "https://fixture.invalid/next?token=PRIVATE-MARKER#PRIVATE-MARKER";
    const shared = sessionManager.list("other-owner", { includeAllOwners: true });
    assert.equal(shared.find(entry => entry.id === registered.sessionId).url, "https://fixture.invalid/next");
    assert.equal(counts.reads, 0);
    assert.equal(counts.storage, 0);
});

test("one stalled title cannot hold up a healthy managed page or accumulate pending reads", async testContext => {
    const { browser, desktop, pages } = fixture(testContext);
    const stalled = deferred();
    let attempts = 0;
    pages[1].title = () => { attempts++; return stalled.promise; };
    const desktopSessionId = desktop.borrowCdp(browser, ownerId, false);
    const windows = await desktop.listWindows(desktopSessionId, ownerId);
    assert.equal(windows[0].title, "chosen");
    await desktop.listWindows(desktopSessionId, ownerId);
    assert.equal(attempts, 1);
    await desktop.close(desktopSessionId, ownerId);
    stalled.resolve("stale");
    await turn();
    assert.equal(desktop.sessions.size, 0);
});

test("timed-out page metadata becomes available again once the original settles", async () => {
    const page = {};
    const stalled = deferred();
    let calls = 0;
    const read = boundedPageRead(() => ++calls === 1 ? stalled.promise : Promise.resolve("new"), 20);
    assert.equal(await read(page), undefined);
    stalled.resolve("old");
    await turn();
    assert.equal(await read(page), "new");
});

test("unexpected disconnect retires both personal views and all owned aliases", async testContext => {
    const { browser, human, desktop, disconnect, counts } = fixture(testContext);
    const info = await human.attach({ ownerId, port: 12345 });
    const alias = await human.registerPage(info.humanSessionId, info.pages[0].pageId, ownerId);
    disconnect();
    await turn();
    assert.equal(sessionManager.get(alias.sessionId, ownerId), null);
    assert.equal(browser.listenerCount("disconnected"), 0);
    assert.equal(desktop.sessions.size + human.sessions.size, 0);
    assert.equal(counts.releases, 1);
});

test("public legacy port does not grant persistence and never picks the remaining popup", async testContext => {
    const { connection, human, counts, pages } = fixture(testContext, "legacy-http");
    connection.defaultSyncStorage = true;
    const info = await runWithRequestContext({ ownerId, toolName: "web_human_browser_attach" }, () =>
        human.attach({ ownerId, port: 12345, allowStorageSync: true }));
    assert.equal(info.storageSync, "disabled");
    assert.equal(info.diagnostics.defaultSyncStorage, false);
    assert.equal(human.peekStorage(info.humanSessionId, ownerId).savedAt, undefined);
    pages.shift();
    await assert.rejects(human.registerPage(info.humanSessionId, undefined, ownerId), /pageId/);
    await assert.rejects(human.registerPage(info.humanSessionId, info.pages[0].pageId, ownerId));
    assert.equal((await human.describe(info.humanSessionId, ownerId)).pages.length, 1);
    await human.detach(info.humanSessionId, ownerId);
    assert.equal(counts.reads + counts.storage, 0);
});

test("explicit storage opt-out is effective before initial capture and survives close", async testContext => {
    const { connection, human, counts } = fixture(testContext, "legacy-http");
    connection.defaultSyncStorage = true;
    const info = await human.attach({ ownerId, port: 12345, allowStorageSync: false });
    assert.equal(info.storageSync, "disabled");
    assert.equal(human.sessions.get(info.humanSessionId).tracker, undefined);
    await human.close(info.humanSessionId, ownerId);
    assert.equal(counts.storage, 0);
});

test("a borrowed popup is not read, registered or closed", async testContext => {
    const { human, counts, pages } = fixture(testContext);
    const info = await human.attach({ ownerId, browser: "chrome" });
    const parent = await human.registerPage(info.humanSessionId, info.pages[0].pageId, ownerId);
    const unselected = { ...pages[1], isClosed: () => assert.fail("must not touch borrowed popup") };
    assert.equal(await sessionManager.registerPopup(parent.sessionId, unselected, ownerId), null);
    assert.equal(sessionManager.list(ownerId).length, 1);
    await human.close(info.humanSessionId, ownerId);
    assert.equal(sessionManager.list(ownerId).length, 0);
    assert.equal(counts.closes, 0);
});

test("managed parent retains popup registration; wrong owner and late callbacks cannot register", async () => {
    const context = {};
    const closed = [];
    const page = label => ({
        context: () => context, isClosed: () => closed.includes(label),
        close: async () => { closed.push(label); }, url: () => "about:blank",
        waitForLoadState: async () => undefined,
    });
    const parentId = sessionManager.registerPage(page("parent"), ownerId);
    try {
        const child = page("child");
        assert.equal(await sessionManager.registerPopup(parentId, child, "other-owner"), null);
        const childId = await sessionManager.registerPopup(parentId, child, ownerId);
        assert.ok(childId);
        assert.equal(sessionManager.get(childId, ownerId), child);
        await sessionManager.close(childId, ownerId);
        assert.deepEqual(closed, ["child"]);
        const delayed = deferred();
        const late = sessionManager.registerPopup(parentId, { ...page("late"), waitForLoadState: () => delayed.promise }, ownerId);
        await sessionManager.close(parentId, ownerId);
        delayed.resolve();
        assert.equal(await late, null);
        assert.deepEqual(closed, ["child", "parent"]);
    } finally {
        await sessionManager.close(parentId, ownerId);
    }
});

test("an interrupted late handshake does not resurrect when the endpoint becomes ready", { timeout: 4000 }, async testContext => {
    const { desktop, connection, counts } = fixture(testContext);
    const delayed = deferred();
    let signal;
    const human = new HumanBrowserManager(async params => { signal = params.signal; return delayed.promise; }, desktop);
    await assert.rejects(human.attach({ ownerId, port: 12345, timeoutMs: 1000 }), error => error.details?.code === "CONNECT_TIMEOUT");
    assert.ok(signal.aborted);
    delayed.resolve(connection);
    await turn();
    assert.equal(counts.releases, 1);
    assert.equal(desktop.sessions.size + human.sessions.size, 0);
});

test("desktop registration cannot race a pending close", async testContext => {
    const { desktop, connection, counts } = fixture(testContext);
    const info = await desktop.connectCdp({ ownerId, port: 12345 });
    const delayed = deferred();
    const release = connection.dispose;
    connection.dispose = async () => { await delayed.promise; await release(); };
    const closing = desktop.close(info.desktopSessionId, ownerId);
    try {
        await assert.rejects(desktop.registerWindow(info.desktopSessionId, info.windows[0].windowId, ownerId));
    } finally {
        delayed.resolve();
        await closing;
    }
    assert.equal(counts.releases, 1);
    assert.equal(sessionManager.list(ownerId).length, 0);
});

test("real profile cleanup rejects an unregistered fixture even when it is empty", async () => {
    const { cleanupTempProfile } = await import("../src/chrome-helper.ts");
    const directory = await mkdtemp(path.join(os.tmpdir(), "mcp-chrome-human-fixture-"));
    try {
        assert.equal(cleanupTempProfile(directory), false);
        assert.deepEqual(await readdir(directory), []);
    } finally {
        await rmdir(directory);
    }
});

for (const scenario of ["clean", "live-capture-failed", "disconnected-running", "incomplete-recovery"]) {
    test(`managed profile cleanup checks live and recovered evidence independently: ${scenario}`, async testContext => {
        const tempProfile = await mkdtemp(path.join(profile, "owned-"));
        const { human } = fixture(testContext, "devtools-active-port", directory => {
            assert.equal(directory, tempProfile);
            assert.equal(ownedProcess.exitCode, 0);
            rmdirSync(directory);
            return true;
        });
        const retained = async () => (await readdir(profile)).includes(path.basename(tempProfile));
        testContext.after(async () => { if (await retained()) await rmdir(tempProfile); });
        const live = {
            reason: "human-close", errors: [], cookies: [], cookieCount: 1, savedCookieCount: 1,
            localStorageDomains: [], savedAt: "2026-01-01T00:00:00Z", cookieEvidence: { status: "saved", keyCount: 1 },
        };
        const recovered = {
            ...live, errors: [], reason: "closed-profile-recovery", recoveryBrowserClosed: true,
            recoveryComplete: scenario !== "incomplete-recovery",
        };
        if (scenario === "live-capture-failed") {
            live.cookieEvidence = { status: "capture-failed", keyCount: 0 };
            addStorageIssue(live, { area: "cookies", phase: "capture", code: "unavailable" });
            assert.equal(mergeStorageSnapshots(live, recovered).errors.length, 0);
        }
        let connected = scenario !== "disconnected-running";
        const ownedProcess = { exitCode: null, signalCode: null };
        const calls = [];
        const id = "owned-fixture";
        human.sessions.set(id, {
            id, ownerId, source: "managed-chrome", desktopSessionId: "synthetic", registeredSessionIds: new Map(),
            chrome: { process: ownedProcess, tempProfile }, removeListeners() {},
            tracker: { stop: async reason => { calls.push(reason); return live; }, summary: () => live },
            recovery: Promise.resolve(), recoveredSnapshot: recovered,
            cdpBrowser: {
                isConnected: () => connected,
                newBrowserCDPSession: async () => ({ send: async command => { calls.push(command); } }),
                close: async () => { connected = false; ownedProcess.exitCode = 0; },
            },
        });
        assert.equal(await human.close(id, ownerId), true);
        assert.deepEqual(calls, scenario === "disconnected-running" ? [undefined] : ["human-close", "Browser.close"]);
        assert.equal(await retained(), scenario !== "clean");
        assert.equal(human.sessions.size, 0);
    });
}
