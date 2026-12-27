import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import fileSystem from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

test("managed login: scoped restore, temporary data rotation, close, reopen, sign out and reopen", {
    skip: process.env.WEB_FETCHER_LIVE_LOGIN_TEST !== "1", timeout: 150000,
}, async context => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "web-login-delta-browser-"));
    process.env.WEB_FETCHER_PROFILE_BASE_DIR = path.join(root, "backup");
    for (const key of ["TEMP", "TMP", "TMPDIR"]) process.env[key] = root;
    const { humanBrowserManager: manager } = await import("../src/human-browser/manager.ts");
    const { registerHumanBrowserTools } = await import("../src/tools/human-browser.ts");
    const helper = await import("../src/chrome-helper.ts");
    const { COOKIES_BACKUP_FILE, LOCALSTORAGE_BACKUP_FILE } = await import("../src/constants.ts");
    assert.equal(path.dirname(COOKIES_BACKUP_FILE), path.join(root, "backup"));
    const ownerId = "isolated-test-user";
    const requests = [];
    const server = http.createServer((request, response) => {
        requests.push(request.url);
        response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
        const loggedIn = (request.headers.cookie ?? "").split("; ").includes("fixture-user=one");
        response.end(`<!doctype html><title>Fixture</title><main id="state"></main>
            <script>document.querySelector("#state").textContent = ${loggedIn} && localStorage.getItem("first") === "one"
                ? (localStorage.getItem("second") === "two" && document.cookie.includes("fixture-second=two") ? "both" : "first")
                : "signed-out"</script>`);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const startUrl = `${origin}/test`;
    const cookie = (domain, name, value) => ({ domain, name, value, expires: Math.floor(Date.now() / 1000) + 7200,
        secure: false, httpOnly: true, sameSite: "Lax", path: "/" });
    const other = cookie("other.example.test", "untouched", "original");
    helper.saveCookiesToBackup([other, cookie("127.0.0.1", "fixture-user", "one")]);
    helper.saveLocalStorageToBackup(origin, { first: "one" });
    const handlers = new Map();
    registerHumanBrowserTools({ registerTool(name, definition, handler) { handlers.set(name, { definition, handler }); } });
    const original = manager.open.bind(manager);
    context.mock.method(manager, "open", params => original({ ...params, headless: true }));
    const open = async expected => {
        const tool = handlers.get("web_human_browser_open");
        assert.ok(tool.definition.inputSchema.restoreState);
        const output = await tool.handler({ startUrl, ownerId, restoreState: true });
        assert.ok(!output.isError && output.structuredContent?.ok !== false, output.content[0].text);
        const info = JSON.parse(output.content[0].text.split("\n⏱")[0]);
        const page = manager.getPage(info.humanSessionId, info.pages[0].pageId, ownerId);
        assert.equal(await page.locator("#state").innerText(), expected);
        assert.equal((await page.context().cookies()).some(item => item.domain === other.domain), false);
        return { page, id: info.humanSessionId };
    };
    const close = async id => {
        const out = await handlers.get("web_human_browser_close").handler({ humanSessionId: id, ownerId });
        assert.ok(!out.isError && out.structuredContent?.ok !== false, out.content[0].text);
        const report = JSON.parse(out.content[0].text.split("\n⏱")[0]);
        assert.equal(report.closed, true);
        assert.equal(report.profileRetained, false);
        assert.equal(report.storageSnapshot.recoveryComplete, true);
        assert.deepEqual(report.storageSnapshot.errors, []);
        assert.ok(!out.content[0].text.includes("fixture-user"));
    };
    try {
        const first = await open("first");
        await first.page.evaluate(() => {
            document.cookie = "temp=nonce;path=/";
            localStorage.setItem("temp", "nonce");
        });
        await manager.describe(first.id, ownerId);
        await first.page.evaluate(() => {
            document.cookie = "temp=;path=/;max-age=0";
            document.cookie = "fixture-second=two;path=/;max-age=3600";
            localStorage.removeItem("temp");
            localStorage.setItem("second", "two");
        });
        const rotated = await manager.describe(first.id, ownerId);
        assert.deepEqual(rotated.storageSnapshot.errors, []);
        assert.equal(rotated.storageSnapshot.cookieEvidence.deletedCount, 1);
        await close(first.id);
        const second = await open("both");
        await second.page.context().clearCookies();
        await second.page.evaluate(() => localStorage.clear());
        const logout = await manager.describe(second.id, ownerId);
        assert.deepEqual(logout.storageSnapshot.errors, []);
        assert.equal(logout.storageSnapshot.savedCookieCount, 0);
        await second.page.reload();
        assert.equal(await second.page.locator("#state").innerText(), "signed-out");
        assert.equal(await second.page.evaluate(() => localStorage.getItem("first")), null);
        await close(second.id);
        const final = await open("signed-out");
        await close(final.id);
        assert.deepEqual(JSON.parse(await fs.readFile(COOKIES_BACKUP_FILE, "utf8")), [other]);
        assert.deepEqual(helper.getLocalStorageForOrigin(origin), {});
        assert.ok(requests.every(url => url === "/test" || url === "/favicon.ico"));
        assert.equal(requests.filter(url => url === "/test").length, 4);
        context.diagnostic("first account -> both -> sign-out -> fresh signed-out window; unrelated site preserved");
        const failedRestore = context.mock.method(helper.StorageWriteState.prototype, "storageForRestore", () => {
            throw new Error("private-data-must-not-be-returned");
        });
        const degraded = await open("signed-out");
        failedRestore.mock.restore();
        const details = await manager.describe(degraded.id, ownerId);
        assert.match(details.preparationWarning, /未完整导入/);
        assert.doesNotMatch(JSON.stringify(details), /private-data-must-not-be-returned/);
        assert.equal(degraded.page.url(), startUrl);
        await close(degraded.id);
        context.diagnostic("restore failure: window usable, target loaded, warning visible");
        const interrupted = await open("signed-out");
        const session = manager.sessions.get(interrupted.id);
        await interrupted.page.evaluate(() => { document.cookie = "short-lived=last-observed;path=/"; });
        const observed = await manager.describe(interrupted.id, ownerId);
        assert.equal(observed.storageSnapshot.savedCookieCount, 1);
        await session.tracker.stop();
        await interrupted.page.context().clearCookies();
        const control = await session.cdpBrowser.newBrowserCDPSession();
        await control.send("Browser.close").catch(() => undefined);
        await helper.waitForChromeClose(session.chrome.process);
        const incomplete = await manager.closeWithReport(interrupted.id, ownerId);
        assert.equal(incomplete.storageSnapshot.cookieEvidence.retainedSessionCount, 1);
        assert.equal(incomplete.storageSnapshot.recoveryComplete, false);
        assert.equal(incomplete.profileRetained, true);
        assert.equal(incomplete.storageSnapshot.cookieEvidence.keyCount, 0);
        assert.doesNotMatch(JSON.stringify(incomplete), /last-observed/);
        context.diagnostic("manual close between samples: previous session remains unconfirmed, not reported as final");
        const { chromium } = await import("playwright");
        const browser = await chromium.launch({ channel: "msedge", headless: true });
        try {
            const setup = async identity => {
                const isolated = await browser.newContext();
                const page = await isolated.newPage();
                await page.goto(startUrl);
                await page.evaluate(value => {
                    document.cookie = "race-id=" + value + ";path=/;max-age=3600";
                    localStorage.setItem("race-id", value);
                }, identity);
                return { isolated, page, state: new helper.StorageWriteState() };
            };
            const firstWindow = await setup("one");
            const secondWindow = await setup("two");
            const waiting = Promise.withResolvers();
            const release = Promise.withResolvers();
            const delayed = helper.snapshotBrowserStorage({
                cookies: () => secondWindow.isolated.cookies(),
                pages: () => [{ url: () => secondWindow.page.url(), evaluate: async command => {
                    waiting.resolve();
                    await release.promise;
                    return secondWindow.page.evaluate(command);
                } }],
            }, {}, secondWindow.state, "managed");
            await waiting.promise;
            const accepted = await helper.snapshotBrowserStorage(firstWindow.isolated, {}, firstWindow.state, "managed");
            release.resolve();
            const refused = await delayed;
            assert.deepEqual(accepted.errors, []);
            assert.equal(refused.issues.filter(issue => issue.code === "backup-conflict").length, 2);
        } finally {
            await browser.close();
        }
        const reopened = await open("signed-out");
        assert.deepEqual(await reopened.page.evaluate(() => ({
            cookie: document.cookie.includes("race-id=one"), webStorage: localStorage.getItem("race-id"),
        })), { cookie: true, webStorage: "one" });
        await close(reopened.id);
        context.diagnostic("two isolated real Edge contexts -> conflicting interleave -> fresh managed Chrome reads the same winning account in both stores");
        const failureWindow = await open("signed-out");
        const failureSession = manager.sessions.get(failureWindow.id);
        await failureSession.tracker.stop();
        await failureWindow.page.evaluate(() => {
            document.cookie = "race-id=uncommitted;path=/;max-age=3600";
            localStorage.setItem("race-id", "uncommitted");
        });
        const originalRename = fileSystem.renameSync;
        const denyStorageWrite = context.mock.method(fileSystem, "renameSync", (source, target) => {
            if (target === LOCALSTORAGE_BACKUP_FILE) throw Object.assign(new Error("synthetic denial"), { code: "EACCES" });
            return originalRename(source, target);
        });
        const browserControl = await failureSession.cdpBrowser.newBrowserCDPSession();
        await browserControl.send("Browser.close").catch(() => undefined);
        await helper.waitForChromeClose(failureSession.chrome.process);
        const failedClose = await manager.closeWithReport(failureWindow.id, ownerId);
        denyStorageWrite.mock.restore();
        assert.equal(failedClose.storageSnapshot.recoveryComplete, false);
        assert.ok(failedClose.storageSnapshot.issues.some(issue => issue.code === "paired-write-incomplete"));
        assert.equal(failedClose.profileRetained, true);
        const afterFailure = await open("signed-out");
        assert.deepEqual(await afterFailure.page.evaluate(() => ({
            cookie: document.cookie.includes("race-id=one"), webStorage: localStorage.getItem("race-id"),
        })), { cookie: true, webStorage: "one" });
        await close(afterFailure.id);
        context.diagnostic("manual close with failed storage rename -> profile retained, new Chrome reads the previous intact pair");
    } finally {
        await manager.closeAll();
        await new Promise(resolve => server.close(resolve));
        assert.ok(path.basename(root).startsWith("web-login-delta-browser-"));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});
