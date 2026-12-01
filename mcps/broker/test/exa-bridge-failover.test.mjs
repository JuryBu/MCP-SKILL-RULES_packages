import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fingerprintApiKey } from "../exa-key-pool.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const brokerRoot = path.resolve(__dirname, "..");
const sdkRoot = path.join(brokerRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
assert.equal(fs.existsSync(path.join(sdkRoot, "client", "index.js")), true);
const [{ Client }, { StdioClientTransport }] = await Promise.all([
  import(pathToFileURL(path.join(sdkRoot, "client", "index.js")).href),
  import(pathToFileURL(path.join(sdkRoot, "client", "stdio.js")).href),
]);

async function withBridgeHarness({ keys, initialState, envOverrides = {}, handler }) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "exa-bridge-failover-"));
  const statePath = path.join(dataRoot, "state.json");
  if (initialState) {
    fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2), "utf8");
  }
  const seenKeys = [];
  const remoteServer = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const apiKey = String(request.headers["x-api-key"] || "");
      seenKeys.push(apiKey || "<public>");
      handler({ payload, apiKey, request, response, callIndex: seenKeys.length });
    });
  });

  await new Promise((resolve, reject) => {
    remoteServer.once("error", reject);
    remoteServer.listen(0, "127.0.0.1", resolve);
  });
  const address = remoteServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const remoteUrl = `http://127.0.0.1:${port}/mcp`;
  const [firstKey, ...restKeys] = keys;
  const client = new Client({ name: "exa-bridge-failover-test", version: "0.2.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(brokerRoot, "exa-stateless-stdio.mjs")],
    cwd: brokerRoot,
    env: {
      ...process.env,
      MEMORY_STORE_MCP_ROOT: path.join(dataRoot, "missing-memory-store"),
      EXA_MCP_REMOTE_URL: `${remoteUrl}?exaApiKey=${firstKey}`,
      EXA_MCP_REMOTE_BASE_URL: remoteUrl,
      EXA_MCP_API_KEYS: restKeys.join(","),
      EXA_MCP_PUBLIC_FALLBACK_ENABLED: "1",
      EXA_MCP_POOL_STATE_PATH: statePath,
      EXA_MCP_KEY_COOLDOWN_MS: "86400000",
      EXA_MCP_KEY_COOLDOWN_JITTER_MS: "0",
      EXA_MCP_FORBIDDEN_COOLDOWN_MS: "900000",
      EXA_STATELESS_CALL_MAX_ATTEMPTS: "5",
      EXA_STATELESS_RETRY_DELAY_MS: "10",
      ...envOverrides,
    },
    stderr: "pipe",
  });

  await client.connect(transport);
  const cleanup = async () => {
    await client.close().catch(() => {});
    await new Promise((resolve) => remoteServer.close(resolve));
    fs.rmSync(dataRoot, { recursive: true, force: true });
  };
  return { client, seenKeys, statePath, remoteUrl, cleanup };
}

function sendSseResult(response, id, result) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id,
      result,
    })}\n\n`,
  );
}

test("bridge hides an MCP-body 402 and retries the call with the next key", async () => {
  const quotaKey = "quota-key";
  const healthyKey = "healthy-key";
  const harness = await withBridgeHarness({
    keys: [quotaKey, healthyKey],
    envOverrides: {
      EXA_MCP_PUBLIC_FALLBACK_ENABLED: "0",
      EXA_STATELESS_CALL_MAX_ATTEMPTS: "1",
    },
    handler({ payload, apiKey, response }) {
      const result =
        apiKey === quotaKey
          ? {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "web_search_exa error (402): You have exceeded your credits limit",
                },
              ],
            }
          : {
              isError: false,
              content: [{ type: "text", text: "healthy-key-result" }],
            };
      sendSseResult(response, payload.id, result);
    },
  });

  try {
    const first = await harness.client.callTool({
      name: "web_search_exa",
      arguments: { query: "first" },
    });
    assert.equal(first.isError, false);
    assert.equal(first.content[0].text, "healthy-key-result");
    assert.deepEqual(harness.seenKeys, [quotaKey, healthyKey]);

    const persistedText = fs.readFileSync(harness.statePath, "utf8");
    assert.equal(persistedText.includes(quotaKey), false);
    assert.equal(persistedText.includes(healthyKey), false);
    assert.equal(persistedText.includes(harness.remoteUrl), false);
    const persisted = JSON.parse(persistedText);
    assert.equal(persisted.endpoints[fingerprintApiKey(quotaKey)].status, "open");

    const second = await harness.client.callTool({
      name: "web_search_exa",
      arguments: { query: "second" },
    });
    assert.equal(second.content[0].text, "healthy-key-result");
    assert.deepEqual(harness.seenKeys, [quotaKey, healthyKey, healthyKey]);
  } finally {
    await harness.cleanup();
  }
});

test("HTTP 403 with plain body caps failover at 2 distinct keys, spares 3rd key, skips public fallback, and cools down without disabling", async () => {
  const keyA = "key-a";
  const keyB = "key-b";
  const keyC = "key-c";
  const harness = await withBridgeHarness({
    keys: [keyA, keyB, keyC],
    handler({ response }) {
      // Plain HTTP 403 body without the word FORBIDDEN
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("edge denied");
    },
  });

  try {
    await assert.rejects(
      harness.client.callTool({
        name: "web_search_exa",
        arguments: { query: "blocked-query" },
      }),
      /Exa HTTP 403/,
    );
    // Exactly A and B tried once each; neither C nor <public> touched; no 5x network retry on HTTP 403
    assert.deepEqual(harness.seenKeys, [keyA, keyB]);

    const persisted = JSON.parse(fs.readFileSync(harness.statePath, "utf8"));
    assert.equal(persisted.endpoints[fingerprintApiKey(keyA)].status, "open");
    assert.equal(persisted.endpoints[fingerprintApiKey(keyA)].reason, "FORBIDDEN");
    assert.equal(persisted.endpoints[fingerprintApiKey(keyB)].status, "open");
    assert.equal(persisted.endpoints[fingerprintApiKey(keyB)].reason, "FORBIDDEN");
    assert.equal(persisted.endpoints[fingerprintApiKey(keyC)].status, "healthy");
  } finally {
    await harness.cleanup();
  }
});

test("HTTP 403 counter persists across interleaved 402/429/401 failures and still stops after 2nd 403 without public fallback", async () => {
  const key1 = "k-403-1";
  const key2 = "k-402";
  const key3 = "k-403-2";
  const key4 = "k-spare";
  const harness = await withBridgeHarness({
    keys: [key1, key2, key3, key4],
    handler({ payload, apiKey, response }) {
      if (apiKey === key1 || apiKey === key3) {
        response.writeHead(403, { "content-type": "text/plain" });
        response.end("denied");
        return;
      }
      if (apiKey === key2) {
        sendSseResult(response, payload.id, {
          isError: true,
          content: [{ type: "text", text: "error (402): NO_MORE_CREDITS" }],
        });
        return;
      }
      sendSseResult(response, payload.id, {
        isError: false,
        content: [{ type: "text", text: "should-not-reach" }],
      });
    },
  });

  try {
    await assert.rejects(
      harness.client.callTool({
        name: "web_search_exa",
        arguments: { query: "interleaved" },
      }),
      /Exa HTTP 403/,
    );
    assert.deepEqual(harness.seenKeys, [key1, key2, key3]);
    const persisted = JSON.parse(fs.readFileSync(harness.statePath, "utf8"));
    assert.equal(persisted.endpoints[fingerprintApiKey(key4)].status, "healthy");
  } finally {
    await harness.cleanup();
  }
});

test("target webpage 403/401/ACCESS_DENIED/FEATURE_DISABLED errors return directly without rotating or disabling keys", async () => {
  const keyA = "web-key-a";
  const keyB = "web-key-b";
  const errorTexts = [
    "web_fetch_exa failed: ACCESS_DENIED by target site",
    "FEATURE_DISABLED for this URL",
    "web_fetch_exa error (401): origin page requires login",
    "web_fetch_exa error (403): Forbidden",
  ];
  let idx = 0;
  const harness = await withBridgeHarness({
    keys: [keyA, keyB],
    handler({ payload, response }) {
      const text = errorTexts[idx] || "ok";
      idx += 1;
      sendSseResult(response, payload.id, {
        isError: true,
        content: [{ type: "text", text }],
      });
    },
  });

  try {
    for (const expected of errorTexts) {
      const res = await harness.client.callTool({
        name: "web_fetch_exa",
        arguments: { urls: ["https://example.com/private"] },
      });
      assert.equal(res.isError, true);
      assert.equal(res.content[0].text, expected);
    }
    // 1 attempt per call, normal round-robin across A and B, both stay healthy
    assert.deepEqual(harness.seenKeys, [keyA, keyB, keyA, keyB]);
    const persisted = JSON.parse(fs.readFileSync(harness.statePath, "utf8"));
    assert.equal(persisted.endpoints[fingerprintApiKey(keyA)].status, "healthy");
    assert.equal(persisted.endpoints[fingerprintApiKey(keyB)].status, "healthy");
  } finally {
    await harness.cleanup();
  }
});

test("legacy disabled+FORBIDDEN pool state auto-migrates and recovers all keys via real calls", async () => {
  const keyA = "legacy-a";
  const keyB = "legacy-b";
  const harness = await withBridgeHarness({
    keys: [keyA, keyB],
    initialState: {
      version: 1,
      nextIndex: 0,
      endpoints: {
        [fingerprintApiKey(keyA)]: {
          status: "disabled",
          reason: "FORBIDDEN",
          openUntil: 0,
          lastFailureAt: "2026-11-13T16:56:48.379Z",
          lastSuccessAt: "2026-11-13T16:56:35.468Z",
        },
        [fingerprintApiKey(keyB)]: {
          status: "disabled",
          reason: "FORBIDDEN",
          openUntil: 0,
          lastFailureAt: "2026-11-13T16:56:51.094Z",
          lastSuccessAt: "2026-11-13T16:56:39.983Z",
        },
      },
    },
    handler({ payload, apiKey, response }) {
      sendSseResult(response, payload.id, {
        isError: false,
        content: [{ type: "text", text: `ok:${apiKey}` }],
      });
    },
  });

  try {
    const r1 = await harness.client.callTool({ name: "web_search_exa", arguments: { query: "q1" } });
    const r2 = await harness.client.callTool({ name: "web_search_exa", arguments: { query: "q2" } });
    assert.equal(r1.content[0].text, `ok:${keyA}`);
    assert.equal(r2.content[0].text, `ok:${keyB}`);
    assert.deepEqual(harness.seenKeys, [keyA, keyB]);

    const persisted = JSON.parse(fs.readFileSync(harness.statePath, "utf8"));
    assert.equal(persisted.endpoints[fingerprintApiKey(keyA)].status, "healthy");
    assert.equal(persisted.endpoints[fingerprintApiKey(keyB)].status, "healthy");
  } finally {
    await harness.cleanup();
  }
});

test("200 empty and truncated JSON responses retry on the same key up to 5 attempts; 204, HTML, and valid error payloads do not retry", async () => {
  const keyA = "retry-key-a";
  const keyB = "retry-key-b";

  // 1) A: empty -> truncated string -> success => [A, A, A]
  {
    let step = 0;
    const harness = await withBridgeHarness({
      keys: [keyA, keyB],
      handler({ payload, response }) {
        step += 1;
        if (step === 1) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end("");
          return;
        }
        if (step === 2) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"text":"cut');
          return;
        }
        sendSseResult(response, payload.id, {
          isError: false,
          content: [{ type: "text", text: "recovered-on-3rd" }],
        });
      },
    });
    try {
      const res = await harness.client.callTool({ name: "web_search_exa", arguments: { query: "r1" } });
      assert.equal(res.content[0].text, "recovered-on-3rd");
      assert.deepEqual(harness.seenKeys, [keyA, keyA, keyA]);
    } finally {
      await harness.cleanup();
    }
  }

  // 2) Persistent truncated JSON => exactly 5 attempts on A, does not rotate to B
  {
    const harness = await withBridgeHarness({
      keys: [keyA, keyB],
      handler({ response }) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"jsonrpc":"2.0","result":');
      },
    });
    try {
      await assert.rejects(
        harness.client.callTool({ name: "web_search_exa", arguments: { query: "r2" } }),
        /failed after 5\/5 attempt/,
      );
      assert.deepEqual(harness.seenKeys, [keyA, keyA, keyA, keyA, keyA]);
    } finally {
      await harness.cleanup();
    }
  }

  // 3) HTTP 204, 200 HTML, and valid MCP isError containing "Unexpected end of JSON input" => 1 attempt each, no retry
  {
    let mode = "204";
    const harness = await withBridgeHarness({
      keys: [keyA],
      handler({ payload, response }) {
        if (mode === "204") {
          response.writeHead(204);
          response.end();
        } else if (mode === "html") {
          response.writeHead(200, { "content-type": "text/html" });
          response.end("<html><body>Gateway Error</body></html>");
        } else {
          sendSseResult(response, payload.id, {
            isError: true,
            content: [{ type: "text", text: "Upstream tool reported: Unexpected end of JSON input" }],
          });
        }
      },
    });
    try {
      await assert.rejects(
        harness.client.callTool({ name: "web_search_exa", arguments: { query: "m204" } }),
        /HTTP 204/,
      );
      assert.equal(harness.seenKeys.length, 1);

      mode = "html";
      await assert.rejects(
        harness.client.callTool({ name: "web_search_exa", arguments: { query: "mhtml" } }),
      );
      assert.equal(harness.seenKeys.length, 2);

      mode = "tool_err";
      const res = await harness.client.callTool({ name: "web_search_exa", arguments: { query: "merr" } });
      assert.equal(res.isError, true);
      assert.equal(harness.seenKeys.length, 3);
    } finally {
      await harness.cleanup();
    }
  }
});

test("absolute call deadline accounts for scaled retry backoff and stops before overrunning budget", async () => {
  const keyA = "budget-key-a";
  const harness = await withBridgeHarness({
    keys: [keyA],
    envOverrides: {
      // Attempt 1 fails immediately -> backoff 100ms (attempt*100) fits in 260ms
      // Attempt 2 fails around ~100-140ms -> next backoff 200ms would overrun 260ms, so must NOT send attempt 3
      EXA_STATELESS_CALL_TIMEOUT_MS: "260",
      EXA_STATELESS_RETRY_DELAY_MS: "100",
      EXA_STATELESS_CALL_MAX_ATTEMPTS: "5",
    },
    handler({ response }) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("");
    },
  });

  try {
    const t0 = Date.now();
    await assert.rejects(
      harness.client.callTool({ name: "web_search_exa", arguments: { query: "budget" } }),
      /failed after 2\/5 attempt/,
    );
    const elapsed = Date.now() - t0;
    assert.deepEqual(harness.seenKeys, [keyA, keyA]);
    assert.ok(elapsed < 350, `Expected deadline guard before 3rd attempt, took ${elapsed}ms`);
  } finally {
    await harness.cleanup();
  }
});
