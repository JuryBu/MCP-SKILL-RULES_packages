import assert from "node:assert/strict";
import { test, after } from "node:test";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-dedicated-unit-"));
process.env.WEB_FETCHER_PROFILE_BASE_DIR = path.join(root, "private");
const { BROWSER_PROFILES_BASE_DIR: base } = await import("../src/constants.ts");
const { dedicatedTarget, dedicatedLanding, acquireDedicatedProfile } = await import("../src/dedicated-profile.ts");
const { LoginBrowserInputSchema, HumanBrowserOpenInputSchema } = await import("../src/manual-login-input.ts");
const { registerLoginBrowser } = await import("../src/tools/login-browser.ts");
const { registerHumanBrowserTools } = await import("../src/tools/human-browser.ts");
const handlers = new Map();
const registry = { registerTool(name, _descriptor, handler) { handlers.set(name, handler); } };
registerHumanBrowserTools(registry);
registerLoginBrowser(registry);
const profileRef = character => "wf_google_" + character.repeat(32);
const options = { dedicatedProfile: "google", ownerId: "fixture-dashboard", profileRef: profileRef("a") };
const create = (params = options, executable = process.execPath) => acquireDedicatedProfile(params, executable);
async function setup(params = options) {
    const lease = await acquireDedicatedProfile(params, process.execPath, true);
    fs.writeFileSync(path.join(lease.browserDir, "Local State"), "{}");
    fs.mkdirSync(path.join(lease.browserDir, "Default"));
    fs.writeFileSync(path.join(lease.browserDir, "Default", "Preferences"), "{}");
    return lease;
}
const hasCode = expected => error => error.code === expected;
assert.equal(base, path.join(root, "private"));

after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^wf-dedicated-unit-/);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

test("dedicated mode is opt-in, requires an owner, and never accepts an arbitrary profile path or redirect", () => {
    for (const schema of [LoginBrowserInputSchema, HumanBrowserOpenInputSchema]) {
        assert.equal(schema.parse({}).dedicatedProfile, undefined);
        assert.equal(schema.safeParse({ dedicatedProfile: "../../Default" }).success, false);
        assert.deepEqual(schema.parse(options), options);
    }
    assert.equal(dedicatedTarget(options), "https://mail.google.com/");
    for (const startUrl of ["https://mail.google.com/mail/u/2/", "https://accounts.google.com/", "https://mail.google.com/mail/"]) {
        assert.equal(dedicatedTarget({ ...options, startUrl }), startUrl);
    }
    for (const ownerId of [undefined, " ", "global", " Global "]) {
        assert.throws(() => dedicatedTarget({ ...options, ownerId }), hasCode("PROFILE_OWNER_REQUIRED"));
    }
    for (const startUrl of ["file:///a", "http://mail.google.com/", "https://mail.google.com.attacker.test", "https://a@mail.google.com", "https://accounts.google.com/?continue=https://example.test", "https://mail.google.com/mail/#compose", "https://mail.google.com:333/", "https://mail.google.com/mail/u/0/../../"]) {
        assert.throws(() => dedicatedTarget({ ...options, startUrl }), hasCode("PROFILE_TARGET_INVALID"));
    }
    assert.throws(() => dedicatedTarget({ ...options, restoreState: true }), hasCode("PROFILE_OPTIONS_INVALID"));
});

test("bad requests do not create a profile, launch a fallback, or echo untrusted inputs", async () => {
    for (const tool of ["web_login_browser", "web_human_browser_open"]) {
        for (const [extra, expected] of [[{ ownerId: "global" }, "PROFILE_OWNER_REQUIRED"], [{ restoreState: true }, "PROFILE_OPTIONS_INVALID"], [{ startUrl: "https://example.test/private?example=DO_NOT_RETURN" }, "PROFILE_TARGET_INVALID"]]) {
            const result = await handlers.get(tool)({ ...options, ...extra });
            assert.notEqual(result.isError, true);
            assert.equal(result.structuredContent.ok, false);
            assert.equal(result.structuredContent.error.code, expected);
            assert.doesNotMatch(JSON.stringify(result), /DO_NOT_RETURN/);
        }
    }
    const implicit = await handlers.get("web_human_browser_open")({ headless: true, ownerId: "fixture" });
    assert.equal(implicit.structuredContent.error.code, "PROFILE_OPTIONS_INVALID");
    await assert.rejects(create({ ...options, headless: true }), hasCode("PROFILE_NOT_READY"));
    for (const reference of [undefined, "", "../Default", profileRef("z")]) {
        const refused = await handlers.get("web_human_browser_open")({ ...options, profileRef: reference, headless: true });
        assert.equal(refused.structuredContent.error.code, "PROFILE_REFERENCE_REQUIRED");
    }
    assert.equal(fs.existsSync(path.join(base, "dedicated-profiles")), false);
});

test("only one live application holds a slot, ownership is isolated, repeat release is harmless", async () => {
    const first = await setup();
    const other = await setup({ ...options, ownerId: "../other:owner", profileRef: profileRef("b") });
    try {
        assert.notEqual(other.browserDir, first.browserDir);
        assert.ok(path.relative(fs.realpathSync.native(base), other.browserDir).startsWith("dedicated-profiles" + path.sep));
        assert.equal(other.browserDir.includes("other"), false);
        await assert.rejects(create(), hasCode("PROFILE_BUSY"));
        const contender = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
            'import {acquireDedicatedProfile} from "./src/dedicated-profile.ts";try {const lease=await acquireDedicatedProfile(' + JSON.stringify(options) + ', process.execPath); await lease.release(); process.exitCode=1} catch(error){console.log(error.code)}'
        ], { encoding: "utf8", timeout: 13000, windowsHide: true });
        assert.equal(contender.status, 0, contender.stderr);
        assert.equal(contender.stdout.trim(), "PROFILE_BUSY");
    } finally {
        await other.release();
        await Promise.all([first.release(),first.release()]);
    }
    const reopened = await create();
    assert.equal(reopened.browserDir, first.browserDir);
    await reopened.release();
    await assert.rejects(create(options, path.resolve("package.json")), hasCode("PROFILE_UNSAFE"));
    await assert.rejects(create({ ...options, ownerId: "unrelated" }), hasCode("PROFILE_UNSAFE"));
    await assert.rejects(acquireDedicatedProfile(options, process.execPath, true), hasCode("PROFILE_UNSAFE"));
    const headless = await create({ ...options, headless: true });
    await headless.release();
    fs.unlinkSync(path.join(first.browserDir, "Default", "Preferences"));
    await assert.rejects(create(), hasCode("PROFILE_NOT_READY"));
});

test("previous still-running manual owner prevents another launch; identity mismatches are not overwritten", async () => {
    const recorded = { ...options, profileRef: profileRef("c"), ownerId: "owner-record" };
    const first = await setup(recorded);
    const marker = path.join(path.dirname(first.browserDir), "scope.json");
    first.markBrowser(process.pid);
    await first.release();
    await assert.rejects(create(recorded), hasCode("PROFILE_BUSY"));
    first.unmarkBrowser(process.pid);
    fs.writeFileSync(marker, "foreign");
    await assert.rejects(create(recorded), hasCode("PROFILE_UNSAFE"));
    assert.equal(fs.readFileSync(marker, "utf8"), "foreign");
});

test("landing diagnostics expose neither mailbox paths nor account queries and never assert an account is verified", () => {
    for (const [url, landing] of [
        ["https://accounts.google.com/v3/signin/accountchooser?continue=private", "account-selection"],
        ["https://accounts.google.com/ServiceLogin?private", "sign-in"],
        ["https://accounts.google.com/v3/signin/challenge/password?private", "challenge"],
        ["https://mail.google.com/mail/u/2/#inbox/private", "mail-origin"],
        ["https://mail.google.com.example.test/private", "unknown"], ["about:blank", "unknown"],
    ]) {
        const view = dedicatedLanding(url);
        assert.equal(view.landing, landing);
        assert.equal(view.url, landing === "unknown" ? "" : new URL(url).origin);
        assert.doesNotMatch(JSON.stringify(view), /private|\/mail\/u|accountVerified/);
    }
});

test("a missing reference stays a structured business error even for background polling", async context => {
    const { findChromePath } = await import("../src/chrome-helper.ts");
    if (!findChromePath()) return context.skip("requires the system Chrome path, launches no browser");
    const open = handlers.get("web_human_browser_open");
    const reserved = { ...options, profileRef: profileRef("f"), background: true, headless: true };
    const job = await open(reserved);
    const taskId = job.structuredContent.taskId;
    assert.ok(taskId);
    const foreign = await open({ taskId, ownerId: "someone-else" });
    assert.equal(foreign.structuredContent.error.code, "SESSION_OR_PAGE_NOT_FOUND");
    const result = await open({ taskId, ownerId: options.ownerId, waitSeconds: 4 });
    assert.equal(result.structuredContent.error.code, "PROFILE_NOT_READY");
    assert.equal(result.structuredContent.ok, false);
    assert.notEqual(result.isError, true);
    assert.equal(JSON.stringify(result).includes(reserved.profileRef), false);
});

test("an unfinished profile cannot report success; cancellation only ends its own child and permits reuse", async context => {
    const { findChromePath } = await import("../src/chrome-helper.ts");
    const browser = findChromePath();
    if (!browser) return context.skip("requires the system Chrome path, launches no browser");
    let cancelMode = false;
    let kills = 0;
    let starts = 0;
    let ready;
    const started = new Promise(resolve => { ready = resolve; });
    const login = handlers.get("web_login_browser");
    context.mock.method(childProcess, "spawn", (file, args) => {
        assert.equal(file, browser);
        assert.equal(args.at(-1), "https://mail.google.com/");
        assert.ok(args.includes("--profile-directory=Default"));
        assert.equal(args.some(arg => arg.startsWith("--remote-debugging")), false);
        starts++;
        const child = new EventEmitter();
        child.pid = process.pid;
        child.exitCode = child.signalCode = null;
        const exit = code => {
            child.exitCode = code;
            child.emit("exit", code);
        };
        child.kill = () => { kills++; queueMicrotask(() => exit(1)); };
        if (cancelMode) ready();
        else queueMicrotask(() => exit(0));
        return child;
    });
    const closed = await login({ ...options, profileRef: undefined, background: false, waitSeconds: 4 });
    assert.equal(closed.structuredContent.error.code, "PROFILE_NOT_READY");
    cancelMode = true;
    const params = { ...options, profileRef: profileRef("e") };
    const initialized = await acquireDedicatedProfile(params, browser, true);
    fs.mkdirSync(path.join(initialized.browserDir, "Default"));
    fs.writeFileSync(path.join(initialized.browserDir, "Default", "Preferences"), "{}");
    fs.writeFileSync(path.join(initialized.browserDir, "Local State"), "{}");
    await initialized.release();
    const pending = await login(params);
    const taskId = pending.structuredContent.taskId;
    await started;
    const duplicate = await login({ ownerId: params.ownerId });
    assert.equal(duplicate.structuredContent.error.code, "PROFILE_BUSY");
    assert.equal(JSON.stringify(duplicate).includes(params.profileRef), false);
    const wrong = await login({ taskId, ownerId: "unrelated", cancel: true });
    assert.equal(wrong.structuredContent.error.code, "LOGIN_TASK_NOT_FOUND");
    assert.equal(kills, 0);
    const aborted = await login({ taskId, ownerId: params.ownerId, cancel: true, waitSeconds: 4 });
    assert.equal(aborted.structuredContent.error.code, "LOGIN_CANCELLED");
    assert.equal(kills, 1);
    assert.equal(starts, 2);
    const reopened = await acquireDedicatedProfile(params, browser);
    await reopened.release();
});

test("unexpected disconnect does not certify process exit or permit a second launch", async context => {
    const { findChromePath } = await import("../src/chrome-helper.ts");
    const executable = findChromePath();
    if (!executable) return context.skip("requires the system Chrome path, launches no browser");
    const { chromium } = await import("playwright");
    const { openDedicatedBrowser } = await import("../src/dedicated-browser.ts");
    const params = { ...options, profileRef: profileRef("1") };
    const seed = await acquireDedicatedProfile(params, executable, true);
    fs.mkdirSync(path.join(seed.browserDir, "Default"));
    fs.writeFileSync(path.join(seed.browserDir, "Default", "Preferences"), "{}");
    fs.writeFileSync(path.join(seed.browserDir, "Local State"), "{}");
    await seed.release();
    let connected = true;
    const browser = {
        isConnected: () => connected,
        newBrowserCDPSession: async () => ({
            send: async method => {
                assert.equal(method, "SystemInfo.getProcessInfo");
                return { processInfo: [{ type: "browser", id: process.pid }] };
            },
            detach: async () => {},
        }),
    };
    context.mock.method(chromium, "launchPersistentContext", async (_dir, settings) => {
        assert.equal(settings.headless, true);
        return {
            browser: () => browser,
            pages: () => [{ goto: async () => ({ status: () => 200 }), isClosed: () => false }],
        };
    });
    const opened = await openDedicatedBrowser(params);
    connected = false;
    await assert.rejects(opened.close(), hasCode("PROFILE_EXIT_UNCONFIRMED"));
    await assert.rejects(acquireDedicatedProfile(params, executable), hasCode("PROFILE_BUSY"));
    seed.unmarkBrowser(process.pid);
    const reopened = await acquireDedicatedProfile(params, executable);
    await reopened.release();
});

test("private page redirect during the access check blocks the action and exposes no account path", async () => {
    const { ToolConcurrency } = await import("../src/tool-concurrency.ts");
    const { registerDedicatedPage } = await import("../src/page-access.ts");
    const { listBackgroundTasks } = await import("../src/background-tasks.ts");
    for (const failure of [false, true]) {
        let current = "https://mail.google.com/";
        let actions = 0;
        const page = {
            isClosed: () => false,
            url: () => current,
            evaluate: async () => {
                current = "https://accounts.google.com/v3/signin/accountchooser?continue=NOT_PUBLIC";
                if (failure) throw new Error("fixture navigation");
                return { title: "NOT_PUBLIC", visibleText: "NOT_PUBLIC", readyState: "complete" };
            },
        };
        registerDedicatedPage(page, dedicatedLanding);
        const sessions = { get: () => page, withOperation: (_id, _owner, invoke) => invoke() };
        const gate = new ToolConcurrency({ sessions });
        const result = await gate.run("web_interact", { ownerId: options.ownerId, sessionId: "synthetic", action: "click" }, async () => {
            actions++;
            return { content: [] };
        });
        assert.equal(actions, 0);
        assert.notEqual(result.isError, true);
        assert.equal(result.structuredContent.pageAccess.landing, "account-selection");
        assert.equal(result.structuredContent.error.code, "login_required");
        assert.doesNotMatch(JSON.stringify(result), /NOT_PUBLIC|web_human_verification/);
        assert.equal(listBackgroundTasks("human-verification", options.ownerId).length, 0);
    }
});

test("linked browser directory is rejected, never followed or cleaned", async () => {
    const linked = { ...options, ownerId: "linked", profileRef: profileRef("d") };
    const first = await acquireDedicatedProfile(linked, process.execPath, true);
    await first.release();
    const original = path.join(root, "untouched");
    fs.mkdirSync(original);
    fs.writeFileSync(path.join(original, "test.txt"), "original");
    fs.rmdirSync(first.browserDir);
    fs.symlinkSync(original, first.browserDir, process.platform === "win32" ? "junction" : "dir");
    try {
        await assert.rejects(create(linked), hasCode("PROFILE_UNSAFE"));
        assert.deepEqual(fs.readdirSync(original), ["test.txt"]);
    } finally {
        fs.unlinkSync(first.browserDir);
    }
});

function acquireInChild(directory, params, initialize = false, executable = process.execPath) {
    const script = [
        'import { acquireDedicatedProfile } from "./src/dedicated-profile.ts";',
        'try {',
        '    const lease = await acquireDedicatedProfile(' + JSON.stringify(params) + ', ' + JSON.stringify(executable) + ', ' + initialize + ');',
        '    console.log(JSON.stringify({ browserDir: lease.browserDir }));',
        '    await lease.release();',
        '} catch (error) { console.log(JSON.stringify({ error: error.code })); }',
    ].join("\n");
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        env: { ...process.env, WEB_FETCHER_PROFILE_BASE_DIR: directory },
        encoding: "utf8", timeout: 13000, windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim());
}

test("Windows short and mixed-case names use the same directory and process lock", { skip: process.platform !== "win32" }, async context => {
    const longRoot = fs.realpathSync.native(root);
    const shortRoot = childProcess.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:WF_TEST_ROOT).ShortPath"
    ], { env: { ...process.env, WF_TEST_ROOT: longRoot }, encoding: "utf8", timeout: 13000, windowsHide: true }).trim();
    if (!shortRoot || !path.relative(shortRoot, longRoot)) return context.skip("the test volume has no distinct 8.3 name");
    assert.equal(fs.realpathSync.native(shortRoot), longRoot);
    const alias = path.join(shortRoot, "PrIvAtE");
    const params = { ...options, profileRef: profileRef("2") };
    const current = await setup(params);
    try {
        assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(base));
        assert.deepEqual(acquireInChild(alias, params), { error: "PROFILE_BUSY" });
        assert.deepEqual(acquireInChild(path.join(longRoot, "private"), params), { error: "PROFILE_BUSY" });
    } finally {
        await current.release();
    }
    assert.deepEqual(acquireInChild(alias, params), { browserDir: current.browserDir });
});

test("an unresolved browser executable cannot create even an empty profile base", () => {
    const directory = path.join(root, "not-created", "private");
    const result = acquireInChild(directory, { ...options, profileRef: profileRef("4") }, true, path.join(root, "missing.exe"));
    assert.deepEqual(result, { error: "PROFILE_UNSAFE" });
    assert.equal(fs.existsSync(path.dirname(directory)), false);
});

test("a linked ancestor is rejected before creating a missing base inside it", () => {
    const original = path.join(root, "original");
    const linked = path.join(root, "alias");
    fs.mkdirSync(original);
    fs.writeFileSync(path.join(original, "sentinel"), "kept");
    fs.symlinkSync(original, linked, process.platform === "win32" ? "junction" : "dir");
    try {
        const params = { ...options, profileRef: profileRef("3") };
        assert.deepEqual(acquireInChild(path.join(linked, "missing", "private"), params, true), { error: "PROFILE_UNSAFE" });
        assert.deepEqual(fs.readdirSync(original), ["sentinel"]);
        assert.equal(fs.readFileSync(path.join(original, "sentinel"), "utf8"), "kept");
    } finally {
        fs.unlinkSync(linked);
    }
});
