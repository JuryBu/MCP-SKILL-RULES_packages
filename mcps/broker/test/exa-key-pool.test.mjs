import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ExaKeyPool,
  buildExaEndpointConfig,
  classifyExaFailure,
  classifyExaToolResult,
  fingerprintApiKey,
} from "../exa-key-pool.mjs";

function createTempStatePath() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "exa-key-pool-"));
  return path.join(directory, "state.json");
}

function createPool(options = {}) {
  const config = buildExaEndpointConfig({
    EXA_MCP_REMOTE_URL: "https://mcp.exa.ai/mcp?exaApiKey=legacy-key",
    EXA_MCP_API_KEYS: "second-key,third-key",
    EXA_MCP_PUBLIC_FALLBACK_ENABLED: "1",
  });
  return new ExaKeyPool({
    endpoints: config.endpoints,
    statePath: options.statePath || createTempStatePath(),
    cooldownMs: options.cooldownMs ?? 1000,
    cooldownJitterMs: options.cooldownJitterMs ?? 0,
    rateLimitCooldownMs: options.rateLimitCooldownMs ?? 100,
    forbiddenCooldownMs: options.forbiddenCooldownMs ?? 15 * 60 * 1000,
    now: options.now || (() => 100000),
    random: () => 0.5,
    logger: { error() {} },
  });
}

test("buildExaEndpointConfig combines legacy and additional keys without duplicates", () => {
  const config = buildExaEndpointConfig({
    EXA_MCP_REMOTE_URL: "https://mcp.exa.ai/mcp?exaApiKey=legacy-key",
    EXA_MCP_API_KEYS: "second-key,third-key,second-key",
  });
  assert.equal(config.endpoints.length, 3);
  assert.deepEqual(
    config.endpoints.map((endpoint) => endpoint.apiKey),
    ["legacy-key", "second-key", "third-key"],
  );
  assert.ok(config.endpoints.every((endpoint) => !endpoint.url.includes("exaApiKey")));
  assert.equal(config.publicEndpoint.url, "https://mcp.exa.ai/mcp");
  assert.equal(config.forbiddenCooldownMs, 15 * 60 * 1000);
});

test("healthy endpoints are selected in deterministic round-robin order", () => {
  const pool = createPool();
  const selected = [];
  for (let index = 0; index < 4; index += 1) {
    const selection = pool.select();
    selected.push(selection.endpoint.id);
    pool.reportSuccess(selection);
  }
  assert.equal(selected[0], selected[3]);
  assert.equal(new Set(selected.slice(0, 3)).size, 3);
});

test("quota failures open an endpoint and allow one half-open probe after cooldown", () => {
  let currentTime = 100000;
  const pool = createPool({ now: () => currentTime });
  const first = pool.select();
  pool.reportFailure(first, { kind: "quota", reason: "NO_MORE_CREDITS" });

  const second = pool.select();
  assert.notEqual(second.endpoint.id, first.endpoint.id);
  pool.reportSuccess(second);
  const third = pool.select();
  assert.notEqual(third.endpoint.id, first.endpoint.id);
  pool.reportSuccess(third);

  currentTime += 1001;
  const probe = pool.select();
  assert.equal(probe.endpoint.id, first.endpoint.id);
  assert.equal(probe.probe, true);

  const concurrent = pool.select();
  assert.notEqual(concurrent.endpoint.id, first.endpoint.id);
  pool.reportSuccess(concurrent);
  pool.reportSuccess(probe);
  assert.equal(pool.snapshot().endpoints[first.endpoint.id].status, "healthy");
});

test("open state survives process-style pool recreation", () => {
  const statePath = createTempStatePath();
  const firstPool = createPool({ statePath });
  const first = firstPool.select();
  firstPool.reportFailure(first, { kind: "quota", reason: "NO_MORE_CREDITS" });

  const secondPool = createPool({ statePath });
  const selected = secondPool.select();
  assert.notEqual(selected.endpoint.id, first.endpoint.id);
  assert.equal(secondPool.snapshot().endpoints[first.endpoint.id].status, "open");
});

test("MCP result errors distinguish Exa account errors from target webpage errors", () => {
  const result = (text) => ({ isError: true, content: [{ type: "text", text }] });
  assert.equal(classifyExaToolResult(result("web_search_exa error (402): credits limit")).kind, "quota");
  assert.equal(classifyExaToolResult(result("web_search_exa error (429): rate limit")).kind, "rate_limit");
  assert.equal(classifyExaToolResult(result("web_search_exa error (401): invalid API key")).kind, "auth");
  assert.equal(classifyExaToolResult(result("INVALID_API_KEY")).kind, "auth");
  assert.equal(classifyExaToolResult(result("invalid query parameters")), null);

  // Target webpage or feature errors must NOT disable or cool down credentials
  assert.equal(classifyExaToolResult(result("web_fetch_exa failed: ACCESS_DENIED by target site")), null);
  assert.equal(classifyExaToolResult(result("FEATURE_DISABLED for this URL")), null);
  assert.equal(classifyExaToolResult(result("web_fetch_exa error (401): origin page requires login")), null);
  assert.equal(classifyExaToolResult(result("web_fetch_exa error (403): Forbidden by target website")), null);
  assert.equal(classifyExaToolResult(result("error (403): access forbidden on origin host")), null);
});

test("HTTP 403 classifies as recoverable forbidden even with blank or plain body, while HTTP 401 stays auth", () => {
  assert.deepEqual(classifyExaFailure("", 403), { kind: "forbidden", reason: "FORBIDDEN" });
  assert.deepEqual(classifyExaFailure("blocked by edge", 403), { kind: "forbidden", reason: "FORBIDDEN" });
  assert.deepEqual(classifyExaFailure("", 401), { kind: "auth", reason: "UNAUTHORIZED" });
  assert.equal(classifyExaFailure("error (403): target site forbidden", undefined), null);
});

test("forbidden failures cool down for 15 minutes and allow a single concurrent half-open probe", () => {
  let currentTime = 1_000_000;
  const pool = createPool({ now: () => currentTime, forbiddenCooldownMs: 15 * 60 * 1000 });
  const first = pool.select();
  pool.reportFailure(first, { kind: "forbidden", reason: "FORBIDDEN" });

  const afterFailure = pool.snapshot().endpoints[first.endpoint.id];
  assert.equal(afterFailure.status, "open");
  assert.equal(afterFailure.reason, "FORBIDDEN");
  assert.equal(afterFailure.openUntil, currentTime + 15 * 60 * 1000);

  // Still cooling down at 14m59s
  currentTime += 15 * 60 * 1000 - 1000;
  const skipped1 = pool.select();
  assert.notEqual(skipped1.endpoint.id, first.endpoint.id);
  pool.reportSuccess(skipped1);
  const skipped2 = pool.select();
  assert.notEqual(skipped2.endpoint.id, first.endpoint.id);
  pool.reportSuccess(skipped2);

  // Eligible for one half-open probe after 15m
  currentTime += 1000;
  const probe = pool.select();
  assert.equal(probe.endpoint.id, first.endpoint.id);
  assert.equal(probe.probe, true);

  // Concurrent request must not double-probe the same half-open key
  const concurrent = pool.select();
  assert.notEqual(concurrent.endpoint.id, first.endpoint.id);
  pool.reportSuccess(concurrent);
  pool.reportSuccess(probe);

  const recovered = pool.snapshot().endpoints[first.endpoint.id];
  assert.equal(recovered.status, "healthy");
  assert.equal(recovered.reason, null);
  assert.equal(recovered.openUntil, 0);
});

test("loadState migrates only legacy disabled+FORBIDDEN entries while preserving 401, quota, timestamps, and nextIndex", () => {
  const statePath = createTempStatePath();
  const id1 = fingerprintApiKey("legacy-key");
  const id2 = fingerprintApiKey("second-key");
  const id3 = fingerprintApiKey("third-key");

  fs.writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      nextIndex: 2,
      endpoints: {
        [id1]: {
          status: "disabled",
          reason: "FORBIDDEN",
          openUntil: 0,
          lastFailureAt: "2026-11-13T16:56:48.379Z",
          lastSuccessAt: "2026-11-13T16:56:35.468Z",
        },
        [id2]: {
          status: "disabled",
          reason: "UNAUTHORIZED",
          openUntil: 0,
          lastFailureAt: "2026-11-13T17:00:00.000Z",
          lastSuccessAt: "2026-11-13T16:50:00.000Z",
        },
        [id3]: {
          status: "open",
          reason: "NO_MORE_CREDITS",
          openUntil: 9_999_999,
          lastFailureAt: "2026-11-13T18:00:00.000Z",
          lastSuccessAt: "2026-11-13T16:40:00.000Z",
        },
      },
    }),
    "utf8",
  );

  const pool = createPool({ statePath, now: () => 500_000 });
  const snap = pool.snapshot();

  assert.equal(snap.nextIndex, 2);
  assert.equal(snap.endpoints[id1].status, "open");
  assert.equal(snap.endpoints[id1].reason, "FORBIDDEN");
  assert.equal(snap.endpoints[id1].openUntil, 0);
  assert.equal(snap.endpoints[id1].lastFailureAt, "2026-11-13T16:56:48.379Z");
  assert.equal(snap.endpoints[id1].lastSuccessAt, "2026-11-13T16:56:35.468Z");

  // 401 UNAUTHORIZED stays disabled
  assert.equal(snap.endpoints[id2].status, "disabled");
  assert.equal(snap.endpoints[id2].reason, "UNAUTHORIZED");

  // quota open state & openUntil preserved
  assert.equal(snap.endpoints[id3].status, "open");
  assert.equal(snap.endpoints[id3].reason, "NO_MORE_CREDITS");
  assert.equal(snap.endpoints[id3].openUntil, 9_999_999);

  // Only id1 should be selected immediately as a half-open probe
  const selection = pool.select();
  assert.equal(selection.endpoint.id, id1);
  assert.equal(selection.probe, true);
  assert.equal(pool.select(), null);
  pool.reportSuccess(selection);
  assert.equal(pool.snapshot().endpoints[id1].status, "healthy");
});
