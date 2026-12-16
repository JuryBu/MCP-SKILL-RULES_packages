/**
 * Stage 2 单元与协议契约测试（含全量必红坏反例）：
 * - 配置边界、跨行 TOML 数组、非 gemini_web 槽位过滤、禁止端口与目录隔离校验
 * - RunnerLedger 原子落盘、5 终态（含 expired）、迟到旧代拒写、终态保留 chat_url、对账绝对脱敏
 * - 出站隐私护栏必红拦截（含 /u/1/app/、用户路径、file://、邮箱）
 * - IPv4 优先解析、逻辑入口 503 故障切换、附件 SHA-256 缺失/篡改/路径穿越必红
 * - EventLogger 键值双脱敏与轮转封顶
 * - ChromePool 冷却自动到期、TOCTOU 忙碌保护、防误杀补登/只读复查、脱敏 resumeSlot
 * - GeminiDriver 登录/风控精准判定（聊天正文不误熔断）、裸基址过滤与 DOM 二次核验必红
 * - LocalBridgeServer 死守 127.0.0.1 且接线真实 ChromePool 无循环引用/无路径泄露
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig, parseSimpleToml, validatePortInRange } from '../src/config.mjs';
import { ERROR_CODES, PORT_RANGES, PROGRESS_PHASES, SLOT_STATES } from '../src/constants.mjs';
import { assertOutboundPrivacy, GatewayClient } from '../src/http/gateway-client.mjs';
import { ipv4FirstLookup } from '../src/http/ipv4-client.mjs';
import { EventLogger, sanitizeEventPayload } from '../src/storage/event-logger.mjs';
import { RunnerLedger } from '../src/storage/runner-ledger.mjs';
import { JobLauncher } from '../src/system/job-launcher.mjs';
import { buildChromeLaunchArgs, ChromePool } from '../src/browser/chrome-pool.mjs';
import {
  checkPageForAuthOrChallenge,
  DomVerificationError,
  isSpecificChatUrl,
  partitionUploadFilesByType,
  verifySelectedModeAndModel,
} from '../src/browser/gemini-driver.mjs';
import { LocalBridgeServer } from '../src/control/local-bridge.mjs';
import { RunnerEngine, extractGatewayErrorCode, isSessionRenewRequired } from '../src/engine/runner-engine.mjs';
import { MemoryGuard } from '../src/system/memory-guard.mjs';
import { MockGatewayServer } from './mock-gateway.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `superswarm-unit-${prefix}-`));
}

test('配置边界、跨行 TOML 数组、非 gemini_web 过滤与禁止端口必红反例', () => {
  const tmpRoot = makeTempDir('cfg');
  try {
    for (const badPort of PORT_RANGES.FORBIDDEN_PORTS) {
      assert.throws(
        () => validatePortInRange(badPort, PORT_RANGES.CDP_MIN, PORT_RANGES.CDP_MAX, 'CDP'),
        /禁止避让端口/,
      );
    }
    assert.throws(() => validatePortInRange(19250, 19230, 19249, 'CDP'), /超出契约允许区间/);
    assert.throws(
      () => loadConfig({ dataRoot: tmpRoot, logicalIngressUrls: ['http://example.com'] }),
      /仅允许 https/,
    );
    assert.throws(
      () => buildChromeLaunchArgs({
        profileDir: path.join(tmpRoot, 'web-fetcher-profiles', 'slot-1'),
        cdpPort: 19230,
      }),
      /web-fetcher-profiles/i,
    );
    assert.throws(
      () => buildChromeLaunchArgs({
        profileDir: path.join(tmpRoot, 'profiles', 'slot-1'),
        cdpPort: 19299,
      }),
      /超出契约允许区间/,
    );

    // 跨行 TOML 数组 + 共用配置含 dot 槽位自动过滤
    const configPath = path.join(tmpRoot, 'config.toml');
    fs.writeFileSync(configPath, `
logical_ingress_urls = [
  "https://gateway-a.example.com",
  "https://gateway-b.example.com",
]
[runner]
runner_id = "runner-training-test"
min_avail_ram_mb = 3584
keep_warm_slots = 2
[[slots]]
slot_id = "dot-1"
provider = "dot"
[[slots]]
slot_id = "gemini-1"
provider = "gemini_web"
cdp_port = 19230
[[slots]]
slot_id = "gemini-2"
provider = "gemini_web"
cdp_port = 19231
`, 'utf8');

    const cfg = loadConfig({ dataRoot: tmpRoot, configPath });
    assert.equal(cfg.logicalIngressUrls.length, 2);
    assert.equal(cfg.slots.length, 2);
    assert.equal(cfg.slots[0].slotId, 'gemini-1');
    assert.equal(cfg.slots[1].keepWarm, true); // 受 keep_warm_slots = 2 驱动
    assert.equal(parseSimpleToml(fs.readFileSync(configPath, 'utf8')).runner.runner_id, 'runner-training-test');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('RunnerLedger 原子写盘、5 终态含 expired、迟到旧代拒写与对账列表绝对脱敏', () => {
  const tmpRoot = makeTempDir('ledger');
  try {
    const ledgerPath = path.join(tmpRoot, 'runner-ledger.json');
    const ledger = new RunnerLedger({ ledgerPath });
    ledger.load();

    ledger.recordIntent({
      taskId: 'task_alpha_001',
      leaseGeneration: 2,
      slotId: 'gemini-1',
      slotFenceGen: 1,
      messageSeq: 0,
      opId: 'op_alpha_g2_m0',
      actionKind: 'new_chat',
    });
    ledger.markBeginSendPermitted({
      taskId: 'task_alpha_001',
      leaseGeneration: 2,
      messageSeq: 0,
      opId: 'op_alpha_g2_m0',
    });
    const permittedAtBefore = ledger.getTask('task_alpha_001').messages['0'].begin_send_permitted_at;
    assert.ok(permittedAtBefore);

    ledger.recordIntent({
      taskId: 'task_alpha_001',
      leaseGeneration: 2,
      slotId: 'gemini-1',
      slotFenceGen: 1,
      messageSeq: 0,
      opId: 'op_alpha_g2_m0',
      actionKind: 'new_chat',
    });
    assert.equal(
      ledger.getTask('task_alpha_001').messages['0'].begin_send_permitted_at,
      permittedAtBefore,
    );

    assert.throws(() => ledger.recordIntent({
      taskId: 'task_alpha_001',
      leaseGeneration: 1,
      slotId: 'gemini-1',
      slotFenceGen: 1,
      messageSeq: 0,
      opId: 'op_stale',
      actionKind: 'new_chat',
    }));

    const localSecretUrl = 'https://gemini.google.com/u/1/app/privateThread98765';
    ledger.markPromptSent({
      taskId: 'task_alpha_001',
      leaseGeneration: 2,
      messageSeq: 0,
      chatUrl: localSecretUrl,
    });

    const items = ledger.buildReconcileItems();
    assert.equal(items.length, 1);
    assert.equal(items[0].has_local_chat_url, true);
    assert.equal('chat_url' in items[0], false);
    assert.doesNotMatch(JSON.stringify(items), /privateThread98765/);

    const reloaded = new RunnerLedger({ ledgerPath });
    reloaded.load();
    assert.equal(reloaded.getChatUrl('task_alpha_001'), localSecretUrl);

    // 验证支持 expired 终态且保留 chat_url
    assert.equal(reloaded.markTerminal({
      taskId: 'task_alpha_001',
      leaseGeneration: 2,
      terminalStatus: 'expired',
    }), true);
    assert.equal(reloaded.listNonTerminalEntries().length, 0);
    assert.equal(reloaded.getChatUrl('task_alpha_001'), localSecretUrl);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('出站隐私断言必红拦截 chat_url / /u/1/app/ / profileDir / 用户路径 / 邮箱', () => {
  assert.doesNotThrow(() => assertOutboundPrivacy({ slot_id: 'gemini-1', phase: PROGRESS_PHASES.DISPATCHING }));
  assert.throws(() => assertOutboundPrivacy({ chat_url: 'https://gemini.google.com/app/abc12345' }), /隐私不离机/);
  assert.throws(() => assertOutboundPrivacy({ detail: 'url https://gemini.google.com/u/2/app/threadXYZ999' }), /隐私不离机/);
  assert.throws(() => assertOutboundPrivacy({ nested: { profileDir: '/tmp/profiles/gemini-1' } }), /隐私不离机/);
  assert.throws(() => assertOutboundPrivacy({ detail: 'file:///tmp/secret.txt' }), /隐私不离机/);
  const fakeEmail = ['demo', 'sample-domain.invalid'].join('@');
  assert.throws(() => assertOutboundPrivacy({ detail: `contact ${fakeEmail}` }), /隐私不离机/);
});

test('IPv4 优先解析、逻辑入口 503 故障切换、流式附件 SHA-256 校验与路径穿越必红', async () => {
  const tmpRoot = makeTempDir('net');
  const gw1 = new MockGatewayServer({ expectedToken: 'tok-net' });
  const gw2 = new MockGatewayServer({ expectedToken: 'tok-net' });
  try {
    await gw1.start();
    await gw2.start();

    const resolved = await new Promise((resolve, reject) => {
      ipv4FirstLookup('localhost', { all: true }, (err, list) => (err ? reject(err) : resolve(list)));
    });
    assert.ok(resolved.length > 0);
    if (resolved.some((a) => a.family === 4)) {
      assert.equal(resolved[0].family, 4);
    }

    gw1.failNextRequestCount = 1;
    const cfg = loadConfig({
      dataRoot: tmpRoot,
      runnerId: 'runner-net-1',
      runnerToken: 'tok-net',
      logicalIngressUrls: [gw1.baseUrl, gw2.baseUrl],
      allowHttpLocalhost: true,
    });
    const client = new GatewayClient({ config: cfg });
    const reg = await client.register({
      bootInstanceId: 'boot_net_1',
      capabilities: { prefer_ipv4: true },
      slots: [{ slot_id: 'gemini-1', provider: 'gemini_web', cdp_port: 19230, state: 'ready' }],
    });
    assert.equal(reg.session_gen, 1);
    assert.equal(gw2.requests.length, 1);

    const attGood = gw2.addAttachment({
      taskId: 'task_att_1',
      fileId: 'file_good',
      relPath: 'sample.txt',
      content: 'SuperSwarm 流式校验测试内容',
    });
    const attBad = gw2.addAttachment({
      taskId: 'task_att_1',
      fileId: 'file_bad',
      relPath: 'corrupt.bin',
      content: '原始完好内容',
      corruptOnce: true,
    });
    gw2.enqueueTask({ taskId: 'task_att_1', slotId: 'gemini-1', fallbackAttachments: [attGood, attBad] });
    const pulled = await client.pullLease({
      sessionGen: reg.session_gen,
      requestId: 'req_att_1',
      availableSlotIds: ['gemini-1'],
      waitMs: 1000,
    });
    assert.equal(pulled.lease.task_id, 'task_att_1');

    const dlDir = path.join(tmpRoot, 'dl');
    const okRes = await client.downloadAttachment({
      taskId: 'task_att_1',
      leaseGeneration: pulled.lease.lease_generation,
      attachment: attGood,
      destDir: dlDir,
    });
    assert.equal(okRes.sha256, attGood.sha256);

    // 必红反例 1：篡改 1 字节拒收且不留坏文件
    await assert.rejects(
      () => client.downloadAttachment({
        taskId: 'task_att_1',
        leaseGeneration: pulled.lease.lease_generation,
        attachment: attBad,
        destDir: dlDir,
      }),
      (err) => err.code === ERROR_CODES.ATTACHMENT_CHECKSUM_MISMATCH,
    );
    assert.equal(fs.existsSync(path.join(dlDir, 'file_bad_corrupt.bin')), false);

    // 必红反例 2：缺失 SHA-256 拒收
    await assert.rejects(
      () => client.downloadAttachment({
        taskId: 'task_att_1',
        leaseGeneration: 1,
        attachment: { file_id: 'file_nohash', rel_path: 'a.txt' },
        destDir: dlDir,
      }),
      /SHA-256/,
    );

    // 必红反例 3：file_id 路径穿越与非法 download_path 拒收
    await assert.rejects(
      () => client.downloadAttachment({
        taskId: 'task_att_1',
        leaseGeneration: 1,
        attachment: { file_id: '../escape', rel_path: 'a.txt', sha256: attGood.sha256 },
        destDir: dlDir,
      }),
      /路径穿越/,
    );
    await assert.rejects(
      () => client.downloadAttachment({
        taskId: 'task_att_1',
        leaseGeneration: 1,
        attachment: { file_id: 'file_x', rel_path: 'a.txt', sha256: attGood.sha256, download_path: '/v1/admin/secret' },
        destDir: dlDir,
      }),
      /允许路由前缀/,
    );

    assert.equal(gw2.privacyViolations.length, 0);
    client.destroy();
  } finally {
    await gw1.stop();
    await gw2.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('EventLogger 键值双脱敏与单文件轮转封顶', () => {
  const tmpRoot = makeTempDir('log');
  try {
    const filePath = path.join(tmpRoot, 'events', 'runner-events.jsonl');
    const clean = sanitizeEventPayload({
      slot_id: 'gemini-1',
      token: 'secret-value',
      chat_url: 'https://gemini.google.com/app/secret123',
      detail: 'err Authorization Bearer mytok123 url https://gemini.google.com/u/1/app/thread999',
      nested: { cookie: 'sid=123', ok: true },
    });
    assert.equal(clean.token, '[REDACTED]');
    assert.equal(clean.chat_url, '[REDACTED]');
    assert.doesNotMatch(clean.detail, /mytok123|thread999/);
    assert.equal(clean.nested.cookie, '[REDACTED]');
    assert.equal(clean.nested.ok, true);

    const logger = new EventLogger({ filePath, maxBytes: 256, maxRotations: 2 });
    for (let i = 0; i < 12; i += 1) {
      logger.emit('rotation_test', { idx: i, padding: 'x'.repeat(60) });
    }
    assert.equal(fs.existsSync(filePath), true);
    assert.equal(fs.existsSync(`${filePath}.1`), true);
    assert.equal(fs.existsSync(`${filePath}.3`), false);
    assert.ok(logger.readRecent(5).length > 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('GeminiDriver 风控/登录精准检测（聊天正文不误熔断）、裸基址过滤与 DOM 二次核验必红', () => {
  const reauth = checkPageForAuthOrChallenge({
    url: 'https://accounts.google.com/v3/signin/identifier',
    bodyText: 'Sign in to continue',
    hasComposer: false,
  });
  assert.equal(reauth.paused, true);
  assert.equal(reauth.pauseState, SLOT_STATES.REAUTH_PAUSED);

  const captcha = checkPageForAuthOrChallenge({
    url: 'https://gemini.google.com/app',
    bodyText: 'Please verify you are human - unusual traffic detected',
    hasComposer: false,
  });
  assert.equal(captcha.paused, true);
  assert.equal(captcha.pauseState, SLOT_STATES.CHALLENGE_PAUSED);

  // 已渲染正常主输入编辑器时，聊天正文讨论 captcha / 重新登录绝不误熔断健康槽位
  const healthyChat = checkPageForAuthOrChallenge({
    url: 'https://gemini.google.com/app/threadABC123',
    title: 'Gemini',
    bodyText: '用户问：什么是 captcha 人机验证和 session expired 重新登录处理？',
    hasComposer: true,
  });
  assert.equal(healthyChat.paused, false);

  // 裸主页基址不得视为有效会话网址
  assert.equal(isSpecificChatUrl('https://gemini.google.com/app'), false);
  assert.equal(isSpecificChatUrl('https://gemini.google.com/u/1/app'), false);
  assert.equal(isSpecificChatUrl('https://gemini.google.com/app/threadABC123'), true);
  assert.equal(isSpecificChatUrl('https://gemini.google.com/u/1/app/threadABC123'), true);

  assert.doesNotThrow(() => verifySelectedModeAndModel({
    observedMode: '任务',
    observedModel: '4 Neon',
    expectedMode: 'task',
    expectedModel: '4_neon',
  }));

  assert.throws(
    () => verifySelectedModeAndModel({
      observedMode: '任务',
      observedModel: '4 Hydrogen',
      expectedMode: 'task',
      expectedModel: '4_carbon',
    }),
    DomVerificationError,
  );

  // 中文界面真实按钮回读短名（Neon / Hydrogen / Carbon）与图片/文档上传分流
  assert.doesNotThrow(() => verifySelectedModeAndModel({
    observedMode: '任务',
    observedModel: 'Hydrogen',
    expectedMode: 'task',
    expectedModel: '4_hydrogen',
  }));
  const partitioned = partitionUploadFilesByType([
    'a.png',
    'b.JPG',
    'report.pdf',
    'code.rs',
  ]);
  assert.deepEqual(partitioned.mediaFiles, ['a.png', 'b.JPG']);
  assert.deepEqual(partitioned.docFiles, ['report.pdf', 'code.rs']);
});

test('ChromePool 冷却自动到期、TOCTOU 保护、防误杀补登/复查，且真实接线 LocalBridgeServer 无循环引用', async () => {
  const tmpRoot = makeTempDir('pool-bridge');
  try {
    // 必红反例：非 127.0.0.1 绑定直接拒收
    assert.throws(
      () => new LocalBridgeServer({ host: '0.0.0.0', port: 0 }),
      /127\.0\.0\.1/,
    );
    assert.throws(
      () => new LocalBridgeServer({ host: '127.0.0.1', port: 19999 }),
      /超出契约允许区间/,
    );

    const cfg = loadConfig({
      dataRoot: tmpRoot,
      slots: [
        { slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true },
        { slot_id: 'gemini-2', cdp_port: 19231, keep_warm: false },
      ],
      idleBrowserCloseSec: 1,
    });
    const eventLogger = new EventLogger({ filePath: cfg.paths.eventLogPath });
    const jobLauncher = new JobLauncher({ eventLogger });
    const pool = new ChromePool({ config: cfg, jobLauncher, eventLogger });

    // 1. COOLDOWN 到期自动恢复 READY
    pool.pauseSlot('gemini-1', SLOT_STATES.COOLDOWN, '429_rate_limit', { cooldownUntil: Date.now() - 10 });
    assert.equal(pool.isSlotAvailable('gemini-1'), true);
    assert.equal(pool.getSlot('gemini-1').state, SLOT_STATES.READY);

    // 2. TOCTOU 保护：暂停槽不可被 markSlotBusy 覆盖
    pool.pauseSlot('gemini-1', SLOT_STATES.CHALLENGE_PAUSED, 'captcha');
    assert.throws(() => pool.markSlotBusy('gemini-1', 'task_x'), /拒绝覆写/);

    // 3. reapIdleBrowsers 不得误杀只读复查或人工补登中的非保活浏览器
    let killed = false;
    const slot2 = pool.getSlot('gemini-2');
    slot2.ownedProcess = true;
    slot2.handle = { isAlive: () => true, killTree: async () => { killed = true; } };
    slot2.lastActiveAt = Date.now() - 10000;
    pool.acquireReadonly('gemini-2');
    assert.deepEqual(await pool.reapIdleBrowsers(), []);
    assert.equal(killed, false);
    pool.releaseReadonly('gemini-2');
    // releaseReadonly 会刷新活跃时间，推进至超过 idleBrowserCloseSec 后立即回收
    assert.deepEqual(await pool.reapIdleBrowsers(Date.now() + 5000), ['gemini-2']);
    assert.equal(killed, true);

    // 4. 真实接线 LocalBridgeServer + ChromePool（挂上含循环引用的模拟 handle）调 POST /slots/gemini-1/resume 必返回 200 且不泄露 profileDir
    const circularHandle = { isAlive: () => true };
    circularHandle.self = circularHandle;
    const slot1 = pool.getSlot('gemini-1');
    slot1.handle = circularHandle;
    slot1.activeTaskId = 'task_still_running';

    const bridge = new LocalBridgeServer({
      host: '127.0.0.1',
      port: 0,
      getStatus: () => ({ ok: true }),
      getSlots: () => pool.getDetailedLocalStatus(),
      onResumeSlot: (slotId) => pool.resumeSlot(slotId),
      onTriggerDrain: () => ({ ok: true, draining: true }),
    });
    const { host, port } = await bridge.start();
    try {
      const r = await fetch(`http://${host}:${port}/slots/gemini-1/resume`, { method: 'POST' });
      assert.equal(r.status, 200);
      const bodyText = await r.text();
      assert.doesNotMatch(bodyText, /profileDir|proxyUrl/);
      const parsed = JSON.parse(bodyText);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.slot_id, 'gemini-1');
      // 因仍挂着 activeTaskId，恢复后须为 BUSY 而非 READY
      assert.equal(parsed.state, SLOT_STATES.BUSY);

      const slotsResp = await fetch(`http://${host}:${port}/slots`);
      assert.equal(slotsResp.status, 200);
      assert.doesNotMatch(await slotsResp.text(), /profileDir|proxyUrl/);
    } finally {
      await bridge.stop();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('S2.4 联调小加固：error.code 嵌套细判、启动首拍立即心跳、秒返空租约退避与 local_bridge_started 去重', async () => {
  // 1. 嵌套 payload.error.code 细判，严防 409 STALE_GENERATION 误触发整会话重注册
  assert.equal(
    extractGatewayErrorCode({ statusCode: 409, payload: { ok: false, error: { code: 'SESSION_RENEW_REQUIRED' } } }),
    'SESSION_RENEW_REQUIRED',
  );
  assert.equal(isSessionRenewRequired({ statusCode: 409, payload: { ok: false, error: { code: 'SESSION_RENEW_REQUIRED' } } }), true);
  assert.equal(isSessionRenewRequired({ statusCode: 409, payload: { ok: false, error: { code: 'SESSION_SUPERSEDED' } } }), true);
  assert.equal(isSessionRenewRequired({ statusCode: 409, payload: { ok: false, error: { code: 'STALE_GENERATION' } } }), false);
  assert.equal(isSessionRenewRequired({ statusCode: 403, payload: { ok: false, error: { code: 'RUNNER_FORBIDDEN' } } }), false);
  assert.equal(isSessionRenewRequired({ statusCode: 400, payload: { ok: false, error: { code: 'INVALID_REQUEST' } } }), false);
  assert.equal(isSessionRenewRequired({ statusCode: 409 }), true);
  assert.equal(isSessionRenewRequired({ statusCode: 401 }), true);

  // 2. 启动后首拍立即心跳：确保 heartbeat 先于 pull_lease 抵达，且秒返 empty_lease 触发退避防空转
  const tmpRoot = makeTempDir('startup-hb-backoff');
  try {
    const cfg = loadConfig({
      dataRoot: tmpRoot,
      machineRole: 'training',
      slots: [{ slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true }],
      heartbeatIntervalSec: 60,
    });
    const eventLogger = new EventLogger({ filePath: cfg.paths.eventLogPath });
    const ledger = new RunnerLedger({ ledgerPath: cfg.paths.ledgerPath });
    const jobLauncher = new JobLauncher({ eventLogger });
    const chromePool = new ChromePool({ config: cfg, jobLauncher, eventLogger });
    const memoryGuard = new MemoryGuard({
      minAvailRamMb: 0,
      sampleFn: () => ({ totalRamMb: 24120, availRamMb: 8192, memLoadPct: 66, source: 'test' }),
    });
    const callOrder = [];
    let pullCount = 0;
    const fakeGateway = {
      register: async () => {
        callOrder.push('register');
        return { session_gen: 1, heartbeat_interval_sec: 60, offline_threshold_sec: 20, early_close_verified: false };
      },
      heartbeat: async () => {
        callOrder.push('heartbeat');
        return { ok: true, drain: false, release_pages: [], steer_dispatches: [] };
      },
      pullLease: async () => {
        callOrder.push('pull_lease');
        pullCount += 1;
        return { lease: null };
      },
      reconcileQuery: async () => ({ directives: [] }),
      destroy: () => {},
    };
    const fakeDriver = {
      hasActivePage: () => false,
      getActivePageCount: () => 0,
      closeAllPages: async () => {},
    };
    const engine = new RunnerEngine({
      config: cfg,
      gateway: fakeGateway,
      ledger,
      memoryGuard,
      jobLauncher,
      chromePool,
      driver: fakeDriver,
      eventLogger,
      fastEmptyPullThresholdMs: 500,
      fastEmptyPullBackoffMs: 90,
    });
    await engine.start();
    await new Promise((r) => setTimeout(r, 220));
    await engine.stop();

    assert.equal(callOrder[0], 'register');
    assert.equal(callOrder[1], 'heartbeat', '启动后首拍心跳必须严格早于 pull_lease 发出');
    assert.equal(callOrder[2], 'pull_lease');
    assert.ok(pullCount >= 1 && pullCount <= 4, `秒返 empty_lease 必须受退避节流，实测拉单次数=${pullCount}`);

    // 3. dev_fallback 首拍心跳收到 drain=true 时立刻优雅退出，零多余 pull_lease
    const fbCfg = loadConfig({
      dataRoot: tmpRoot,
      machineRole: 'dev_fallback',
      slots: [{ slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true }],
      heartbeatIntervalSec: 60,
    });
    let fbPulls = 0;
    let drainCompleted = false;
    const fbEngine = new RunnerEngine({
      config: fbCfg,
      gateway: {
        register: async () => ({ session_gen: 1, heartbeat_interval_sec: 60, offline_threshold_sec: 20 }),
        heartbeat: async () => ({ ok: true, drain: true, release_pages: [], steer_dispatches: [] }),
        pullLease: async () => {
          fbPulls += 1;
          return { lease: null };
        },
        reconcileQuery: async () => ({ directives: [] }),
        destroy: () => {},
      },
      ledger: new RunnerLedger({ ledgerPath: fbCfg.paths.ledgerPath }),
      memoryGuard,
      jobLauncher,
      chromePool: new ChromePool({ config: fbCfg, jobLauncher, eventLogger }),
      driver: fakeDriver,
      eventLogger,
      hooks: {
        onDrainComplete: async () => {
          drainCompleted = true;
        },
      },
    });
    await fbEngine.start();
    assert.equal(drainCompleted, true);
    assert.equal(fbPulls, 0, 'dev_fallback 首拍心跳即排空退出时不得发出多余 pull_lease');

    // 4. LocalBridgeServer.start() 仅落盘恰好 1 条 local_bridge_started 事件
    const bridgeLogPath = path.join(tmpRoot, 'bridge-dedupe.jsonl');
    const bridgeLogger = new EventLogger({ filePath: bridgeLogPath });
    const bridge = new LocalBridgeServer({
      host: '127.0.0.1',
      port: 0,
      getStatus: () => ({ ok: true }),
      getSlots: () => [],
      eventLogger: bridgeLogger,
    });
    await bridge.start();
    await bridge.stop();
    const lines = fs.readFileSync(bridgeLogPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const startedEvents = lines.filter((e) => e.event_type === 'local_bridge_started');
    assert.equal(startedEvents.length, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
