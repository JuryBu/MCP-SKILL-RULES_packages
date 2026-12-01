import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createLinkedAbortSignal, withLinkedAbortSignal } from "../src/abort-signal.mjs";
import { ChannelContentReader } from "../src/channel-content.mjs";
import { digest } from "../src/contracts.mjs";

const execFileAsync = promisify(execFile);
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(TEST_DIR, "..");
const SRC_ROOT = path.join(PKG_ROOT, "src");

function collectMjsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectMjsFiles(full, out);
    else if (entry.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

test("createLinkedAbortSignal: 单信号零分配透传、同步已中止拦截、传播与幂等清理", () => {
  const empty = createLinkedAbortSignal();
  assert.equal(empty.signal, undefined);
  assert.equal(empty.timedOut(), false);
  empty.cleanup();

  const lone = new AbortController();
  const passthrough = createLinkedAbortSignal({ signals: [lone.signal, null, undefined, lone.signal] });
  assert.equal(passthrough.signal, lone.signal);
  passthrough.cleanup();

  const already = new AbortController();
  already.abort("pre_aborted");
  const other = new AbortController();
  const pre = createLinkedAbortSignal({ signals: [other.signal, already.signal] });
  assert.equal(pre.signal.aborted, true);
  assert.equal(pre.signal.reason, "pre_aborted");
  assert.equal(pre.timedOut(), false);
  pre.cleanup();

  const a = new AbortController();
  const b = new AbortController();
  const linked = createLinkedAbortSignal({ signals: [a.signal, b.signal] });
  assert.equal(linked.signal.aborted, false);
  a.abort("boom");
  assert.equal(linked.signal.aborted, true);
  assert.equal(linked.signal.reason, "boom");
  linked.cleanup();
  linked.cleanup();

  const c = new AbortController();
  const d = new AbortController();
  const cleaned = createLinkedAbortSignal({ signals: [c.signal, d.signal] });
  cleaned.cleanup();
  c.abort("after_cleanup");
  assert.equal(cleaned.signal.aborted, false);
});

test("createLinkedAbortSignal & withLinkedAbortSignal: 超时 reason 与异常路径确定性清理", async () => {
  const immediate = createLinkedAbortSignal({ timeoutMs: 0, timeoutReason: "zero_timeout" });
  assert.equal(immediate.signal.aborted, true);
  assert.equal(immediate.signal.reason, "zero_timeout");
  assert.equal(immediate.timedOut(), true);

  const outer = new AbortController();
  const timed = createLinkedAbortSignal({ signals: [outer.signal], timeoutMs: 30 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(timed.signal.aborted, true);
  assert.equal(timed.timedOut(), true);
  assert.equal(timed.signal.reason?.name, "TimeoutError");
  timed.cleanup();

  const longLived = new AbortController();
  let capturedSignal;
  await assert.rejects(
    withLinkedAbortSignal({ signals: [longLived.signal], timeoutMs: 5000 }, async ({ signal }) => {
      capturedSignal = signal;
      throw new Error("expected_error");
    }),
    /expected_error/,
  );
  longLived.abort("post_throw");
  assert.equal(capturedSignal.aborted, false);
});

test("createLinkedAbortSignal: isolate 隔离长命信号、timeoutMs 边界值校验与注册异常回滚", () => {
  // 1. isolate: true 防止单信号透传将长命信号暴露给不清理监听的外部 SDK
  const lifetime = new AbortController();
  let added = 0;
  let removed = 0;
  const origAdd = lifetime.signal.addEventListener.bind(lifetime.signal);
  const origRemove = lifetime.signal.removeEventListener.bind(lifetime.signal);
  lifetime.signal.addEventListener = (...args) => { added += 1; return origAdd(...args); };
  lifetime.signal.removeEventListener = (...args) => { removed += 1; return origRemove(...args); };

  const isolated = createLinkedAbortSignal({ signals: [lifetime.signal], isolate: true });
  assert.notEqual(isolated.signal, lifetime.signal);
  // 模拟不清理监听的外部 SDK 往短命子信号上挂监听
  isolated.signal.addEventListener("abort", () => {});
  isolated.cleanup();
  assert.equal(added, 1);
  assert.equal(removed, 1);

  // 2. timeoutMs 边界：null/Infinity 视为无超时，NaN/非数字显式抛错，超大值封顶不溢出
  const noTimeoutNull = createLinkedAbortSignal({ signals: [lifetime.signal], timeoutMs: null });
  assert.equal(noTimeoutNull.signal, lifetime.signal);
  assert.equal(noTimeoutNull.signal.aborted, false);
  assert.equal(noTimeoutNull.timedOut(), false);

  const noTimeoutInf = createLinkedAbortSignal({ signals: [lifetime.signal], timeoutMs: Infinity });
  assert.equal(noTimeoutInf.signal, lifetime.signal);
  assert.equal(noTimeoutInf.signal.aborted, false);

  assert.throws(() => createLinkedAbortSignal({ timeoutMs: Number.NaN }), RangeError);
  assert.throws(() => createLinkedAbortSignal({ timeoutMs: "1000" }), RangeError);

  const hugeTimeout = createLinkedAbortSignal({ timeoutMs: 1e15 });
  assert.equal(hugeTimeout.signal.aborted, false);
  hugeTimeout.cleanup();

  // 3. 中途遇到非法源信号时回滚已注册的前序监听
  const beforeRollbackAdded = added;
  const beforeRollbackRemoved = removed;
  assert.throws(() => createLinkedAbortSignal({ signals: [lifetime.signal, { aborted: false }] }));
  assert.equal(added, beforeRollbackAdded + 1);
  assert.equal(removed, beforeRollbackRemoved + 1);
});

test("ChannelContentReader: 下载落盘 commitOutcome 挂起期间 close() 仍能中止 entry.signal", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cc-close-race-"));
  try {
    let releaseFirstUpdate;
    let updateCalls = 0;
    let capturedSignal;
    const ledger = {
      async read() { return null; },
      async begin({ contentKey, source, parameters }) {
        return { created: true, operation: { operation_id: "op-1", content_key: contentKey, source, parameters, status: "pending" } };
      },
      async update() {
        updateCalls += 1;
        if (updateCalls === 1) {
          await new Promise(resolve => { releaseFirstUpdate = resolve; });
        }
        return { ok: true };
      },
      async close() { return { closed: true, pending_downloads: [] }; },
    };
    const transport = {
      async readConfiguredRecent() {
        return {
          ok: true,
          target: { type: "group", id: "88000001" },
          identity: { selfId: "77000009" },
          requestedCount: 1,
          returnedCount: 1,
          messages: [{
            messageId: "-88000002",
            messageSeq: "7",
            time: "2026-12-01T04:00:00.000Z",
            senderId: "77000002",
            senderName: "synthetic",
            isSelf: false,
            text: "[CQ:file]",
            mentionedUserIds: [],
            replyMessageId: null,
            attachments: [{ type: "file", fileId: "f1", fileName: "a.txt", fileBytes: 4, downloadable: true, attachment_ref: "ref1" }],
          }],
        };
      },
      async downloadConfiguredFile(_params, { signal }) {
        capturedSignal = signal;
        throw new Error("fail_fast");
      },
    };
    const src = {
      window_key: `window:${digest(["qq", "synthetic-napcat", "group", "88000001"])}`,
      channel: "qq",
      component: "synthetic-napcat",
      window_type: "group",
      window_id: "88000001",
      channel_binding_id: "synthetic-group-binding",
      target_key: "synthetic-group-target",
      conversation_id: "synthetic-core-component",
      owner_sender_allowlist: ["77000001"],
      source_target: {
        machine_id: "development",
        host: "qq",
        surface: "group",
        conversation_id: "synthetic-group-target",
        binding_id: "synthetic-group-binding",
        binding_generation: 1,
        adapter_id: "synthetic-adapter",
      },
    };
    const caller = { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "c1" };
    const principal = {
      id: "p1",
      identity: caller,
      allowed_channel_reads: ["synthetic-group-binding"],
      allowed_channel_downloads: ["synthetic-group-binding"],
      allowed_targets: ["*"],
    };
    const reader = new ChannelContentReader({
      sources: [src],
      adapters: new Map([["synthetic-adapter", { transport, conversationId: "synthetic-core-component", closed: false }]]),
      temporaryRoot: dir,
      downloadLedger: ledger,
    });
    const readRes = await reader.read(principal, { caller, channel: "qq", window_type: "group", window_id: "88000001", count: 1 });
    const ref = readRes.messages[0].attachments[0].attachment_ref;
    const dlPromise = reader.download(principal, { caller, channel: "qq", window_type: "group", window_id: "88000001", attachment_ref: ref });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(capturedSignal);
    assert.equal(capturedSignal.aborted, false);
    const closePromise = reader.close();
    assert.equal(capturedSignal.aborted, true);
    releaseFirstUpdate();
    await assert.rejects(dlPromise, error => error?.code === "service_closing");
    await closePromise;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("源码防回归门禁: src/ 下禁止直接使用 AbortSignal.any 或 AbortSignal.timeout", () => {
  const violations = [];
  for (const file of collectMjsFiles(SRC_ROOT)) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      const stripped = line.replace(/\/\/.*$/, "").replace(/\/\*[\s\S]*?\*\//g, "");
      if (/\bAbortSignal\.(any|timeout)\s*\(/.test(stripped)) {
        violations.push(`${path.relative(SRC_ROOT, file)}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(violations, []);
});

test("192 MiB 堆上限压力防回归: 150,000 次长短信号组合 + 8,000 次 NapcatRelayTransport + 4,000 次 NapcatMcpTransport 热路径零 OOM、零线性泄漏", async () => {
  const script = `
    import { createLinkedAbortSignal } from ${JSON.stringify(new URL("../src/abort-signal.mjs", import.meta.url).href)};
    import { NapcatRelayTransport } from ${JSON.stringify(new URL("../src/transports/napcat-relay.mjs", import.meta.url).href)};
    import { NapcatMcpTransport } from ${JSON.stringify(new URL("../src/transports/napcat-mcp.mjs", import.meta.url).href)};

    const longLived = new AbortController();
    const t0 = Date.now();
    global.gc();
    const heapBeforeLinks = process.memoryUsage().heapUsed;
    for (let i = 0; i < 150000; i += 1) {
      const shortC = new AbortController();
      const linked = createLinkedAbortSignal({ signals: [shortC.signal, longLived.signal] });
      linked.cleanup();
    }
    global.gc();
    const heapAfterLinks = process.memoryUsage().heapUsed;
    const linksElapsedMs = Date.now() - t0;

    // 模拟生产高频 NapcatRelayTransport.#call 热路径（开发机每 1.5s 触发）
    const fakeRelayClient = {
      async connect() {},
      async close() {},
      async callTool() {
        return { structuredContent: { ok: true, status: "ready" } };
      },
    };
    const relayTransport = new NapcatRelayTransport({
      conversationId: "leak-probe",
      clientFactory: () => fakeRelayClient,
      transportFactory: () => ({ async close() {} }),
      timeoutMs: 2000,
    });

    // 模拟生产高频 NapcatMcpTransport.#call 热路径（QQ 回信与窗口轮询）
    const fakeMcpClient = {
      async connect() {},
      async close() {},
      async callTool() {
        return { structuredContent: { ok: true, running: true } };
      },
    };
    const mcpTransport = new NapcatMcpTransport({
      baseUrl: "http://127.0.0.1:18999/napcat/mcp",
      conversationId: "leak-probe",
      clientFactory: () => fakeMcpClient,
    });

    // 预热
    for (let i = 0; i < 200; i += 1) {
      await relayTransport.status();
      await mcpTransport.status();
    }
    global.gc();
    const heapBeforeHotCalls = process.memoryUsage().heapUsed;
    for (let i = 0; i < 8000; i += 1) {
      await relayTransport.status();
    }
    for (let i = 0; i < 4000; i += 1) {
      await mcpTransport.status();
    }
    global.gc();
    const heapAfterHotCalls = process.memoryUsage().heapUsed;
    const relayActive = relayTransport.getActiveHandleCounts();
    await relayTransport.close();
    await mcpTransport.close();

    console.log(JSON.stringify({
      linksElapsedMs,
      linksDeltaMB: Number(((heapAfterLinks - heapBeforeLinks) / 1048576).toFixed(2)),
      hotCallsDeltaMB: Number(((heapAfterHotCalls - heapBeforeHotCalls) / 1048576).toFixed(2)),
      heapAfterHotCallsMB: Number((heapAfterHotCalls / 1048576).toFixed(2)),
      relayActive,
    }));
  `;

  const { stdout } = await execFileAsync(
    process.execPath,
    ["--expose-gc", "--max-old-space-size=192", "--max-semi-space-size=8", "--input-type=module", "-e", script],
    { cwd: PKG_ROOT, timeout: 25000, windowsHide: true },
  );
  const metrics = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  assert.ok(metrics.linksElapsedMs < 8000, `150k linked signals took too long: ${metrics.linksElapsedMs}ms`);
  assert.ok(metrics.linksDeltaMB < 8, `150k linked signals leaked heap: ${metrics.linksDeltaMB} MiB`);
  assert.ok(metrics.hotCallsDeltaMB < 6, `12000 transport hot calls leaked heap: ${metrics.hotCallsDeltaMB} MiB`);
  assert.equal(metrics.relayActive.timers, 0);
  assert.equal(metrics.relayActive.controllers, 0);
  assert.equal(metrics.relayActive.closing, 0);
});
