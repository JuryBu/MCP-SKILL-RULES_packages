import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-fetcher-login-delta-"));
process.env.WEB_FETCHER_PROFILE_BASE_DIR = root;
const helper = await import("../src/chrome-helper.ts");
const { COOKIES_BACKUP_FILE, LOCALSTORAGE_BACKUP_FILE } = await import("../src/constants.ts");
const { mergeStorageSnapshots } = await import("../src/storage-snapshot.ts");
assert.equal(path.dirname(COOKIES_BACKUP_FILE), root);
assert.equal(path.dirname(LOCALSTORAGE_BACKUP_FILE), root);
const origin = "https://account.example.test";
const cookie = (name, value, extra = {}) => ({
    domain: "account.example.test", name, value, path: "/", expires: -1,
    httpOnly: true, secure: true, sameSite: "Lax", ...extra,
});
const cookies = () => JSON.parse(fs.readFileSync(COOKIES_BACKUP_FILE, "utf8"));
const capture = (state, values, data, source = "managed") => helper.snapshotBrowserStorage({
    cookies: async () => values,
    pages: () => [{ url: () => origin, evaluate: async () => ({ origin, data }) }],
}, {}, state, source);
beforeEach(() => {
    for (const file of [COOKIES_BACKUP_FILE, LOCALSTORAGE_BACKUP_FILE]) fs.rmSync(file, { force: true });
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test("login: transient keys disappear, later account rotations still reach both stores", async () => {
    const other = cookie("elsewhere", "keep", { domain: "other.test" });
    helper.saveCookiesToBackup([other]);
    helper.saveLocalStorageToBackup(origin, { unseen: "keep" });
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("temporary", "nonce")], { transient: "nonce" });
    const next = await capture(state, [cookie("account", "one")], { user: "one" });
    const final = await capture(state, [cookie("account", "two")], { user: "two" });
    assert.deepEqual(next.errors, []);
    assert.deepEqual(final.errors, []);
    assert.deepEqual(cookies(), [other, cookie("account", "two")]);
    assert.deepEqual(helper.getLocalStorageForOrigin(origin), { unseen: "keep", user: "two" });
});

test("login: a verified live sign-out clears only witnessed keys; no stale evidence survives", async () => {
    const state = new helper.StorageWriteState();
    const before = await capture(state, [cookie("account", "one")], { user: "one" });
    const after = await capture(state, [], {});
    assert.deepEqual(after.errors, []);
    assert.deepEqual(cookies(), []);
    assert.deepEqual(helper.getLocalStorageForOrigin(origin), {});
    const merged = mergeStorageSnapshots(before, after);
    assert.equal(merged.savedCookieCount, 0);
    assert.deepEqual(merged.cookies, []);
    assert.deepEqual(merged.localStorageDomains, []);
    const later = await capture(state, [cookie("account", "new")], { user: "new" });
    assert.deepEqual(later.errors, []);
    assert.equal(cookies()[0].value, "new");
});

test("login: restarting with only persistent cookies must not delete the last live session", async () => {
    const state = new helper.StorageWriteState();
    const live = cookie("session", "live");
    const permanent = cookie("persistent", "first", { expires: 2100000000 });
    await capture(state, [live, permanent], { session: "keep" });
    const recovered = await capture(state, [{ ...permanent, value: "last" }], { session: "keep" }, "recovery");
    assert.deepEqual(recovered.errors, []);
    assert.equal(recovered.cookieEvidence.keyCount, 1);
    assert.equal(recovered.cookieEvidence.retainedSessionCount, 1);
    assert.deepEqual(cookies(), [live, { ...permanent, value: "last" }]);
});

test("login: a stale missing key cannot delete a newer login or block unrelated updates", async () => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("account", "one")], { user: "one" });
    helper.saveCookiesToBackup([cookie("account", "newer")]);
    helper.saveLocalStorageToBackup(origin, { user: "newer" });
    const next = await capture(state, [cookie("pref", "blue")], { pref: "blue" });
    assert.deepEqual(next.issues.map(issue => issue.code), ["backup-conflict", "backup-conflict"]);
    assert.equal(next.cookieEvidence.acceptedCount, 1);
    assert.equal(next.originEvidence[0].acceptedCount, 1);
    assert.deepEqual(cookies(), [cookie("account", "newer"), cookie("pref", "blue")]);
    assert.deepEqual(helper.getLocalStorageForOrigin(origin), { user: "newer", pref: "blue" });
});

test("login: a rejected write cannot become a deletion; the next valid write succeeds", async () => {
    helper.saveCookiesToBackup([cookie("account", "base")]);
    const stale = new helper.StorageWriteState();
    helper.saveCookiesToBackup([cookie("account", "newer")]);
    const failed = await capture(stale, [cookie("account", "late")], {});
    assert.equal(failed.cookieEvidence.status, "persist-failed");
    const fresh = await capture(stale, [cookie("unrelated", "valid")], {});
    assert.deepEqual(fresh.errors, []);
    assert.deepEqual(cookies(), [cookie("account", "newer"), cookie("unrelated", "valid")]);
});

test("auto-save reports a conflict again until refresh without losing unrelated updates", async () => {
    const { BrowserAuthState } = await import("../src/browser-auth-state.ts");
    const state = new BrowserAuthState();
    const base = cookie("account", "old");
    const store = new Map();
    const context = {
        async cookies() { return [...store.values()]; },
        async addCookies(values) { for (const value of values) store.set(value.name, value); },
    };
    helper.saveCookiesToBackup([base]);
    await state.refresh(context);
    helper.saveCookiesToBackup([cookie("account", "newer")]);
    await context.addCookies([cookie("account", "late"), cookie("preference", "blue")]);
    assert.equal(await state.save(context), false);
    assert.equal(await state.save(context), false);
    assert.deepEqual(cookies(), [cookie("account", "newer"), cookie("preference", "blue")]);
    await state.refresh(context);
    assert.equal(store.get("account").value, "newer");
    assert.equal(await state.save(context), true);
});

test("same-site windows: interleaving cannot mix two accounts, and the other site still saves", async () => {
    const first = new helper.StorageWriteState();
    const second = new helper.StorageWriteState();
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const other = "https://other.test";
    const pending = helper.snapshotBrowserStorage({
        cookies: async () => [cookie("identity", "second"), cookie("kept", "yes", { domain: "other.test" })],
        pages: () => [
            { url: () => origin, evaluate: async () => {
                paused.resolve();
                await resume.promise;
                return { origin, data: { identity: "second" } };
            } },
            { url: () => other, evaluate: async () => ({ origin: other, data: { kept: "yes" } }) },
        ],
    }, {}, second, "managed");
    await paused.promise;
    assert.equal(fs.existsSync(COOKIES_BACKUP_FILE), false);
    const winning = await capture(first, [cookie("identity", "first")], { identity: "first" });
    resume.resolve();
    const rejected = await pending;
    assert.deepEqual(winning.errors, []);
    assert.deepEqual(rejected.issues.map(issue => issue.code), ["backup-conflict", "backup-conflict"]);
    const reopened = new helper.StorageWriteState();
    const target = new URL(origin);
    assert.equal(reopened.cookiesForRestore(target)[0].value, "first");
    assert.equal(reopened.storageForRestore(target).identity, "first");
    assert.equal(reopened.cookiesForRestore(new URL(other))[0].value, "yes");
    assert.equal(reopened.storageForRestore(new URL(other)).kept, "yes");
});

test("a newer single store prevents a competing half change when neither side observed that pair", async () => {
    await capture(new helper.StorageWriteState(), [cookie("identity", "base")], { identity: "base" });
    const older = new helper.StorageWriteState();
    const winner = new helper.StorageWriteState();
    assert.deepEqual((await capture(winner, [cookie("identity", "base")], { identity: "winner" })).errors, []);
    const rejected = await capture(older, [cookie("identity", "old")], { identity: "base" });
    assert.equal(rejected.issues.length, 2);
    assert.equal(cookies()[0].value, "base");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "winner");
});

test("a second-store rename failure does not leave new cookies with the previous account", async context => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("identity", "base")], { identity: "base" });
    const rename = fs.renameSync;
    const failure = context.mock.method(fs, "renameSync", (source, target) => {
        if (target === LOCALSTORAGE_BACKUP_FILE) throw Object.assign(new Error("synthetic"), { code: "EACCES" });
        return rename(source, target);
    });
    const failed = await capture(state, [cookie("identity", "new")], { identity: "new" });
    failure.mock.restore();
    assert.equal(failed.savedCookieCount, 0);
    assert.ok(failed.issues.some(issue => issue.code === "paired-write-incomplete"));
    assert.equal(cookies()[0].value, "base");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "base");
    const retry = await capture(state, [cookie("identity", "new")], { identity: "new" });
    assert.deepEqual(retry.errors, []);
    assert.equal(cookies()[0].value, "new");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "new");
});

test("a cookie write failure on a pure logout must not clear only web storage", async context => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("identity", "old")], { identity: "old" });
    const originalRename = fs.renameSync;
    const failure = context.mock.method(fs, "renameSync", (source, target) => {
        if (target === COOKIES_BACKUP_FILE) throw Object.assign(new Error("synthetic"), { code: "EACCES" });
        return originalRename(source, target);
    });
    const failed = await capture(state, [], {});
    failure.mock.restore();
    assert.ok(failed.issues.some(issue => issue.code === "EACCES"));
    assert.equal(cookies()[0].value, "old");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "old");
    assert.deepEqual((await capture(state, [], {})).errors, []);
    assert.deepEqual(cookies(), []);
    assert.deepEqual(helper.getLocalStorageForOrigin(origin), {});
});

test("a deadline reached after cookie persistence cannot split a paired login", async context => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("identity", "old")], { identity: "old" });
    const original = state.saveCookies.bind(state);
    const now = Date.now;
    let expired = false;
    const clock = context.mock.method(Date, "now", () => now() + (expired ? 60000 : 0));
    const delay = context.mock.method(state, "saveCookies", (...args) => {
        const result = original(...args);
        expired = true;
        return result;
    });
    const failed = await capture(state, [cookie("identity", "new")], { identity: "new" });
    clock.mock.restore();
    delay.mock.restore();
    assert.ok(failed.issues.some(issue => issue.code === "timeout"));
    assert.equal(cookies()[0].value, "old");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "old");
    assert.equal(failed.savedCookieCount, 0);
    assert.deepEqual((await capture(state, [cookie("identity", "new")], { identity: "new" })).errors, []);
    assert.equal(cookies()[0].value, "new");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "new");
});

test("a conflicting deletion cannot authorize an update of an existing account in the other store", async () => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("identity", "old")], { identity: "old" });
    helper.saveLocalStorageToBackup(origin, { identity: "winner" });
    const failed = await capture(state, [cookie("identity", "late")], {});
    assert.equal(cookies()[0].value, "old");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "winner");
    assert.equal(failed.issues.filter(issue => issue.code === "backup-conflict").length, 2);
});

test("a changed parent login and all linked origins stay paired when a later origin cannot save", async context => {
    const state = new helper.StorageWriteState();
    const sibling = "https://second.example.test";
    const other = "https://unrelated.test";
    const attempt = value => helper.snapshotBrowserStorage({
        cookies: async () => [cookie("family", value, { domain: ".example.test" }), cookie("other", value, { domain: "unrelated.test" })],
        pages: () => [origin, other, sibling].map(site => ({
            url: () => site, evaluate: async () => ({ origin: site, data: { login: value } }),
        })),
    }, {}, state, "managed");
    await attempt("old");
    let late = false;
    const now = Date.now;
    const clock = context.mock.method(Date, "now", () => now() + (late ? 60000 : 0));
    const original = state.saveLocalStorage.bind(state);
    const delay = context.mock.method(state, "saveLocalStorage", (...args) => {
        const count = original(...args);
        if (args[0] === other) late = true;
        return count;
    });
    const failed = await attempt("new");
    clock.mock.restore();
    delay.mock.restore();
    assert.ok(failed.issues.some(issue => issue.code === "timeout"));
    assert.equal(cookies().find(item => item.name === "family").value, "old");
    assert.equal(helper.getLocalStorageForOrigin(origin).login, "old");
    assert.equal(helper.getLocalStorageForOrigin(sibling).login, "old");
    assert.ok(!failed.localStorageDomains.some(item => item.domain === origin));
    assert.equal(cookies().find(item => item.name === "other").value, "new");
    assert.equal(helper.getLocalStorageForOrigin(other).login, "new");
    assert.deepEqual((await attempt("new")).errors, []);
    assert.equal(helper.getLocalStorageForOrigin(origin).login, "new");
    assert.equal(helper.getLocalStorageForOrigin(sibling).login, "new");
});

test("one-sided capture failure cannot replace the other part of the same login", async () => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("identity", "old")], { identity: "old" });
    for (const broken of ["cookies", "storage"]) {
        const result = await helper.snapshotBrowserStorage({
            cookies: async () => {
                if (broken === "cookies") throw new Error("unavailable");
                return [cookie("identity", "new")];
            },
            pages: () => [{ url: () => origin, evaluate: async () => {
                if (broken === "storage") throw new Error("unavailable");
                return { origin, data: { identity: "new" } };
            } }],
        }, {}, state, "managed");
        assert.ok(result.issues.some(issue => issue.phase === "capture"));
        assert.equal(cookies()[0].value, "old");
        assert.equal(helper.getLocalStorageForOrigin(origin).identity, "old");
    }
});

test("unchanged parent cookie does not turn two independent child sites into one conflict", async () => {
    const sibling = "https://second.example.test";
    const parent = cookie("family", "same", { domain: ".example.test" });
    helper.saveCookiesToBackup([parent]);
    helper.saveLocalStorageToBackup(origin, { token: "base" });
    const state = new helper.StorageWriteState();
    helper.saveLocalStorageToBackup(origin, { token: "winner" });
    const result = await helper.snapshotBrowserStorage({
        cookies: async () => [parent, cookie("sibling", "new", { domain: "second.example.test" })],
        pages: () => [origin, sibling].map(site => ({
            url: () => site, evaluate: async () => ({ origin: site, data: { token: site === origin ? "late" : "new" } }),
        })),
    }, {}, state, "managed");
    assert.deepEqual(result.issues.map(issue => issue.origin), [origin]);
    assert.equal(cookies().find(item => item.name === "family").value, "same");
    assert.equal(cookies().find(item => item.name === "sibling").value, "new");
    assert.equal(helper.getLocalStorageForOrigin(origin).token, "winner");
    assert.equal(helper.getLocalStorageForOrigin(sibling).token, "new");
});

test("rollback leaves no witness, and repeating a failed save from a closed profile stays paired", async context => {
    await capture(new helper.StorageWriteState(), [cookie("identity", "previous")], { identity: "previous" });
    const state = new helper.StorageWriteState();
    const originalRename = fs.renameSync;
    const failure = context.mock.method(fs, "renameSync", (source, dest) => {
        if (dest === LOCALSTORAGE_BACKUP_FILE) throw Object.assign(new Error("synthetic"), { code: "EACCES" });
        return originalRename(source, dest);
    });
    for (const source of ["managed", "recovery"]) {
        const attempt = await capture(state, [cookie("identity", "failed")], { identity: "failed" }, source);
        assert.equal(attempt.savedCookieCount, 0);
        assert.ok(attempt.issues.some(issue => issue.code === "paired-write-incomplete"));
        assert.equal(cookies()[0].value, "previous");
        assert.equal(helper.getLocalStorageForOrigin(origin).identity, "previous");
    }
    failure.mock.restore();
    const empty = await capture(state, [], {});
    assert.deepEqual(empty.errors, []);
    assert.equal(cookies()[0].value, "previous");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "previous");
});

test("a failed same-site logout remains unconfirmed and can be retried without mixing stores", async context => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("identity", "base")], { identity: "base" });
    const originalRename = fs.renameSync;
    const failure = context.mock.method(fs, "renameSync", (source, dest) => {
        if (dest === LOCALSTORAGE_BACKUP_FILE) throw Object.assign(new Error("synthetic"), { code: "EACCES" });
        return originalRename(source, dest);
    });
    const failed = await capture(state, [], {});
    failure.mock.restore();
    assert.equal(failed.cookieEvidence.status, "persist-failed");
    assert.equal(cookies()[0].value, "base");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "base");
    assert.deepEqual((await capture(state, [], {})).errors, []);
    assert.deepEqual(cookies(), []);
    assert.deepEqual(helper.getLocalStorageForOrigin(origin), {});
});

test("external rotation on just one side blocks an older window's paired deletion", async () => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("identity", "base")], { identity: "base" });
    helper.saveLocalStorageToBackup(origin, { identity: "later" });
    const lateLogout = await capture(state, [], {});
    assert.equal(lateLogout.issues.length, 2);
    assert.equal(cookies()[0].value, "base");
    assert.equal(helper.getLocalStorageForOrigin(origin).identity, "later");
});

test("login: a cookie name shared across partitions must not collapse into one", async () => {
    const plain = cookie("sid", "first-party");
    const partitioned = cookie("sid", "embedded", { partitionKey: "https://elsewhere.test" });
    const state = new helper.StorageWriteState();
    await capture(state, [plain, partitioned], {});
    assert.deepEqual(cookies(), [plain, partitioned]);
    await capture(state, [plain], {});
    assert.deepEqual(cookies(), [plain]);
});

test("login: a recovery copy cannot restore a previously confirmed sign-out", async () => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("account", "old")], { user: "old" });
    await capture(state, [], {});
    const restored = await capture(state, [cookie("account", "old")], { user: "old" }, "recovery");
    assert.equal(restored.issues.length, 2);
    assert.deepEqual(cookies(), []);
    assert.deepEqual(helper.getLocalStorageForOrigin(origin), {});
});

test("login: an empty recovery must not launder earlier write failures", async () => {
    const state = new helper.StorageWriteState();
    const first = await capture(state, [], {});
    const failed = { ...first, issues: [{ area: "localStorage", phase: "persist", code: "backup-conflict", origin }] };
    const second = await capture(state, [], {}, "recovery");
    const merged = mergeStorageSnapshots(failed, { ...second, recoveryComplete: true });
    assert.equal(merged.recoveryComplete, false);
    assert.equal(merged.issues[0].code, "backup-conflict");
});

test("login: a closed or disconnected owner is not authoritative for missing data", async () => {
    const state = new helper.StorageWriteState();
    await capture(state, [cookie("account", "keep")], { user: "keep" });
    const result = await helper.snapshotBrowserStorage({
        cookies: async () => [],
        pages: () => [{ url: () => origin, evaluate: async () => ({ origin, data: {} }) }],
    }, {}, state, "managed", () => false);
    assert.equal(result.issues.length, 2);
    assert.equal(cookies()[0].value, "keep");
    assert.equal(helper.getLocalStorageForOrigin(origin).user, "keep");
});

test("login: restoration is explicit, bounded to the target, and rejects lookalikes", () => {
    const values = [
        cookie("host", "yes"), cookie("dot", "yes", { domain: ".example.test" }),
        cookie("expired", "no", { expires: 1 }), cookie("sibling", "no", { domain: "second.example.test" }),
        cookie("partial", "no", { domain: ".count.example.test" }),
        cookie("unrelated", "no", { domain: "other.test" }),
    ];
    helper.saveCookiesToBackup(values);
    const state = new helper.StorageWriteState();
    assert.deepEqual(state.cookiesForRestore(new URL(origin)), values.slice(0, 2));
    assert.deepEqual(state.cookiesForRestore(new URL("https://notexample.test")), []);
    assert.deepEqual(state.cookiesForRestore(new URL("http://account.example.test")), []);
});

test("manual login: a user who already navigated keeps the current page and fresh cookies", async () => {
    const { restoreManualLogin, loginPageAvailable } = await import("../src/manual-login-restore.ts");
    helper.saveCookiesToBackup([cookie("account", "previous")]);
    const current = new URL("/login", origin).href;
    const store = [cookie("account", "fresh")];
    const page = { url: () => current };
    const context = {
        pages: () => [page],
        async addCookies(values) { store.push(...values); },
    };
    assert.equal(loginPageAvailable(context), false);
    await assert.rejects(() => restoreManualLogin(context, new URL(origin), new helper.StorageWriteState()), /已被使用/);
    assert.deepEqual(store, [cookie("account", "fresh")]);
    assert.equal(page.url(), current);
    assert.equal(loginPageAvailable({ pages: () => [{ url: () => "about:blank" }, page] }), false);
});

test("restore: manual activity during preparation neither overwrites a new login nor navigates away", async () => {
    const { restoreManualLogin, loginPageAvailable } = await import("../src/manual-login-restore.ts");
    helper.saveCookiesToBackup([cookie("account", "previous")]);
    let installed;
    let current = "about:blank";
    const context = {
        pages: () => [{ url: () => current }],
        async route(_pattern, handler) { installed = handler; },
        async unroute(_pattern, handler) { assert.equal(handler, installed); installed = undefined; },
        async cookies() {
            current = origin;
            return [cookie("account", "fresh")];
        },
        async addCookies() { assert.fail("must not overwrite a fresh login"); },
    };
    const result = await restoreManualLogin(context, new URL(origin), new helper.StorageWriteState());
    assert.equal(loginPageAvailable(context, result), false);
    assert.equal(current, origin);
    assert.equal(installed, undefined);
});

test("restore: a navigation requested during the cookie import is released before the user signs in", async () => {
    const { restoreManualLogin, loginPageAvailable } = await import("../src/manual-login-restore.ts");
    helper.saveCookiesToBackup([cookie("account", "previous")]);
    let installed;
    let navigation;
    const sequence = [];
    const context = {
        pages: () => [{ url: () => "about:blank" }],
        async route(_pattern, handler) { installed = handler; },
        async unroute() { installed = undefined; },
        cookies: async () => [],
        async addCookies() {
            navigation = installed({
                request: () => ({ isNavigationRequest: () => true }),
                fallback: async () => { sequence.push("human"); },
            });
            await Promise.resolve();
            sequence.push("import");
        },
    };
    const result = await restoreManualLogin(context, new URL(origin), new helper.StorageWriteState());
    await navigation;
    assert.deepEqual(sequence, ["import", "human"]);
    assert.equal(loginPageAvailable(context, result), false);
    assert.equal(installed, undefined);
});

test("login task: starts once, survives short polls, rejects foreign cancel and awaits cleanup", async () => {
    const { registerLoginBrowser } = await import("../src/tools/login-browser.ts");
    let call;
    let launches = 0;
    let closed = false;
    const ownerId = "synthetic-first-owner";
    registerLoginBrowser({ registerTool(_name, _options, handler) { call = handler; } }, {
        runSession: async (_start, options) => {
            launches++;
            assert.equal(options.maxRunMs, undefined);
            options.onProgress("未能完整恢复原登录信息");
            await new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }));
            await new Promise(resolve => setTimeout(resolve, 30));
            closed = true;
            return { browserClosed: true, timedOut: false,
                snapshot: { cookieCount: 0, savedCookieCount: 0, cookies: [], localStorageDomains: [], errors: [] } };
        },
    });
    const first = await call({ ownerId });
    const taskId = first.structuredContent.taskId;
    assert.match(taskId, /^web-login-/);
    assert.equal(first.structuredContent.completed, false);
    assert.equal((await call({ ownerId })).structuredContent.taskId, taskId);
    const progress = await call({ ownerId, taskId });
    assert.equal(progress.structuredContent.status, "running");
    assert.match(progress.content[0].text, /未能完整恢复原登录信息/);
    assert.equal((await call({ ownerId: "other", taskId, cancel: true })).structuredContent.ok, false);
    assert.equal((await call({ taskId, cancel: true })).structuredContent.ok, false);
    assert.equal(closed, false);
    assert.equal(launches, 1);
    const result = await call({ taskId, ownerId, waitSeconds: 2, cancel: true });
    assert.equal(closed, true);
    assert.equal(result.structuredContent.error.code, "LOGIN_CANCELLED");
    assert.ok(!result.isError);
    assert.equal((await call({ ownerId, restoreState: true })).structuredContent.ok, false);
    assert.equal(launches, 1);
});

test("login: closed is not saved, and business failures stay readable", async () => {
    const { registerLoginBrowser } = await import("../src/tools/login-browser.ts");
    let invoke;
    registerLoginBrowser({ registerTool(_name, _options, handler) { invoke = handler; } }, {
        runSession: async () => ({ browserClosed: true, timedOut: false,
            snapshot: { recoveryComplete: false, cookieCount: 1, savedCookieCount: 0, cookies: [], localStorageDomains: [],
                errors: ["cookies: persist failed (backup-conflict)"] } }),
    });
    const result = await invoke({ ownerId: "test-closed", background: false });
    assert.equal(result.structuredContent.ok, false);
    assert.equal(result.structuredContent.error.code, "LOGIN_SAVE_INCOMPLETE");
    assert.match(result.content[0].text, /backup-conflict/);
    assert.ok(!result.isError);
});

test("login: closing an empty window never confirms a saved account", async () => {
    const { registerLoginBrowser } = await import("../src/tools/login-browser.ts");
    let invoke;
    registerLoginBrowser({ registerTool(_name, _options, handler) { invoke = handler; } }, {
        runSession: async () => ({ browserClosed: true, timedOut: false,
            snapshot: { recoveryComplete: true, cookieCount: 0, savedCookieCount: 0, cookies: [], localStorageDomains: [], errors: [] } }),
    });
    const result = await invoke({ ownerId: "test-empty", background: false });
    assert.equal(result.structuredContent.ok, false);
    assert.match(result.content[0].text, /没有可确认的登录资料/);
});

test("missing human sessions are readable business errors without repeating the supplied id", async () => {
    const { registerHumanBrowserTools } = await import("../src/tools/human-browser.ts");
    const handlers = new Map();
    registerHumanBrowserTools({ registerTool(name, _schema, handle) { handlers.set(name, handle); } });
    for (const name of ["web_human_browser_status", "web_human_browser_list_pages"]) {
        const result = await handlers.get(name)({ humanSessionId: "private-session-name", ownerId: "synthetic-empty" });
        assert.equal(result.structuredContent.error.code, "SESSION_OR_PAGE_NOT_FOUND");
        assert.equal(result.structuredContent.ok, false);
        assert.doesNotMatch(JSON.stringify(result), /private-session-name/);
        assert.ok(!result.isError);
    }
});

test("unchanged login snapshots avoid rewriting and notice unrelated changes before trusting a new key", async () => {
    const seen = cookie("seen", "one");
    const background = cookie("background", "old");
    helper.saveCookiesToBackup([background]);
    const state = new helper.StorageWriteState();
    await capture(state, [seen], { stable: "one" });
    const files = [COOKIES_BACKUP_FILE, LOCALSTORAGE_BACKUP_FILE];
    const stamp = () => files.map(file => {
        const stat = fs.statSync(file, { bigint: true });
        return [stat.ino, stat.mtimeNs, stat.size];
    });
    const original = stamp();
    for (let attempt = 0; attempt < 3; attempt++) {
        assert.deepEqual((await capture(state, [seen], { stable: "one" })).errors, []);
    }
    assert.deepEqual(stamp(), original);
    helper.saveCookiesToBackup([cookie("background", "new")]);
    assert.deepEqual((await capture(state, [seen], { stable: "one" })).errors, []);
    const conflict = await capture(state, [seen, background], { stable: "one" });
    assert.equal(conflict.issues[0].code, "backup-conflict");
    assert.equal(cookies().find(item => item.name === "background").value, "new");
});

test("equal metadata cannot hide a conflicting login from paired storage", async testContext => {
    const original = cookie("same-size", "one");
    helper.saveCookiesToBackup([original]);
    const state = new helper.StorageWriteState();
    await capture(state, [original], { session: "one" });
    const fixed = fs.statSync(COOKIES_BACKUP_FILE, { bigint: true });
    const stat = fs.statSync;
    testContext.mock.method(fs, "statSync", (file, options) =>
        file === COOKIES_BACKUP_FILE && options?.bigint ? fixed : stat(file, options));
    fs.writeFileSync(COOKIES_BACKUP_FILE, JSON.stringify([{ ...original, value: "two" }], null, 2));
    const changed = await capture(state, [original], { session: "bad" });
    assert.ok(changed.errors.length > 0);
    assert.equal(cookies()[0].value, "two");
    assert.equal(helper.getLocalStorageForOrigin(origin).session, "one");
});

test("warm refresh verifies bytes without repeated JSON decoding or reimporting expired and partitioned items", async context => {
    const { BrowserAuthState } = await import("../src/browser-auth-state.ts");
    const state = new BrowserAuthState();
    const source = Array.from({ length: 5186 }, (_, index) => cookie("pref-" + index, "synthetic", {
        domain: "group" + (index % 25) + ".test", expires: index % 2 ? 1 : -1,
    }));
    source.push(cookie("pref-0", "embedded", { domain: "group0.test", partitionKey: "https://example.test" }));
    helper.saveCookiesToBackup(source);
    const stored = new Map();
    const target = {
        async cookies() { return [...stored.values()]; },
        async addCookies(values) { for (const value of values) stored.set(helper.cookieStorageKey(value), value); },
        async clearCookies(filter) {
            for (const [key, value] of stored) {
                if (filter.name === value.name && filter.domain === value.domain && filter.path === value.path) stored.delete(key);
            }
        },
    };
    const parse = JSON.parse;
    let decoded = 0;
    context.mock.method(JSON, "parse", (text, ...args) => {
        if (typeof text === "string" && text.includes("pref-5185")) decoded++;
        return parse(text, ...args);
    });
    const imports = context.mock.method(target, "addCookies");
    await state.refresh(target);
    assert.equal(stored.size, 2594);
    const started = performance.now();
    for (let attempt = 0; attempt < 20; attempt++) await state.refresh(target);
    assert.equal(decoded, 1);
    assert.equal(imports.mock.callCount(), 1);
    context.diagnostic("5187 synthetic rows, 2594 valid; twenty warm refreshes (ms): " + (performance.now() - started).toFixed(3));
    fs.writeFileSync(COOKIES_BACKUP_FILE, JSON.stringify(source.slice(1)));
    await state.refresh(target);
    assert.equal(stored.size, 2593);
    assert.equal(stored.get(helper.cookieStorageKey(source.at(-1))).value, "embedded");
    fs.renameSync(COOKIES_BACKUP_FILE, COOKIES_BACKUP_FILE + ".held");
    await assert.rejects(state.refresh(target));
    assert.equal(stored.size, 2593);
});
