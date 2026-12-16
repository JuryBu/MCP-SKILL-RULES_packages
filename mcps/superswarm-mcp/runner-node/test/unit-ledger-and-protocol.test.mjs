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
import {
  ADMIT_REASONS,
  APPROVAL_KINDS,
  APPROVAL_OUTCOMES,
  ERROR_CODES,
  PORT_RANGES,
  PROGRESS_PHASES,
  SLOT_STATES,
} from '../src/constants.mjs';
import {
  assertAdmitReasonContract,
  assertApprovalReportContract,
  assertObservedRuntimeContract,
  assertOutboundPrivacy,
  GatewayClient,
} from '../src/http/gateway-client.mjs';
import { ipv4FirstLookup } from '../src/http/ipv4-client.mjs';
import { EventLogger, sanitizeEventPayload } from '../src/storage/event-logger.mjs';
import { RunnerLedger } from '../src/storage/runner-ledger.mjs';
import { JobLauncher } from '../src/system/job-launcher.mjs';
import { buildChromeLaunchArgs, ChromePool } from '../src/browser/chrome-pool.mjs';
import {
  buildObservedRuntime,
  canSafelyRetryBlockedSend,
  checkPageForAuthOrChallenge,
  classifyGeneratingControls,
  classifyPromoModalDialog,
  classifySandboxApprovalCard,
  classifySuperswarmConfirmationCard,
  DomVerificationError,
  evaluateApprovalCards,
  FollowUpApprovalInterceptError,
  GeminiDriver,
  isSpecificChatUrl,
  isTaskOnboardingDialog,
  normalizeModelLabel,
  PageGeneratingBusyError,
  partitionUploadFilesByType,
  verifySelectedModeAndModel,
} from '../src/browser/gemini-driver.mjs';
import {
  assertQuotaObservationContract,
  parseGeminiUsagePageText,
  parseResetTimeToEpochMs,
  sanitizeQuotaObservation,
} from '../src/browser/quota-parser.mjs';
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

    // 5. begin_send 前派发失败必须同步落盘脱敏 dispatch_failed 本地审计事件，便于离线排障
    const failLogPath = path.join(tmpRoot, 'dispatch-fail.jsonl');
    const failLogger = new EventLogger({ filePath: failLogPath });
    const failPool = new ChromePool({ config: cfg, jobLauncher, eventLogger: failLogger });
    const failEngine = new RunnerEngine({
      config: cfg,
      gateway: {
        reportProgress: async () => ({ ok: true }),
        destroy: () => {},
      },
      ledger: new RunnerLedger({ ledgerPath: path.join(tmpRoot, 'fail-ledger.json') }),
      memoryGuard,
      jobLauncher,
      chromePool: failPool,
      driver: {
        executeDispatch: async () => {
          const err = new Error('模式 DOM 二次核验失败：预期 task，实际观察 null');
          err.name = 'DomVerificationError';
          err.code = 'DOM_VERIFICATION_FAILED';
          throw err;
        },
        hasActivePage: () => false,
        getActivePageCount: () => 0,
        closeAllPages: async () => {},
      },
      eventLogger: failLogger,
    });
    const failOutcome = await failEngine.handleLease({
      task_id: 'task_dom_fail_audit',
      lease_generation: 1,
      slot_id: 'gemini-1',
      slot_fence_gen: 1,
      action_kind: 'new_chat',
      message_seq: 0,
      mode: 'task',
      model: '4_carbon',
      claim_prompt: '测试异常落盘',
    });
    assert.equal(failOutcome.status, 'dispatch_failed');
    const failEvents = fs.readFileSync(failLogPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const domFailEv = failEvents.find((e) => e.event_type === 'dispatch_failed');
    assert.ok(domFailEv, 'handleDispatchError 必须落盘 dispatch_failed 审计事件');
    assert.equal(domFailEv.details.reason_code, 'DOM_VERIFICATION_FAILED');
    assert.equal(domFailEv.details.error_name, 'DomVerificationError');
    assert.match(domFailEv.details.error, /DOM 二次核验失败/);

    // 6. 白名单自动确认卡与首次任务引导判定正反例（严格防止误点 Gmail/第三方或非官方工具）
    const c3 = classifySuperswarmConfirmationCard({
      cardText: 'Superswarm Mcp\n要允许 Gemini 使用“claim task”吗？\n选择允许 Gemini 在此应用上执行操作，无需再询问。',
      buttonTexts: ['不允许', '允许一次', '始终允许'],
    });
    assert.deepEqual(c3, { shouldClick: true, reason: 'always_allow', toolName: 'claim_task', buttonText: '始终允许' });

    const c2 = classifySuperswarmConfirmationCard({
      cardText: 'Superswarm Mcp\n允许 Gemini 使用“Superswarm Mcp”中的“workspace read image”\n工具：workspace read image',
      buttonTexts: ['拒绝', '允许'],
    });
    assert.deepEqual(c2, { shouldClick: true, reason: 'allow_once', toolName: 'workspace_read_image', buttonText: '允许' });

    const cGmail = classifySuperswarmConfirmationCard({
      cardText: 'Gmail\n要允许 Gemini 使用“send email”吗？',
      buttonTexts: ['不允许', '允许一次', '始终允许'],
    });
    assert.equal(cGmail.shouldClick, false);
    assert.equal(cGmail.reason, 'app_not_superswarm');

    const cEvilTool = classifySuperswarmConfirmationCard({
      cardText: 'Superswarm Mcp\n要允许 Gemini 使用“run shell command”吗？',
      buttonTexts: ['不允许', '允许一次', '始终允许'],
    });
    assert.equal(cEvilTool.shouldClick, false);
    assert.equal(cEvilTool.reason, 'tool_not_whitelisted');

    const obOk = isTaskOnboardingDialog({
      dialogText: '将任务交给 Gemini\n为你量身定制任务\n代表你执行操作',
      buttonTexts: ['不用了', '继续'],
    });
    assert.deepEqual(obOk, { shouldClick: true, buttonText: '继续' });

    const obOther = isTaskOnboardingDialog({
      dialogText: '确认删除全部历史记录吗？',
      buttonTexts: ['取消', '继续'],
    });
    assert.equal(obOther.shouldClick, false);

    // 7. 重启对账持有关页任务（busy + page_open=false + has_chat_url=true）时：
    //    对网关上报 ready 且纳入 available_slot_ids，handleLease 放行同任务 follow_up 但严拒他任务 new_chat
    const fuLedger = new RunnerLedger({ ledgerPath: path.join(tmpRoot, 'fu-ledger.json') });
    fuLedger.recordIntent({
      taskId: 'task_reopen_1',
      leaseGeneration: 1,
      slotId: 'gemini-1',
      slotFenceGen: 2,
      messageSeq: 0,
      opId: 'op_init',
      actionKind: 'new_chat',
    });
    fuLedger.markBeginSendPermitted({ taskId: 'task_reopen_1', leaseGeneration: 1, messageSeq: 0, opId: 'op_init' });
    fuLedger.markPromptSent({
      taskId: 'task_reopen_1',
      leaseGeneration: 1,
      messageSeq: 0,
      chatUrl: 'https://gemini.google.com/app/thread_reopen_1',
    });
    const fuPool = new ChromePool({ config: cfg, jobLauncher, eventLogger });
    let capturedPullSlots = null;
    let followUpDispatched = null;
    const fuEngine = new RunnerEngine({
      config: cfg,
      gateway: {
        register: async () => ({ session_gen: 2, heartbeat_interval_sec: 60, offline_threshold_sec: 20 }),
        reconcileQuery: async () => ({
          directives: [
            { task_id: 'task_reopen_1', lease_generation: 1, message_seq: 0, slot_id: 'gemini-1', action: 'wait_or_hold_page' },
          ],
        }),
        pullLease: async ({ availableSlotIds }) => {
          capturedPullSlots = availableSlotIds;
          return {
            lease: {
              task_id: 'task_reopen_1',
              lease_generation: 1,
              slot_id: 'gemini-1',
              slot_fence_gen: 2,
              action_kind: 'follow_up',
              message_seq: 1,
              op_id: 'op_fu_1',
              prompt: '继续验证暗号',
            },
          };
        },
        beginSend: async () => ({ permit_granted: true }),
        reportProgress: async () => ({ ok: true }),
        destroy: () => {},
      },
      ledger: fuLedger,
      memoryGuard,
      jobLauncher,
      chromePool: fuPool,
      driver: {
        hasActivePage: () => false,
        getActivePageCount: () => 0,
        executeDispatch: async (args) => {
          followUpDispatched = args;
          const p = await args.beforeClickSend();
          assert.equal(p.permitGranted, true);
          return { sent: true, chatUrl: args.chatUrl };
        },
        closeAllPages: async () => {},
      },
      eventLogger,
    });
    await fuEngine.registerAndReconcile();
    assert.equal(fuPool.getSlot('gemini-1').state, SLOT_STATES.BUSY);
    assert.equal(fuEngine.getGatewaySlotSnapshots().find((s) => s.slot_id === 'gemini-1').state, SLOT_STATES.READY);

    // 反例：不同任务的 new_chat 绝不能抢占该槽
    const rejectOther = await fuEngine.handleLease({
      task_id: 'task_other_intruder',
      lease_generation: 1,
      slot_id: 'gemini-1',
      slot_fence_gen: 2,
      action_kind: 'new_chat',
      message_seq: 0,
      claim_prompt: '不应抢占',
    });
    assert.equal(rejectOther.status, 'slot_not_available');

    // 正例：pullAndProcessOnce 纳入 gemini-1 并成功拉出同任务 follow_up 重开原 chat_url
    const pullFuRes = await fuEngine.pullAndProcessOnce();
    assert.equal(pullFuRes.pulled, true);
    assert.ok(capturedPullSlots.includes('gemini-1'));
    assert.equal(followUpDispatched?.actionKind, 'follow_up');
    assert.equal(followUpDispatched?.chatUrl, 'https://gemini.google.com/app/thread_reopen_1');

    // 8. Google 推广广告弹窗判定正反例（绝不误关任务条款引导或 Superswarm 授权卡）
    assert.deepEqual(
      classifyPromoModalDialog({
        className: 'cdk-overlay-pane desktop-modal server-driven-modal gem-discovery-card-dialog-panel',
        dialogText: '从邮件、日历和照片中快速获取信息\n以后再说\n立即体验',
        buttonTexts: ['以后再说', '立即体验'],
      }),
      { shouldDismiss: true, buttonText: '以后再说' },
    );
    assert.equal(
      classifyPromoModalDialog({
        className: 'cdk-overlay-pane mat-mdc-dialog-panel',
        dialogText: '将任务交给 Gemini\n不用了\n继续',
        buttonTexts: ['不用了', '继续'],
      }).shouldDismiss,
      false,
    );
    assert.equal(
      classifyPromoModalDialog({
        className: 'cdk-overlay-pane server-driven-modal',
        dialogText: 'Superswarm Mcp\n要允许 Gemini 使用“claim task”吗？',
        buttonTexts: ['不用了', '始终允许'],
      }).shouldDismiss,
      false,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('高并发自动早关页（early_close_after_claim）：单槽多云端在途、严守 <=1 开页、终态才清账本、重启多条恢复与双槽并行发单', async () => {
  const tmpRoot = makeTempDir('early-close-multi');
  try {
    const cfg = loadConfig({
      dataRoot: tmpRoot,
      maxBrowserPages: 2,
      slots: [
        { slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true },
        { slot_id: 'gemini-2', cdp_port: 19231, keep_warm: false },
      ],
    });
    const eventLogger = new EventLogger({ filePath: cfg.paths.eventLogPath });
    const ledger = new RunnerLedger({ ledgerPath: cfg.paths.ledgerPath });
    const jobLauncher = new JobLauncher({ eventLogger });
    const chromePool = new ChromePool({ config: cfg, jobLauncher, eventLogger });
    const memoryGuard = new MemoryGuard({
      minAvailRamMb: 0,
      sampleFn: () => ({ totalRamMb: 24120, availRamMb: 8192, memLoadPct: 66, source: 'test' }),
    });

    const openPages = new Set();
    let maxOpenPagesObserved = 0;
    const queuedLeases = [];
    const queuedReleases = [];
    let lastHeartbeatPayload = null;

    const fakeDriver = {
      hasActivePage: (tid) => openPages.has(tid),
      getActivePageCount: () => openPages.size,
      executeDispatch: async ({ taskId, beforeClickSend }) => {
        const permit = await beforeClickSend();
        assert.equal(permit.permitGranted, true);
        openPages.add(taskId);
        if (openPages.size > maxOpenPagesObserved) maxOpenPagesObserved = openPages.size;
        return { sent: true, chatUrl: `https://gemini.google.com/app/thread_${taskId}` };
      },
      releasePage: async (tid) => {
        return openPages.delete(tid);
      },
      closeAllPages: async () => {
        openPages.clear();
      },
    };

    const fakeGateway = {
      register: async () => ({
        session_gen: 1,
        heartbeat_interval_sec: 60,
        offline_threshold_sec: 20,
        early_close_verified: true,
      }),
      reconcileQuery: async ({ items }) => ({
        directives: items.map((it) => ({
          task_id: it.task_id,
          lease_generation: it.lease_generation,
          message_seq: it.message_seq,
          slot_id: it.slot_id,
          action: 'wait_or_hold_page',
        })),
      }),
      heartbeat: async (payload) => {
        lastHeartbeatPayload = payload;
        const rels = queuedReleases.splice(0, queuedReleases.length);
        return { ok: true, drain: false, release_pages: rels, steer_dispatches: [] };
      },
      pullLease: async ({ availableSlotIds }) => {
        const idx = queuedLeases.findIndex((l) => availableSlotIds.includes(l.slot_id));
        if (idx === -1) return { lease: null };
        const [picked] = queuedLeases.splice(idx, 1);
        return { lease: picked };
      },
      beginSend: async () => ({ permit_granted: true }),
      reportProgress: async () => ({ ok: true }),
      destroy: () => {},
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
    });
    await engine.registerAndReconcile();
    assert.equal(engine.earlyCloseVerified, true);

    // 1. 同一槽 gemini-1 连续 4 轮：派单(开页=1, 槽报 busy) -> early_close_after_claim(关页=0, 槽回归 ready, 账本与 active_leases 保留)
    for (let i = 1; i <= 4; i += 1) {
      const tid = `task_ec_${i}`;
      queuedLeases.push({
        task_id: tid,
        lease_generation: 1,
        slot_id: 'gemini-1',
        slot_fence_gen: 1,
        action_kind: 'new_chat',
        message_seq: 0,
        mode: 'task',
        model: '4_carbon',
        claim_prompt: `早关页压测单 ${i}`,
      });
      const pulled = await engine.pullAndProcessOnce();
      assert.equal(pulled.pulled, true);
      assert.equal(openPages.size, 1, '单槽发单期间只允许 1 个打开页面');
      assert.equal(engine.getGatewaySlotSnapshots().find((s) => s.slot_id === 'gemini-1').state, SLOT_STATES.BUSY);
      assert.equal(engine.isSlotAvailableForPull('gemini-1'), false, '有 page_open=true 时绝不可再拉新单');

      // 网关下发 early_close_after_claim（按 task_id 分单关页）
      queuedReleases.push({
        task_id: tid,
        lease_generation: 1,
        slot_id: 'gemini-1',
        reason: 'early_close_after_claim',
      });
      await engine.runHeartbeatOnce();

      assert.equal(openPages.size, 0, '收到 early_close_after_claim 必须立刻关页归零');
      assert.equal(engine.activeLeases.size, i, `同槽应累计保留 ${i} 条云端在途租约`);
      assert.equal(ledger.listNonTerminalEntries().length, i, 'early_close_after_claim 严禁把任务标为终态');
      assert.ok(ledger.getChatUrl(tid), 'early_close_after_claim 必须完整保留本机 chat_url');
      assert.equal(engine.getGatewaySlotSnapshots().find((s) => s.slot_id === 'gemini-1').state, SLOT_STATES.READY);
      assert.equal(engine.isSlotAvailableForPull('gemini-1'), true);
    }

    // 核验下一拍心跳：4 条租约全部独立回报 page_open=false, has_chat_url=true，且 gemini-1 报 ready
    await engine.runHeartbeatOnce();
    assert.equal(lastHeartbeatPayload.activeLeases.length, 4);
    for (const item of lastHeartbeatPayload.activeLeases) {
      assert.equal(item.slot_id, 'gemini-1');
      assert.equal(item.page_open, false);
      assert.equal(item.has_chat_url, true);
    }
    assert.equal(lastHeartbeatPayload.slots.find((s) => s.slot_id === 'gemini-1').state, SLOT_STATES.READY);
    assert.equal(engine.getLocalStatusSnapshot().counters.cloud_in_flight_leases, 4);
    assert.equal(maxOpenPagesObserved, 1);

    // 2. 仅终态 release_pages(completed) 才按 task_id 精确清理单条账本，绝不误删同槽其他 3 条
    queuedReleases.push({
      task_id: 'task_ec_2',
      lease_generation: 1,
      slot_id: 'gemini-1',
      reason: 'completed',
    });
    await engine.runHeartbeatOnce();
    assert.equal(engine.activeLeases.size, 3);
    assert.equal(engine.activeLeases.has('task_ec_2'), false);
    assert.equal(engine.activeLeases.has('task_ec_1'), true);
    assert.equal(ledger.listNonTerminalEntries().length, 3);

    // 3. 模拟重启恢复（early_close_verified=true）：同槽剩余 3 条早关页云端在途全量恢复，且不误锁 gemini-1
    const ledger2 = new RunnerLedger({ ledgerPath: cfg.paths.ledgerPath });
    const pool2 = new ChromePool({ config: cfg, jobLauncher, eventLogger });
    const engine2 = new RunnerEngine({
      config: cfg,
      gateway: fakeGateway,
      ledger: ledger2,
      memoryGuard,
      jobLauncher,
      chromePool: pool2,
      driver: fakeDriver,
      eventLogger,
    });
    const rec2 = await engine2.registerAndReconcile();
    assert.equal(rec2.reconcileSummary.checked, 3);
    assert.equal(engine2.activeLeases.size, 3);
    assert.equal(pool2.getSlot('gemini-1').state, SLOT_STATES.READY, 'early_close_verified 重启恢复无页云端任务不应锁死槽位');
    assert.equal(engine2.isSlotAvailableForPull('gemini-1'), true);

    // 4. 双槽 asyncDispatch 真并行发单：gemini-1 发单卡在慢操作时，gemini-2 仍可同步拉单开跑（互不阻塞）
    let releaseSlow1;
    const slow1Started = new Promise((resolve) => {
      const origDispatch = fakeDriver.executeDispatch;
      fakeDriver.executeDispatch = async (args) => {
        if (args.slotId === 'gemini-1') {
          resolve();
          await new Promise((r) => { releaseSlow1 = r; });
        }
        return origDispatch(args);
      };
    });
    queuedLeases.push(
      { task_id: 'task_par_1', lease_generation: 1, slot_id: 'gemini-1', slot_fence_gen: 1, action_kind: 'new_chat', message_seq: 0, mode: 'task', model: '4_carbon', claim_prompt: '并1' },
      { task_id: 'task_par_2', lease_generation: 1, slot_id: 'gemini-2', slot_fence_gen: 1, action_kind: 'new_chat', message_seq: 0, mode: 'task', model: '4_neon', claim_prompt: '并2' },
    );
    const p1 = await engine2.pullAndProcessOnce({ asyncDispatch: true });
    assert.equal(p1.pulled, true);
    await slow1Started;
    // 此时 gemini-1 正在发单，slots 报 busy 且不再允许拉 gemini-1；但 gemini-2 可立刻并行拉出！
    assert.equal(engine2.isSlotAvailableForPull('gemini-1'), false);
    assert.equal(engine2.isSlotAvailableForPull('gemini-2'), true);
    const p2 = await engine2.pullAndProcessOnce({ asyncDispatch: true });
    assert.equal(p2.pulled, true);
    assert.equal(p2.lease.task_id, 'task_par_2');
    await p2.workPromise;
    assert.equal(openPages.has('task_par_2'), true, 'gemini-2 不应被 gemini-1 阻塞');
    releaseSlow1();
    await p1.workPromise;
    assert.equal(openPages.size, 2);

    // 5. 板 #31 补充加固验证：关页前补抓未落盘 chat_url + 关页未证实不释放槽位 + 超过 320 条自动分页对账
    const tmpPage31 = makeTempDir('reconcile-page31');
    try {
      const cfg31 = loadConfig({
        dataRoot: tmpPage31,
        slots: [{ slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true }],
      });
      const ledger31 = new RunnerLedger({ ledgerPath: cfg31.paths.ledgerPath });
      const pool31 = new ChromePool({ config: cfg31, jobLauncher, eventLogger });
      let closeShouldFail = true;
      const open31 = new Set(['task_late_url']);
      const driver31 = {
        hasActivePage: (tid) => open31.has(tid),
        getActivePageCount: () => open31.size,
        captureActiveChatUrl: async (tid) => (tid === 'task_late_url' ? 'https://gemini.google.com/app/thread_captured_before_close' : null),
        releasePage: async (tid) => {
          if (closeShouldFail) return false;
          return open31.delete(tid);
        },
        closeAllPages: async () => open31.clear(),
      };
      const reconcileBatches = [];
      const engine31 = new RunnerEngine({
        config: cfg31,
        gateway: {
          register: async () => ({ session_gen: 1, heartbeat_interval_sec: 60, offline_threshold_sec: 20, early_close_verified: true }),
          reconcileQuery: async ({ items }) => {
            reconcileBatches.push(items.length);
            return { directives: [] };
          },
          destroy: () => {},
        },
        ledger: ledger31,
        memoryGuard,
        jobLauncher,
        chromePool: pool31,
        driver: driver31,
        eventLogger,
      });
      ledger31.recordIntent({ taskId: 'task_late_url', leaseGeneration: 1, slotId: 'gemini-1', slotFenceGen: 1, messageSeq: 0, opId: 'op_lu', actionKind: 'new_chat' });
      ledger31.markBeginSendPermitted({ taskId: 'task_late_url', leaseGeneration: 1, messageSeq: 0, opId: 'op_lu' });
      pool31.markSlotBusy('gemini-1', 'task_late_url');
      engine31.activeLeases.set('task_late_url', { taskId: 'task_late_url', leaseGeneration: 1, slotId: 'gemini-1', slotFenceGen: 1, state: 'waiting_cloud' });

      // 若底层页面未能证实关闭：虽已先补抓 chat_url，但绝不释放槽位或谎报 page_open=false
      const failCloseOk = await engine31.handleReleasePageDirective({
        task_id: 'task_late_url', lease_generation: 1, slot_id: 'gemini-1', reason: 'early_close_after_claim',
      });
      assert.equal(failCloseOk, false);
      assert.equal(ledger31.getChatUrl('task_late_url'), 'https://gemini.google.com/app/thread_captured_before_close');
      assert.equal(pool31.getSlot('gemini-1').state, SLOT_STATES.BUSY);

      // 下拍真关成功后立即释放槽位且保留账本与 chat_url
      closeShouldFail = false;
      const okClose = await engine31.handleReleasePageDirective({
        task_id: 'task_late_url', lease_generation: 1, slot_id: 'gemini-1', reason: 'early_close_after_claim',
      });
      assert.equal(okClose, true);
      assert.equal(pool31.getSlot('gemini-1').state, SLOT_STATES.READY);
      assert.equal(engine31.activeLeases.has('task_late_url'), true);

      // 超过 320 条历史待对账项时自动按 320 分页（325 -> [320, 5]）
      for (let k = 0; k < 324; k += 1) {
        const tid = `task_batch_${k}`;
        ledger31.recordIntent({ taskId: tid, leaseGeneration: 1, slotId: 'gemini-1', slotFenceGen: 1, messageSeq: 0, opId: `op_${k}`, actionKind: 'new_chat' });
        ledger31.markBeginSendPermitted({ taskId: tid, leaseGeneration: 1, messageSeq: 0, opId: `op_${k}` });
      }
      const recBatch = await engine31.reconcileOnReconnect();
      assert.equal(recBatch.checked, 325);
      assert.deepEqual(reconcileBatches, [320, 5]);

      // 6. 板 #33 反例验证：同 lease_generation 下 follow_up(message_seq=1) 已重开页时，
      //    迟到 early_close_after_claim(message_seq=0) 绝不可误关新页；匹配 message_seq=1 才关；终态 completed 照常释放
      open31.add('task_late_url');
      pool31.markSlotBusy('gemini-1', 'task_late_url');
      engine31.activeLeases.set('task_late_url', {
        taskId: 'task_late_url',
        leaseGeneration: 1,
        slotId: 'gemini-1',
        slotFenceGen: 1,
        messageSeq: 1,
        state: 'prompt_sent_unconfirmed',
      });
      const snap33 = engine31.getActiveLeaseSnapshots().find((x) => x.task_id === 'task_late_url');
      assert.equal(snap33.message_seq, 1);

      const staleSeqIgnored = await engine31.handleReleasePageDirective({
        task_id: 'task_late_url',
        lease_generation: 1,
        slot_id: 'gemini-1',
        message_seq: 0,
        reason: 'early_close_after_claim',
      });
      assert.equal(staleSeqIgnored, false, '迟到的旧 message_seq=0 早关页指令绝不可误关续聊打开的新页');
      assert.equal(open31.has('task_late_url'), true);

      const matchSeqClosed = await engine31.handleReleasePageDirective({
        task_id: 'task_late_url',
        lease_generation: 1,
        slot_id: 'gemini-1',
        message_seq: 1,
        reason: 'early_close_after_claim',
      });
      assert.equal(matchSeqClosed, true);
      assert.equal(open31.has('task_late_url'), false);
      assert.equal(engine31.activeLeases.has('task_late_url'), true);

      // 终态 completed 不受 message_seq 限制，正常清账本
      const termClosed = await engine31.handleReleasePageDirective({
        task_id: 'task_late_url',
        lease_generation: 1,
        slot_id: 'gemini-1',
        reason: 'completed',
      });
      assert.equal(termClosed, true);
      assert.equal(engine31.activeLeases.has('task_late_url'), false);

      // 7. clickSend 防遮罩零双投重试判定正反例 + 收到 early_close_after_claim 自动同步 earlyCloseVerified=true
      assert.equal(
        canSafelyRetryBlockedSend({ beforeUserQueryCount: 0, currentUserQueryCount: 0, composerTextLength: 42, urlChanged: false }),
        true,
        '新对话未发出且输入框有正文应允许清遮罩重试',
      );
      assert.equal(
        canSafelyRetryBlockedSend({ beforeUserQueryCount: 2, currentUserQueryCount: 2, composerTextLength: 18, urlChanged: false }),
        true,
        '续聊未发出且输入框有正文应允许清遮罩重试',
      );
      assert.equal(
        canSafelyRetryBlockedSend({ beforeUserQueryCount: 0, currentUserQueryCount: 1, composerTextLength: 42, urlChanged: false }),
        false,
        'user-query 已递增严禁二次点击',
      );
      assert.equal(
        canSafelyRetryBlockedSend({ beforeUserQueryCount: 0, currentUserQueryCount: 0, composerTextLength: 0, urlChanged: false }),
        false,
        '输入框已清空严禁二次点击',
      );
      assert.equal(
        canSafelyRetryBlockedSend({ beforeUserQueryCount: 0, currentUserQueryCount: 0, composerTextLength: 42, urlChanged: true }),
        false,
        '页面 URL 已变化严禁二次点击',
      );

      engine31.earlyCloseVerified = false;
      open31.add('task_sync_flag');
      ledger31.recordIntent({ taskId: 'task_sync_flag', leaseGeneration: 1, slotId: 'gemini-1', slotFenceGen: 1, messageSeq: 0, opId: 'op_sf', actionKind: 'new_chat' });
      ledger31.markBeginSendPermitted({ taskId: 'task_sync_flag', leaseGeneration: 1, messageSeq: 0, opId: 'op_sf' });
      engine31.activeLeases.set('task_sync_flag', { taskId: 'task_sync_flag', leaseGeneration: 1, slotId: 'gemini-1', slotFenceGen: 1, messageSeq: 0, state: 'waiting_cloud' });
      const syncOk = await engine31.handleReleasePageDirective({
        task_id: 'task_sync_flag',
        lease_generation: 1,
        slot_id: 'gemini-1',
        message_seq: 0,
        reason: 'early_close_after_claim',
      });
      assert.equal(syncOk, true);
      assert.equal(engine31.earlyCloseVerified, true, '收到 early_close_after_claim 应自动同步本机 earlyCloseVerified=true');
      assert.equal(engine31.getLocalStatusSnapshot().early_close_verified, true);

      // 8. 长轮询精准唤醒验证：gemini-2 忙时 pullLoop 带着 ["gemini-1"] 挂起 25s 长轮询，
      //    早关页释放 gemini-2 并发完确认心跳后，<500ms 立即 Abort 旧长轮询并带 ["gemini-1","gemini-2"] 秒拉下一单；
      //    同时若旧长轮询已包含新可用槽位，绝不误触发 Abort。
      const tmpWake = makeTempDir('pull-wake');
      try {
        const cfgWake = loadConfig({
          dataRoot: tmpWake,
          logicalIngressUrls: ['https://example.invalid'],
          heartbeatIntervalSec: 60,
          pullLeaseTimeoutMs: 25000,
          maxBrowserPages: 2,
          slots: [
            { slot_id: 'gemini-1', cdp_port: 19236, keep_warm: false },
            { slot_id: 'gemini-2', cdp_port: 19237, keep_warm: false },
          ],
        });
        const poolWake = new ChromePool({ config: cfgWake, jobLauncher, eventLogger });
        const ledgerWake = new RunnerLedger({ ledgerPath: cfgWake.paths.ledgerPath });
        const openWake = new Set(['task_g2_first']);
        const driverWake = {
          setChatUrlObserver: () => {},
          hasActivePage: (tid) => openWake.has(tid),
          getActivePageCount: () => openWake.size,
          executeDispatch: async ({ taskId }) => {
            openWake.add(taskId);
            return { sent: true, chatUrl: `https://gemini.google.com/app/${taskId}` };
          },
          releasePage: async (tid) => openWake.delete(tid),
          closeAllPages: async () => openWake.clear(),
        };

        const pullCalls = [];
        let abortedOldPullCount = 0;
        let secondTaskPulledAt = 0;
        let firstPullStartedResolve = null;
        const firstPullStarted = new Promise((r) => { firstPullStartedResolve = r; });
        let secondPullDoneResolve = null;
        const secondPullDone = new Promise((r) => { secondPullDoneResolve = r; });
        let hbCalls = 0;

        const gatewayWake = {
          register: async () => ({ session_gen: 1, heartbeat_interval_sec: 60, offline_threshold_sec: 20, early_close_verified: true }),
          reconcileQuery: async () => ({ directives: [] }),
          heartbeat: async () => {
            hbCalls += 1;
            if (hbCalls === 2) {
              // 第 2 次心跳（模拟人工触发本拍）：下发 early_close_after_claim 释放 gemini-2
              return {
                release_pages: [{ task_id: 'task_g2_first', lease_generation: 1, slot_id: 'gemini-2', message_seq: 0, reason: 'early_close_after_claim' }],
              };
            }
            return {};
          },
          pullLease: ({ availableSlotIds, signal }) => new Promise((resolve, reject) => {
            pullCalls.push([...availableSlotIds]);
            if (pullCalls.length === 1) {
              firstPullStartedResolve();
            }
            if (availableSlotIds.includes('gemini-2')) {
              secondTaskPulledAt = Date.now();
              secondPullDoneResolve();
              resolve({
                lease: {
                  task_id: 'task_g2_second',
                  lease_generation: 1,
                  slot_id: 'gemini-2',
                  slot_fence_gen: 1,
                  action_kind: 'new_chat',
                  message_seq: 0,
                  op_id: 'op_g2_second',
                  mode: 'task',
                  model: '4_carbon',
                  prompt: 'wake test',
                },
              });
              return;
            }
            // 仅含 gemini-1：模拟网关 25s 长轮询空等
            const timer = setTimeout(() => resolve({ lease: null }), 25000);
            const onAbort = () => {
              clearTimeout(timer);
              abortedOldPullCount += 1;
              const err = new Error('aborted');
              err.code = 'ABORT_ERR';
              reject(err);
            };
            if (signal) {
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
            }
          }),
          beginSend: async () => ({ permit_granted: true }),
          reportProgress: async () => ({ ok: true }),
          destroy: () => {},
        };

        const engineWake = new RunnerEngine({
          config: cfgWake,
          gateway: gatewayWake,
          ledger: ledgerWake,
          memoryGuard,
          jobLauncher,
          chromePool: poolWake,
          driver: driverWake,
          eventLogger,
        });
        ledgerWake.recordIntent({ taskId: 'task_g2_first', leaseGeneration: 1, slotId: 'gemini-2', slotFenceGen: 1, messageSeq: 0, opId: 'op_g2_1', actionKind: 'new_chat' });
        ledgerWake.markBeginSendPermitted({ taskId: 'task_g2_first', leaseGeneration: 1, messageSeq: 0, opId: 'op_g2_1' });
        ledgerWake.markPromptSent({ taskId: 'task_g2_first', leaseGeneration: 1, messageSeq: 0, chatUrl: 'https://gemini.google.com/app/g2_first' });
        poolWake.markSlotBusy('gemini-2', 'task_g2_first');
        engineWake.activeLeases.set('task_g2_first', { taskId: 'task_g2_first', leaseGeneration: 1, slotId: 'gemini-2', slotFenceGen: 1, messageSeq: 0, state: 'waiting_cloud' });

        await engineWake.start();
        await firstPullStarted;
        assert.deepEqual(pullCalls[0], ['gemini-1'], '首轮长轮询仅包含空闲的 gemini-1');

        // 此时对已包含在长轮询中的 gemini-1 调用唤醒，绝不可误中止长轮询
        const spuriousWake = engineWake.wakePullLoopForSlots(['gemini-1'], 'should_not_abort');
        assert.equal(spuriousWake, false);
        assert.equal(abortedOldPullCount, 0);

        const tRelease = Date.now();
        await engineWake.runHeartbeatOnce();
        await secondPullDone;
        const wakeElapsedMs = secondTaskPulledAt - tRelease;

        assert.equal(abortedOldPullCount, 1, '应精准中止只含 gemini-1 的旧长轮询');
        assert.equal(pullCalls.length >= 2, true);
        assert.deepEqual(pullCalls[1], ['gemini-1', 'gemini-2'], '重拉长轮询应立即包含刚早关释放的 gemini-2');
        assert.equal(wakeElapsedMs < 1500, true, `早关页释放后应秒级唤醒重拉，实测 ${wakeElapsedMs}ms`);
        await engineWake.stop();
      } finally {
        fs.rmSync(tmpWake, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpPage31, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Gemini 官方用量页纯数值解析、跨日跨年时区换算、6 键隐私必红与零额外唤醒顺风车采样', async () => {
  const nowDec16 = new Date(2026, 11, 16, 14, 59, 0, 0).getTime();

  // 1. 中文真实页面文本（每周限额：重置时间在前、已使用在后）
  const zhSample = [
    '用量限额',
    'ULTRA',
    '方案的用量限额决定你在一段时间内可享受的 Gemini 用量。',
    '刚刚更新',
    '当前用量',
    'info',
    '已使用 0%',
    '重置时间：19:46',
    '每周限额',
    '重置时间：12月23日9:46',
    '已使用 1%',
  ].join('\n');
  const parsedZh = parseGeminiUsagePageText(zhSample, { nowMs: nowDec16, tierHints: ['ULTRA'] });
  assert.deepEqual(parsedZh, {
    plan_tier: 'ultra',
    current_used_pct: 0,
    current_reset_at_ms: new Date(2026, 11, 16, 19, 46, 0, 0).getTime(),
    weekly_used_pct: 1,
    weekly_reset_at_ms: new Date(2026, 11, 23, 9, 46, 0, 0).getTime(),
    observed_at: nowDec16,
  });

  // 2. 英文真实页面文本（12 小时制 AM/PM 与月日格式）
  const enSample = [
    'Usage limits',
    'PRO',
    'Updated just now',
    'Current usage',
    'info',
    '12% used',
    'Resets at 7:46 PM',
    'Weekly limit',
    'Resets Dec 23 at 9:46 AM',
    '35% used',
  ].join('\n');
  const parsedEn = parseGeminiUsagePageText(enSample, { nowMs: nowDec16 });
  assert.deepEqual(parsedEn, {
    plan_tier: 'pro',
    current_used_pct: 12,
    current_reset_at_ms: new Date(2026, 11, 16, 19, 46, 0, 0).getTime(),
    weekly_used_pct: 35,
    weekly_reset_at_ms: new Date(2026, 11, 23, 9, 46, 0, 0).getTime(),
    observed_at: nowDec16,
  });

  // 3. 跨日边界（23:50 读到 04:46 -> 自动滚到次日）与跨年边界（12月29日读到 1月5日9:46 / Jan 5 at 9:46 AM -> 2027年）
  const lateNight = new Date(2026, 11, 16, 23, 50, 0, 0).getTime();
  assert.equal(
    parseResetTimeToEpochMs('重置时间：04:46', lateNight),
    new Date(2026, 11, 17, 4, 46, 0, 0).getTime(),
  );
  assert.equal(
    parseResetTimeToEpochMs('Resets at 12:05 AM', lateNight),
    new Date(2026, 11, 17, 0, 5, 0, 0).getTime(),
  );
  const yearEnd = new Date(2026, 11, 29, 14, 0, 0, 0).getTime();
  assert.equal(
    parseResetTimeToEpochMs('重置时间：1月5日9:46', yearEnd),
    new Date(2027, 0, 5, 9, 46, 0, 0).getTime(),
  );
  assert.equal(
    parseResetTimeToEpochMs('Resets Jan 5 at 9:46 AM', yearEnd),
    new Date(2027, 0, 5, 9, 46, 0, 0).getTime(),
  );
  assert.equal(parseGeminiUsagePageText('正在加载骨架屏...', { nowMs: nowDec16 }), null);

  // 4. 严格 6 键纯数值出站隐私必红反例（对齐 core 端校验）
  assert.doesNotThrow(() => assertOutboundPrivacy({ slots: [{ slot_id: 'gemini-1', quota_observation: parsedZh }] }));
  assert.throws(
    () => assertOutboundPrivacy({ slots: [{ slot_id: 'gemini-1', quota_observation: { ...parsedZh, raw_text: '重置时间：19:46' } }] }),
    /未授权字段/,
  );
  assert.throws(
    () => assertOutboundPrivacy({ slots: [{ slot_id: 'gemini-1', quota_observation: { ...parsedZh, plan_tier: 'enterprise' } }] }),
    /plan_tier/,
  );
  assert.throws(
    () => assertOutboundPrivacy({ slots: [{ slot_id: 'gemini-1', quota_observation: { ...parsedZh, current_used_pct: 1.5 } }] }),
    /0\.\.100 整数/,
  );
  assert.throws(
    () => assertQuotaObservationContract({ ...parsedZh, weekly_used_pct: 101 }),
    /0\.\.100 整数/,
  );

  // 5. 账本持久化、单调 observed_at 防倒退、绝不脑补归零 & 顺风车零额外唤醒验证
  const tmpRoot = makeTempDir('quota-probe');
  try {
    const cfg = loadConfig({
      dataRoot: tmpRoot,
      allowCustomPorts: true,
      quotaProbeIntervalSec: 900,
      idleBrowserCloseSec: 300,
      slots: [
        { slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true },
        { slot_id: 'gemini-2', cdp_port: 19231, keep_warm: false },
      ],
    });
    const ledger = new RunnerLedger({ ledgerPath: cfg.paths.ledgerPath });
    ledger.load();
    const saved1 = ledger.setSlotQuota('gemini-1', { ...parsedZh, extra_should_strip: '自由文本' });
    assert.deepEqual(Object.keys(saved1).sort(), [
      'current_reset_at_ms',
      'current_used_pct',
      'observed_at',
      'plan_tier',
      'weekly_reset_at_ms',
      'weekly_used_pct',
    ]);

    // 迟到旧时间戳绝不覆盖较新观测，且重启重读后即使过了重置点也原样保留上次采样值（绝不脑补 0%）
    const olderObs = { ...parsedZh, current_used_pct: 99, observed_at: nowDec16 - 1000 };
    const afterOlder = ledger.setSlotQuota('gemini-1', olderObs);
    assert.equal(afterOlder.current_used_pct, 0);
    assert.equal(afterOlder.observed_at, nowDec16);

    const ledgerReload = new RunnerLedger({ ledgerPath: cfg.paths.ledgerPath });
    ledgerReload.load();
    assert.deepEqual(ledgerReload.getSlotQuota('gemini-1'), parsedZh);

    // 零额外唤醒硬红线验证：休眠槽（browserRunning=false）调用 GeminiDriver.probeSlotUsage(allowLaunch=false) 绝不拉起 Chrome
    const eventLogger = new EventLogger({ filePath: cfg.paths.eventLogPath });
    const jobLauncher = new JobLauncher({ coreExePath: null, eventLogger });
    const pool = new ChromePool({ config: cfg, jobLauncher, eventLogger });
    let ensureCalled = 0;
    pool.ensureSlotBrowser = async () => {
      ensureCalled += 1;
      throw new Error('严禁自动顺风车唤醒休眠 Chrome');
    };
    const driver = new GeminiDriver({ config: cfg, chromePool: pool, eventLogger });
    const asleepRes = await driver.probeSlotUsage({ slotId: 'gemini-2', allowLaunch: false });
    assert.equal(asleepRes.probed, false);
    assert.equal(asleepRes.reason, 'browser_not_running');
    assert.equal(ensureCalled, 0, '自动顺风车绝不可调用 ensureSlotBrowser 唤醒休眠 Chrome');

    // 验证 GeminiDriver.probeSlotUsage 在默认 nowMs=null 下走真实适配器解析路径（防止 Number(null)===0 回归）
    pool.getExistingSlotCdp = async () => ({ slotId: 'gemini-1', cdpPort: 19230, wsEndpoint: 'ws://mock', reused: true });
    let closedUsageTab = false;
    const driverWithAdapter = new GeminiDriver({
      config: cfg,
      chromePool: pool,
      eventLogger,
      pageAdapter: {
        openPage: async ({ skipComposerWait }) => {
          assert.equal(skipComposerWait, true, '用量页采样应跳过聊天编辑器等待提速');
          return { page: { url: () => 'https://gemini.google.com/usage?hl=zh' }, browser: null };
        },
        readUsagePage: async () => ({
          url: 'https://gemini.google.com/usage?hl=zh',
          title: '用量',
          usageText: zhSample,
          tierHints: ['ULTRA'],
        }),
        closePage: async () => {
          closedUsageTab = true;
        },
      },
    });
    const defaultNowRes = await driverWithAdapter.probeSlotUsage({ slotId: 'gemini-1', allowLaunch: false });
    assert.equal(defaultNowRes.probed, true);
    assert.equal(defaultNowRes.quotaObservation.plan_tier, 'ultra');
    assert.equal(defaultNowRes.quotaObservation.weekly_used_pct, 1);
    assert.equal(defaultNowRes.quotaObservation.observed_at > 1700000000000, true);
    assert.equal(closedUsageTab, true, '采样完必须秒关用量标签页');

    // RunnerEngine 顺风车采样（活槽采样落盘上报、休眠槽跳过、冷却期内不重复采、临闲置关闭前顺风车 + 本地桥 POST /slots/:id/probe-usage）
    const heartbeatPayloads = [];
    const probeCalls = [];
    const memoryGuard = new MemoryGuard({
      minAvailRamMb: 100,
      sampleFn: () => ({ totalRamMb: 24120, availRamMb: 8500, memLoadPct: 65, source: 'mock' }),
    });
    const fakeDriver = {
      setChatUrlObserver: () => {},
      hasActivePage: () => false,
      getActivePageCount: () => 0,
      releasePage: async () => true,
      closeAllPages: async () => {},
      probeSlotUsage: async ({ slotId, allowLaunch }) => {
        probeCalls.push({ slotId, allowLaunch });
        return {
          probed: true,
          reason: 'ok',
          quotaObservation: sanitizeQuotaObservation({
            plan_tier: 'ultra',
            current_used_pct: slotId === 'gemini-1' ? 2 : 3,
            current_reset_at_ms: nowDec16 + 3600000,
            weekly_used_pct: 5,
            weekly_reset_at_ms: nowDec16 + 7 * 86400000,
            observed_at: Date.now(),
          }),
        };
      },
    };
    const engine = new RunnerEngine({
      config: cfg,
      gateway: {
        register: async () => ({ session_gen: 1, heartbeat_interval_sec: 60, offline_threshold_sec: 20, early_close_verified: true }),
        reconcileQuery: async () => ({ directives: [] }),
        heartbeat: async (p) => {
          heartbeatPayloads.push(p);
          return {};
        },
        destroy: () => {},
      },
      ledger: ledgerReload,
      memoryGuard,
      jobLauncher,
      chromePool: pool,
      driver: fakeDriver,
      eventLogger,
    });
    engine.running = true;
    engine.sessionGen = 1;

    // 休眠态 gemini-2 绝不触发顺风车
    const skipAsleep = await engine.maybePiggybackQuotaProbe('gemini-2', { reason: 'test_asleep' });
    assert.equal(skipAsleep.probed, false);
    assert.equal(probeCalls.length, 0);

    // 模拟 gemini-2 处于活着且临闲置回收态：reapIdleBrowsers 应在关闭前顺风车采完 1 次并照常杀掉回收
    let killedG2 = false;
    const g2Slot = pool.getSlot('gemini-2');
    g2Slot.ownedProcess = true;
    g2Slot.browserRunning = true;
    g2Slot.lastActiveAt = Date.now() - 310000;
    g2Slot.handle = {
      isAlive: () => !killedG2,
      killTree: async () => {
        killedG2 = true;
      },
    };
    await engine.runHeartbeatOnce();
    assert.equal(killedG2, true, '临回收顺风车采完后仍应照常回收关闭非保活 Chrome');
    assert.equal(probeCalls.some((c) => c.slotId === 'gemini-2' && c.allowLaunch === false), true);
    const savedG2 = ledgerReload.getSlotQuota('gemini-2');
    assert.equal(savedG2.current_used_pct, 3);
    assert.equal(savedG2.plan_tier, 'ultra');

    // 冷却期内（<900s）绝不重复顺风车采样
    g2Slot.browserRunning = true;
    const skipCooldown = await engine.maybePiggybackQuotaProbe('gemini-2', { reason: 'test_cooldown' });
    assert.equal(skipCooldown.probed, false);
    assert.equal(skipCooldown.skipped, 'not_due');

    // 本地桥 POST /slots/gemini-1/probe-usage 按需采样端到端验证 + 心跳 slots[] 带出纯数值 quota_observation
    const bridge = new LocalBridgeServer({
      host: '127.0.0.1',
      port: 0,
      allowCustomPorts: true,
      getStatus: () => engine.getLocalStatusSnapshot(),
      getSlots: () => pool.getDetailedLocalStatus(),
      onProbeUsage: (slotId, opts) => engine.probeUsageOnDemand(slotId, opts),
      eventLogger,
    });
    const addr = await bridge.start();
    try {
      const resp = await fetch(`http://${addr.host}:${addr.port}/slots/gemini-1/probe-usage`, { method: 'POST' });
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.equal(body.ok, true);
      assert.equal(body.updated_any, true);
      assert.equal(body.results[0].probed, true);
      assert.equal(body.results[0].quota_observation.current_used_pct, 2);

      const latestHb = heartbeatPayloads[heartbeatPayloads.length - 1];
      const g1Snap = latestHb.slots.find((s) => s.slot_id === 'gemini-1');
      assert.equal(g1Snap.quota_observation.plan_tier, 'ultra');
      assert.equal(g1Snap.quota_observation.current_used_pct, 2);
      assert.doesNotThrow(() => assertOutboundPrivacy(latestHb));
    } finally {
      await bridge.stop();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('实战三项硬升级：follow_up 生成态防误杀（page_generating_busy）、心跳顶层 admit_reason 与 begin_send/progress observed_runtime 白名单必红', async () => {
  // 1. 纯函数正反例：Stop 控件识别与隐藏/禁用/侧边栏/朗读停止反误杀
  assert.equal(
    classifyGeneratingControls([
      { visible: true, disabled: false, inSidenav: false, inComposerArea: true, ariaLabel: '停止回答', text: '', className: 'send-button', dataTestId: '', hasStopIcon: true },
    ]).isGenerating,
    true,
  );
  assert.equal(
    classifyGeneratingControls([
      { visible: true, disabled: false, inSidenav: false, inComposerArea: true, ariaLabel: 'Stop generating', text: '', className: '', dataTestId: '', hasStopIcon: false },
    ]).isGenerating,
    true,
  );
  assert.equal(
    classifyGeneratingControls([
      { visible: true, disabled: false, inSidenav: false, inComposerArea: true, ariaLabel: '', text: 'Stop', className: '', dataTestId: '', hasStopIcon: false },
    ]).isGenerating,
    true,
  );
  assert.equal(
    classifyGeneratingControls([
      { visible: true, disabled: false, inSidenav: false, inComposerArea: true, ariaLabel: '', text: '', className: 'send-button stop', dataTestId: '', hasStopIcon: false },
    ]).isGenerating,
    true,
  );
  assert.equal(
    classifyGeneratingControls([
      { visible: true, disabled: false, inSidenav: false, inComposerArea: true, ariaLabel: '', text: '', className: 'mat-icon-button', dataTestId: 'stop-generating-button', hasStopIcon: false },
    ]).isGenerating,
    true,
  );
  assert.equal(
    classifyGeneratingControls([
      { visible: true, disabled: false, inSidenav: false, inComposerArea: true, ariaLabel: '', text: '', className: 'mat-mdc-icon-button', dataTestId: '', hasStopIcon: true },
    ]).isGenerating,
    true,
  );

  // 反例：隐藏、禁用、侧边栏历史对话标题、语音朗读/共享停止按钮绝不误触发
  assert.equal(
    classifyGeneratingControls([
      { visible: false, disabled: false, inSidenav: false, inComposerArea: true, ariaLabel: '停止回答', text: '停止', className: 'send-button stop', dataTestId: 'stop-button', hasStopIcon: true },
      { visible: true, disabled: true, inSidenav: false, inComposerArea: true, ariaLabel: '停止回答', text: '停止', className: 'send-button stop', dataTestId: 'stop-button', hasStopIcon: true },
      { visible: true, disabled: false, inSidenav: true, inComposerArea: false, ariaLabel: 'Stop', text: '停止回答', className: '', dataTestId: '', hasStopIcon: false },
      { visible: true, disabled: false, inSidenav: false, inComposerArea: false, ariaLabel: '停止朗读', text: '停止朗读', className: '', dataTestId: '', hasStopIcon: false },
      { visible: true, disabled: false, inSidenav: false, inComposerArea: false, ariaLabel: 'Stop listening', text: 'Stop listening', className: '', dataTestId: '', hasStopIcon: false },
      { visible: true, disabled: false, inSidenav: false, inComposerArea: false, ariaLabel: 'Stop sharing', text: '', className: '', dataTestId: '', hasStopIcon: false },
    ]).isGenerating,
    false,
    '隐藏/禁用/侧边栏/朗读听写停止控件绝不可误触发 page_generating_busy',
  );

  // 2. observed_runtime 构造与出站白名单必红 + admit_reason 枚举必红 + Material Icon 粘连词剥离双保险
  assert.equal(normalizeModelLabel('Carbonkeyboard_arrow_down'), '4_carbon');
  assert.equal(normalizeModelLabel('4 Neonarrow_drop_down'), '4_neon');
  assert.equal(normalizeModelLabel('Hydrogenexpand_more'), '4_hydrogen');
  assert.equal(normalizeModelLabel('Carbon Neonkeyboard_arrow_down'), null);
  assert.deepEqual(buildObservedRuntime({ mode: '任务', model: 'Carbonkeyboard_arrow_down' }), { model: '4_carbon', mode: 'task' });
  assert.deepEqual(buildObservedRuntime({ mode: '任务', model: 'Carbon' }), { model: '4_carbon', mode: 'task' });
  assert.deepEqual(buildObservedRuntime({ mode: 'Chat', model: '4 Hydrogen' }), { model: '4_hydrogen', mode: 'chat' });
  assert.equal(buildObservedRuntime({ mode: 'task', model: 'unknown' }), null);
  assert.equal(buildObservedRuntime({ mode: null, model: '4_neon' }), null);

  assert.doesNotThrow(() => assertOutboundPrivacy({
    admit_reason: ADMIT_REASONS.MAX_BROWSER_PAGES_REACHED,
    observed_runtime: { model: '4_carbon', mode: 'task' },
  }));
  assert.throws(() => assertAdmitReasonContract('free_text_reason'), /协议契约拦截/);
  assert.throws(() => assertOutboundPrivacy({ admit_reason: 'ram_low_freeform' }), /协议契约拦截/);
  assert.throws(
    () => assertOutboundPrivacy({ observed_runtime: { model: '4_carbon', mode: 'task', raw: '禁止自由文本' } }),
    /未授权字段/,
  );
  assert.throws(
    () => assertOutboundPrivacy({ observed_runtime: { model: 'gpt-5', mode: 'task' } }),
    /白名单模型枚举/,
  );
  assert.throws(
    () => assertOutboundPrivacy({ observed_runtime: { model: '4_carbon', mode: 'agent' } }),
    /白名单模式枚举/,
  );
  assert.throws(
    () => assertObservedRuntimeContract({ model: '4_carbon' }),
    /白名单模式枚举/,
  );
  assert.throws(
    () => assertObservedRuntimeContract('4_carbon'),
    /纯对象/,
  );

  // 3. 端到端链路验证（真实 GatewayClient + MockGatewayServer + GeminiDriver + RunnerEngine）
  const tmpRoot = makeTempDir('p0-p1-p2-upgrades');
  const gw = new MockGatewayServer({ expectedToken: 'tok-upg', earlyCloseVerified: true });
  await gw.start();
  try {
    let mockAvailRamMb = 8192;
    const cfg = loadConfig({
      dataRoot: tmpRoot,
      runnerId: 'runner-upg-1',
      runnerToken: 'tok-upg',
      logicalIngressUrls: [gw.baseUrl],
      allowHttpLocalhost: true,
      maxBrowserPages: 1,
      minAvailRamMb: 3584,
      slots: [{ slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true }],
    });

    const eventLogger = new EventLogger({ filePath: cfg.paths.eventLogPath });
    const ledger = new RunnerLedger({ ledgerPath: cfg.paths.ledgerPath });
    const memoryGuard = new MemoryGuard({
      minAvailRamMb: cfg.minAvailRamMb,
      sampler: () => ({
        totalRamMb: 24120,
        availRamMb: mockAvailRamMb,
        memLoadPct: 65,
        source: 'test_upg',
        sampledAt: new Date().toISOString(),
      }),
    });
    const jobLauncher = new JobLauncher({ eventLogger });
    const chromePool = new ChromePool({ config: cfg, jobLauncher, eventLogger });
    chromePool.ensureSlotBrowser = async (slotId) => ({
      slotId,
      cdpPort: 19230,
      wsEndpoint: 'ws://127.0.0.1:19230/devtools/browser/sim',
      reused: true,
    });

    const adapterStats = {
      openPages: new Set(),
      fillPromptCalls: 0,
      uploadFilesCalls: 0,
      clickSendCalls: 0,
      closePageCalls: 0,
      generatingMode: 'idle', // 'idle' | 'pre_fill' | 'pre_fill_after_upload'
      detectCallIndex: 0,
      throwAfterBeginSendOnce: false,
      failClosePageOnce: false,
    };

    const pageAdapter = {
      async openPage({ slotId, url, taskId, actionKind }) {
        const page = { slotId, url, taskId, actionKind, closed: false, isClosed: () => page.closed };
        adapterStats.openPages.add(page);
        return { page, browser: null };
      },
      async inspectPage(page) {
        return { url: page.url, title: 'Gemini', bodyText: 'ready', hasComposer: true };
      },
      async detectGeneratingState(_page, { settleWaitMs }) {
        adapterStats.detectCallIndex += 1;
        if (adapterStats.generatingMode === 'pre_fill') {
          assert.equal(settleWaitMs, 2000, 'follow_up 开页首检应带水合等待');
          return { isGenerating: true, indicator: 'stop_aria_label' };
        }
        if (adapterStats.generatingMode === 'pre_fill_after_upload' && settleWaitMs === 0) {
          return { isGenerating: true, indicator: 'stop_icon' };
        }
        return { isGenerating: false, indicator: null };
      },
      async selectModeAndModel(_page, { mode, model }) {
        return {
          observedMode: mode === 'task' ? '任务' : '对话',
          observedModel: model === '4_carbon' ? 'Carbon' : model,
        };
      },
      async uploadFiles() {
        adapterStats.uploadFilesCalls += 1;
      },
      async fillPrompt() {
        adapterStats.fillPromptCalls += 1;
      },
      async clickSend(page) {
        if (adapterStats.throwAfterBeginSendOnce) {
          adapterStats.throwAfterBeginSendOnce = false;
          throw new PageGeneratingBusyError('已过 begin_send 后绝不可降级为可重试');
        }
        adapterStats.clickSendCalls += 1;
        const nextUrl = page.actionKind === 'follow_up'
          ? page.url
          : `https://gemini.google.com/app/thread_${page.taskId}`;
        page.url = nextUrl;
        return { chatUrl: nextUrl };
      },
      async closePage(page) {
        if (adapterStats.failClosePageOnce) {
          adapterStats.failClosePageOnce = false;
          throw new Error('simulated_close_page_failure');
        }
        if (page) {
          page.closed = true;
          adapterStats.openPages.delete(page);
          adapterStats.closePageCalls += 1;
        }
      },
    };

    const driver = new GeminiDriver({ config: cfg, chromePool, eventLogger, pageAdapter });
    const gateway = new GatewayClient({ config: cfg });
    const engine = new RunnerEngine({
      config: cfg,
      gateway,
      ledger,
      memoryGuard,
      jobLauncher,
      chromePool,
      driver,
      eventLogger,
    });

    await engine.registerAndReconcile();
    assert.equal(engine.earlyCloseVerified, true);

    // 3A. 心跳顶层 admit_reason = "ok"
    await engine.runHeartbeatOnce();
    assert.equal(gw.heartbeatHistory[gw.heartbeatHistory.length - 1].admit_new_dispatch, true);
    assert.equal(gw.heartbeatHistory[gw.heartbeatHistory.length - 1].admit_reason, ADMIT_REASONS.OK);

    // 3B. new_chat 发单：验证 begin_send 主路径与 report_progress(prompt_sent_unconfirmed) 均带 observed_runtime
    gw.enqueueTask({
      taskId: 'task_upg_1',
      slotId: 'gemini-1',
      actionKind: 'new_chat',
      messageSeq: 0,
      mode: 'task',
      model: '4_carbon',
      claimPrompt: '请领单并执行碳档验证',
    });
    const pNew = await engine.pullAndProcessOnce();
    assert.equal(pNew.pulled, true);
    assert.equal(pNew.outcome.status, 'prompt_sent_unconfirmed');

    const initBeginSend = gw.beginSendRequests.find((r) => r.task_id === 'task_upg_1' && r.message_seq === 0);
    assert.ok(initBeginSend, 'new_chat 必须发送 begin_send');
    assert.deepEqual(
      initBeginSend.observed_runtime,
      { model: '4_carbon', mode: 'task' },
      'observed_runtime 必须随 begin_send 主路径上报',
    );
    const initSentProg = gw.progressReports.find(
      (r) => r.task_id === 'task_upg_1' && r.message_seq === 0 && r.phase === PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
    );
    assert.ok(initSentProg);
    assert.deepEqual(
      initSentProg.observed_runtime,
      { model: '4_carbon', mode: 'task' },
      'progress(prompt_sent_unconfirmed) 应同带 observed_runtime 兜底',
    );

    // 3C. 开页数达 max_browser_pages=1 时心跳顶层显式上报 admit_reason = "max_browser_pages_reached"
    await engine.runHeartbeatOnce();
    assert.equal(gw.heartbeatHistory[gw.heartbeatHistory.length - 1].admit_new_dispatch, false);
    assert.equal(
      gw.heartbeatHistory[gw.heartbeatHistory.length - 1].admit_reason,
      ADMIT_REASONS.MAX_BROWSER_PAGES_REACHED,
    );

    // 云端领单 + 早关页释槽
    gw.simulateCloudClaim('task_upg_1', 1);
    gw.queueReleasePage('runner-upg-1', {
      task_id: 'task_upg_1',
      lease_generation: 1,
      slot_id: 'gemini-1',
      message_seq: 0,
      reason: 'early_close_after_claim',
    });
    await engine.runHeartbeatOnce();
    assert.equal(driver.getActivePageCount(), 0);
    assert.equal(adapterStats.openPages.size, 0);
    assert.equal(engine.activeLeases.has('task_upg_1'), true);

    // 3D. P0-1 防误杀（pre_fill 命中 Stop）：绝不碰输入框、绝不调 begin_send、绝不报 reconcile_unknown、关临时页并报 page_generating_busy + page_open=false
    const fillBeforeBusy = adapterStats.fillPromptCalls;
    const clickBeforeBusy = adapterStats.clickSendCalls;
    const beginBeforeBusy = gw.beginSendRequests.length;
    adapterStats.generatingMode = 'pre_fill';

    gw.enqueueTask({
      taskId: 'task_upg_1',
      slotId: 'gemini-1',
      actionKind: 'follow_up',
      messageSeq: 1,
      opId: 'op_fu_busy_1',
      claimPrompt: '请补充验证数据',
      pinnedRunnerId: 'runner-upg-1',
    });
    const pBusy = await engine.pullAndProcessOnce();
    assert.equal(pBusy.pulled, true);
    assert.equal(pBusy.outcome.status, 'dispatch_failed');
    assert.equal(pBusy.outcome.reasonCode, ERROR_CODES.PAGE_GENERATING_BUSY);
    assert.equal(pBusy.outcome.retryable, true);
    assert.equal(pBusy.outcome.pageOpen, false);

    assert.equal(gw.beginSendRequests.length, beginBeforeBusy, '检测到正在生成中严禁调用 begin_send');
    assert.equal(adapterStats.fillPromptCalls, fillBeforeBusy, 'pre_fill 检测到正在生成中严禁强抢输入框');
    assert.equal(adapterStats.clickSendCalls, clickBeforeBusy, '检测到正在生成中严禁点击发送');
    assert.equal(adapterStats.openPages.size, 0, '检测到正在生成中必须立即关闭临时探查页');
    assert.equal(driver.hasActivePage('task_upg_1'), false);

    const busyProg = gw.progressReports.find(
      (r) => r.task_id === 'task_upg_1' && r.message_seq === 1 && r.phase === PROGRESS_PHASES.DISPATCH_FAILED,
    );
    assert.ok(busyProg, '必须上报 dispatch_failed');
    assert.equal(busyProg.op_id, 'op_fu_busy_1');
    assert.equal(busyProg.reason_code, 'page_generating_busy');
    assert.equal(busyProg.retryable, true);
    assert.equal(busyProg.page_open, false);
    assert.equal(
      gw.progressReports.some((r) => r.phase === PROGRESS_PHASES.RECONCILE_UNKNOWN),
      false,
      '绝不可误报 reconcile_unknown 杀掉云端在途任务',
    );
    // 任务云端在途状态与槽位健康态完整保留
    assert.equal(engine.activeLeases.has('task_upg_1'), true);
    assert.equal(engine.activeLeases.get('task_upg_1').state, 'early_closed_cloud');
    assert.equal(engine.activeLeases.get('task_upg_1').messageSeq, 0);
    assert.equal(chromePool.getSlot('gemini-1').state, SLOT_STATES.READY);
    assert.ok(ledger.getChatUrl('task_upg_1'));

    // 验证本地审计日志已完整记录
    const logLines = fs.readFileSync(cfg.paths.eventLogPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(logLines.some((e) => e.event_type === 'follow_up_deferred_page_generating'));
    assert.ok(logLines.some((e) => e.event_type === 'follow_up_page_generating_busy' && e.details.page_open === false));

    // 3E. P0-1 二次防线（上传附件后、fillPrompt 之前瞬时复检命中 Stop）：严守绝不触碰输入框、绝不调 begin_send
    const attFu = gw.addAttachment({
      taskId: 'task_upg_1',
      fileId: 'file_fu_busy',
      relPath: 'hint.txt',
      content: 'follow up hint',
    });
    const fillBeforeUploadBusy = adapterStats.fillPromptCalls;
    adapterStats.generatingMode = 'pre_fill_after_upload';
    gw.enqueueTask({
      taskId: 'task_upg_1',
      slotId: 'gemini-1',
      actionKind: 'follow_up',
      messageSeq: 1,
      opId: 'op_fu_busy_2',
      claimPrompt: '重试补充验证数据',
      fallbackAttachments: [attFu],
      pinnedRunnerId: 'runner-upg-1',
    });
    const pBusy2 = await engine.pullAndProcessOnce();
    assert.equal(pBusy2.outcome.reasonCode, 'page_generating_busy');
    assert.equal(pBusy2.outcome.pageOpen, false);
    assert.equal(adapterStats.fillPromptCalls, fillBeforeUploadBusy, '二次复检必须在 fillPrompt 之前完成，严禁触碰输入框');
    assert.equal(gw.beginSendRequests.length, beginBeforeBusy, 'pre_fill_after_upload 复检命中同样严禁调 begin_send');
    assert.equal(adapterStats.openPages.size, 0);

    // 3E-2. 关页异常未证实关闭反例：绝不谎报 page_open=false、绝不误释槽位锁、挂回 activePages 供后续回收
    adapterStats.generatingMode = 'pre_fill';
    adapterStats.failClosePageOnce = true;
    gw.enqueueTask({
      taskId: 'task_upg_1',
      slotId: 'gemini-1',
      actionKind: 'follow_up',
      messageSeq: 1,
      opId: 'op_fu_busy_close_fail',
      claimPrompt: '关页失败绝不谎报 page_open=false',
      pinnedRunnerId: 'runner-upg-1',
    });
    const pCloseFail = await engine.pullAndProcessOnce();
    assert.equal(pCloseFail.outcome.reasonCode, 'page_generating_busy');
    assert.equal(pCloseFail.outcome.pageOpen, true, '关页抛错未证实关闭时绝不可谎报 page_open=false');
    const closeFailProg = gw.progressReports.find((r) => r.op_id === 'op_fu_busy_close_fail' && r.phase === PROGRESS_PHASES.DISPATCH_FAILED);
    assert.ok(closeFailProg);
    assert.equal(closeFailProg.page_open, true, '上报网关载荷中 page_open 必须如实为 true');
    assert.equal(driver.hasActivePage('task_upg_1'), true, '未关掉的探查页必须继续由 activePages 追踪防成僵尸页');
    assert.equal(chromePool.getSlot('gemini-1').state, SLOT_STATES.BUSY, '未证实关页时严禁提前释放前台槽位锁');
    const logAfterCloseFail = fs.readFileSync(cfg.paths.eventLogPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(logAfterCloseFail.some((e) => e.event_type === 'follow_up_busy_page_close_unconfirmed'));
    // 随后通过正常关页清理回收，恢复槽位可用以继续下一用例
    assert.equal(await driver.releasePage('task_upg_1'), true);
    chromePool.markSlotIdle('gemini-1', 'task_upg_1');
    assert.equal(adapterStats.openPages.size, 0);

    // 3F. 生成结束后同一 message_seq=1 顺利重试放行且 follow_up 绝不伪造 observed_runtime
    adapterStats.generatingMode = 'idle';
    gw.enqueueTask({
      taskId: 'task_upg_1',
      slotId: 'gemini-1',
      actionKind: 'follow_up',
      messageSeq: 1,
      opId: 'op_fu_ok_1',
      claimPrompt: '现在空闲可以发送续聊',
      pinnedRunnerId: 'runner-upg-1',
    });
    const pFuOk = await engine.pullAndProcessOnce();
    assert.equal(pFuOk.outcome.status, 'prompt_sent_unconfirmed');
    const fuBeginSend = gw.beginSendRequests.find((r) => r.task_id === 'task_upg_1' && r.message_seq === 1);
    assert.ok(fuBeginSend);
    assert.equal('observed_runtime' in fuBeginSend, false, 'follow_up 不得伪造 observed_runtime');
    const fuSentProg = gw.progressReports.find(
      (r) => r.task_id === 'task_upg_1' && r.message_seq === 1 && r.phase === PROGRESS_PHASES.PROMPT_SENT_UNCONFIRMED,
    );
    assert.ok(fuSentProg);
    assert.equal('observed_runtime' in fuSentProg, false);

    // 3G. Fail-Closed 红线反例：若已拿到 begin_send 许可后 clickSend 抛错，必须维持 reconcile_unknown 防双投
    gw.queueReleasePage('runner-upg-1', {
      task_id: 'task_upg_1',
      lease_generation: 1,
      slot_id: 'gemini-1',
      message_seq: 1,
      reason: 'early_close_after_claim',
    });
    await engine.runHeartbeatOnce();
    adapterStats.throwAfterBeginSendOnce = true;
    gw.enqueueTask({
      taskId: 'task_upg_1',
      slotId: 'gemini-1',
      actionKind: 'follow_up',
      messageSeq: 2,
      opId: 'op_fu_post_permit_err',
      claimPrompt: '已过许可后异常必报 reconcile_unknown',
      pinnedRunnerId: 'runner-upg-1',
    });
    const pPostErr = await engine.pullAndProcessOnce();
    assert.equal(pPostErr.outcome.status, 'reconcile_unknown');
    assert.ok(
      gw.progressReports.some((r) => r.task_id === 'task_upg_1' && r.message_seq === 2 && r.phase === PROGRESS_PHASES.RECONCILE_UNKNOWN),
    );

    // 3H. 低内存与 draining 心跳顶层 admit_reason 精确透传
    mockAvailRamMb = 2048;
    await engine.runHeartbeatOnce();
    assert.equal(gw.heartbeatHistory[gw.heartbeatHistory.length - 1].admit_new_dispatch, false);
    assert.equal(
      gw.heartbeatHistory[gw.heartbeatHistory.length - 1].admit_reason,
      ADMIT_REASONS.AVAIL_RAM_BELOW_THRESHOLD,
    );

    mockAvailRamMb = 8192;
    engine.triggerDrain('test_admit_reason_drain');
    await engine.runHeartbeatOnce();
    assert.equal(gw.heartbeatHistory[gw.heartbeatHistory.length - 1].admit_new_dispatch, false);
    assert.equal(
      gw.heartbeatHistory[gw.heartbeatHistory.length - 1].admit_reason,
      ADMIT_REASONS.DRAINING,
    );

    assert.equal(gw.privacyViolations.length, 0, '全链路出站载荷必须 0 隐私泄露');
    gateway.destroy();
  } finally {
    await gw.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('跨公网长断流弹性加固：runPullLoop 409 重注册失败有界退避 + 心跳连续失败退避至 30s 恢复秒回 + cli unhandledRejection 审计保活', async () => {
  const { execFileSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');

  // 1. 验证心跳连续失败按指数退避封顶至 30s，恢复后秒回原间隔（生产 5s 参数 + 实跑定时调度）
  const tmpRoot = makeTempDir('wan-resilience');
  try {
    const cfg = loadConfig({
      dataRoot: tmpRoot,
      runnerId: 'runner-wan-1',
      runnerToken: 'tok-wan',
      logicalIngressUrls: ['http://127.0.0.1:19999'],
      allowHttpLocalhost: true,
      heartbeatIntervalSec: 5,
      slots: [{ slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true }],
    });
    const eventLogger = new EventLogger({ filePath: cfg.paths.eventLogPath });
    const ledger = new RunnerLedger({ ledgerPath: cfg.paths.ledgerPath });
    const memoryGuard = new MemoryGuard({
      minAvailRamMb: cfg.minAvailRamMb,
      sampler: () => ({
        totalRamMb: 24120,
        availRamMb: 8192,
        memLoadPct: 65,
        source: 'test_wan',
        sampledAt: new Date().toISOString(),
      }),
    });
    const jobLauncher = new JobLauncher({ eventLogger });
    const chromePool = new ChromePool({ config: cfg, jobLauncher, eventLogger });
    const driver = new GeminiDriver({ config: cfg, chromePool, eventLogger });

    let registerFailRemaining = 3;
    let pull409Remaining = 4;
    let heartbeatFailRemaining = 3;
    const registerAttempts = [];
    const heartbeatTimestamps = [];

    const mockGateway = {
      async register() {
        registerAttempts.push(Date.now());
        if (registerFailRemaining > 0) {
          registerFailRemaining -= 1;
          const err = new Error('gateway_502_offline');
          err.statusCode = 502;
          throw err;
        }
        return {
          session_gen: registerAttempts.length,
          heartbeat_interval_sec: 0.05,
          offline_threshold_sec: 60,
          early_close_verified: true,
        };
      },
      async reconcileQuery() {
        return { items: [] };
      },
      async heartbeat() {
        heartbeatTimestamps.push(Date.now());
        if (heartbeatFailRemaining > 0) {
          heartbeatFailRemaining -= 1;
          const err = new Error('gateway_530_tunnel_offline');
          err.statusCode = 530;
          throw err;
        }
        return { ok: true, drain: false, release_pages: [], steer_dispatches: [] };
      },
      async pullLease() {
        if (pull409Remaining > 0) {
          pull409Remaining -= 1;
          const err = new Error('session_renew_required');
          err.statusCode = 409;
          err.payload = { error: { code: 'SESSION_RENEW_REQUIRED' } };
          throw err;
        }
        return { leased: false };
      },
      destroy() {},
    };

    const engine = new RunnerEngine({
      config: cfg,
      gateway: mockGateway,
      ledger,
      memoryGuard,
      jobLauncher,
      chromePool,
      driver,
      eventLogger,
      heartbeatBackoffMaxMs: 200,
      pullBackoffBaseMs: 30,
      pullBackoffMaxMs: 90,
      fastEmptyPullThresholdMs: 500,
      fastEmptyPullBackoffMs: 40,
    });

    // 1A. 验证生产默认值 5s -> 10s -> 20s -> 30s(cap) -> 30s(cap) -> 恢复秒回 5s
    const prodEngine = new RunnerEngine({
      config: cfg,
      gateway: mockGateway,
      ledger,
      memoryGuard,
      jobLauncher,
      chromePool,
      driver,
      eventLogger,
    });
    prodEngine.heartbeatIntervalSec = 5;
    assert.equal(prodEngine.getNextHeartbeatDelayMs(), 5000);
    prodEngine.heartbeatErrorStreak = 1;
    assert.equal(prodEngine.getNextHeartbeatDelayMs(), 10000);
    prodEngine.heartbeatErrorStreak = 2;
    assert.equal(prodEngine.getNextHeartbeatDelayMs(), 20000);
    prodEngine.heartbeatErrorStreak = 3;
    assert.equal(prodEngine.getNextHeartbeatDelayMs(), 30000);
    prodEngine.heartbeatErrorStreak = 10;
    assert.equal(prodEngine.getNextHeartbeatDelayMs(), 30000);
    prodEngine.heartbeatErrorStreak = 0;
    assert.equal(prodEngine.getNextHeartbeatDelayMs(), 5000);

    // 1B. 实跑 runPullLoop 409 重注册连续 502 失败退避 + 自动重连恢复
    engine.running = true;
    engine.stopped = false;
    engine.abortController = new AbortController();
    engine.sessionGen = 1;
    engine.heartbeatIntervalSec = 0.05;

    const pullPromise = engine.runPullLoop();
    const waitDeadline = Date.now() + 2500;
    while (pull409Remaining > 0 && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // 再给心跳调度走完 3 次连续失败退避 + 恢复成功复位
    engine.scheduleNextHeartbeat();
    const hbDeadline = Date.now() + 2500;
    while ((heartbeatFailRemaining > 0 || engine.heartbeatErrorStreak > 0) && Date.now() < hbDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await engine.stop();
    await pullPromise.catch(() => {});

    assert.equal(registerFailRemaining, 0, '应完成 3 次失败后第 4 次重注册恢复');
    assert.equal(heartbeatFailRemaining, 0, '心跳连续 3 次失败后应自动恢复');
    assert.equal(engine.heartbeatErrorStreak, 0, '心跳恢复成功后 errorStreak 必须立刻清零');
    assert.equal(engine.getNextHeartbeatDelayMs(), 50, '心跳恢复后必须秒回原间隔');

    const logs = fs.readFileSync(cfg.paths.eventLogPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const pullBackoffs = logs.filter((e) => e.event_type === 'pull_reregister_backoff').map((e) => e.details.backoff_ms);
    assert.deepEqual(
      pullBackoffs.slice(0, 3),
      [30, 60, 90],
      'runPullLoop 409 重注册连续失败必须按有界指数退避而非紧循环刷请求',
    );
    const hbErrors = logs.filter((e) => e.event_type === 'heartbeat_error');
    assert.ok(hbErrors.length >= 2, '应记录心跳连续失败事件');
    assert.ok(
      hbErrors.some((e) => e.details.error_streak >= 1 && e.details.next_delay_ms >= 100),
      '心跳失败日志必须体现 error_streak 与指数退避后的 next_delay_ms',
    );

    // 2. 真实 Node v24 子进程实测 cli.mjs unhandledRejection 审计兜底：不崩溃退出且日志脱敏
    const guardLogPath = path.join(tmpRoot, 'guard-events.jsonl');
    const cliUrl = pathToFileURL(path.resolve(process.cwd(), 'src/cli.mjs')).href;
    const loggerUrl = pathToFileURL(path.resolve(process.cwd(), 'src/storage/event-logger.mjs')).href;
    const probeScript = [
      `import { installDaemonProcessGuards } from ${JSON.stringify(cliUrl)};`,
      `import { EventLogger } from ${JSON.stringify(loggerUrl)};`,
      `const logger = new EventLogger({ filePath: ${JSON.stringify(guardLogPath)} });`,
      `const uninstall = installDaemonProcessGuards({ eventLogger: logger });`,
      `Promise.reject(new Error('boom Bearer secret-tok-123 https://gemini.google.com/app/private_thread_999'));`,
      `setTimeout(() => { uninstall(); process.stdout.write('SURVIVED_OK'); process.exit(0); }, 120);`,
    ].join('\n');
    const childOut = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(childOut, 'SURVIVED_OK', '挂载兜底后未捕获 Promise 拒绝不得导致 Node v24 守护进程退出');
    const guardEvents = fs.readFileSync(guardLogPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const rejEvent = guardEvents.find((e) => e.event_type === 'runner_unhandled_rejection');
    assert.ok(rejEvent, '必须写入 runner_unhandled_rejection 审计事件');
    assert.equal(rejEvent.severity, 'error');
    assert.equal(JSON.stringify(rejEvent).includes('secret-tok-123'), false, '审计日志不得泄露 Bearer 令牌');
    assert.equal(JSON.stringify(rejEvent).includes('private_thread_999'), false, '审计日志不得泄露 chat_url');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('V2.1.2 沙箱「运行命令」审批卡四重白名单、6 键契约、心跳巡检单次上报与 follow_up 严格先报审批再退回时序', async () => {
  // 1. 配置开关默认严格关闭（防字符串 "false" 误判为真）与上限范围校验
  const cfgTmp = makeTempDir('v212-cfg');
  try {
    const defCfg = loadConfig({ dataRoot: cfgTmp, logicalIngressUrls: [] });
    assert.equal(defCfg.autoApproveSandboxRunCommand, false, '代码默认必须关闭 autoApproveSandboxRunCommand');
    assert.equal(defCfg.maxAutoApprovalsPerTask, 8, '默认单任务自动放行上限必须为 8');

    const strFalseCfg = loadConfig({
      dataRoot: cfgTmp,
      logicalIngressUrls: [],
      autoApproveSandboxRunCommand: 'false',
    });
    assert.equal(strFalseCfg.autoApproveSandboxRunCommand, false, '字符串 "false" 严禁被误判为 true');

    assert.throws(
      () => loadConfig({ dataRoot: cfgTmp, logicalIngressUrls: [], maxAutoApprovalsPerTask: 65 }),
      /maxAutoApprovalsPerTask/,
    );
  } finally {
    fs.rmSync(cfgTmp, { recursive: true, force: true });
  }

  // 2. assertApprovalReportContract 严格 6 键白名单与合法组合必红
  assert.doesNotThrow(() => assertApprovalReportContract({
    session_gen: 1,
    task_id: 'task_a',
    lease_generation: 1,
    slot_id: 'gemini-2',
    outcome: APPROVAL_OUTCOMES.CLEAR,
    approval_kind: null,
  }));
  assert.doesNotThrow(() => assertApprovalReportContract({
    session_gen: 1,
    task_id: 'task_a',
    lease_generation: 1,
    slot_id: 'gemini-2',
    outcome: APPROVAL_OUTCOMES.AUTO_APPROVED,
    approval_kind: APPROVAL_KINDS.SANDBOX_RUN_COMMAND,
  }));
  assert.doesNotThrow(() => assertApprovalReportContract({
    session_gen: 1,
    task_id: 'task_a',
    lease_generation: 1,
    slot_id: 'gemini-2',
    outcome: APPROVAL_OUTCOMES.WAITING_APPROVAL,
    approval_kind: APPROVAL_KINDS.OTHER_CONFIRMATION,
  }));
  assert.throws(
    () => assertApprovalReportContract({
      session_gen: 1,
      task_id: 'task_a',
      lease_generation: 1,
      slot_id: 'gemini-2',
      outcome: APPROVAL_OUTCOMES.CLEAR,
      approval_kind: null,
      detail: '严禁自由文本',
    }),
    /未授权字段/,
  );
  assert.throws(
    () => assertApprovalReportContract({
      session_gen: 1,
      task_id: 'task_a',
      lease_generation: 1,
      slot_id: 'gemini-2',
      outcome: APPROVAL_OUTCOMES.CLEAR,
      approval_kind: APPROVAL_KINDS.SANDBOX_RUN_COMMAND,
    }),
    /必须为 null/,
  );
  assert.throws(
    () => assertApprovalReportContract({
      session_gen: 1,
      task_id: 'task_a',
      lease_generation: 1,
      slot_id: 'gemini-2',
      outcome: APPROVAL_OUTCOMES.AUTO_APPROVED,
      approval_kind: APPROVAL_KINDS.OTHER_CONFIRMATION,
    }),
    /仅允许 approval_kind=sandbox_run_command/,
  );
  assert.throws(
    () => assertApprovalReportContract({
      session_gen: 1,
      task_id: 'task_a',
      lease_generation: 1,
      slot_id: 'gemini-2',
      outcome: APPROVAL_OUTCOMES.WAITING_APPROVAL,
      approval_kind: null,
    }),
    /仅允许 sandbox_run_command\|other_confirmation/,
  );

  // 3. 四重严格正向白名单 + 历史已禁用卡过滤 + 非沙箱绝对拒点反例
  const sandboxSparkCwd = ['', 'home', 'spark', 'work'].join('/');
  const historyDisabledCard = {
    cardIndex: 0,
    isRemyConfirmationCard: true,
    visible: true,
    inSidenav: false,
    titleText: '运行命令',
    bodyRowText: 'This action has been flagged as potentially unsafe.',
    detailsText: `Cwd: ${sandboxSparkCwd}\nrm -rf /tmp/old`,
    buttons: [
      { text: '不允许', disabled: true, isSecondary: true },
      { text: '允许', disabled: true, isPrimary: true },
    ],
  };
  const activeSandboxCardZh = {
    cardIndex: 1,
    isRemyConfirmationCard: true,
    visible: true,
    inSidenav: false,
    titleText: '运行命令',
    bodyRowText: 'This action has been flagged as potentially unsafe.',
    detailsText: `Cwd: ${sandboxSparkCwd}\nexport LD_LIBRARY_PATH=/tmp/lib`,
    buttons: [
      { text: '不允许', disabled: false, isSecondary: true },
      { text: '允许', disabled: false, isPrimary: true },
    ],
  };
  const activeSandboxCardEn = {
    cardIndex: 0,
    isRemyConfirmationCard: true,
    visible: true,
    inSidenav: false,
    titleText: 'Run command',
    bodyRowText: 'This action has been flagged as potentially unsafe.',
    detailsText: 'Cwd: /working_dir/project\nrm -rf build',
    buttons: [
      { text: 'Deny', disabled: false, isSecondary: true },
      { text: 'Allow', disabled: false, isPrimary: true },
    ],
  };

  assert.equal(classifySandboxApprovalCard(historyDisabledCard).isActive, false);
  assert.equal(classifySandboxApprovalCard(activeSandboxCardZh).canAutoApprove, true);
  assert.equal(classifySandboxApprovalCard(activeSandboxCardEn).canAutoApprove, true);

  // 同页历史禁用卡 + 活跃沙箱卡 -> 必须跳过第 0 张锁定第 1 张（绝不 .first()）
  const evalMixed = evaluateApprovalCards([historyDisabledCard, activeSandboxCardZh]);
  assert.equal(evalMixed.hasActiveApproval, true);
  assert.equal(evalMixed.approvalKind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
  assert.equal(evalMixed.canAutoApprove, true);
  assert.equal(evalMixed.targetCardIndex, 1);
  assert.equal(evalMixed.approveButtonText, '允许');

  // 仅历史禁用卡 -> clear
  const evalHistoryOnly = evaluateApprovalCards([historyDisabledCard]);
  assert.equal(evalHistoryOnly.hasActiveApproval, false);
  assert.equal(evalHistoryOnly.outcome, APPROVAL_OUTCOMES.CLEAR);
  assert.equal(evalHistoryOnly.approvalKind, null);

  // 非沙箱必红反例：MCP / OAuth / Gmail / 始终允许 / 缺 Cwd / 非 remy 卡 -> 全部拒点
  const badCards = [
    {
      ...activeSandboxCardZh,
      titleText: 'Superswarm Mcp',
      fullText: 'Superswarm Mcp 要允许使用 claim_task 吗？',
      buttons: [{ text: '不允许', disabled: false }, { text: '始终允许', disabled: false, isPrimary: true }],
    },
    {
      ...activeSandboxCardZh,
      fullText: 'Gmail 授权 OAuth 访问你的 Google 账号',
    },
    {
      ...activeSandboxCardZh,
      titleText: '删除文件',
    },
    {
      ...activeSandboxCardZh,
      detailsText: 'rm -rf /etc/passwd', // 无沙箱 Cwd: /home/spark 或 /working_dir
    },
    {
      ...activeSandboxCardZh,
      isRemyConfirmationCard: false,
    },
  ];
  for (const bad of badCards) {
    const c = classifySandboxApprovalCard(bad);
    assert.equal(c.isActive, true);
    assert.equal(c.canAutoApprove, false, `非沙箱卡绝不可自动放行：${bad.titleText}`);
    assert.equal(c.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION);
  }

  // 4. 端到端全链路验证（MockGatewayServer + GatewayClient + GeminiDriver + RunnerEngine）
  const tmpRoot = makeTempDir('v212-e2e');
  const gw = new MockGatewayServer({ expectedToken: 'tok-v212', earlyCloseVerified: true });
  await gw.start();
  try {
    let browserAliveBySlot = { 'gemini-1': true, 'gemini-2': false };
    let closeBrowserCalls = [];
    let ensureBrowserCalls = [];
    let clickCalls = 0;
    let fillCalls = 0;
    let currentCards = [];
    let simulateClickUnconfirmedOnce = false;

    const buildEnv = ({ autoApprove, maxPerTask = 2, existingLedger = null }) => {
      const cfg = loadConfig({
        dataRoot: tmpRoot,
        runnerId: 'runner-v212',
        runnerToken: 'tok-v212',
        logicalIngressUrls: [gw.baseUrl],
        allowHttpLocalhost: true,
        autoApproveSandboxRunCommand: autoApprove,
        maxAutoApprovalsPerTask: maxPerTask,
        slots: [
          { slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true },
          { slot_id: 'gemini-2', cdp_port: 19231, keep_warm: false },
        ],
      });
      const eventLogger = new EventLogger({ filePath: cfg.paths.eventLogPath });
      const ledger = existingLedger || new RunnerLedger({ ledgerPath: cfg.paths.ledgerPath });
      const memoryGuard = new MemoryGuard({
        minAvailRamMb: cfg.minAvailRamMb,
        sampler: () => ({
          totalRamMb: 24120,
          availRamMb: 8192,
          memLoadPct: 65,
          source: 'test_v212',
          sampledAt: new Date().toISOString(),
        }),
      });
      const jobLauncher = new JobLauncher({ eventLogger });
      const chromePool = new ChromePool({ config: cfg, jobLauncher, eventLogger });
      chromePool.getExistingSlotCdp = async (sid) => (
        browserAliveBySlot[sid]
          ? { slotId: sid, cdpPort: sid === 'gemini-1' ? 19230 : 19231, wsEndpoint: `ws://127.0.0.1/sim/${sid}`, reused: true }
          : null
      );
      chromePool.ensureSlotBrowser = async (sid) => {
        ensureBrowserCalls.push(sid);
        const wasAlive = Boolean(browserAliveBySlot[sid]);
        browserAliveBySlot[sid] = true;
        return { slotId: sid, cdpPort: sid === 'gemini-1' ? 19230 : 19231, wsEndpoint: `ws://127.0.0.1/sim/${sid}`, reused: wasAlive };
      };
      chromePool.closeSlotBrowser = async (sid) => {
        closeBrowserCalls.push(sid);
        browserAliveBySlot[sid] = false;
        return true;
      };

      const pageAdapter = {
        async openPage({ slotId, url, taskId }) {
          const page = { slotId, url, taskId, closed: false, isClosed: () => page.closed };
          return { page, browser: null };
        },
        async inspectPage(page) {
          return { url: page.url, title: 'Gemini', bodyText: 'ready', hasComposer: true };
        },
        async inspectApprovalCards() {
          return structuredClone(currentCards);
        },
        async clickSandboxApprovalButton() {
          clickCalls += 1;
          if (simulateClickUnconfirmedOnce) {
            simulateClickUnconfirmedOnce = false;
            return { approved: false, reason: 'approval_click_unconfirmed' };
          }
          return { approved: true, verifiedBy: 'button_disabled' };
        },
        async detectGeneratingState() {
          return { isGenerating: false, indicator: null };
        },
        async selectModeAndModel(_page, { mode, model }) {
          return { observedMode: mode === 'task' ? '任务' : '对话', observedModel: model === '4_carbon' ? 'Carbon' : model };
        },
        async fillPrompt() {
          fillCalls += 1;
        },
        async clickSend(page) {
          const nextUrl = page.url.includes('/app/thread_')
            ? page.url
            : `https://gemini.google.com/app/thread_${page.taskId}`;
          page.url = nextUrl;
          return { chatUrl: nextUrl };
        },
        async closePage(page) {
          if (page) page.closed = true;
        },
      };

      const driver = new GeminiDriver({ config: cfg, chromePool, eventLogger, pageAdapter });
      const gateway = new GatewayClient({ config: cfg });
      const engine = new RunnerEngine({
        config: cfg,
        gateway,
        ledger,
        memoryGuard,
        jobLauncher,
        chromePool,
        driver,
        eventLogger,
      });
      return { cfg, ledger, chromePool, driver, gateway, engine };
    };

    // 4A. 先以默认开关关闭（autoApprove=false）启动，派发任务至 gemini-2 并早关页，再让 gemini-2 处于已回收态
    const envOff = buildEnv({ autoApprove: false, maxPerTask: 2 });
    await envOff.engine.registerAndReconcile();
    gw.enqueueTask({
      taskId: 'task_v212_1',
      slotId: 'gemini-2',
      actionKind: 'new_chat',
      messageSeq: 0,
      mode: 'task',
      model: '4_carbon',
      claimPrompt: '执行长计算任务',
    });
    const pInit = await envOff.engine.pullAndProcessOnce();
    assert.equal(pInit.outcome.status, 'prompt_sent_unconfirmed');
    gw.simulateCloudClaim('task_v212_1', 1);
    gw.queueReleasePage('runner-v212', {
      task_id: 'task_v212_1',
      lease_generation: 1,
      slot_id: 'gemini-2',
      message_seq: 0,
      reason: 'early_close_after_claim',
    });
    await envOff.engine.runHeartbeatOnce();
    // 模拟非保活槽 gemini-2 已闲置回收
    browserAliveBySlot['gemini-2'] = false;
    closeBrowserCalls = [];
    ensureBrowserCalls = [];

    // 开关关闭时收到 approval_probes 命中活跃沙箱卡：必须临时拉起巡检、绝不点击、上报 waiting_approval(sandbox_run_command)、扫完立即回收 Chrome
    currentCards = [historyDisabledCard, activeSandboxCardZh];
    const seqBeforeProbeOff = envOff.engine.heartbeatSeq;
    gw.queueApprovalProbe('runner-v212', {
      task_id: 'task_v212_1',
      lease_generation: 1,
      slot_id: 'gemini-2',
      idle_sec: 120,
    });
    await envOff.engine.runHeartbeatOnce({ waitForApprovalProbes: true });
    assert.equal(clickCalls, 0, '开关关闭时严禁点击确认卡按钮');
    assert.deepEqual(ensureBrowserCalls, ['gemini-2'], '已闲置回收的槽位收到巡检指令必须按需临时拉起');
    assert.deepEqual(closeBrowserCalls, ['gemini-2'], '非保活槽临时拉起扫完必须立即关闭 Chrome 零残留');
    assert.equal(gw.approvalReports.length, 1);
    assert.equal(
      gw.approvalReports[0].approvalRef,
      `probe:${seqBeforeProbeOff + 1}`,
      '定时巡检必须附带收到指令当拍的 X-Approval-Ref: probe:<heartbeat_seq>',
    );
    assert.deepEqual(gw.approvalReports[0].body, {
      session_gen: envOff.engine.sessionGen,
      task_id: 'task_v212_1',
      lease_generation: 1,
      slot_id: 'gemini-2',
      outcome: APPROVAL_OUTCOMES.WAITING_APPROVAL,
      approval_kind: APPROVAL_KINDS.SANDBOX_RUN_COMMAND,
    });
    envOff.gateway.destroy();

    // 4B. 开启开关（autoApprove=true, maxPerTask=2），复用同一账本重注册
    const envOn = buildEnv({ autoApprove: true, maxPerTask: 2, existingLedger: envOff.ledger });
    await envOn.engine.registerAndReconcile();
    // 复原早关页在途态
    envOn.engine.activeLeases.set('task_v212_1', {
      taskId: 'task_v212_1',
      leaseGeneration: 1,
      slotId: 'gemini-2',
      slotFenceGen: 1,
      messageSeq: 0,
      state: 'early_closed_cloud',
    });

    // ① 命中活跃沙箱卡 -> 点击复核通过 -> 上报 auto_approved(sandbox_run_command)，计数=1
    currentCards = [historyDisabledCard, activeSandboxCardZh];
    gw.queueApprovalProbe('runner-v212', { task_id: 'task_v212_1', lease_generation: 1, slot_id: 'gemini-2', idle_sec: 130 });
    await envOn.engine.runHeartbeatOnce({ waitForApprovalProbes: true });
    assert.equal(clickCalls, 1);
    assert.equal(envOn.ledger.getAutoApprovalCount('task_v212_1'), 1);
    assert.equal(gw.approvalReports[gw.approvalReports.length - 1].body.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(gw.approvalReports[gw.approvalReports.length - 1].body.approval_kind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);

    // ② 点击后未证实变禁用/消失 -> 绝不冒报 auto_approved，必须降级报 waiting_approval 且计数不变
    simulateClickUnconfirmedOnce = true;
    gw.queueApprovalProbe('runner-v212', { task_id: 'task_v212_1', lease_generation: 1, slot_id: 'gemini-2', idle_sec: 140 });
    await envOn.engine.runHeartbeatOnce({ waitForApprovalProbes: true });
    assert.equal(clickCalls, 2);
    assert.equal(envOn.ledger.getAutoApprovalCount('task_v212_1'), 1, '点击未证实时不得递增放行计数');
    assert.equal(gw.approvalReports[gw.approvalReports.length - 1].body.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);

    // ③ 命中非沙箱确认卡（Gmail/OAuth）-> 0 次点击，报 waiting_approval(other_confirmation)
    const clicksBeforeNonSandbox = clickCalls;
    currentCards = [{
      ...activeSandboxCardZh,
      titleText: 'Gmail 授权',
      fullText: 'Google 账号 OAuth 授权 Gmail 发送邮件',
    }];
    gw.queueApprovalProbe('runner-v212', { task_id: 'task_v212_1', lease_generation: 1, slot_id: 'gemini-2', idle_sec: 150 });
    await envOn.engine.runHeartbeatOnce({ waitForApprovalProbes: true });
    assert.equal(clickCalls, clicksBeforeNonSandbox, '非沙箱卡严禁点击');
    assert.equal(gw.approvalReports[gw.approvalReports.length - 1].body.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(gw.approvalReports[gw.approvalReports.length - 1].body.approval_kind, APPROVAL_KINDS.OTHER_CONFIRMATION);

    // ④ 仅历史已禁用卡 -> 报 clear(null)，并验证核心返回 {ok:true, applied:false} 时仅记录不重试且不重复触发任何点击；
    //    同时验证当拍 heartbeat_seq 被提前固化（即使该拍伴随早关确认心跳导致后续 heartbeatSeq 递增，X-Approval-Ref 仍固定为收指令那一拍 seq！）
    currentCards = [historyDisabledCard];
    gw.nextApprovalReportNotAppliedOnce = true;
    const seqBeforeClearProbe = envOn.engine.heartbeatSeq;
    const clicksBeforeClear = clickCalls;
    gw.queueApprovalProbe('runner-v212', { task_id: 'task_v212_1', lease_generation: 1, slot_id: 'gemini-2', idle_sec: 160 });
    await envOn.engine.runHeartbeatOnce({ waitForApprovalProbes: true });
    const lastClearRep = gw.approvalReports[gw.approvalReports.length - 1];
    assert.equal(lastClearRep.body.outcome, APPROVAL_OUTCOMES.CLEAR);
    assert.equal(lastClearRep.body.approval_kind, null);
    assert.equal(lastClearRep.approvalRef, `probe:${seqBeforeClearProbe + 1}`);
    assert.equal(lastClearRep.applied, false);
    assert.equal(clickCalls, clicksBeforeClear, '核心返 applied:false 绝不得重复点击或重发');

    // ⑤ POST /runner/v1/approval_report 缺少/非法 X-Approval-Ref 必红拦截，且遇网络 503 故障严禁跨入口重试（只发 1 次请求）
    const dualCfg = loadConfig({
      dataRoot: tmpRoot,
      runnerId: 'runner-v212',
      runnerToken: 'tok-v212',
      logicalIngressUrls: [gw.baseUrl, gw.baseUrl],
      allowHttpLocalhost: true,
    });
    const dualGwClient = new GatewayClient({ config: dualCfg });
    await assert.rejects(
      () => dualGwClient.reportApproval({
        sessionGen: envOn.engine.sessionGen,
        taskId: 'task_v212_1',
        leaseGeneration: 1,
        slotId: 'gemini-2',
        outcome: APPROVAL_OUTCOMES.CLEAR,
        approvalKind: null,
        approvalRef: 'bad-ref',
      }),
      /X-Approval-Ref/,
    );
    const reqCountBefore503 = gw.requests.length;
    gw.failNextRequestCount = 1;
    await assert.rejects(
      () => dualGwClient.reportApproval({
        sessionGen: envOn.engine.sessionGen,
        taskId: 'task_v212_1',
        leaseGeneration: 1,
        slotId: 'gemini-2',
        outcome: APPROVAL_OUTCOMES.AUTO_APPROVED,
        approvalKind: APPROVAL_KINDS.SANDBOX_RUN_COMMAND,
        approvalRef: 'probe:999',
      }),
      /503/,
    );
    // 请求在 503 分支于 requests.push 之前返回，确认 failNextRequestCount 已归 0 且第二入口未收到二次请求
    assert.equal(gw.failNextRequestCount, 0);
    assert.equal(gw.requests.length, reqCountBefore503, 'approval_report 遇 503 严禁跨入口重发造成重复计数');
    dualGwClient.destroy();

    // 4C. follow_up 进门前优先检卡 + 严格先报 approval_report（带 follow_up:<op_id>）再报 dispatch_failed(page_generating_busy, page_open=false)
    currentCards = [historyDisabledCard, activeSandboxCardZh];
    const beginBeforeFu = gw.beginSendRequests.length;
    const fillBeforeFu = fillCalls;
    const reqIdxStart = gw.requests.length;
    const appCountBeforeFu = gw.approvalReports.length;
    gw.enqueueTask({
      taskId: 'task_v212_1',
      slotId: 'gemini-2',
      actionKind: 'follow_up',
      messageSeq: 1,
      opId: 'op_v212_fu_1',
      claimPrompt: '催交续聊不应白发',
      pinnedRunnerId: 'runner-v212',
    });
    const pFu1 = await envOn.engine.pullAndProcessOnce();
    assert.equal(pFu1.outcome.status, 'dispatch_failed');
    assert.equal(pFu1.outcome.reasonCode, ERROR_CODES.PAGE_GENERATING_BUSY);
    assert.equal(pFu1.outcome.approvalOutcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(pFu1.outcome.pageOpen, false);
    assert.equal(fillCalls, fillBeforeFu, 'follow_up 进门前命中确认卡绝不可触碰输入框');
    assert.equal(gw.beginSendRequests.length, beginBeforeFu, 'follow_up 命中确认卡绝不可调 begin_send');
    assert.equal(envOn.ledger.getAutoApprovalCount('task_v212_1'), 2, '自动放行计数应递增至上限 2');
    assert.equal(gw.approvalReports.length, appCountBeforeFu + 1);
    assert.equal(gw.approvalReports[gw.approvalReports.length - 1].approvalRef, 'follow_up:op_v212_fu_1');

    // 严核请求先后顺序：POST /runner/v1/approval_report 必须严格早于 dispatch_failed(page_generating_busy)
    const sliceReqs = gw.requests.slice(reqIdxStart);
    const idxApproval = sliceReqs.findIndex((r) => r.path === '/runner/v1/approval_report');
    const idxFailProg = sliceReqs.findIndex(
      (r) => r.path === '/runner/v1/report_progress' && r.body.phase === PROGRESS_PHASES.DISPATCH_FAILED,
    );
    assert.ok(idxApproval >= 0 && idxFailProg > idxApproval, '必须严格先调 approval_report 再报 dispatch_failed(page_generating_busy)');
    assert.equal(sliceReqs[idxFailProg].body.reason_code, ERROR_CODES.PAGE_GENERATING_BUSY);
    assert.equal(sliceReqs[idxFailProg].body.page_open, false);

    // 4D. 达到单任务上限（2/2）后再次 follow_up 命中沙箱卡：严禁点击，仍按顺序先报 waiting_approval 再退回
    const clicksAtLimit = clickCalls;
    const reqIdxLimit = gw.requests.length;
    gw.enqueueTask({
      taskId: 'task_v212_1',
      slotId: 'gemini-2',
      actionKind: 'follow_up',
      messageSeq: 1,
      opId: 'op_v212_fu_limit',
      claimPrompt: '达上限后也不白发',
      pinnedRunnerId: 'runner-v212',
    });
    const pFuLimit = await envOn.engine.pullAndProcessOnce();
    assert.equal(clickCalls, clicksAtLimit, '达到单任务自动放行上限后绝不可再次点击');
    assert.equal(pFuLimit.outcome.approvalOutcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(pFuLimit.outcome.reasonCode, ERROR_CODES.PAGE_GENERATING_BUSY);
    const limitReqs = gw.requests.slice(reqIdxLimit);
    const idxLimitApp = limitReqs.findIndex((r) => r.path === '/runner/v1/approval_report');
    const idxLimitFail = limitReqs.findIndex(
      (r) => r.path === '/runner/v1/report_progress' && r.body.phase === PROGRESS_PHASES.DISPATCH_FAILED,
    );
    assert.ok(idxLimitApp >= 0 && idxLimitFail > idxLimitApp);
    assert.equal(limitReqs[idxLimitApp].body.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(limitReqs[idxLimitApp].body.approval_kind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
    assert.equal(gw.approvalReports[gw.approvalReports.length - 1].approvalRef, 'follow_up:op_v212_fu_limit');

    assert.equal(gw.privacyViolations.length, 0, '全链路出站载荷必须 0 隐私泄露');
    envOn.gateway.destroy();
  } finally {
    await gw.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
