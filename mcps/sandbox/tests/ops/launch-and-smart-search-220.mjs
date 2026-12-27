import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sandboxRoot = path.resolve(__dirname, "..", "..");

// 隔离测试数据根，并禁用原生监控常驻子进程以便测试秒级干净退出
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-launch-ss-220-"));
process.env.SANDBOX_DATA_ROOT = tempRoot;
process.env.SANDBOX_LAUNCH_DIR = path.join(tempRoot, "launches");
process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH = path.join(tempRoot, "nonexistent-job-runner.exe");

test.after(() => {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

function resolveToolUrl(relWithoutExt) {
    const bundleRoot = process.env.SANDBOX_TEST_BUNDLE;
    if (bundleRoot) {
        return pathToFileURL(path.join(bundleRoot, "dist", `${relWithoutExt}.js`)).href;
    }
    if (process.env.SANDBOX_TEST_TARGET === "dist") {
        return pathToFileURL(path.join(sandboxRoot, "dist", `${relWithoutExt}.js`)).href;
    }
    return pathToFileURL(path.join(sandboxRoot, "src", `${relWithoutExt}.ts`)).href;
}

function createFakeServer() {
    const handlers = new Map();
    return {
        handlers,
        tool(name, _desc, _shape, handler) {
            handlers.set(name, handler);
        },
    };
}

test("launch.ts appendTiming mirrors structuredContent.text on business error without isError", async () => {
    const { registerLaunch } = await import(resolveToolUrl("tools/launch"));
    const fakeRunner = path.join(tempRoot, "fake-job-runner.exe");
    fs.writeFileSync(fakeRunner, "");
    const prevRunner = process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH;
    process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH = fakeRunner;
    try {
        const server = createFakeServer();
        registerLaunch(server);
        const handler = server.handlers.get("sandbox_launch");
        assert.equal(typeof handler, "function");

        const res = await handler(
            {
                command: "echo hi",
                cwd: tempRoot,
                ownerId: "test-launch-append-timing",
            },
            {
                get signal() {
                    throw new Error("synthetic-launch-catch-boom");
                },
            }
        );

        assert.equal(res.isError, undefined, "business error must not set protocol isError: true");
        assert.equal(res.structuredContent?.ok, false);
        assert.equal(res.structuredContent?.error?.code, "launch_start_failed");
        assert.match(res.structuredContent?.error?.message ?? "", /synthetic-launch-catch-boom/);
        assert.equal(typeof res.content?.[0]?.text, "string");
        assert.match(res.content[0].text, /耗时/);
        assert.equal(
            res.structuredContent?.text,
            res.content[0].text,
            "appendTiming must run ensureModelVisibleToolResult so structuredContent.text mirrors content[0].text"
        );
    } finally {
        if (prevRunner === undefined) delete process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH;
        else process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH = prevRunner;
    }
});

test("smart-search.ts non-Error thrown value does not render undefined in failure text", async () => {
    const { registerSmartSearch } = await import(resolveToolUrl("tools/smart-search"));
    const server = createFakeServer();
    registerSmartSearch(server);
    const handler = server.handlers.get("smart_search");
    assert.equal(typeof handler, "function");

    const poisonParams = {
        query: "test",
        mode: "exact",
        get searchPath() {
            throw "non-error-string-boom";
        },
    };

    const res = await handler(poisonParams);
    assert.equal(res.isError, undefined, "business error must not set protocol isError: true");
    assert.equal(res.structuredContent?.ok, false);
    assert.equal(res.structuredContent?.error?.code, "smart_search_failed");
    assert.equal(res.structuredContent?.error?.message, "non-error-string-boom");
    assert.match(res.content?.[0]?.text ?? "", /non-error-string-boom/);
    assert.doesNotMatch(res.content?.[0]?.text ?? "", /undefined/);
    assert.equal(res.structuredContent?.text, res.content?.[0]?.text);

    const poisonObj = {
        query: "test",
        mode: "exact",
        get searchPath() {
            throw { message: "plain-object-failure-msg" };
        },
    };
    const resObj = await handler(poisonObj);
    assert.equal(resObj.isError, undefined);
    assert.equal(resObj.structuredContent?.ok, false);
    assert.equal(resObj.structuredContent?.error?.message, "plain-object-failure-msg");
    assert.doesNotMatch(resObj.content?.[0]?.text ?? "", /\[object Object\]/);
});
