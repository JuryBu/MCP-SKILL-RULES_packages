import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  CATLINK_OP_ADB_AUTH_REQUEST,
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRemoteAdb,
  CatLinkRpcResponder,
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  buildSafeAdbEnv,
  computeSyncProofV2,
  isAllowedRemoteRpcRoute,
  mapGatewayErrorToStatus,
  redactPairCode,
  resolveAdbBinary,
  runAdbConnectProbe,
  runAdbDisconnectBestEffort,
  runAdbPairAndConnect,
  signClusterManifest,
} from "../src/index.mjs";
import { CATLINK_BRIDGE_VERSION } from "../src/gateway/routes-social.mjs";
import { execAdbCommand } from "../src/gateway/adb-host-exec.mjs";
import { main as remoteCliMain } from "../src/catlink-remote-cli.mjs";

const CLUSTER_SECRET = "catlink-v3112-adb-cluster-secret-32b";
const AUTH_TOKEN = "catlink-v3112-adb-owner-token-00001";
const RELAY_TICKET_SECRET = "catlink-v3112-adb-ticket-secret-32b";

function makeFakeTunnelFactory({ failStart = false, localPort = 56101, pairLocalPort = 56102 } = {}) {
  const created = [];
  const factory = (opts) => {
    const emitter = new EventEmitter();
    emitter.opts = opts;
    emitter.isClosed = false;
    emitter.start = async () => {
      if (failStart) {
        throw new Error(typeof failStart === "string" ? failStart : "relay_pair_timeout");
      }
      const boundTcp = {};
      for (let i = 0; i < (opts.tcpMappings || []).length; i += 1) {
        const tp = opts.tcpMappings[i].targetPort;
        boundTcp[tp] = i === 0 ? localPort : pairLocalPort;
      }
      return { boundTcp };
    };
    emitter.close = () => {
      if (emitter.isClosed) return;
      emitter.isClosed = true;
      emitter.emit("close");
    };
    created.push(emitter);
    return emitter;
  };
  return { factory, created };
}

function makeTestPool(dir, machineId = "development") {
  const store = new RelayRingStore({ dbPath: path.join(dir, `${machineId}.sqlite`) });
  const pool = new CloudRelayPool({
    peerId: `P_${machineId}_v3112`,
    machineId,
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: store,
    initialManifest: signClusterManifest(CLUSTER_SECRET, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [
        {
          node_id: "cloud-adb-1",
          endpoints: [{ host: "127.0.0.1", port: 19991, high_bandwidth: true }],
          cert_sha256: "a".repeat(64),
          state: "ACTIVE",
          priority: 120,
          remote_relay: { port: 443, sni: "catremote-v1.internal", cert_sha256: "b".repeat(64) },
        },
      ],
      entities: {},
      tombstones: [],
    }),
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY],
  });
  pool.sendMessage = async () => ({ node_id: "cloud-adb-1", fanout_node_ids: ["cloud-adb-1"] });
  pool.getAuthenticatedNodeIds = () => ["cloud-adb-1"];
  return pool;
}

test("v3.1.12 adb-host-exec: strict path/UNC/basename guards, allowlist env, stderr-safe pair, offline retry, timeout non-expiry & AbortSignal", async () => {
  const existing = new Set([
    "C:\\work\\tools\\platform-tools\\adb.exe",
    "C:\\custom-adb\\adb.exe",
    "C:\\Android\\Sdk\\platform-tools\\adb.exe",
    "C:\\env-path\\adb.exe",
    "\\\\evil\\share\\adb.exe",
    "C:\\Windows\\System32\\cmd.exe",
    ".\\adb.exe",
  ]);
  const existsWin = (p) => existing.has(p);

  // 1. Managed workdir takes precedence over generic ADB_PATH, ANDROID_HOME & PATH
  assert.equal(
    resolveAdbBinary({
      bundleWorkDir: "C:\\work",
      env: { ADB_PATH: "C:\\custom-adb\\adb.exe", ANDROID_HOME: "C:\\Android\\Sdk", PATH: "C:\\env-path" },
      platform: "win32",
      pathExists: existsWin,
    }),
    "C:\\work\\tools\\platform-tools\\adb.exe"
  );

  // 2. Explicit CATLINK_ADB_PATH overrides managed workdir; UNC/relative/non-adb filenames are strictly rejected
  existing.add("C:\\override\\adb.exe");
  assert.equal(
    resolveAdbBinary({
      explicitPath: "\\\\evil\\share\\adb.exe",
      bundleWorkDir: "C:\\missing",
      env: {
        CATLINK_ADB_PATH: "C:\\Windows\\System32\\cmd.exe",
        ADB_PATH: ".\\adb.exe",
        PATH: "",
        Path: ".;\\\\evil\\share;C:\\env-path",
      },
      platform: "win32",
      pathExists: existsWin,
    }),
    "C:\\env-path\\adb.exe",
    "must reject UNC/non-adb/relative paths and fall through empty PATH to Path"
  );
  assert.equal(
    resolveAdbBinary({
      bundleWorkDir: "C:\\work",
      env: { CATLINK_ADB_PATH: "C:\\override\\adb.exe" },
      platform: "win32",
      pathExists: existsWin,
    }),
    "C:\\override\\adb.exe"
  );

  // 3. Strict allowlist env strips ALL host/bridge/API secrets before spawning adb.exe
  const safeEnv = buildSafeAdbEnv({
    PATH: "C:\\Windows",
    ANDROID_HOME: "C:\\Sdk",
    CATLINK_AUTH_TOKEN: "secret-1",
    CAT_REMOTE_TICKET_SECRET: "secret-2",
    CATLINK_SOCIAL_READ_TOKEN: "secret-3",
    OPENAI_API_KEY: "secret-4",
  });
  assert.equal(safeEnv.PATH, "C:\\Windows");
  assert.equal(safeEnv.ANDROID_HOME, "C:\\Sdk");
  assert.equal(safeEnv.CATLINK_AUTH_TOKEN, undefined);
  assert.equal(safeEnv.CAT_REMOTE_TICKET_SECRET, undefined);
  assert.equal(safeEnv.CATLINK_SOCIAL_READ_TOKEN, undefined);
  assert.equal(safeEnv.OPENAI_API_KEY, undefined);

  // 4. connect probe: daemon stderr + transient offline -> 1 retry succeeds as device
  let stateChecks = 0;
  const okProbe = await runAdbConnectProbe({
    adbBin: "C:\\work\\tools\\platform-tools\\adb.exe",
    localPort: 56123,
    offlineRetryDelayMs: 10,
    execFn: async (_bin, args) => {
      if (args[0] === "connect") {
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          stdout: "connected to 127.0.0.1:56123",
          stderr: "* daemon started successfully",
          rawStdout: "connected to 127.0.0.1:56123\n",
          combined: "connected to 127.0.0.1:56123 * daemon started successfully",
          error: null,
        };
      }
      stateChecks += 1;
      if (stateChecks === 1) {
        return {
          ok: false,
          exitCode: 1,
          timedOut: false,
          stdout: "",
          stderr: "error: device offline",
          rawStdout: "",
          combined: "error: device offline",
          error: "offline",
        };
      }
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout: "device",
        stderr: "",
        rawStdout: "device\n",
        combined: "device",
        error: null,
      };
    },
  });
  assert.equal(stateChecks, 2);
  assert.deepEqual(okProbe, {
    attempted: true,
    connected: true,
    likely_key_expired: false,
    device_serial: "127.0.0.1:56123",
    error: null,
  });

  // 5. connect probe: exitCode 0 with "failed to connect" -> likely_key_expired=true; pure timeout -> likely_key_expired=false
  const failZeroExit = await runAdbConnectProbe({
    adbBin: "C:\\work\\tools\\platform-tools\\adb.exe",
    localPort: 56124,
    execFn: async () => ({
      ok: true,
      exitCode: 0,
      timedOut: false,
      stdout: "failed to connect to '127.0.0.1:56124': Connection refused",
      stderr: "",
      rawStdout: "failed to connect to '127.0.0.1:56124': Connection refused\n",
      combined: "failed to connect to '127.0.0.1:56124': Connection refused",
      error: null,
    }),
  });
  assert.equal(failZeroExit.likely_key_expired, true);

  const timedOutProbe = await runAdbConnectProbe({
    adbBin: "C:\\work\\tools\\platform-tools\\adb.exe",
    localPort: 56125,
    execFn: async () => ({
      ok: false,
      exitCode: -1,
      timedOut: true,
      stdout: "",
      stderr: "",
      rawStdout: "",
      combined: "",
      error: "Command timed out",
    }),
  });
  assert.equal(timedOutProbe.attempted, true);
  assert.equal(timedOutProbe.connected, false);
  assert.equal(timedOutProbe.likely_key_expired, false, "pure timeout must NOT falsely claim 7-day key expiry");

  // 6. runAdbPairAndConnect: unrelated stderr "error" warning MUST NOT cause false failure when stdout says Successfully paired
  const pairStderrOk = await runAdbPairAndConnect({
    adbBin: "C:\\work\\tools\\platform-tools\\adb.exe",
    pairLocalPort: 56201,
    pairCode: "049281",
    connectLocalPort: 56202,
    retryConnectDelayMs: 10,
    execFn: async (_bin, args) => {
      if (args[0] === "pair") {
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          stdout: "Successfully paired to 127.0.0.1:56201 [guid=adb-test]",
          stderr: "mdns_error: benign warning failed to query ipv6",
          rawStdout: "Successfully paired to 127.0.0.1:56201 [guid=adb-test]\n",
          combined: "Successfully paired to 127.0.0.1:56201 mdns_error: benign warning failed to query ipv6",
          error: null,
        };
      }
      if (args[0] === "connect") {
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          stdout: "connected to 127.0.0.1:56202",
          stderr: "",
          rawStdout: "connected to 127.0.0.1:56202\n",
          combined: "connected to 127.0.0.1:56202",
          error: null,
        };
      }
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout: "device",
        stderr: "",
        rawStdout: "device\n",
        combined: "device",
        error: null,
      };
    },
  });
  assert.equal(pairStderrOk.paired, true);
  assert.equal(pairStderrOk.connected, true);

  // 7. AbortSignal stops runAdbPairAndConnect cleanly before post-pair retry
  const ac = new AbortController();
  let pairCalls = 0;
  const abortedPair = await runAdbPairAndConnect({
    adbBin: "C:\\work\\tools\\platform-tools\\adb.exe",
    pairLocalPort: 56201,
    pairCode: "049281",
    connectLocalPort: 56202,
    signal: ac.signal,
    execFn: async () => {
      pairCalls += 1;
      ac.abort();
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        aborted: false,
        rawStdout: "Successfully paired to 127.0.0.1:56201\n",
        combined: "Successfully paired to 127.0.0.1:56201",
      };
    },
  });
  assert.equal(pairCalls, 1, "aborted signal after pair MUST skip connect & retry");
  assert.equal(abortedPair.connected, false);
  assert.equal(abortedPair.error, "aborted");

  // 8. Pair failure scrubs 6-digit code completely + disconnect helper works
  const secretCode = "847291";
  const pairFail = await runAdbPairAndConnect({
    adbBin: "C:\\work\\tools\\platform-tools\\adb.exe",
    pairLocalPort: 56201,
    pairCode: secretCode,
    connectLocalPort: 56202,
    execFn: async () => ({
      ok: false,
      exitCode: 1,
      timedOut: false,
      rawStdout: `Failed: Wrong pairing code ${secretCode}`,
      combined: `Failed: Wrong pairing code ${secretCode}`,
      error: `Command failed with code ${secretCode}`,
    }),
  });
  assert.equal(pairFail.paired, false);
  assert.ok(!JSON.stringify(pairFail).includes(secretCode), "pair_code MUST NEVER leak");
  assert.equal(redactPairCode(`code=${secretCode}`, secretCode), "code=******");

  let discArgs = null;
  assert.equal(
    await runAdbDisconnectBestEffort({
      adbBin: "C:\\work\\tools\\platform-tools\\adb.exe",
      localPort: 56202,
      execFn: async (_bin, args) => {
        discArgs = args;
        return { ok: true };
      },
    }),
    true
  );
  assert.deepEqual(discArgs, ["disconnect", "127.0.0.1:56202"]);

  // 9. Real managed host adb.exe probe if installed on this machine
  const managedWorkDir = path.join(os.homedir(), ".gemini", "workstate", "catlink");
  const realAdb = resolveAdbBinary({ bundleWorkDir: managedWorkDir });
  if (realAdb) {
    const ver = await execAdbCommand(realAdb, ["version"], { timeoutMs: 5_000 });
    assert.equal(ver.ok, true);
    assert.match(ver.stdout, /Android Debug Bridge/i);
  }
});

test("v3.1.12 notify_target strict allowlist, in-probe approved_connecting + AbortSignal cancel, CLI guards & zero pair_code leakage", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3112-notify-"));
  const pool = makeTestPool(dir, "development");
  const sentNotifications = [];
  const wsEvents = [];
  const mockCoreBridge = {
    async sendToConversation(args) {
      sentNotifications.push(args);
      return { ok: true };
    },
  };

  let nextTunnelFail = false;
  let nextPairResult = null;
  let nextConnectResult = null;
  const tunnelHelper = makeFakeTunnelFactory();
  const adb = new CatLinkRemoteAdb({
    pool,
    coreBridge: mockCoreBridge,
    authToken: AUTH_TOKEN,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    machineId: "development",
    deviceId: "dev_development",
    signSessionTicket: (claims) => `tkt_${claims.role}_${claims.sid}`,
    buildRelayEndpoints: () => [
      { node_id: "cloud-adb-1", host: "127.0.0.1", port: 443, sni: "catremote-v1.internal", cert_sha256: "b".repeat(64) },
    ],
    broadcastWs: (ev, _target, opts) => wsEvents.push({ ev, opts }),
    rateLimitDisabled: true,
    approvalTimeoutMs: 120,
    tunnelClientFactory: (opts) => {
      if (nextTunnelFail) {
        return makeFakeTunnelFactory({ failStart: "relay_dial_refused" }).factory(opts);
      }
      return tunnelHelper.factory(opts);
    },
    adbRunner: {
      async pairAndConnect(params) {
        if (typeof nextPairResult === "function") return nextPairResult(params);
        return nextPairResult;
      },
      async connectProbe(params) {
        if (typeof nextConnectResult === "function") return nextConnectResult(params);
        return nextConnectResult;
      },
    },
  });

  const notifyTarget = {
    conversation_id: "conv-initiator-001",
    host: "antigravity",
    machine_id: "development",
    surface: "desktop",
  };

  try {
    // 1. Strict model-host allowlist rejects non-model hosts & wildcard '*'
    for (const badTarget of [
      { conversation_id: "" },
      { conversation_id: "*" },
      { conversation_id: "owner", host: "catlink" },
      { conversation_id: "12345", host: "qq" },
      { conversation_id: "x", host: "napcat" },
      { conversation_id: "x", host: "board" },
      { conversation_id: "x", host: "event" },
    ]) {
      assert.equal(
        (await adb.handleRequest({ isLocalHttp: true, body: { purpose: "bad", notify_target: badTarget } })).status,
        400
      );
    }

    // 2. Denied / Expired / Failed callbacks
    const reqDenied = await adb.handleRequest({
      isLocalHttp: true,
      body: { purpose: "test deny", mode: "connect", notify_target: notifyTarget },
    });
    assert.equal(
      (await adb.handleRespond({ body: { session_id: reqDenied.body.data.session_id, decision: "denied", reason: "not_now" } })).status,
      200
    );
    assert.equal(sentNotifications.length, 1);
    assert.match(sentNotifications[0].text, /已被拒绝/);

    const reqExp = await adb.handleRequest({
      isLocalHttp: true,
      body: { purpose: "test expire", mode: "connect", notify_target: notifyTarget },
    });
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(sentNotifications.length, 2);
    assert.match(sentNotifications[1].text, /已过期/);
    assert.equal(sentNotifications[1].dedupeKey, `adb-notify:${reqExp.body.data.session_id}:expired`);

    nextTunnelFail = true;
    const reqFail = await adb.handleRequest({
      isLocalHttp: true,
      body: { purpose: "test fail", mode: "connect", notify_target: notifyTarget },
    });
    assert.equal(
      (await adb.handleRespond({ body: { session_id: reqFail.body.data.session_id, decision: "approved", adb_port: 37777 } })).status,
      502
    );
    assert.equal(sentNotifications.length, 3);
    assert.match(sentNotifications[2].text, /建立失败/);
    nextTunnelFail = false;

    // 3. During slow connectProbe: status MUST stay 'approved_connecting', upgrade-to-pair is blocked (409),
    // and revoke IMMEDIATELY aborts probe via AbortSignal!
    const reqProbeRace = await adb.handleRequest({
      isLocalHttp: true,
      body: { purpose: "probe race check", mode: "connect", notify_target: notifyTarget },
    });
    const raceSid = reqProbeRace.body.data.session_id;
    let probeStartedResolve;
    const probeStarted = new Promise((r) => { probeStartedResolve = r; });
    let sawSignalAbort = false;
    nextConnectResult = ({ signal }) =>
      new Promise((resolve) => {
        probeStartedResolve();
        signal.addEventListener("abort", () => {
          sawSignalAbort = true;
          resolve({ attempted: true, connected: false, likely_key_expired: false, device_serial: null, error: "aborted" });
        });
      });

    const raceRespondPromise = adb.handleRespond({
      body: { session_id: raceSid, decision: "approved", adb_port: 37888 },
    });
    await probeStarted;

    // Mid-probe session MUST still be approved_connecting (not active yet!)
    const midStatus = await adb.handleListSessions({ getParam: (k) => (k === "session_id" ? raceSid : null) });
    assert.equal(midStatus.body.data.status, "approved_connecting");

    // Concurrent upgrade-to-pair mid-probe MUST be rejected with 409 (not steal tunnel!)
    const midUpgrade = await adb.handleUpgradeToPair({ body: { session_id: raceSid }, source: "remote_rpc" });
    assert.equal(midUpgrade.status, 409);

    // Revoke mid-probe MUST abort AbortSignal and cause handleRespond to return 409 ADB_SESSION_REVOKED
    await adb.handleRevoke({ body: { session_id: raceSid, reason: "abort_during_probe" } });
    const raceResp = await raceRespondPromise;
    assert.equal(sawSignalAbort, true, "revoke during probe MUST abort AbortSignal");
    assert.equal(raceResp.status, 409);
    assert.equal(raceResp.body.error_code, "ADB_SESSION_REVOKED");
    assert.equal(sentNotifications.length, 4);
    assert.match(sentNotifications[3].text, /已撤销/);

    // 4. Pair mode zero pair_code leakage on failure + success & closed notification
    const reqPairFail = await adb.handleRequest({
      isLocalHttp: true,
      body: { purpose: "pair fail leak check", mode: "pair", notify_target: notifyTarget },
    });
    const pairFailSid = reqPairFail.body.data.session_id;
    assert.equal(
      (await adb.handleRespond({ body: { session_id: pairFailSid, decision: "approved", adb_pair_port: 41001, pair_code: "12345" } })).status,
      400
    );

    const leakedCandidate = "049281";
    nextPairResult = async () => {
      throw new Error(`adb pair failed with secret ${leakedCandidate}`);
    };
    const respPairFail = await adb.handleRespond({
      body: {
        session_id: pairFailSid,
        decision: "approved",
        adb_pair_port: 41001,
        adb_port: 41002,
        pair_code: leakedCandidate,
      },
    });
    assert.equal(respPairFail.status, 200);
    assert.equal(respPairFail.body.data.auto_pair.paired, false);
    const allSerialized = JSON.stringify({
      respPairFail,
      list: await adb.handleListSessions({ getParam: (k) => (k === "session_id" ? pairFailSid : null) }),
      wsEvents,
      sentNotifications,
    });
    assert.ok(!allSerialized.includes(leakedCandidate), "6-digit pair_code MUST NEVER leak anywhere");
    await adb.handleRevoke({ body: { session_id: pairFailSid, reason: "cleanup" } });

    const reqPairOk = await adb.handleRequest({
      isLocalHttp: true,
      body: { purpose: "pair ok", mode: "pair", notify_target: notifyTarget },
    });
    nextPairResult = async ({ pairCode, connectLocalPort }) => {
      assert.equal(pairCode, "091234");
      return { attempted: true, paired: true, connected: true, device_serial: `127.0.0.1:${connectLocalPort}`, error: null };
    };
    const respPairOk = await adb.handleRespond({
      body: {
        session_id: reqPairOk.body.data.session_id,
        decision: "approved",
        adb_pair_port: 42001,
        adb_port: 42002,
        pair_code: "091234",
      },
    });
    assert.equal(respPairOk.status, 200);
    assert.equal(respPairOk.body.data.auto_pair.connected, true);
    assert.match(sentNotifications[sentNotifications.length - 1].text, /已自动配对并连通/);

    tunnelHelper.created[tunnelHelper.created.length - 1].close();
    assert.match(sentNotifications[sentNotifications.length - 1].text, /隧道已断开/);

    for (const n of sentNotifications) {
      assert.equal(n.originKind, "agent_message");
      assert.deepEqual(n.target, notifyTarget);
    }
  } finally {
    adb.close();
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  // 5. CLI --notify-* validation (aux flags without conversation MUST throw) & env fallback
  await assert.rejects(
    () =>
      remoteCliMain(
        ["--url", "http://127.0.0.1:19800", "--token", AUTH_TOKEN, "adb-request", "--purpose", "bad", "--notify-host", "codex"],
        { stdout: new PassThrough(), stderr: new PassThrough(), env: {} }
      ),
    /require --notify-conversation/
  );

  const capturedBodies = [];
  const runCli = async (argv, env = {}) => {
    const out = new PassThrough();
    const chunks = [];
    out.on("data", (c) => chunks.push(c));
    const rc = await remoteCliMain(argv, {
      stdout: out,
      stderr: new PassThrough(),
      env,
      fetchImpl: async (_url, init) => {
        capturedBodies.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              ok: true,
              data: {
                session_id: "adb_cli_test_01",
                status: "active",
                mode: "connect",
                notify_target_configured: true,
                adb_connect_cmd: "adb connect 127.0.0.1:56300",
                auto_connect: {
                  attempted: true,
                  connected: true,
                  likely_key_expired: false,
                  device_serial: "127.0.0.1:56300",
                  error: null,
                },
              },
            });
          },
        };
      },
    });
    return { rc, text: Buffer.concat(chunks).toString("utf8") };
  };

  const cliFlagRes = await runCli([
    "--url",
    "http://127.0.0.1:19800",
    "--token",
    AUTH_TOKEN,
    "adb-request",
    "--purpose",
    "cli notify test",
    "--notify-conversation",
    "conv-cli-123",
    "--notify-host",
    "codex",
    "--notify-machine",
    "training",
    "--notify-surface",
    "cli",
  ]);
  assert.equal(cliFlagRes.rc, 0);
  assert.deepEqual(capturedBodies[0].notify_target, {
    conversation_id: "conv-cli-123",
    host: "codex",
    machine_id: "training",
    surface: "cli",
  });
  assert.match(cliFlagRes.text, /notify:\s+configured/);
  assert.match(cliFlagRes.text, /auto_connect:.*connected=true/);
  assert.doesNotMatch(cliFlagRes.text, /hint:/);
});

test("v3.1.12 upgrade-to-pair: sync_proof_v3 fail-closed, 403 PHONE_CHANNEL_ONLY, revoked-closed non-resurrection, clock-skew cross-machine proxy & 27 caps", async () => {
  assert.equal(CATLINK_BRIDGE_VERSION, "3.1.12");
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/adb/upgrade-to-pair"), true);
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/adb/request"), false);
  assert.equal(mapGatewayErrorToStatus({ code: "PHONE_CHANNEL_ONLY" }), 403);
  assert.equal(mapGatewayErrorToStatus({ code: "ADB_ALREADY_UPGRADED" }), 409);
  assert.equal(mapGatewayErrorToStatus({ code: "ADB_TUNNEL_CLOSED" }), 502);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3112-upgrade-"));
  const poolDev = makeTestPool(dir, "development");
  const poolTrain = makeTestPool(dir, "training");
  const devNotifications = [];
  const trainNotifications = [];
  const devWsEvents = [];
  const trainWsEvents = [];
  const devTunnel = makeFakeTunnelFactory({ localPort: 57101, pairLocalPort: 57102 });
  const trainTunnel = makeFakeTunnelFactory({ localPort: 57201, pairLocalPort: 57202 });

  const gwDev = new LocalAppGateway({
    pool: poolDev,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(dir, "gw-dev"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteConfig: {
      remote_relay_secret: RELAY_TICKET_SECRET,
      remote_relay_certs: { "cloud-adb-1": "b".repeat(64) },
      rate_limit_disabled: true,
    },
  });

  try {
    // 1. Bootstrap reports 3.1.12 with 27 capabilities
    const boot = await gwDev.dispatchInternal({
      method: "GET",
      path: "/api/v1/bootstrap",
      authToken: AUTH_TOKEN,
      context: { source: "local_http" },
    });
    assert.equal(boot.status, 200);
    assert.equal(boot.body.data.bridge_version, "3.1.12");
    assert.equal(Object.keys(boot.body.data.capabilities).length, 27);
    assert.equal(boot.body.data.capabilities.adb_auto_pair_v1, true);
    assert.equal(boot.body.data.capabilities.adb_upgrade_to_pair_v1, true);

    // 2. Verify CatLinkRpcResponder blocks sync_proof_v3 stripping downgrade attack on CATLINK_OP_ADB_AUTH_REQUEST!
    const broadcasted = [];
    const fakeGwForRpc = {
      remoteAdb: { recordRemoteSessionRoute: () => broadcasted.push("route_recorded") },
      broadcastExternalEvent: (type) => broadcasted.push(type),
    };
    const responder = new CatLinkRpcResponder({ pool: poolDev, gateway: fakeGwForRpc, authToken: AUTH_TOKEN });
    responder.start();
    const fakeSid = "adb_downgrade_test_1";
    const reqAt = Date.now();
    const v2Only = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_ADB_AUTH_REQUEST, "adb", fakeSid, {
      requester_machine: "training",
      purpose: "spoof",
      mode: "connect",
      duration_sec: 900,
      requested_at_ms: reqAt,
    });
    // Emit frame with valid sync_proof_v2 + ticket/relay but STRIPPED sync_proof_v3 -> MUST be dropped!
    poolDev.emit("message", {
      from_peer: "P_training_spoof",
      from_machine: "training",
      target_entity: CATLINK_OWNER_ENTITY,
      payload: {
        op: CATLINK_OP_ADB_AUTH_REQUEST,
        meta: {
          session_id: fakeSid,
          requester_machine: "training",
          purpose: "spoof",
          mode: "connect",
          duration_sec: 900,
          requested_at_ms: reqAt,
          expires_at_ms: reqAt + 180_000,
          ticket: "forged_ticket",
          relay: { sni: "evil.internal", nodes: [] },
          sync_proof_v2: v2Only,
        },
      },
    });
    assert.equal(broadcasted.length, 0, "CATLINK_OP_ADB_AUTH_REQUEST with ticket/relay but missing sync_proof_v3 MUST be rejected");
    responder.stop();

    const adbDev = new CatLinkRemoteAdb({
      pool: poolDev,
      coreBridge: { async sendToConversation(args) { devNotifications.push(args); return { ok: true }; } },
      authToken: AUTH_TOKEN,
      ownerSyncEntity: CATLINK_OWNER_ENTITY,
      machineId: "development",
      deviceId: "dev_development",
      signSessionTicket: (claims) => `dev_tkt_${claims.role}_${claims.sid}`,
      buildRelayEndpoints: () => [
        { node_id: "cloud-adb-1", host: "127.0.0.1", port: 443, sni: "catremote-v1.internal", cert_sha256: "b".repeat(64) },
      ],
      broadcastWs: (ev, _t, opts) => devWsEvents.push({ ev, opts }),
      rateLimitDisabled: true,
      tunnelClientFactory: devTunnel.factory,
      adbRunner: {
        async connectProbe() {
          return { attempted: true, connected: false, likely_key_expired: true, device_serial: null, error: "Connection refused" };
        },
        async pairAndConnect({ pairCode, connectLocalPort }) {
          return { attempted: true, paired: pairCode === "618302", connected: pairCode === "618302", device_serial: `127.0.0.1:${connectLocalPort}`, error: null };
        },
      },
    });

    const adbTrain = new CatLinkRemoteAdb({
      pool: poolTrain,
      coreBridge: { async sendToConversation(args) { trainNotifications.push(args); return { ok: true }; } },
      authToken: AUTH_TOKEN,
      ownerSyncEntity: CATLINK_OWNER_ENTITY,
      machineId: "training",
      deviceId: "dev_training",
      signSessionTicket: (claims) => `train_tkt_${claims.role}_${claims.sid}`,
      buildRelayEndpoints: () => [
        { node_id: "cloud-adb-1", host: "127.0.0.1", port: 443, sni: "catremote-v1.internal", cert_sha256: "b".repeat(64) },
      ],
      broadcastWs: (ev, _t, opts) => trainWsEvents.push({ ev, opts }),
      rateLimitDisabled: true,
      tunnelClientFactory: trainTunnel.factory,
      adbRunner: {
        async connectProbe() {
          return { attempted: true, connected: false, likely_key_expired: true, device_serial: null, error: "device unauthorized" };
        },
        async pairAndConnect({ pairCode, connectLocalPort }) {
          return { attempted: true, paired: pairCode === "739104", connected: pairCode === "739104", device_serial: `127.0.0.1:${connectLocalPort}`, error: null };
        },
      },
    });

    let peerRpcCalls = [];
    adbDev.setPeerSync({
      getRemotePeer: (m) => (m === "training" ? { machine_id: "training", online: true } : null),
      isPeerOnline: () => true,
      async callPeerRpc(machineId, req) {
        peerRpcCalls.push({ machineId, req });
        if (req.path === "/api/v1/adb/respond") {
          return await adbTrain.handleRespond({ body: req.body });
        }
        if (req.path === "/api/v1/adb/upgrade-to-pair") {
          const res = await adbTrain.handleUpgradeToPair({ body: req.body, source: "remote_rpc" });
          // Simulate extreme clock skew: training clock appears 10 minutes behind development!
          if (res?.status === 200 && res?.body?.data) {
            res.body.data.approval_expires_at_ms = Date.now() - 600_000;
          }
          return res;
        }
        throw new Error(`Unexpected peer RPC path: ${req.path}`);
      },
    });

    try {
      const notifyDev = { conversation_id: "conv-dev-88", host: "antigravity", machine_id: "development", surface: "desktop" };
      const reqConn = await adbDev.handleRequest({
        isLocalHttp: true,
        body: { purpose: "check phone vpn", mode: "connect", duration_sec: 600, notify_target: notifyDev },
      });
      const oldSid = reqConn.body.data.session_id;

      // local_http MUST be rejected upfront with 403 PHONE_CHANNEL_ONLY (zero mutation!)
      const localForbidden = await adbDev.handleUpgradeToPair({ body: { session_id: oldSid }, source: "local_http" });
      assert.equal(localForbidden.status, 403);
      assert.equal(localForbidden.body.error_code, "PHONE_CHANNEL_ONLY");

      // Premature phone upgrade before approval -> 409
      assert.equal(
        (await adbDev.handleUpgradeToPair({ body: { session_id: oldSid }, source: "remote_rpc" })).status,
        409
      );

      // Phone approves connect -> likely_key_expired=true
      const respConn = await adbDev.handleRespond({
        body: { session_id: oldSid, decision: "approved", adb_port: 39111 },
      });
      assert.equal(respConn.status, 200);
      assert.equal(respConn.body.data.auto_connect.likely_key_expired, true);

      // Concurrent phone upgrade -> exactly 1 succeeds (200) and 1 fails (409), with valid sync_proof_v2 & sync_proof_v3!
      const wsBefore = devWsEvents.length;
      const [u1, u2] = await Promise.all([
        adbDev.handleUpgradeToPair({ body: { session_id: oldSid, reason: "key_expired" }, source: "remote_rpc" }),
        adbDev.handleUpgradeToPair({ body: { session_id: oldSid, reason: "key_expired" }, source: "remote_rpc" }),
      ]);
      assert.deepEqual([u1.status, u2.status].sort(), [200, 409]);
      const okUpgrade = u1.status === 200 ? u1 : u2;
      const newSid = okUpgrade.body.data.session_id;
      const ar = okUpgrade.body.data.auth_request;
      assert.ok(ar, "phone upgrade MUST include signed auth_request");
      assert.equal(ar.session_id, newSid);
      assert.equal(ar.ticket, `dev_tkt_host_${newSid}`);
      assert.ok(okUpgrade.body.data.duration_sec >= 60 && okUpgrade.body.data.duration_sec <= 600);

      // Bit-exact verification of sync_proof_v2 & sync_proof_v3 (identical formula to handleRequest!)
      const expectedV2 = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_ADB_AUTH_REQUEST, "adb", newSid, {
        requester_machine: ar.requester_machine,
        purpose: ar.purpose,
        mode: ar.mode,
        duration_sec: ar.duration_sec,
        requested_at_ms: ar.requested_at_ms,
      });
      const expectedV3 = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_ADB_AUTH_REQUEST, "adb", newSid, {
        requester_machine: ar.requester_machine,
        purpose: ar.purpose,
        mode: ar.mode,
        duration_sec: ar.duration_sec,
        requested_at_ms: ar.requested_at_ms,
        expires_at_ms: ar.expires_at_ms,
        ticket_sha256: crypto.createHash("sha256").update(ar.ticket).digest("hex"),
        relay: ar.relay,
      });
      assert.equal(ar.sync_proof_v2, expectedV2);
      assert.equal(ar.sync_proof_v3, expectedV3);

      const wsSlice = devWsEvents.slice(wsBefore);
      assert.equal(wsSlice.filter((x) => x.ev.type === "adb_revoked").length, 0);
      assert.equal(wsSlice.filter((x) => x.ev.type === "adb_auth_request").length, 0);

      // Respond to upgraded pair session -> auto pair+connect + callback to inherited notify_target
      const respUpgraded = await adbDev.handleRespond({
        body: { session_id: newSid, decision: "approved", adb_pair_port: 39222, adb_port: 39223, pair_code: "618302" },
      });
      assert.equal(respUpgraded.status, 200);
      assert.equal(respUpgraded.body.data.auto_pair.connected, true);
      assert.equal(devNotifications.length, 3);
      assert.match(devNotifications[2].text, /已自动配对并连通/);

      // 3. Closed session explicitly revoked via handleRevoke MUST NOT be resurrectable via upgrade-to-pair!
      const reqClosedRev = await adbDev.handleRequest({ isLocalHttp: true, body: { purpose: "closed revoke guard", mode: "connect" } });
      const closedRevSid = reqClosedRev.body.data.session_id;
      await adbDev.handleRespond({ body: { session_id: closedRevSid, decision: "approved", adb_port: 39333 } });
      devTunnel.created[devTunnel.created.length - 1].close(); // now status === "closed"
      await adbDev.handleRevoke({ body: { session_id: closedRevSid, reason: "user_revoked_after_close" } });
      const resurrected = await adbDev.handleUpgradeToPair({ body: { session_id: closedRevSid }, source: "lan_tls" });
      assert.equal(resurrected.status, 409, "explicitly revoked closed session MUST NOT be resurrected by upgrade-to-pair");
      assert.equal(resurrected.body.error_code, "ADB_SESSION_REVOKED");

      // 4. Cross-machine upgrade with simulated clock skew + skipUnseenCap + local_http zero-proxy block!
      const notifyTrain = { conversation_id: "conv-train-77", host: "antigravity", machine_id: "training", surface: "desktop" };
      const reqTrain = await adbTrain.handleRequest({
        isLocalHttp: true,
        body: { purpose: "training adb check", mode: "connect", notify_target: notifyTrain },
      });
      const trainOldSid = reqTrain.body.data.session_id;
      adbDev.recordRemoteSessionRoute(trainOldSid, "training", reqTrain.body.data.approval_expires_at_ms);

      // local_http on Dev MUST reject BEFORE proxying to Training (zero peerRpcCalls!)
      const callsBeforeLocalBlock = peerRpcCalls.length;
      const crossLocalBlock = await adbDev.handleUpgradeToPair({ body: { session_id: trainOldSid }, source: "local_http" });
      assert.equal(crossLocalBlock.status, 403);
      assert.equal(peerRpcCalls.length, callsBeforeLocalBlock, "local_http upgrade MUST NEVER invoke peerSync");

      // Denied proxied respond MUST strip pair_code!
      const reqTrainDeny = await adbTrain.handleRequest({ isLocalHttp: true, body: { purpose: "deny strip", mode: "pair" } });
      const denySid = reqTrainDeny.body.data.session_id;
      adbDev.recordRemoteSessionRoute(denySid, "training", reqTrainDeny.body.data.approval_expires_at_ms);
      await adbDev.handleRespond({ body: { session_id: denySid, decision: "denied", pair_code: "999888" } });
      const lastDenyRpc = peerRpcCalls[peerRpcCalls.length - 1];
      assert.equal(lastDenyRpc.req.body.pair_code, undefined, "denied proxied respond MUST NOT forward pair_code");

      // Real cross-machine approve + clock-skewed upgrade + auto-pair respond
      assert.equal(
        (await adbDev.handleRespond({ body: { session_id: trainOldSid, decision: "approved", adb_port: 39444 } })).status,
        200
      );
      const crossUpgrade = await adbDev.handleUpgradeToPair({
        body: { session_id: trainOldSid, reason: "cross_machine_re_pair" },
        source: "remote_rpc",
      });
      assert.equal(crossUpgrade.status, 200);
      const trainNewSid = crossUpgrade.body.data.session_id;
      assert.ok(crossUpgrade.body.data.auth_request.sync_proof_v3, "cross-machine upgrade must include sync_proof_v3");

      // Even though Training returned a 10-minute-old approval_expires_at_ms, Dev MUST still route trainNewSid cleanly!
      const crossPairResp = await adbDev.handleRespond({
        body: { session_id: trainNewSid, decision: "approved", adb_pair_port: 39555, adb_port: 39556, pair_code: "739104" },
      });
      assert.equal(crossPairResp.status, 200);
      assert.equal(crossPairResp.body.data.auto_pair.connected, true);
      assert.equal(trainNotifications.length, 3);
      assert.match(trainNotifications[2].text, /已自动配对并连通/);
    } finally {
      adbDev.close();
      adbTrain.close();
    }
  } finally {
    await gwDev.close().catch(() => {});
    await poolDev.close({ closeRingStore: true }).catch(() => {});
    await poolTrain.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
