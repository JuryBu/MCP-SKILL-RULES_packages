import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CoreError } from "../src/contracts.mjs";
import { createGithubProvider } from "../src/event-providers/github.mjs";
import { createLocalFileProvider } from "../src/event-providers/local-file.mjs";

async function startHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    server,
    port: addr.port,
    baseUrl,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function countWatcherResources() {
  if (typeof process.getActiveResourcesInfo !== "function") return 0;
  return process
    .getActiveResourcesInfo()
    .filter(name => /watch|fsevent/i.test(String(name)))
    .length;
}

// ============================================================================
// GitHub Provider Tests
// ============================================================================

test("github provider: validateSource 校验 repo/events、拒绝明文凭据并按凭据槽隔离 sourceKey", () => {
  const provider = createGithubProvider();

  assert.equal(provider.name, "github");
  const pub = provider.validateSource({ repo: "example-org/sample-repo" });
  assert.deepEqual(pub.normalizedSource.events, ["issue_comments", "issues"]);
  assert.equal(pub.normalizedSource.auth_profile, null);
  assert.equal(pub.minPollIntervalMs, 30_000);
  assert.equal(pub.defaultPollIntervalMs, 90_000);
  assert.match(pub.sourceKey, /example-org\/sample-repo/);
  assert.match(pub.sourceKey, /auth=anonymous/);

  const priv = provider.validateSource({
    repo: "example-org/sample-repo",
    events: ["issues", "issue_comments", "issues"],
    auth_profile: "gh_cli",
  });
  assert.deepEqual(priv.normalizedSource.events, ["issue_comments", "issues"]);
  assert.notEqual(pub.sourceKey, priv.sourceKey);
  assert.match(priv.sourceKey, /auth=gh_cli/);

  const diffEvents = provider.validateSource({
    repo: "example-org/sample-repo",
    events: ["releases", "workflow_runs"],
  });
  assert.notEqual(pub.sourceKey, diffEvents.sourceKey);

  // 严禁明文 token / authorization / secret 等字段
  for (const forbidden of [
    { repo: "a/b", token: "ghp_123456" },
    { repo: "a/b", authorization: "Bearer xxx" },
    { repo: "a/b", secret: "topsecret" },
    { repo: "a/b", api_key: "key" },
    { repo: "a/b", auth_profile: "ghp_plaintext_token" },
    { repo: "a/b", auth_profile: "github_pat_plaintext" },
    { repo: "a/b", auth_profile: "Bearer abc" },
  ]) {
    assert.throws(
      () => provider.validateSource(forbidden),
      error => error instanceof CoreError && error.code === "invalid_input",
    );
  }

  // 非法 repo / events 拒拦
  for (const invalid of [
    { repo: "invalid-no-slash" },
    { repo: "a/b/c" },
    { repo: "../evil" },
    { repo: "owner/.." },
    { repo: "a/b", events: [] },
    { repo: "a/b", events: ["unknown_event"] },
  ]) {
    assert.throws(
      () => provider.validateSource(invalid),
      error => error instanceof CoreError && error.code === "invalid_input",
    );
  }
});

test("github provider: 公开仓拉取、seed 防轰炸、ETag 304 零重复、正文指纹防自激与多订阅共享一次轮询", async () => {
  let issuesPayload = [
    {
      id: 1001,
      number: 1,
      title: "初始老 Issue",
      body: "这是旧正文",
      state: "open",
      user: { login: "alice" },
      html_url: "https://github.com/example-org/sample-repo/issues/1",
      updated_at: "2026-12-01T00:00:00Z",
      comments: 1,
      labels: [{ name: "bug" }],
    },
    {
      id: 1002,
      number: 99,
      title: "这是一个 PR 应该被 issues 端点过滤",
      body: "PR body",
      state: "open",
      pull_request: { url: "https://api.github.com/repos/example-org/sample-repo/pulls/99" },
      user: { login: "bob" },
      html_url: "https://github.com/example-org/sample-repo/pull/99",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
  let commentsPayload = [
    {
      id: 2001,
      body: "旧评论",
      user: { login: "alice" },
      issue_url: "https://api.github.com/repos/example-org/sample-repo/issues/1",
      html_url: "https://github.com/example-org/sample-repo/issues/1#issuecomment-2001",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
  let issuesEtag = '"etag-issues-v1"';
  let commentsEtag = '"etag-comments-v1"';
  const requestLog = [];

  const srv = await startHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requestLog.push({
      path: url.pathname,
      ifNoneMatch: req.headers["if-none-match"] || null,
      auth: req.headers.authorization || null,
    });

    if (url.pathname === "/repos/example-org/sample-repo/issues") {
      if (req.headers["if-none-match"] === issuesEtag) {
        res.writeHead(304, { ETag: issuesEtag });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", ETag: issuesEtag });
      res.end(JSON.stringify(issuesPayload));
      return;
    }

    if (url.pathname === "/repos/example-org/sample-repo/issues/comments") {
      if (req.headers["if-none-match"] === commentsEtag) {
        res.writeHead(304, { ETag: commentsEtag });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", ETag: commentsEtag });
      res.end(JSON.stringify(commentsPayload));
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  try {
    const provider = createGithubProvider({ apiBaseUrl: srv.baseUrl });
    const source = { repo: "example-org/sample-repo", events: ["issues", "issue_comments"] };
    const { sourceKey } = provider.validateSource(source);

    // 1. seed 记下已有条目的 seen_ids 和 body_sigs，保存 ETag，不发 Authorization
    const seeded = await provider.seed(source);
    assert.equal(seeded.cursor.seeded, true);
    assert.ok(seeded.cursor.seen_ids.includes("issue:1:2026-12-01T00:00:00Z"));
    assert.ok(seeded.cursor.seen_ids.includes("comment:2001:2026-12-01T00:00:00Z"));
    assert.ok(seeded.cursor.body_sigs.some(sig => sig.startsWith("issue-body:1:")));
    assert.equal(seeded.pollState.etags.issues, '"etag-issues-v1"');
    assert.equal(seeded.pollState.etags.issue_comments, '"etag-comments-v1"');
    assert.equal(requestLog[0].auth, null);
    assert.equal(requestLog[0].ifNoneMatch, null);

    // 2. 紧接着 poll 命中 ETag 304，零重复事件
    requestLog.length = 0;
    let pollState = seeded.pollState;
    let cursorA = seeded.cursor;
    let cursorB = structuredClone(seeded.cursor);

    const poll304 = await provider.poll({
      source,
      sourceKey,
      subscriptions: [
        { subscription_id: "sub-a", source, cursor: cursorA },
        { subscription_id: "sub-b", source, cursor: cursorB },
      ],
      pollState,
    });
    assert.equal(requestLog.length, 2, "多订阅共享同一 sourceKey 仅对每个 endpoint 请求 1 次");
    assert.equal(requestLog[0].ifNoneMatch, '"etag-comments-v1"');
    assert.equal(requestLog[1].ifNoneMatch, '"etag-issues-v1"');
    assert.equal(poll304.eventsBySubId.get("sub-a").length, 0);
    assert.equal(poll304.eventsBySubId.get("sub-b").length, 0);
    assert.equal(poll304.nextPollState.etags.issues, '"etag-issues-v1"');

    // 3. 防自激正文指纹：有人给 Issue #1 写了新评论导致 updated_at 变化，但 Issue #1 标题和正文未改
    issuesPayload = [
      {
        ...issuesPayload[0],
        updated_at: "2026-12-01T01:00:00Z",
        comments: 2,
      },
      issuesPayload[1],
    ];
    commentsPayload = [
      {
        id: 2002,
        body: "这是一条全新评论，应该正常触发 issue_comments！",
        user: { login: "charlie" },
        issue_url: "https://api.github.com/repos/example-org/sample-repo/issues/1",
        html_url: "https://github.com/example-org/sample-repo/issues/1#issuecomment-2002",
        updated_at: "2026-12-01T01:00:00Z",
      },
      ...commentsPayload,
    ];
    issuesEtag = '"etag-issues-v2"';
    commentsEtag = '"etag-comments-v2"';

    const pollCommentOnly = await provider.poll({
      source,
      sourceKey,
      subscriptions: [{ subscription_id: "sub-a", source, cursor: poll304.nextCursorBySubId.get("sub-a") }],
      pollState: poll304.nextPollState,
    });
    const eventsAfterComment = pollCommentOnly.eventsBySubId.get("sub-a");
    assert.equal(eventsAfterComment.length, 1, "评论刷新 updated_at 时不得重复产出 issue_updated");
    assert.equal(eventsAfterComment[0].topic, "github.issue_comments");
    assert.equal(eventsAfterComment[0].payload.number, 1);
    assert.equal(eventsAfterComment[0].author, "charlie");

    // 4. Issue #1 正文真正被编辑 + 新增超长正文 Issue #2：双订阅共享拉取但各自独立过滤
    const longBody = "A".repeat(2000);
    issuesPayload = [
      {
        ...issuesPayload[0],
        body: "这是修改后的新正文内容",
        updated_at: "2026-12-01T02:00:00Z",
      },
      {
        id: 1003,
        number: 2,
        title: "全新超长正文 Issue",
        body: longBody,
        state: "open",
        user: { login: "dave" },
        html_url: "https://github.com/example-org/sample-repo/issues/2",
        updated_at: "2026-12-01T02:05:00Z",
        comments: 0,
      },
      issuesPayload[1],
    ];
    issuesEtag = '"etag-issues-v3"';
    requestLog.length = 0;

    // sub-a 已经消化过 comment 2002；sub-b 停在 poll304，还没见过 comment 2002
    const pollBodyChanged = await provider.poll({
      source,
      sourceKey,
      subscriptions: [
        { subscription_id: "sub-a", source, cursor: pollCommentOnly.nextCursorBySubId.get("sub-a") },
        { subscription_id: "sub-b", source, cursor: poll304.nextCursorBySubId.get("sub-b") },
      ],
      pollState: pollCommentOnly.nextPollState,
    });
    assert.equal(requestLog.length, 2, "两个订阅共享单次轮询");

    const evA = pollBodyChanged.eventsBySubId.get("sub-a");
    assert.equal(evA.length, 2);
    assert.equal(evA[0].topic, "github.issues");
    assert.equal(evA[0].payload.number, 1);
    assert.equal(evA[0].payload.action, "updated");
    assert.equal(evA[1].payload.number, 2);
    assert.equal(evA[1].payload.action, "opened");
    assert.ok(evA[1].summary.length <= 1200, "正文摘要必须截断 <= 1200 字符");
    assert.ok(evA[1].payload.body.length <= 1200);

    // sub-b 未消费 comment 2002，由于 comments 端点本次是 304 不会重发历史评论，但会独立拿到 2 条 issues 变更
    const evB = pollBodyChanged.eventsBySubId.get("sub-b");
    assert.equal(evB.length, 2);

    provider.close();
  } finally {
    await srv.close();
  }
});

test("github provider: 302 跨 host 跳转彻底剥离 Authorization、gh_cli 内存缓存与非 HTTPS 跳转拦截", async () => {
  const receivedAtTarget = [];
  const targetSrv = await startHttpServer((req, res) => {
    receivedAtTarget.push({
      path: req.url,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { "Content-Type": "application/json", ETag: '"target-etag"' });
    res.end(JSON.stringify([
      {
        id: 501,
        tag_name: "v1.2.3",
        name: "Release v1.2.3",
        body: "发布说明",
        author: { login: "maintainer" },
        html_url: "https://github.com/org/private-repo/releases/tag/v1.2.3",
        published_at: "2026-12-01T03:00:00Z",
      },
    ]));
  });

  const receivedAtOrigin = [];
  const originSrv = await startHttpServer((req, res) => {
    receivedAtOrigin.push({
      path: req.url,
      authorization: req.headers.authorization,
    });
    if (req.url.includes("/releases")) {
      res.writeHead(302, { Location: `${targetSrv.baseUrl}/redirected-releases` });
      res.end();
      return;
    }
    if (req.url.includes("/actions/runs")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        total_count: 1,
        workflow_runs: [
          {
            id: 9001,
            run_number: 42,
            name: "CI",
            display_title: "Fix leak",
            status: "completed",
            conclusion: "failure",
            head_branch: "main",
            event: "push",
            actor: { login: "dev" },
            html_url: "https://github.com/org/private-repo/actions/runs/9001",
            updated_at: "2026-12-01T03:05:00Z",
          },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    let tokenReadCount = 0;
    let fakeNow = 1_700_000_000_000;
    const provider = createGithubProvider({
      apiBaseUrl: originSrv.baseUrl,
      now: () => fakeNow,
      ghTokenReader: async () => {
        tokenReadCount += 1;
        return "gho_secret_ephemeral_token_value";
      },
    });

    const source = {
      repo: "org/private-repo",
      events: ["releases", "workflow_runs"],
      auth_profile: "gh_cli",
    };

    const res1 = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-priv", source, cursor: {} }],
      pollState: {},
      nowMs: fakeNow,
    });

    assert.equal(tokenReadCount, 1, "gh_cli token 应短时缓存 5 分钟");
    assert.equal(receivedAtOrigin[0].authorization, "Bearer gho_secret_ephemeral_token_value");
    assert.equal(receivedAtTarget.length, 1);
    assert.equal(receivedAtTarget[0].authorization, undefined, "跨 host 302 跳转必须彻底剥离 Authorization 头");

    const evs = res1.eventsBySubId.get("sub-priv");
    assert.equal(evs.length, 2);
    assert.ok(evs.some(e => e.topic === "github.releases" && e.payload.tag_name === "v1.2.3"));
    assert.ok(evs.some(e => e.topic === "github.workflow_runs" && e.payload.conclusion === "failure"));

    // 4 分钟后再次轮询：复用缓存，不重新调 ghTokenReader
    fakeNow += 4 * 60 * 1000;
    await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-priv", source, cursor: res1.nextCursorBySubId.get("sub-priv") }],
      pollState: res1.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(tokenReadCount, 1);

    // 超过 5 分钟 TTL 后刷新 token
    fakeNow += 2 * 60 * 1000;
    await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-priv", source, cursor: res1.nextCursorBySubId.get("sub-priv") }],
      pollState: res1.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(tokenReadCount, 2);

    // 验证当 apiBaseUrl 为 https 时，重定向到 http 目标会被严厉拒绝
    const strictHttpsProvider = createGithubProvider({
      apiBaseUrl: "https://api.github.com",
      fetchImpl: async () => new Response(null, {
        status: 302,
        headers: { Location: "http://evil.example.com/steal" },
      }),
      authProfiles: new Map([["slot1", "tok_123"]]),
    });
    await assert.rejects(
      strictHttpsProvider.poll({
        source: { repo: "a/b", events: ["issues"], auth_profile: "slot1" },
        subscriptions: [{ subscription_id: "s1", cursor: {} }],
      }),
      error => error instanceof CoreError && error.code === "forbidden",
    );

    // 验证重定向超过 3 跳立即拦截
    const loopProvider = createGithubProvider({
      apiBaseUrl: "https://api.github.com",
      fetchImpl: async () => new Response(null, {
        status: 302,
        headers: { Location: "https://api.github.com/next" },
      }),
    });
    await assert.rejects(
      loopProvider.poll({
        source: { repo: "a/b", events: ["pulls"] },
        subscriptions: [{ subscription_id: "s-loop", cursor: {} }],
      }),
      error => error instanceof CoreError && error.code === "upstream_error",
    );

    provider.close();
  } finally {
    await originSrv.close();
    await targetSrv.close();
  }
});

test("github provider: Retry-After 与 X-RateLimit-Reset 退避生效，退避期内零网络请求", async () => {
  let mode = "retry-after";
  let hits = 0;
  let fakeNow = 1_700_000_000_000;

  const srv = await startHttpServer((_req, res) => {
    hits += 1;
    if (mode === "retry-after") {
      res.writeHead(429, { "Retry-After": "45" });
      res.end(JSON.stringify({ message: "secondary rate limit" }));
      return;
    }
    if (mode === "ratelimit-reset") {
      const resetEpochSec = Math.floor((fakeNow + 120_000) / 1000);
      res.writeHead(403, {
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(resetEpochSec),
      });
      res.end(JSON.stringify({ message: "API rate limit exceeded" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("[]");
  });

  try {
    const provider = createGithubProvider({ apiBaseUrl: srv.baseUrl, now: () => fakeNow });
    const source = { repo: "a/b", events: ["issues"] };

    // 1. 429 + Retry-After: 45
    const r1 = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub1", source, cursor: {} }],
      pollState: {},
      nowMs: fakeNow,
    });
    assert.equal(hits, 1);
    assert.equal(r1.eventsBySubId.get("sub1").length, 0);
    assert.equal(r1.retryAfterMs, 45_000);
    assert.equal(r1.nextPollState.backoff_until, fakeNow + 45_000);

    // 2. 退避期内再次 poll，绝对零网络请求
    fakeNow += 10_000;
    const r2 = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub1", source, cursor: {} }],
      pollState: r1.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(hits, 1, "backoff_until 未到期前必须跳过网络请求");
    assert.equal(r2.retryAfterMs, 35_000);

    // 3. 退避期满后遇 403 + X-RateLimit-Remaining: 0 + X-RateLimit-Reset
    fakeNow += 40_000;
    mode = "ratelimit-reset";
    const r3 = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub1", source, cursor: {} }],
      pollState: r2.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(hits, 2);
    assert.ok(r3.retryAfterMs >= 119_000 && r3.retryAfterMs <= 120_000);
    assert.equal(r3.nextPollState.backoff_until, fakeNow + r3.retryAfterMs);
  } finally {
    await srv.close();
  }
});

test("github provider: 流式读取响应体硬限 512 KiB 拦截（含 chunked 流与 Content-Length 预检）", async () => {
  const srv = await startHttpServer((req, res) => {
    if (req.url.includes("/repos/a/chunked/issues")) {
      // 不设 Content-Length，分块流式灌入 700 KiB
      res.writeHead(200, { "Content-Type": "application/json" });
      const chunk = "x".repeat(64 * 1024);
      res.write('[{"id":1,"number":1,"title":"big","body":"');
      let written = 0;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer);
          return;
        }
        res.write(chunk);
        written += chunk.length;
        if (written >= 700 * 1024) {
          clearInterval(timer);
          res.end('"}]');
        }
      }, 2);
      res.on("close", () => clearInterval(timer));
      return;
    }

    if (req.url.includes("/repos/a/declared/issues")) {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(1024 * 1024),
      });
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const provider = createGithubProvider({ apiBaseUrl: srv.baseUrl });

    await assert.rejects(
      provider.poll({
        source: { repo: "a/chunked", events: ["issues"] },
        subscriptions: [{ subscription_id: "sub-chunked", cursor: {} }],
      }),
      error => error instanceof CoreError && error.code === "response_too_large",
    );

    await assert.rejects(
      provider.poll({
        source: { repo: "a/declared", events: ["issues"] },
        subscriptions: [{ subscription_id: "sub-declared", cursor: {} }],
      }),
      error => error instanceof CoreError && error.code === "response_too_large",
    );
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Local File Provider Tests
// ============================================================================

test("local_file provider: 白名单根目录、兄弟前缀、.. 逃逸与符号链接/junction 越狱全部拒拦", () => {
  const baseDir = makeTempDir("cc-local-file-sec-");
  const allowedDir = path.join(baseDir, "allowed");
  const siblingEvilDir = path.join(baseDir, "allowed-evil");
  const outsideDir = path.join(baseDir, "outside");
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(siblingEvilDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, "secret.jsonl");
  fs.writeFileSync(outsideFile, '{"secret":true}\n', "utf8");

  const junctionPath = path.join(allowedDir, "escape-link");
  fs.symlinkSync(outsideDir, junctionPath, process.platform === "win32" ? "junction" : "dir");

  try {
    // 1. 空 allowedRoots 必须拒拦
    const emptyProvider = createLocalFileProvider({ allowedRoots: [] });
    assert.throws(
      () => emptyProvider.validateSource({ path: path.join(allowedDir, "a.jsonl"), format: "jsonl" }),
      error => error instanceof CoreError && error.code === "forbidden",
    );

    const provider = createLocalFileProvider({ allowedRoots: [allowedDir] });
    assert.equal(provider.name, "local_file");

    // 2. 合法存在路径与尚不存在的未来子路径均通过
    const ok = provider.validateSource({
      path: path.join(allowedDir, "future-sub", "metrics.jsonl"),
      format: "jsonl",
    });
    assert.equal(ok.minPollIntervalMs, 2000);
    assert.equal(ok.defaultPollIntervalMs, 5000);

    // 3. 兄弟前缀目录、.. 逃逸、直接越界、junction 越狱一律拒拦
    for (const badPath of [
      path.join(siblingEvilDir, "a.jsonl"),
      path.join(allowedDir, "..", "outside", "secret.jsonl"),
      outsideFile,
      path.join(junctionPath, "secret.jsonl"),
      path.join(junctionPath, "not-yet-created.jsonl"),
    ]) {
      assert.throws(
        () => provider.validateSource({ path: badPath, format: "jsonl" }),
        error => error instanceof CoreError && error.code === "forbidden",
        `越界路径必须被拒拦: ${badPath}`,
      );
    }

    provider.close();
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("local_file provider: jsonl seed 文件尾起步、半行写入补全零丢失、超 32KiB 单行跳过与截断分代 +1", async () => {
  const dir = makeTempDir("cc-local-file-jsonl-");
  const filePath = path.join(dir, "train-metrics.jsonl");
  fs.writeFileSync(filePath, '{"step": 1, "progress": 0.1}\n{"step": 2, "progress": 0.2}\n', "utf8");

  const provider = createLocalFileProvider({ allowedRoots: [dir] });
  const source = { path: filePath, format: "jsonl", topic: "train.progress" };

  try {
    // 1. seed 定位到文件尾，老日志不产生历史轰炸
    const seeded = await provider.seed(source);
    const initialSize = fs.statSync(filePath).size;
    assert.equal(seeded.cursor.offset, initialSize);
    assert.equal(seeded.cursor.generation, 1);

    const r0 = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-j", source, cursor: seeded.cursor }],
      pollState: seeded.pollState,
    });
    assert.equal(r0.eventsBySubId.get("sub-j").length, 0);

    // 2. 分两次写入半行（含中文多字节 UTF-8）：第一拍无 \n 不推进 offset、零误报
    fs.appendFileSync(filePath, '{"step": 80, "msg": "训练进度正常", "progr', "utf8");
    const rHalf = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-j", source, cursor: r0.nextCursorBySubId.get("sub-j") }],
      pollState: r0.nextPollState,
    });
    assert.equal(rHalf.eventsBySubId.get("sub-j").length, 0);
    assert.equal(rHalf.nextCursorBySubId.get("sub-j").offset, initialSize, "半行写入绝不推进 offset");
    assert.ok(rHalf.nextCursorBySubId.get("sub-j").partial_bytes > 0);

    // 3. 补全第一行 \n 同时顺带写入第二行的前半截
    fs.appendFileSync(filePath, 'ess": 0.85}\n{"step": 81, ', "utf8");
    const rComplete1 = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-j", source, cursor: rHalf.nextCursorBySubId.get("sub-j") }],
      pollState: rHalf.nextPollState,
    });
    const ev1 = rComplete1.eventsBySubId.get("sub-j");
    assert.equal(ev1.length, 1);
    assert.equal(ev1[0].external_event_id, `jsonl:g1:${initialSize}`);
    assert.equal(ev1[0].topic, "train.progress");
    assert.equal(ev1[0].payload.step, 80);
    assert.equal(ev1[0].payload.progress, 0.85);
    assert.equal(ev1[0].payload.msg, "训练进度正常");
    const expectedLine1Bytes = Buffer.byteLength('{"step": 80, "msg": "训练进度正常", "progress": 0.85}\n', "utf8");
    assert.equal(rComplete1.nextCursorBySubId.get("sub-j").offset, initialSize + expectedLine1Bytes);
    assert.equal(rComplete1.nextCursorBySubId.get("sub-j").partial_bytes, Buffer.byteLength('{"step": 81, ', "utf8"));

    // 4. 补全第二行 + 插入一条 > 32 KiB 超大行 + 紧跟第三条正常行
    const oversizedLine = `${JSON.stringify({ huge: "Z".repeat(36 * 1024) })}\n`;
    fs.appendFileSync(filePath, `"progress": 0.95}\n${oversizedLine}{"step": 82, "progress": 1.0}\n`, "utf8");
    const rComplete2 = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-j", source, cursor: rComplete1.nextCursorBySubId.get("sub-j") }],
      pollState: rComplete1.nextPollState,
    });
    const ev2 = rComplete2.eventsBySubId.get("sub-j");
    assert.equal(ev2.length, 2, "应产出 step=81 与 step=82，同时跳过超 32KiB 的超大行");
    assert.equal(ev2[0].payload.step, 81);
    assert.equal(ev2[0].payload.progress, 0.95);
    assert.equal(ev2[1].payload.step, 82);
    assert.equal(ev2[1].payload.progress, 1.0);
    assert.match(rComplete2.nextCursorBySubId.get("sub-j").last_skipped_line_error || "", /32768/);

    // 5. 文件截断重建（size < offset）：自动 generation + 1 并从 offset=0 重新读取
    fs.writeFileSync(filePath, '{"step": 1, "progress": 0.05}\n', "utf8");
    const rTrunc = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-j", source, cursor: rComplete2.nextCursorBySubId.get("sub-j") }],
      pollState: rComplete2.nextPollState,
    });
    const evTrunc = rTrunc.eventsBySubId.get("sub-j");
    assert.equal(evTrunc.length, 1);
    assert.equal(evTrunc[0].external_event_id, "jsonl:g2:0");
    assert.equal(evTrunc[0].payload.progress, 0.05);
    assert.equal(rTrunc.nextCursorBySubId.get("sub-j").generation, 2);

    // 6. 损坏的非 JSON 完整行（有 \n 但 JSON.parse 失败）不推进 offset
    const offsetBeforeBroken = rTrunc.nextCursorBySubId.get("sub-j").offset;
    fs.appendFileSync(filePath, "{broken_json\n", "utf8");
    const rBroken = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-j", source, cursor: rTrunc.nextCursorBySubId.get("sub-j") }],
      pollState: rTrunc.nextPollState,
    });
    assert.equal(rBroken.eventsBySubId.get("sub-j").length, 0);
    assert.equal(rBroken.nextCursorBySubId.get("sub-j").offset, offsetBeforeBroken);

    // 7. 单次追加超 512 KiB：分批按 512 KiB 窗口读取，零丢失且不截断跨窗口边界行
    const bigFile = path.join(dir, "big-batch.jsonl");
    const totalLines = 7000;
    const lines = [];
    for (let i = 0; i < totalLines; i += 1) {
      lines.push(JSON.stringify({ idx: i, pad: "p".repeat(64) }));
    }
    fs.writeFileSync(bigFile, `${lines.join("\n")}\n`, "utf8");
    const bigSource = { path: bigFile, format: "jsonl" };
    let bigCursor = {};
    let bigPollState = {};
    const collectedIndices = [];
    let batchCount = 0;
    while (batchCount < 60) {
      batchCount += 1;
      const batch = await provider.poll({
        source: bigSource,
        subscriptions: [{ subscription_id: "sub-big", source: bigSource, cursor: bigCursor }],
        pollState: bigPollState,
      });
      const batchEvents = batch.eventsBySubId.get("sub-big");
      assert.ok(batchEvents.length <= 200, "单批事件条数应严格受控以防突破 EventHub 256 上限");
      for (const evt of batchEvents) collectedIndices.push(evt.payload.idx);
      bigCursor = batch.nextCursorBySubId.get("sub-big");
      bigPollState = batch.nextPollState;
      if (!batch.retryAfterMs) break;
    }
    assert.ok(batchCount >= 2, "超过 512 KiB 应分多拍窗口流式消费");
    assert.equal(collectedIndices.length, totalLines);
    assert.equal(collectedIndices[0], 0);
    assert.equal(collectedIndices.at(-1), totalLines - 1);
  } finally {
    provider.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local_file provider: json 快照变更去重与半写退避、text_lines 与 dir_new_files 全通", async () => {
  const dir = makeTempDir("cc-local-file-modes-");
  const jsonPath = path.join(dir, "state.json");
  const textPath = path.join(dir, "app.log");
  const dropDir = path.join(dir, "drops");
  fs.mkdirSync(dropDir, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ status: "idle", progress: 0 }), "utf8");
  fs.writeFileSync(textPath, "old log line\n", "utf8");
  fs.writeFileSync(path.join(dropDir, "existing.txt"), "old", "utf8");

  let fakeNow = 1_700_000_000_000;
  const provider = createLocalFileProvider({ allowedRoots: [dir], now: () => fakeNow });

  try {
    // --- json 模式 ---
    const jsonSource = { path: jsonPath, format: "json" };
    const seededJson = await provider.seed(jsonSource);
    const j0 = await provider.poll({
      source: jsonSource,
      subscriptions: [{ subscription_id: "sub-json", source: jsonSource, cursor: seededJson.cursor }],
      pollState: seededJson.pollState,
      nowMs: fakeNow,
    });
    assert.equal(j0.eventsBySubId.get("sub-json").length, 0);

    // 半写非法 JSON -> 退避等待不更新 hash
    fs.writeFileSync(jsonPath, '{"status": "running", "progr', "utf8");
    const jPartial = await provider.poll({
      source: jsonSource,
      subscriptions: [{ subscription_id: "sub-json", source: jsonSource, cursor: j0.nextCursorBySubId.get("sub-json") }],
      pollState: j0.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(jPartial.eventsBySubId.get("sub-json").length, 0);
    assert.ok(jPartial.retryAfterMs > 0);
    assert.equal(jPartial.nextCursorBySubId.get("sub-json").content_hash, seededJson.cursor.content_hash);

    // 写完合法 JSON，推进时间过退避窗 -> 产出 1 条事件
    fakeNow += jPartial.retryAfterMs + 100;
    fs.writeFileSync(jsonPath, JSON.stringify({ status: "done", progress: 1.0 }), "utf8");
    const jUpdated = await provider.poll({
      source: jsonSource,
      subscriptions: [{ subscription_id: "sub-json", source: jsonSource, cursor: jPartial.nextCursorBySubId.get("sub-json") }],
      pollState: jPartial.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(jUpdated.eventsBySubId.get("sub-json").length, 1);
    assert.equal(jUpdated.eventsBySubId.get("sub-json")[0].payload.status, "done");

    // 再次 poll 无变化 -> SHA256 去重零重复
    const jSame = await provider.poll({
      source: jsonSource,
      subscriptions: [{ subscription_id: "sub-json", source: jsonSource, cursor: jUpdated.nextCursorBySubId.get("sub-json") }],
      pollState: jUpdated.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(jSame.eventsBySubId.get("sub-json").length, 0);

    // 超 256 KiB JSON 拒绝读取
    fs.writeFileSync(jsonPath, JSON.stringify({ pad: "x".repeat(260 * 1024) }), "utf8");
    await assert.rejects(
      provider.poll({
        source: jsonSource,
        subscriptions: [{ subscription_id: "sub-json", source: jsonSource, cursor: jSame.nextCursorBySubId.get("sub-json") }],
        pollState: jSame.nextPollState,
        nowMs: fakeNow,
      }),
      error => error instanceof CoreError && error.code === "file_too_large",
    );

    // --- text_lines 模式 ---
    const textSource = { path: textPath, format: "text_lines" };
    const seededText = await provider.seed(textSource);
    fs.appendFileSync(textPath, "ERROR: disk full\npartial without newline", "utf8");
    const t1 = await provider.poll({
      source: textSource,
      subscriptions: [{ subscription_id: "sub-text", source: textSource, cursor: seededText.cursor }],
      pollState: seededText.pollState,
      nowMs: fakeNow,
    });
    assert.equal(t1.eventsBySubId.get("sub-text").length, 1);
    assert.equal(t1.eventsBySubId.get("sub-text")[0].payload.text, "ERROR: disk full");
    fs.appendFileSync(textPath, " completed\n", "utf8");
    const t2 = await provider.poll({
      source: textSource,
      subscriptions: [{ subscription_id: "sub-text", source: textSource, cursor: t1.nextCursorBySubId.get("sub-text") }],
      pollState: t1.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(t2.eventsBySubId.get("sub-text").length, 1);
    assert.equal(t2.eventsBySubId.get("sub-text")[0].payload.text, "partial without newline completed");

    // --- dir_new_files 模式 ---
    const dirSource = { path: dropDir, format: "dir_new_files" };
    const seededDir = await provider.seed(dirSource);
    const d0 = await provider.poll({
      source: dirSource,
      subscriptions: [{ subscription_id: "sub-dir", source: dirSource, cursor: seededDir.cursor }],
      pollState: seededDir.pollState,
      nowMs: fakeNow,
    });
    assert.equal(d0.eventsBySubId.get("sub-dir").length, 0);

    const newFilePath = path.join(dropDir, "checkpoint-epoch10.pt");
    fs.writeFileSync(newFilePath, "weights-v1", "utf8");
    const d1 = await provider.poll({
      source: dirSource,
      subscriptions: [{ subscription_id: "sub-dir", source: dirSource, cursor: d0.nextCursorBySubId.get("sub-dir") }],
      pollState: d0.nextPollState,
      nowMs: fakeNow,
    });
    const d1Events = d1.eventsBySubId.get("sub-dir");
    assert.equal(d1Events.length, 1);
    assert.equal(d1Events[0].payload.filename, "checkpoint-epoch10.pt");
    assert.equal(d1Events[0].payload.size, 10);
    assert.ok(d1Events[0].payload.full_path.endsWith("checkpoint-epoch10.pt"));

    // 未变再扫零重复
    const d2 = await provider.poll({
      source: dirSource,
      subscriptions: [{ subscription_id: "sub-dir", source: dirSource, cursor: d1.nextCursorBySubId.get("sub-dir") }],
      pollState: d1.nextPollState,
      nowMs: fakeNow,
    });
    assert.equal(d2.eventsBySubId.get("sub-dir").length, 0);
  } finally {
    provider.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local_file provider: Windows 文件锁冲突 (EBUSY) 优雅退避重试不丢偏移", async () => {
  const dir = makeTempDir("cc-local-file-lock-");
  const filePath = path.join(dir, "locked.jsonl");
  fs.writeFileSync(filePath, '{"step": 1}\n', "utf8");

  let simulateLocked = false;
  let fakeNow = 1_700_000_000_000;
  const wrappedFsPromises = {
    ...fsp,
    async open(...args) {
      if (simulateLocked) {
        const err = new Error("EBUSY: resource busy or locked");
        err.code = "EBUSY";
        throw err;
      }
      return fsp.open(...args);
    },
  };

  const provider = createLocalFileProvider({
    allowedRoots: [dir],
    now: () => fakeNow,
    fsPromises: wrappedFsPromises,
  });
  const source = { path: filePath, format: "jsonl" };

  try {
    const seeded = await provider.seed(source);
    fs.appendFileSync(filePath, '{"step": 2, "progress": 0.9}\n', "utf8");

    // 遇 EBUSY：不崩、不丢偏移、写入退避
    simulateLocked = true;
    const lockedRes = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-lock", source, cursor: seeded.cursor }],
      pollState: seeded.pollState,
      nowMs: fakeNow,
    });
    assert.equal(lockedRes.eventsBySubId.get("sub-lock").length, 0);
    assert.equal(lockedRes.nextCursorBySubId.get("sub-lock").offset, seeded.cursor.offset);
    assert.ok(lockedRes.retryAfterMs >= 500);

    // 解锁并推进时间过退避窗：完整补读 step=2
    simulateLocked = false;
    fakeNow += lockedRes.retryAfterMs + 50;
    const recovered = await provider.poll({
      source,
      subscriptions: [{ subscription_id: "sub-lock", source, cursor: lockedRes.nextCursorBySubId.get("sub-lock") }],
      pollState: lockedRes.nextPollState,
      nowMs: fakeNow,
    });
    const evs = recovered.eventsBySubId.get("sub-lock");
    assert.equal(evs.length, 1);
    assert.equal(evs[0].payload.step, 2);
    assert.equal(evs[0].payload.progress, 0.9);
  } finally {
    provider.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local_file provider: watch() 触发防抖提示且 close()/abort 确定性清理全部 FSWatcher 零句柄泄漏", async () => {
  const dir = makeTempDir("cc-local-file-watch-");
  const filePath = path.join(dir, "live.jsonl");
  fs.writeFileSync(filePath, "", "utf8");

  let createdWatchers = 0;
  let closedWatchers = 0;
  const trackingWatch = (target, options, listener) => {
    createdWatchers += 1;
    const realWatcher = fs.watch(target, options, listener);
    const origClose = realWatcher.close.bind(realWatcher);
    let alreadyClosed = false;
    realWatcher.close = () => {
      if (!alreadyClosed) {
        alreadyClosed = true;
        closedWatchers += 1;
      }
      return origClose();
    };
    return realWatcher;
  };

  // 使用 persistentWatch: true 使 libuv FSEventWrap 在 process.getActiveResourcesInfo() 中直接可见，硬核验证归零
  const provider = createLocalFileProvider({
    allowedRoots: [dir],
    debounceMs: 50,
    persistentWatch: true,
    watchImpl: trackingWatch,
  });
  const source = { path: filePath, format: "jsonl" };
  const { sourceKey } = provider.validateSource(source);

  try {
    const baselineWatchers = countWatcherResources();
    const hints = [];
    const controller = new AbortController();

    provider.watch(
      [{ source_key: sourceKey, source }],
      {
        onHint: key => hints.push(key),
        signal: controller.signal,
      },
    );

    assert.equal(createdWatchers, 1);
    assert.deepEqual(provider.getActiveHandleCounts(), { watchers: 1, timers: 0 });
    assert.equal(countWatcherResources(), baselineWatchers + 1, "watch() 应建立活跃 FSEventWrap");

    // 真实写文件触发 fs.watch -> 防抖 onHint
    fs.appendFileSync(filePath, '{"step": 1}\n', "utf8");
    const deadline = Date.now() + 2000;
    while (hints.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(hints.includes(sourceKey), "文件写入应通过 watch() 触发防抖 onHint(sourceKey)");

    // signal abort 自动清理全部 watcher
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(closedWatchers, 1);
    assert.deepEqual(provider.getActiveHandleCounts(), { watchers: 0, timers: 0 });
    assert.equal(countWatcherResources(), baselineWatchers, "signal abort 后应归零活跃 FSEventWrap");

    // 再次 watch 后调用 close() 必须彻底释放 FSWatcher 且不再触发新 hint
    provider.watch([{ source_key: sourceKey, source }], { onHint: key => hints.push(key) });
    assert.equal(createdWatchers, 2);
    assert.equal(countWatcherResources(), baselineWatchers + 1);

    provider.close();
    await new Promise(resolve => setTimeout(resolve, 80));

    assert.equal(closedWatchers, 2);
    assert.deepEqual(provider.getActiveHandleCounts(), { watchers: 0, timers: 0 });
    assert.equal(countWatcherResources(), baselineWatchers, "close() 后不能遗留任何 FSEventWrap 句柄");

    const countBeforeExtraWrite = hints.length;
    fs.appendFileSync(filePath, '{"step": 2}\n', "utf8");
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(hints.length, countBeforeExtraWrite, "close() 后写文件不得再触发 onHint");
  } finally {
    provider.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
