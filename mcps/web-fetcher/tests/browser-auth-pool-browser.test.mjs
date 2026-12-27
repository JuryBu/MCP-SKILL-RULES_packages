import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("large cookie pool: first request, server rotation and fresh Edge context", {
    skip: process.env.WEB_FETCHER_LIVE_LOGIN_TEST !== "1", timeout: 60000,
}, async testContext => {
    const temp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp, "web-fetcher-pool-"));
    process.env.WEB_FETCHER_PROFILE_BASE_DIR = root;
    let browser;
    const hits = [];
    const server = http.createServer((request, response) => {
        const cookies = (request.headers.cookie ?? "").split("; ");
        if (request.url === "/start") {
            hits.push(cookies.includes("active=ready") && !cookies.some(part => part.startsWith("rotate=")));
            response.writeHead(302, {
                Location: "/confirm", "Set-Cookie": "rotate=renewed; Path=/; HttpOnly; Max-Age=3600; SameSite=Lax",
            });
            response.end();
            return;
        }
        const good = cookies.includes("active=ready") && cookies.includes("rotate=renewed");
        if (request.url === "/confirm") hits.push(good);
        response.writeHead(good ? 200 : 401, { "Cache-Control": "no-store", "Content-Type": "text/plain" });
        response.end(good ? "both" : "incomplete");
    });
    try {
        const { chromium } = await import("playwright");
        const { BrowserAuthState } = await import("../src/browser-auth-state.ts");
        const { COOKIES_BACKUP_FILE } = await import("../src/constants.ts");
        assert.equal(path.dirname(COOKIES_BACKUP_FILE), root);
        const row = (domain, name, value, expires = -1) => ({
            domain, name, value, path: "/", secure: false, httpOnly: true, sameSite: "Lax", expires,
        });
        const others = Array.from({ length: 4363 }, (_, index) =>
            row("site-" + (index % 90) + ".test", "item-" + index, "synthetic"));
        const records = [row("127.0.0.1", "active", "ready"), row("127.0.0.1", "rotate", "old", 1), ...others];
        fs.writeFileSync(COOKIES_BACKUP_FILE, JSON.stringify(records));
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        const origin = "http://127.0.0.1:" + server.address().port;
        browser = await chromium.launch({ channel: "msedge", headless: true });
        const auth = new BrowserAuthState();
        const first = await browser.newContext();
        await auth.refresh(first);
        assert.equal((await first.cookies()).length, 0);
        assert.equal((await auth.cookiesForListing(first)).length, others.length + 1);
        await auth.refresh(first, origin + "/start");
        assert.deepEqual((await first.cookies()).map(item => item.name), ["active"]);
        const firstPage = await first.newPage();
        assert.equal((await firstPage.goto(origin + "/start")).status(), 200);
        assert.equal(await auth.save(first), true);
        await first.close();
        const next = await browser.newContext();
        await new BrowserAuthState().refresh(next, origin + "/confirm");
        const page = await next.newPage();
        assert.equal((await page.goto(origin + "/confirm")).status(), 200);
        assert.equal(await page.locator("body").innerText(), "both");
        assert.deepEqual(hits, [true, true, true]);
        const retained = JSON.parse(fs.readFileSync(COOKIES_BACKUP_FILE, "utf8")).filter(item => item.domain !== "127.0.0.1");
        assert.deepEqual(retained, others);
        testContext.diagnostic("4363 unrelated rows unchanged; initial, redirect and reopened requests authenticated");
    } finally {
        await browser?.close();
        if (server.listening) await new Promise(resolve => server.close(resolve));
        assert.equal(path.dirname(fs.realpathSync(root)), temp);
        assert.match(path.basename(root), /^web-fetcher-pool-[a-zA-Z0-9]+$/);
        assert.ok(!fs.lstatSync(root).isSymbolicLink());
        fs.rmSync(root, { recursive: true });
    }
});
