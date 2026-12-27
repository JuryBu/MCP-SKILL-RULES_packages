import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import test, { after } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-fetcher-auth-state-"));
process.env.WEB_FETCHER_PROFILE_BASE_DIR = root;
const { BrowserAuthState, installOriginStorage } = await import("../src/browser-auth-state.ts");
const { COOKIES_BACKUP_FILE } = await import("../src/constants.ts");
const { saveCookiesToBackup, saveLocalStorageToBackup, cookieStorageKey } = await import("../src/chrome-helper.ts");
const cookie = (name, value) => ({ name, value, domain: "example.test", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" });
function context(initial = []) {
    const values = new Map(initial.map(item => [cookieStorageKey(item), structuredClone(item)]));
    return {
        async cookies() { return structuredClone([...values.values()]); },
        async addCookies(items) { for (const item of items) values.set(cookieStorageKey(item), structuredClone(item)); },
        async clearCookies(filter) {
            for (const [key, item] of values) if (item.name === filter.name && item.domain === filter.domain && item.path === filter.path) values.delete(key);
        },
    };
}
function backup() { return JSON.parse(fs.readFileSync(COOKIES_BACKUP_FILE, "utf8")); }
function reset(items = []) { fs.writeFileSync(COOKIES_BACKUP_FILE, JSON.stringify(items)); }
after(() => {
    assert.ok(path.basename(path.resolve(root)).startsWith("web-fetcher-auth-state-"));
    fs.rmSync(root, { recursive: true, force: true });
});

test("expired entries remain comparison baselines, not login imports", async () => {
    const expired = { ...cookie("temporary", "old"), expires: 1 };
    for (const action of ["renew", "newer", "deleted", "deleted-and-refreshed"]) {
        reset([expired]);
        const auth = new BrowserAuthState();
        const browser = context();
        await auth.refresh(browser);
        assert.deepEqual(await browser.cookies(), []);
        assert.deepEqual(backup(), [expired]);
        await browser.addCookies([cookie("temporary", "rotation"), cookie("other", "independent")]);
        if (action === "newer") reset([cookie("temporary", "later")]);
        if (action.startsWith("deleted")) reset([]);
        if (action === "deleted-and-refreshed") await auth.refresh(browser);
        assert.equal(await auth.save(browser), action === "renew", action);
        const fresh = context();
        await auth.refresh(fresh);
        const reopened = await fresh.cookies();
        const expected = action === "renew" ? "rotation" : action === "newer" ? "later" : undefined;
        assert.equal(reopened.find(item => item.name === "temporary")?.value, expected, action);
        assert.equal(reopened.find(item => item.name === "other")?.value, "independent");
    }
});

test("same metadata does not hide equal length changes, read recovery or a reverted save", async testContext => {
    const browser = context();
    const auth = new BrowserAuthState();
    const replace = value => reset([cookie("item", value)]);
    replace("one");
    const fixed = fs.statSync(COOKIES_BACKUP_FILE, { bigint: true });
    const stat = fs.statSync;
    testContext.mock.method(fs, "statSync", (file, options) =>
        file === COOKIES_BACKUP_FILE && options?.bigint ? fixed : stat(file, options));
    const verify = async expected => {
        await auth.refresh(browser);
        assert.equal((await browser.cookies())[0].value, expected);
    };
    await verify("one");
    replace("two");
    await verify("two");
    fs.writeFileSync(COOKIES_BACKUP_FILE, "invalid");
    await assert.rejects(auth.refresh(browser));
    assert.equal((await browser.cookies())[0].value, "two");
    replace("six");
    await verify("six");
    await browser.addCookies([cookie("item", "ten")]);
    assert.equal(await auth.save(browser), true);
    replace("six");
    await verify("six");
});

test("a warm unmodified file still expires records and protects a local renewal", async testContext => {
    const clock = Date.now();
    const original = { ...cookie("short", "old"), expires: Math.floor(clock / 1000) + 5 };
    reset([original]);
    const first = context();
    const second = context();
    const auth = new BrowserAuthState();
    await auth.refresh(first);
    await auth.refresh(second);
    await second.addCookies([cookie("short", "current")]);
    testContext.mock.method(Date, "now", () => clock + 10000);
    await auth.refresh(first);
    assert.deepEqual(await first.cookies(), []);
    await auth.refresh(second);
    assert.equal((await second.cookies())[0].value, "current");
    assert.equal(await auth.save(second), true);
    assert.equal(backup()[0].value, "current");
});

test("large pools load only requested sites and known redirect destinations; inventory is not an import", async () => {
    const rows = Array.from({ length: 4363 }, (_, index) =>
        ({ ...cookie("other-" + index, "stored"), domain: "other-" + (index % 60) + ".test" }));
    const domains = [".google.com", "mail.google.com", "accounts.google.com", "gemini.google.com",
        ".bilibili.com", "b23.tv", ".x.com", "t.co", "notgoogle.com", "google.com.invalid", "my.test"];
    const specific = domains.map(domain => ({ ...cookie("login", "initial"), domain }));
    reset([...specific, ...rows]);
    const browser = context();
    const auth = new BrowserAuthState();
    const seen = async () => (await browser.cookies()).map(item => item.domain).sort();
    await auth.refresh(browser);
    await auth.refresh(browser, "file:///test");
    assert.deepEqual(await seen(), []);
    assert.equal((await auth.cookiesForListing(browser)).length, rows.length + specific.length);
    assert.deepEqual(await seen(), []);
    await auth.refresh(browser, "https://google.com.invalid/");
    assert.deepEqual(await seen(), ["google.com.invalid"]);
    await auth.refresh(browser, "https://share.gemini.google/fixture");
    assert.deepEqual(await seen(), [...domains.slice(0, 4), "google.com.invalid"].sort());
    await browser.addCookies([{ ...specific[0], value: "local" }]);
    await Promise.all([auth.refresh(browser, "https://b23.tv/fixture"), auth.refresh(browser, "https://t.co/fixture")]);
    assert.deepEqual(await seen(), [...domains.slice(0, 8), "google.com.invalid"].sort());
    assert.equal((await browser.cookies()).find(item => item.domain === ".google.com").value, "local");
    assert.equal(await auth.save(browser), true);
    assert.deepEqual(backup().filter(item => item.name.startsWith("other-")), rows);
    await browser.addCookies([{ ...rows[0], value: "not-imported" }]);
    assert.equal(await auth.save(browser), false);
    assert.equal(backup().find(item => item.name === "other-0").value, "stored");
    await auth.refresh(browser, "https://other-0.test/");
    assert.equal((await browser.cookies()).find(item => item.name === "other-0").value, "stored");
});

test("rotating through several sites reclaims only inactive unchanged cookies and reloads them on return", async () => {
    const sites = ["one.test", "two.test", "three.test", "four.test"];
    const rows = sites.flatMap(site => Array.from({ length: 1000 }, (_, index) => ({
        ...cookie("item-" + index, "initial"), domain: "host-" + (index % 10) + "." + site,
    })));
    reset(rows);
    const records = new Map();
    const active = ["https://one.test/"];
    const browser = {
        pages: () => active.map(url => ({ url: () => url })),
        async cookies() { return [...records.values()]; },
        async addCookies(items) {
            for (const item of items) {
                if (item.expires === 1) records.delete(cookieStorageKey(item));
                else records.set(cookieStorageKey(item), item);
            }
            assert.ok(records.size <= 3000);
        },
    };
    const auth = new BrowserAuthState();
    const count = site => [...records.values()].filter(item => item.domain.endsWith("." + site)).length;
    for (const site of sites.slice(0, 3)) await auth.refresh(browser, "https://" + site);
    const rotated = { ...rows[1001], value: "rotated" };
    await browser.addCookies([rotated]);
    await auth.refresh(browser, "https://four.test/");
    assert.equal(count("one.test"), 1000);
    assert.equal(count("four.test"), 1000);
    assert.equal(count("two.test"), 1);
    assert.equal(records.get(cookieStorageKey(rotated)).value, "rotated");
    active.length = 0;
    await auth.refresh(browser, "https://two.test/");
    assert.equal(count("two.test"), 1000);
    assert.equal(records.get(cookieStorageKey(rotated)).value, "rotated");
    assert.equal(await auth.save(browser), true);
    const expected = [...rows];
    expected[1001] = rotated;
    assert.deepEqual(backup(), expected);
});

test("targeted loading does not silently overwrite a site login for an unrelated unvisited domain", async () => {
    const reserved = { ...cookie("unvisited", "saved"), domain: "other.test" };
    const other = Array.from({ length: 3200 }, (_, index) => ({
        ...cookie("unused-" + index, "stored"), domain: "site-" + index + ".test",
    }));
    reset([...other, reserved]);
    const browser = context();
    const auth = new BrowserAuthState();
    await auth.refresh(browser, "https://site-0.test/");
    await browser.addCookies([{ ...reserved, value: "new-local" }]);
    assert.equal(await auth.save(browser), false);
    assert.equal(backup().at(-1).value, "saved");
    assert.equal((await browser.cookies()).find(item => item.name === "unvisited").value, "new-local");
});

test("a partial import cannot make a large target look fully loaded", async () => {
    const rows = Array.from({ length: 3100 }, (_, index) => ({
        ...cookie("other-" + index, "saved"), domain: "source-" + index + ".test",
    }));
    reset([...rows, cookie("first", "one"), cookie("second", "two")]);
    const auth = new BrowserAuthState();
    const browser = context();
    const add = browser.addCookies.bind(browser);
    let partial = true;
    browser.addCookies = async items => {
        await add(partial ? items.slice(0, 1) : items);
        partial = false;
    };
    await auth.refresh(browser, "https://example.test/");
    assert.equal((await browser.cookies()).length, 1);
    await auth.refresh(browser, "https://example.test/");
    assert.deepEqual((await browser.cookies()).map(item => item.name).sort(), ["first", "second"]);
});

test("same-size external sign-out cannot be undone by a pending local edit on a later refresh", async () => {
    const auth = new BrowserAuthState();
    const browser = context();
    reset([cookie("session", "old")]);
    await auth.refresh(browser);
    await browser.addCookies([cookie("session", "rotated")]);
    reset([cookie("another", "new")]);
    await auth.refresh(browser);
    await browser.addCookies([cookie("session", "rotated-again")]);
    assert.equal(await auth.save(browser), false);
    assert.deepEqual(backup(), [cookie("another", "new")]);
});

test("an old response arriving after a shared sign-out cannot recreate the login", async () => {
    const auth = new BrowserAuthState();
    const browser = context();
    reset([cookie("session", "initial")]);
    await auth.refresh(browser);
    reset([]);
    await auth.refresh(browser);
    assert.deepEqual(await browser.cookies(), []);
    await browser.addCookies([cookie("session", "delayed")]);
    assert.equal(await auth.save(browser), false);
    const fresh = context();
    await auth.refresh(fresh);
    assert.deepEqual(await fresh.cookies(), []);
    reset([cookie("session", "new-login")]);
    await auth.refresh(browser);
    assert.equal((await browser.cookies())[0].value, "new-login");
    assert.equal(await auth.save(browser), true);
    await browser.addCookies([cookie("session", "late-again")]);
    assert.equal(await auth.save(browser), false);
    assert.deepEqual(backup(), [cookie("session", "new-login")]);
    const newContext = context();
    await auth.refresh(newContext);
    await newContext.addCookies([cookie("session", "renewed")]);
    assert.equal(await auth.save(newContext), true);
    assert.deepEqual(backup(), [cookie("session", "renewed")]);
});

test("a pending navigation keeps its cookies when a fourth site competes for capacity", async () => {
    const domains = ["first.test", "second.test", "pending.test", "next.test"];
    const rows = domains.flatMap(site => Array.from({ length: 1000 }, (_, index) => ({
        ...cookie("cookie-" + index, "stored"), domain: "host-" + (index % 10) + "." + site,
    })));
    reset(rows);
    const auth = new BrowserAuthState();
    const browser = context();
    const live = ["https://first.test", "https://second.test", "about:blank"];
    browser.pages = () => live.map(url => ({ url: () => url }));
    const add = browser.addCookies.bind(browser);
    browser.addCookies = async items => {
        for (const item of items) {
            if (item.expires === 1) await browser.clearCookies(item);
            else await add([item]);
        }
    };
    const url = "https://pending.test/path";
    const releaseFirst = auth.reserveNavigation(browser, url);
    const releaseSecond = auth.reserveNavigation(browser, url);
    try {
        for (const site of domains.slice(0, 3)) await auth.refresh(browser, "https://" + site);
        releaseFirst();
        releaseFirst();
        await assert.rejects(auth.refresh(browser, "https://next.test"), /Insufficient cookie space/);
        assert.equal((await browser.cookies()).filter(item => item.domain.endsWith(".pending.test")).length, 1000);
    } finally {
        releaseSecond();
    }
    await auth.refresh(browser, "https://next.test");
    assert.equal((await browser.cookies()).filter(item => item.domain.endsWith(".next.test")).length, 1000);
    assert.deepEqual(backup(), rows);
});

test("unchanged old context cannot overwrite a new login backup", async () => {
    reset([cookie("session", "old")]);
    const target = context();
    const sync = new BrowserAuthState();
    await sync.refresh(target);
    saveCookiesToBackup([cookie("session", "new")]);
    await sync.save(target);
    assert.equal(backup()[0].value, "new");
    await sync.refresh(target);
    assert.equal((await target.cookies())[0].value, "new");
});

test("three-way save protects newer auth while allowing unrelated local changes", async () => {
    reset([cookie("session", "old")]);
    const target = context();
    const sync = new BrowserAuthState();
    await sync.refresh(target);
    saveCookiesToBackup([cookie("session", "new")]);
    await target.addCookies([cookie("session", "stale-change"), cookie("preference", "blue")]);
    await sync.save(target);
    assert.equal(backup().find(item => item.name === "session").value, "new");
    assert.equal(backup().find(item => item.name === "preference").value, "blue");
    await sync.refresh(target);
    assert.equal((await target.cookies()).find(item => item.name === "session").value, "new");
});

test("refresh imports only changed shared keys and preserves unsaved local edits", async () => {
    reset([cookie("session", "old"), cookie("preference", "red")]);
    const target = context();
    const sync = new BrowserAuthState();
    await sync.refresh(target);
    await target.addCookies([cookie("preference", "blue")]);
    saveCookiesToBackup([cookie("session", "new")]);
    await sync.refresh(target);
    assert.equal((await target.cookies()).find(item => item.name === "preference").value, "blue");
    await sync.save(target);
    assert.equal(backup().find(item => item.name === "preference").value, "blue");
});

test("explicit shared cookie removal propagates without clearing unrelated cookies", async () => {
    reset([cookie("session", "old")]);
    const target = context([cookie("local", "keep")]);
    const sync = new BrowserAuthState();
    await sync.refresh(target);
    reset([]);
    await sync.refresh(target);
    assert.deepEqual((await target.cookies()).map(item => item.name), ["local"]);
});

test("malformed backup does not clear the existing authenticated context", async () => {
    reset([cookie("session", "old")]);
    const target = context();
    const sync = new BrowserAuthState();
    await sync.refresh(target);
    fs.writeFileSync(COOKIES_BACKUP_FILE, "not json");
    await assert.rejects(sync.refresh(target));
    assert.equal((await target.cookies())[0].value, "old");
    reset([cookie("session", "new")]);
    await sync.refresh(target);
    assert.equal((await target.cookies())[0].value, "new");
});

test("concurrent refreshes are serialized per context", async () => {
    reset([cookie("session", "old")]);
    const target = context();
    const original = target.addCookies;
    let active = 0;
    let peak = 0;
    target.addCookies = async items => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 20));
        await original(items);
        active -= 1;
    };
    const sync = new BrowserAuthState();
    await Promise.all([sync.refresh(target), sync.refresh(target), sync.save(target)]);
    assert.equal(peak, 1);
});

test("localStorage restore executes only in its exact origin, not redirects or iframes", async () => {
    saveLocalStorageToBackup("https://example.test", { "metis-unified-login-tid": "synthetic" });
    let script;
    await installOriginStorage({ async addInitScript(callback, argument) { script = { callback, argument }; } }, "https://example.test/#/home");
    assert.ok(script);
    for (const origin of ["https://example.test", "http://example.test", "https://example.test:8443", "https://other.test"]) {
        const entries = new Map();
        vm.runInNewContext(`(${script.callback.toString()})(argument)`, {
            argument: script.argument, location: { origin }, localStorage: { getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value) },
        });
        assert.equal(entries.get("metis-unified-login-tid"), origin === "https://example.test" ? "synthetic" : undefined);
    }
});

test("legacy hostname backup is not replayed to HTTP or another port", async () => {
    saveLocalStorageToBackup("legacy.test", { access_token: "synthetic-legacy" });
    for (const url of ["https://legacy.test/", "http://legacy.test/", "https://legacy.test:8443/", "file:///fixture.html"]) {
        let calls = 0;
        await installOriginStorage({ async addInitScript() { calls += 1; } }, url);
        assert.equal(calls, url === "https://legacy.test/" ? 1 : 0);
    }
});

test("localStorage rotation saves repeatedly but cannot overwrite a newer shared login", async () => {
    const { getLocalStorageForOrigin } = await import("../src/chrome-helper.ts");
    const origin = "https://storage-rotation.test";
    saveLocalStorageToBackup(origin, { auth_token: "base" });
    const values = { auth_token: "base" };
    const target = {
        async storageState() { return { origins: [{ origin, localStorage: Object.entries(values).map(([name, value]) => ({ name, value })) }] }; },
    };
    await installOriginStorage({ async addInitScript() {}, context() { return target; } }, origin);
    const auth = new BrowserAuthState();
    values.auth_token = "first";
    assert.equal(await auth.saveLocalStorage(target), true);
    values.auth_token = "second";
    assert.equal(await auth.saveLocalStorage(target), true);
    assert.equal(getLocalStorageForOrigin(origin).auth_token, "second");
    saveLocalStorageToBackup(origin, { auth_token: "new-shared-login" });
    assert.equal(await auth.saveLocalStorage(target), true);
    assert.equal(getLocalStorageForOrigin(origin).auth_token, "new-shared-login");
    values.auth_token = "stale-local-rotation";
    values.theme = "dark";
    assert.equal(await auth.saveLocalStorage(target), false);
    assert.equal(getLocalStorageForOrigin(origin).auth_token, "new-shared-login");
    assert.equal(getLocalStorageForOrigin(origin).theme, "dark");
});

test("changed shared localStorage revision applies once without reverting later site rotation", async () => {
    const origin = "https://storage-revision.test";
    const values = new Map();
    const install = async () => {
        let installed;
        await installOriginStorage({ async addInitScript(callback, argument) { installed = { callback, argument }; } }, origin);
        return () => vm.runInNewContext(`(${installed.callback.toString()})(argument)`, {
            argument: installed.argument, location: { origin },
            localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) },
        });
    };
    saveLocalStorageToBackup(origin, { auth_token: "old" });
    const first = await install();
    first();
    values.set("auth_token", "site-rotated");
    first();
    assert.equal(values.get("auth_token"), "site-rotated");
    saveLocalStorageToBackup(origin, { auth_token: "new-shared" });
    const second = await install();
    second();
    assert.equal(values.get("auth_token"), "new-shared");
    values.set("auth_token", "site-rotated-again");
    second();
    assert.equal(values.get("auth_token"), "site-rotated-again");
});
