import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sandboxRoot = path.resolve(__dirname, "..", "..");

test("Rust 2.2.0 schema-snapshot.json 完整收录 11 工具并与 OpenCode 13 字段契约及指南逐字对齐", () => {
    const snapshotPath = path.join(sandboxRoot, "rust", "assets", "schema-snapshot.json");
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    const names = snapshot.tools.map((t) => t.name);
    assert.equal(names.length, 11, `expected 11 tools in schema-snapshot.json, got ${names.length}: ${names.join(", ")}`);
    assert.ok(names.includes("sandbox_opencode"), "sandbox_opencode missing from schema-snapshot.json");

    // 保留既有 Rust 定制契约（防误覆写退化）
    const statusTool = snapshot.tools.find((t) => t.name === "sandbox_status");
    assert.match(statusTool.description, /零冷桥 Agent Server 描述符探活/, "sandbox_status Rust descriptor probe description must be preserved");
    const launchTool = snapshot.tools.find((t) => t.name === "sandbox_launch");
    assert.deepEqual(
        launchTool.inputSchema.properties.action.type,
        ["string", "null"],
        "sandbox_launch nullable action type must stay flat [string, null]"
    );

    // 精确校验 sandbox_opencode 13 字段（含 responseOffset）、必填 ownerId、strict 与描述逐字一致
    const ocTool = snapshot.tools.find((t) => t.name === "sandbox_opencode");
    const contractTs = fs.readFileSync(path.join(sandboxRoot, "src", "opencode", "contract.ts"), "utf8");
    const descMatch = contractTs.match(/export const openCodeDescription = "((?:\\.|[^"\\])*)";/);
    assert.ok(descMatch, "Unable to extract openCodeDescription from src/opencode/contract.ts");
    const expectedDesc = JSON.parse(`"${descMatch[1]}"`);
    assert.equal(ocTool.description, expectedDesc, "schema-snapshot sandbox_opencode description drifted from src/opencode/contract.ts");

    const props = Object.keys(ocTool.inputSchema.properties || {}).sort();
    assert.deepEqual(props, [
        "action",
        "background",
        "cwd",
        "mode",
        "model",
        "ownerId",
        "prompt",
        "requestId",
        "responseOffset",
        "sessionId",
        "standalone",
        "taskId",
        "waitSeconds",
    ]);
    assert.equal(ocTool.inputSchema.properties.responseOffset.type, "integer");
    assert.equal(ocTool.inputSchema.properties.responseOffset.minimum, 0);
    assert.deepEqual(ocTool.inputSchema.required, ["ownerId"]);
    assert.equal(ocTool.inputSchema.additionalProperties, false);

    // 校验 sandbox://guide 与 src/index.ts 的 ## sandbox_opencode 整段逐字同源（消除硬编码单句漂移）
    const guideText = snapshot.guide?.contents?.[0]?.text || "";
    const indexTs = fs.readFileSync(path.join(sandboxRoot, "src", "index.ts"), "utf8");
    const sectionStart = "## sandbox_opencode — 调用本机 OpenCode";
    const sectionEnd = "## 外部模型与 Sandbox Agent";
    const extractSection = (text, label) => {
        const i0 = text.indexOf(sectionStart);
        const i1 = text.indexOf(sectionEnd, i0 >= 0 ? i0 : 0);
        assert.ok(i0 >= 0 && i1 > i0, `${label} missing ${sectionStart} .. ${sectionEnd}`);
        return text.slice(i0, i1).replace(/\r\n/g, "\n").trim();
    };
    const srcSection = extractSection(indexTs, "src/index.ts");
    const snapSection = extractSection(guideText, "schema-snapshot.json");
    assert.equal(snapSection, srcSection, "schema-snapshot.json sandbox_opencode guide section drifted from src/index.ts");
    assert.match(guideText, /对外 11 工具协议/, "schema-snapshot guide banner should reflect 11 tools");
});

test("Rust >=2.2.0 路由、冷桥 ownerId 边界、动态工具数与 Node OpenCode 出口规范", () => {
    const cargo = fs.readFileSync(path.join(sandboxRoot, "rust", "Cargo.toml"), "utf8");
    const verMatch = cargo.match(/^version\s*=\s*"(\d+)\.(\d+)\.(\d+)"$/m);
    assert.ok(verMatch, "rust/Cargo.toml must declare semver version");
    const [maj, min] = [Number(verMatch[1]), Number(verMatch[2])];
    assert.ok(maj > 2 || (maj === 2 && min >= 2), `rust/Cargo.toml version ${verMatch[0]} must be >= 2.2.0`);

    const cargoLock = fs.readFileSync(path.join(sandboxRoot, "rust", "Cargo.lock"), "utf8");
    assert.match(
        cargoLock,
        new RegExp(`name = "sandbox-mcp"\\r?\\nversion = "${verMatch[1]}\\.${verMatch[2]}\\.${verMatch[3]}"`),
        `rust/Cargo.lock sandbox-mcp must match Cargo.toml (${verMatch[1]}.${verMatch[2]}.${verMatch[3]})`
    );

    const modRs = fs.readFileSync(path.join(sandboxRoot, "rust", "src", "tools", "mod.rs"), "utf8");
    assert.match(modRs, /"sandbox_opencode"\s*=>\s*\{[\s\S]*?validate_opencode_owner_id[\s\S]*?call_cold_bridge/, "mod.rs must guard ownerId and route sandbox_opencode to call_cold_bridge");
    assert.match(modRs, /CATALOG\.tools\.len\(\)/, "mod.rs unknown_tool hint must use dynamic CATALOG.tools.len()");

    const bridgeRs = fs.readFileSync(path.join(sandboxRoot, "rust", "src", "cold_bridge.rs"), "utf8");
    assert.match(bridgeRs, /"sandbox_opencode"/, "cold_bridge.rs must allow sandbox_opencode");
    assert.match(bridgeRs, /GRACEFUL_SHUTDOWN_TIMEOUT\s*:\s*Duration\s*=\s*Duration::from_secs\(15\)/, "cold_bridge.rs graceful shutdown must allow OpenCode cleanup chain");
    assert.match(bridgeRs, /fn unknown_result_message\(/, "cold_bridge.rs must scope opencode action=status wording only to sandbox_opencode");
    // 确认不会把 sandbox_opencode 加入自动补默认 ownerId 的白名单
    const ownerDefaultMatch = bridgeRs.match(/if matches!\(name,\s*([^)]+)\)\s*\{\s*if let \(Some\(owner\), Some\(args\)\)/s);
    assert.ok(ownerDefaultMatch, "Unable to locate default ownerId injection guard in cold_bridge.rs");
    assert.ok(
        !ownerDefaultMatch[1].includes("sandbox_opencode"),
        "cold_bridge.rs must NOT auto-fill default ownerId=global for sandbox_opencode"
    );

    const ocToolTs = fs.readFileSync(path.join(sandboxRoot, "src", "tools", "opencode.ts"), "utf8");
    assert.doesNotMatch(ocToolTs, /\bisError\s*:\s*true\b/, "src/tools/opencode.ts must not emit protocol-level isError: true");
    assert.match(ocToolTs, /ensureModelVisibleToolResult/, "src/tools/opencode.ts must wrap results with ensureModelVisibleToolResult");

    const coldControlTs = fs.readFileSync(path.join(sandboxRoot, "src", "cold-worker-control.ts"), "utf8");
    assert.match(coldControlTs, /activeOpenCodeTasks\(\)/, "src/cold-worker-control.ts must include activeOpenCodeTasks() in runningTasks");
});

test("Rust 2.2.0 launch 冷恢复拆锁与分代防伪缓存关键不变量", () => {
    const launchRs = fs.readFileSync(path.join(sandboxRoot, "rust", "src", "tools", "launch.rs"), "utf8");
    const regRs = fs.readFileSync(path.join(sandboxRoot, "rust", "src", "tools", "launch_registry.rs"), "utf8");
    assert.match(launchRs, /MutationTracker/, "launch.rs must track in-flight mutations with generation/seq");
    assert.match(launchRs, /cache_disabled/, "launch.rs must implement session circuit breaker on cache mismatch");
    assert.match(launchRs, /verify_rescan_used/, "launch.rs must bound immediate rescan to prevent hot spin");
    assert.match(launchRs, /effective_boot_started_ms/, "launch.rs must guard against NTP clock drift");
    assert.match(regRs, /bytes_fingerprint/, "launch_registry.rs must hash raw file bytes for finished records");
    assert.match(regRs, /fingerprint_hex/, "launch_registry.rs must verify SHA-256 fingerprint against tampered cache");
    assert.match(regRs, /is_transient_win_lock_error/, "launch_registry.rs must retry Win32 transient share violations");
});
