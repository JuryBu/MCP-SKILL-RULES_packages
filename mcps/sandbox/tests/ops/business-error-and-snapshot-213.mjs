import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sandboxRoot = path.resolve(__dirname, "..", "..");

test("Node 常规工具入口不再对外打协议层 isError: true", () => {
    const toolFiles = [
        "src/tools/exec.ts",
        "src/tools/read.ts",
        "src/tools/codex.ts",
        "src/tools/council.ts",
        "src/tools/launch.ts",
        "src/tools/session.ts",
        "src/tools/smart-search.ts",
    ];
    for (const rel of toolFiles) {
        const text = fs.readFileSync(path.join(sandboxRoot, rel), "utf8");
        assert.doesNotMatch(
            text,
            /\bisError\s*:\s*true\b/,
            `${rel} must not emit protocol-level isError: true for routine business errors`
        );
    }
});

test("Rust schema-snapshot.json 与 src/tools/agent.ts 及 src/index.ts 指南保持逐字对齐", () => {
    const snapshotPath = path.join(sandboxRoot, "rust", "assets", "schema-snapshot.json");
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    const agentTool = snapshot.tools.find((t) => t.name === "sandbox_agent");
    assert.ok(agentTool, "sandbox_agent missing from schema-snapshot.json");

    // 校验 Rust 快照不再残留旧文案，且包含新版有限重连提示
    assert.doesNotMatch(agentTool.description, /停止自动重发/);
    assert.match(agentTool.description, /模型请求断线后，核心按条件查单或在预算内有限重连。仍未知时先查原回执、执行及预算，不重复提交工具动作。/);

    // 校验 src/tools/agent.ts 中的 description 拼接结果与 schema-snapshot.json 100% 逐字一致
    const agentTs = fs.readFileSync(path.join(sandboxRoot, "src", "tools", "agent.ts"), "utf8");
    const match = agentTs.match(/const description = ([\s\S]*?);\r?\n\s*const handler =/);
    assert.ok(match, "Unable to locate description literal in src/tools/agent.ts");
    const parts = Array.from(match[1].matchAll(/'((?:\\.|[^'\\])*)'/g)).map((m) =>
        m[1].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
    );
    const tsDescription = parts.join("");
    assert.equal(
        agentTool.description,
        tsDescription,
        "rust/assets/schema-snapshot.json sandbox_agent.description drifted from src/tools/agent.ts"
    );

    // 校验 sandbox://guide 与 src/index.ts 同源段落一致
    const guideText = snapshot.guide?.contents?.[0]?.text || "";
    const indexTs = fs.readFileSync(path.join(sandboxRoot, "src", "index.ts"), "utf8");
    const newSentence = "模型请求断线后，核心按条件查单或在预算内有限重连；仍未知时沿原clientCommandId、conversationId、runId、expectedRunEpoch及预算查回，不重复提交收费或副作用动作。";
    assert.ok(guideText.includes(newSentence), "schema-snapshot.json guide missing updated reconnect guidance");
    assert.ok(indexTs.includes(newSentence), "src/index.ts guide missing updated reconnect guidance");
    assert.ok(!guideText.includes("停止自动重发收费动作"), "schema-snapshot.json guide still has stale sentence");
    assert.ok(!indexTs.includes("停止自动重发收费动作"), "src/index.ts guide still has stale sentence");
});

test("Cargo.toml 版本不低于 2.1.3", () => {
    const cargo = fs.readFileSync(path.join(sandboxRoot, "rust", "Cargo.toml"), "utf8");
    const m = cargo.match(/^version\s*=\s*"(\d+)\.(\d+)\.(\d+)"$/m);
    assert.ok(m, "Cargo.toml missing semver version");
    const [major, minor, patch] = m.slice(1).map(Number);
    const ge213 = major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 3)));
    assert.ok(ge213, `Cargo.toml version ${m[0]} must be >= 2.1.3`);
});

test("buildBusinessToolError 与 ensureModelVisibleToolResult 严格遵循 12-04 常规业务错误契约", async () => {
    const { stripTypeScriptTypes } = await import("node:module");
    const diagSrc = fs.readFileSync(path.join(sandboxRoot, "src", "admission-diagnostics.ts"), "utf8");
    const diagUrl = `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(diagSrc)).toString("base64")}`;
    const lifecycleSrc = fs.readFileSync(path.join(sandboxRoot, "src", "lifecycle.ts"), "utf8")
        .replace('"./admission-diagnostics.js"', JSON.stringify(diagUrl));
    const lifecycleUrl = `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(lifecycleSrc)).toString("base64")}`;
    const { buildBusinessToolError, ensureModelVisibleToolResult } = await import(lifecycleUrl);

    const basic = ensureModelVisibleToolResult(buildBusinessToolError({
        code: "invalid_action",
        message: "未知操作: bogus",
        hint: "请使用 start/exec/status/close/list",
    }));
    assert.equal(basic.isError, undefined, "routine business error must not set protocol isError");
    assert.equal(basic.structuredContent.ok, false);
    assert.equal(basic.structuredContent.error.code, "invalid_action");
    assert.equal(basic.structuredContent.error.retryable, false);
    assert.equal(basic.structuredContent.error.hint, "请使用 start/exec/status/close/list");
    assert.equal(basic.structuredContent.text, basic.content[0].text);
    assert.match(basic.content[0].text, /invalid_action/);

    const custom = ensureModelVisibleToolResult(buildBusinessToolError({
        code: "council_failed",
        message: "主持模型未响应",
        retryable: true,
        text: "❌ 审议失败: 主持模型未响应",
        error: { code: "E_TIMEOUT", message: "timeout", detail: { stage: "moderator" } },
        extra: { artifact: { runId: "r-1" } },
    }));
    assert.equal(custom.isError, undefined);
    assert.equal(custom.structuredContent.ok, false);
    assert.equal(custom.structuredContent.error.code, "E_TIMEOUT");
    assert.equal(custom.structuredContent.error.retryable, true);
    assert.deepEqual(custom.structuredContent.error.detail, { stage: "moderator" });
    assert.deepEqual(custom.structuredContent.artifact, { runId: "r-1" });
    assert.equal(custom.structuredContent.text, "❌ 审议失败: 主持模型未响应");
});
