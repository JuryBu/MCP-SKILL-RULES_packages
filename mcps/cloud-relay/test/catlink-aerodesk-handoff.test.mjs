import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  AeroDeskHandoffCoordinator,
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  buildAeroDeskControlFrame,
  formatAeroDeskPipePath,
  resolveWindowsSessionId,
  sendAeroDeskControl,
} from "../src/index.mjs";
import { CatLinkRemoteControl } from "../src/gateway/remote-control.mjs";

const execFileAsync = promisify(execFile);

function makeIsolatedPipePath(tag) {
  const rand = crypto.randomBytes(6).toString("hex");
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\catlink-test-aerodesk-${tag}-${process.pid}-${rand}`;
  }
  return path.join(os.tmpdir(), `catlink-test-aerodesk-${tag}-${process.pid}-${rand}.sock`);
}

/**
 * Simulates AeroDesk's fast-lane `daemon_loop.rs` + `dispatcher.rs` Named Pipe control channel:
 * - Rejects `hello` on control connections (`!negotiated` invariant)
 * - Strictly requires `channel === "control"`, `method === "desktop_control"`, no `caller`,
 *   and `params.action` in `["remote_hold", "remote_release"]`
 * - Sends 1 JSONL response line and closes immediately (1-RTT).
 */
async function startMockAeroDeskPipeServer(pipePath, { hang = false, onRequest = null } = {}) {
  const requests = [];
  let epoch = 1;
  const sockets = new Set();

  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const rawLine = buf.slice(0, nl).trim();
      let parsed = null;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        const errResp = { id: 0, error: { code: "protocol_error", message: "invalid json" } };
        sock.end(`${JSON.stringify(errResp)}\n`);
        return;
      }
      requests.push({ receivedAtMs: Date.now(), frame: parsed });
      if (typeof onRequest === "function") {
        try {
          onRequest(parsed);
        } catch {}
      }
      if (hang) {
        return;
      }
      if (parsed.method === "hello") {
        sock.end(`${JSON.stringify({ id: parsed.id ?? 0, error: { code: "protocol_error", message: "hello forbidden on control channel" } })}\n`);
        return;
      }
      if (
        parsed.channel !== "control" ||
        parsed.method !== "desktop_control" ||
        parsed.caller !== undefined ||
        !["remote_hold", "remote_release"].includes(parsed.params?.action)
      ) {
        sock.end(`${JSON.stringify({ id: parsed.id ?? 0, error: { code: "protocol_error", message: "invalid control frame" } })}\n`);
        return;
      }
      epoch += 1;
      const resp = {
        id: parsed.id,
        result: {
          ok: true,
          action: parsed.params.action,
          state: parsed.params.action === "remote_hold" ? "user_takeover" : "idle",
          control_epoch: epoch,
        },
      };
      sock.end(`${JSON.stringify(resp)}\n`);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipePath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    requests,
    async close() {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
      await new Promise((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32") {
        await fs.unlink(pipePath).catch(() => {});
      }
    },
  };
}

/**
 * Probes a Windows manual-reset Named Event via .NET `EventWaitHandle.TryOpenExisting` + `WaitOne(0)`,
 * matching AeroDesk `remote_guard.rs::probe_named_remote_event` semantics without mutating the event.
 */
async function probeWin32NamedEvent(eventName) {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$name = $env:CATLINK_PROBE_EVENT",
    "$ev = $null",
    "if ([System.Threading.EventWaitHandle]::TryOpenExisting($name, [ref]$ev)) {",
    "  try {",
    "    $sig = $ev.WaitOne(0)",
    "    if ($sig) { Write-Output 'SIGNALED' } else { Write-Output 'NONSIGNALED' }",
    "  } finally {",
    "    $ev.Dispose()",
    "  }",
    "} else {",
    "  Write-Output 'MISSING'",
    "}",
  ].join("\n");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
    {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
      env: { ...process.env, CATLINK_PROBE_EVENT: eventName },
    }
  );
  return String(stdout ?? "").trim().split(/\r?\n/).pop();
}

function createFakeHost({
  activeStream = false,
  onStartPrivacy = null,
} = {}) {
  let installed = true;
  let running = false;
  let streamActive = Boolean(activeStream);
  const events = [];

  return {
    state: {
      setRunning: (v) => { running = Boolean(v); },
      setStreamActive: (v) => { streamActive = Boolean(v); },
      getRunning: () => running,
      getEvents: () => events,
    },
    apolloPorts: {
      https: 47984,
      http: 47989,
      web: 47990,
      rtsp: 48010,
      video_udp: 47998,
      control_udp: 47999,
      audio_udp: 48000,
    },
    resetForStart() {},
    isApolloInstalled: () => installed,
    getLanIps: () => ["198.51.100.20"],
    async getHostCapabilities() {
      return {
        hostname: "TEST-HANDOFF-HOST",
        os: "Windows 10",
        sudovda_installed: false,
        displays: [{ id: "\\\\.\\DISPLAY1", primary: true, width: 1920, height: 1080, refresh_hz: 60, x: 0, y: 0 }],
        gpus: ["Test GPU"],
        gpu_encoders: ["nvenc"],
      };
    },
    async getWallpaperThumbnail() {
      return null;
    },
    async readClipboardText() {
      return "";
    },
    async writeClipboardText() {},
    async getApolloStatus() {
      return { installed, running, http_ready: running, web_ready: running, ports: this.apolloPorts };
    },
    async listApolloApps() {
      return [{ name: "Desktop", uuid: "app-1", virtual_display: false }];
    },
    async isClientPaired() {
      return true;
    },
    async ensureApolloRunning() {
      const launched = !running;
      running = true;
      return { installed: true, running: true, http_ready: true, web_ready: true, launched, ports: this.apolloPorts };
    },
    async pairApolloPin({ pin }) {
      return { accepted: /^\d{4}$/.test(String(pin ?? "")), status_code: 200, message: "paired" };
    },
    async stopApollo() {
      running = false;
      return { stopped: true, via: "mock" };
    },
    async hasActiveApolloStream() {
      return streamActive;
    },
    async startPrivacyCurtain() {
      events.push("start_privacy_curtain");
      onStartPrivacy?.();
      return {
        ok: true,
        isActive: () => true,
        async stop() {},
        killSync() {},
      };
    },
    close() {},
  };
}

test("AeroDeskHandoff: frame builder, 1-RTT direct Named Pipe protocol, offline ENOENT fast-path & hang timeout", async () => {
  assert.equal(formatAeroDeskPipePath(1), "\\\\.\\pipe\\AeroDesk.v1.s1");
  const holdLine = buildAeroDeskControlFrame("remote_hold", { reason: "catlink_remote_session:rsess_1" });
  assert.equal(holdLine.endsWith("\n"), true);
  assert.equal(holdLine.split("\n").length, 2);
  const holdObj = JSON.parse(holdLine);
  assert.deepEqual(holdObj, {
    id: 1,
    method: "desktop_control",
    params: { action: "remote_hold", reason: "catlink_remote_session:rsess_1" },
    channel: "control",
  });
  assert.equal("caller" in holdObj, false);

  // 1. Live mock AeroDesk Named Pipe: 1-RTT hold & release with zero `hello`
  const pipePath = makeIsolatedPipePath("proto");
  const server = await startMockAeroDeskPipeServer(pipePath);
  try {
    const t0 = Date.now();
    const holdRes = await sendAeroDeskControl("remote_hold", {
      pipePath,
      reason: "catlink_remote_session:s1",
      timeoutMs: 400,
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(holdRes.delivered, true);
    assert.equal(holdRes.ok, true);
    assert.equal(holdRes.response?.result?.action, "remote_hold");
    assert.equal(holdRes.response?.result?.state, "user_takeover");
    assert.ok(elapsedMs < 350, `Expected fast 1-RTT pipe handshake, got ${elapsedMs}ms`);

    const relRes = await sendAeroDeskControl("remote_release", {
      pipePath,
      reason: "session_stopped",
      timeoutMs: 400,
    });
    assert.equal(relRes.delivered, true);
    assert.equal(relRes.ok, true);
    assert.equal(relRes.response?.result?.action, "remote_release");
    assert.equal(relRes.response?.result?.state, "idle");

    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].frame.method, "desktop_control");
    assert.equal(server.requests[0].frame.channel, "control");
    assert.equal(server.requests[0].frame.params.action, "remote_hold");
    assert.equal(server.requests[1].frame.params.action, "remote_release");
  } finally {
    await server.close();
  }

  // 2. Offline pipe (ENOENT) must immediately ignore with 0 retries & never throw
  const missingPipe = makeIsolatedPipePath("missing");
  const tMiss = Date.now();
  const missRes = await sendAeroDeskControl("remote_hold", { pipePath: missingPipe, timeoutMs: 400 });
  assert.equal(missRes.delivered, false);
  assert.equal(missRes.reason, "offline");
  assert.ok(Date.now() - tMiss < 150, "Offline ENOENT should return immediately without waiting for timeout");

  // 3. Hung pipe must fail-open within timeout budget without blocking remote control
  const hangPipe = makeIsolatedPipePath("hang");
  const hangServer = await startMockAeroDeskPipeServer(hangPipe, { hang: true });
  try {
    const tHang = Date.now();
    const hangRes = await sendAeroDeskControl("remote_hold", { pipePath: hangPipe, timeoutMs: 120 });
    const dt = Date.now() - tHang;
    assert.equal(hangRes.delivered, false);
    assert.equal(hangRes.reason, "timeout");
    assert.ok(dt >= 90 && dt < 450, `Expected ~120ms bounded timeout, got ${dt}ms`);
  } finally {
    await hangServer.close();
  }
});

test(
  "AeroDeskHandoff (Windows real Win32): SessionId resolution, isolated Named Event signaling, release ordering (event reset BEFORE pipe remote_release) & closeSync cleanup",
  { skip: process.platform !== "win32" },
  async () => {
    const sid = await resolveWindowsSessionId();
    assert.equal(Number.isInteger(sid) && sid >= 0, true, `Expected non-negative Windows session id, got ${sid}`);
    const tCache = Date.now();
    const sid2 = await resolveWindowsSessionId();
    assert.equal(sid2, sid);
    assert.ok(Date.now() - tCache < 20, "Cached Windows session id must return synchronously");

    const pipePath = makeIsolatedPipePath("win32-order");
    const testEventName = `Local\\CatLink.Test.RemoteSession.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    let eventHolderExitedBeforePipeRelease = null;

    let coord = null;
    const server = await startMockAeroDeskPipeServer(pipePath, {
      onRequest(frame) {
        if (frame.params?.action === "remote_release") {
          // Verify Named Event holder was ALREADY stopped before remote_release hit the pipe!
          eventHolderExitedBeforePipeRelease = coord.activeEventName === null;
        }
      },
    });

    coord = new AeroDeskHandoffCoordinator({
      enabled: true,
      pipePath,
      timeoutMs: 400,
      eventEnabled: true,
      eventNames: [testEventName],
    });

    try {
      const holdRes = await coord.hold({ reason: "win32_test_hold" });
      assert.equal(holdRes.delivered, true);
      assert.equal(coord.isHeld, true);

      // Wait for async Named Event holder to initialize and assert real kernel signaled state
      const ready = await coord.eventHolderReadyPromise;
      assert.equal(ready?.ok, true, "Real Win32 EventWaitHandle holder should become ready");
      assert.equal(ready?.name, testEventName);
      assert.equal(await probeWin32NamedEvent(testEventName), "SIGNALED");

      // Release must stop/reset Named Event BEFORE sending remote_release on pipe
      const relRes = await coord.release({ reason: "win32_test_release" });
      assert.equal(relRes.delivered, true);
      assert.equal(coord.isHeld, false);
      assert.equal(eventHolderExitedBeforePipeRelease, true, "Named Event must be reset/closed BEFORE pipe remote_release");
      assert.equal(await probeWin32NamedEvent(testEventName), "MISSING");

      // Verify closeSync() kills Named Event immediately and sends unref'd remote_release
      await coord.hold({ reason: "win32_test_close_sync" });
      const ready2 = await coord.eventHolderReadyPromise;
      assert.equal(ready2?.ok, true);
      assert.equal(await probeWin32NamedEvent(testEventName), "SIGNALED");

      coord.closeSync({ reason: "test_shutdown" });
      // Allow OS handle teardown to settle briefly
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(await probeWin32NamedEvent(testEventName), "MISSING");
      assert.equal(
        server.requests.filter((r) => r.frame.params?.action === "remote_release").length >= 2,
        true,
        "closeSync should fire best-effort remote_release when pipe hold was active"
      );
    } finally {
      coord.closeSync();
      await server.close();
    }
  }
);

test("CatLinkRemoteControl lifecycle integration: safe default isolation, warmup/pair no-hold, prepare-before-privacy, multi-session/stream retention, timeout tolerance & proxied isolation", async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-aerodesk-handoff-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(workDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_test_aerodesk_handoff",
    machineId: "dev_test",
    clusterSecret: "test-cluster-secret-aerodesk-handoff-0123456789",
    ringStore,
  });

  // 1. Default isolation checks:
  // - Custom mock hostAdapter MUST disable real host handoff unless explicitly enabled
  const defaultMockRc = new CatLinkRemoteControl({
    pool,
    authToken: "test-auth-token-0123456789",
    hostAdapter: createFakeHost(),
    workDir,
  });
  assert.equal(defaultMockRc.aerodeskHandoff.enabled, false, "Mock hostAdapter must not hit live host AeroDesk by default");
  defaultMockRc.close();

  // - Under node --test (NODE_TEST_CONTEXT / --test), even default real RemoteHostAdapter MUST stay disabled unless explicitly opted in
  const defaultRealInTestRc = new CatLinkRemoteControl({
    pool,
    authToken: "test-auth-token-0123456789",
    workDir,
  });
  assert.equal(
    defaultRealInTestRc.aerodeskHandoff.enabled,
    false,
    "node --test must keep real AeroDesk handoff disabled by default even with real RemoteHostAdapter"
  );
  defaultRealInTestRc.close();

  // Explicit opt-out always disables handoff even without mock hostAdapter
  const optOutRc = new CatLinkRemoteControl({
    pool,
    authToken: "test-auth-token-0123456789",
    workDir,
    remoteConfig: { aerodesk_handoff_enabled: false },
  });
  assert.equal(optOutRc.aerodeskHandoff.enabled, false);
  optOutRc.close();

  // 2. Full lifecycle test against isolated mock AeroDesk Named Pipe (eventEnabled=false for deterministic speed)
  const pipePath = makeIsolatedPipePath("lifecycle");
  const orderLog = [];
  const server = await startMockAeroDeskPipeServer(pipePath, {
    onRequest(frame) {
      orderLog.push(`pipe:${frame.params?.action}`);
    },
  });

  const fakeHost = createFakeHost({
    activeStream: false,
    onStartPrivacy: () => orderLog.push("privacy:start"),
  });

  const gateway = new LocalAppGateway({
    pool,
    authToken: "test-auth-token-0123456789",
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: workDir,
    remoteHostAdapter: fakeHost,
    remoteConfig: {
      rate_limit_disabled: true,
      idle_shutdown_sec: 1,
      aerodesk_handoff_enabled: true,
      aerodesk_pipe_path: pipePath,
      aerodesk_event_enabled: false,
      aerodesk_handoff_timeout_ms: 200,
    },
  });

  const authHeaders = {
    Authorization: "Bearer test-auth-token-0123456789",
    "Content-Type": "application/json",
  };

  try {
    await gateway.start();

    // A. Warmup & Pair MUST NEVER trigger remote_hold
    const warmRes = await fetch(`${gateway.baseUrl}/api/v1/remote/session/warmup`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ttl_sec: 30 }),
    });
    assert.equal(warmRes.status, 200);

    const pairRes = await fetch(`${gateway.baseUrl}/api/v1/remote/pair`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ pin: "1234", client_name: "Test-Client" }),
    });
    assert.equal(pairRes.status, 200);
    assert.equal(server.requests.length, 0, "Warmup and pair must never send remote_hold");

    // B. Local prepare with privacy curtain MUST send remote_hold BEFORE privacy switch & 200 reply
    const prep1 = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ privacy_mode: "capture_exempt_curtain", client_name: "Phone-1" }),
      })
    ).json();
    assert.equal(prep1.ok, true);
    const sid1 = prep1.data.session_id;
    const holdIdx = orderLog.indexOf("pipe:remote_hold");
    const privIdx = orderLog.indexOf("privacy:start");
    assert.ok(holdIdx !== -1 && privIdx !== -1 && holdIdx < privIdx, `Expected remote_hold before privacy curtain, got ${JSON.stringify(orderLog)}`);

    // C. Second overlapping session: stopping first session MUST NOT release hold
    const prep2 = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ client_name: "Phone-2" }),
      })
    ).json();
    assert.equal(prep2.ok, true);
    const sid2 = prep2.data.session_id;

    const stop1 = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ session_id: sid1, immediate: true }),
      })
    ).json();
    assert.equal(stop1.ok, true);
    assert.equal(
      server.requests.filter((r) => r.frame.params?.action === "remote_release").length,
      0,
      "Must keep remote_hold while another session is active"
    );

    // D. Stopping last session while Apollo stream is STILL live MUST NOT release hold yet!
    fakeHost.state.setStreamActive(true);
    const stop2 = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ session_id: sid2, immediate: false, idle_shutdown_sec: 1 }),
      })
    ).json();
    assert.equal(stop2.ok, true);
    assert.equal(
      server.requests.filter((r) => r.frame.params?.action === "remote_release").length,
      0,
      "Must keep remote_hold while live Apollo stream is still active"
    );

    // E. Once live Apollo stream ends and another immediate stop/reclaim triggers, remote_release fires cleanly
    fakeHost.state.setStreamActive(false);
    const stopFinal = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ immediate: true }),
      })
    ).json();
    assert.equal(stopFinal.ok, true);
    assert.equal(
      server.requests.filter((r) => r.frame.params?.action === "remote_release").length,
      1,
      "Expected exactly one remote_release once all sessions and live Apollo stream are gone"
    );

    // F. Re-acquire then verify hung/unresponsive AeroDesk pipe NEVER blocks /prepare
    await server.close();
    const hangServer = await startMockAeroDeskPipeServer(pipePath, { hang: true });
    try {
      const tPrep = Date.now();
      const prepHang = await (
        await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ client_name: "Phone-HangTolerance" }),
        })
      ).json();
      const dt = Date.now() - tPrep;
      assert.equal(prepHang.ok, true, "Hung AeroDesk pipe must never fail or block /session/prepare");
      assert.ok(dt < 1_000, `Expected non-blocking /prepare under hung pipe, took ${dt}ms`);
    } finally {
      await hangServer.close();
    }
  } finally {
    await gateway.close();
    await pool.close();
    ringStore.close();
    await server.close().catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("AeroDeskHandoffCoordinator: concurrent hold/release race guards (re-acquire suppresses stale release; quick release tears down after in-flight hold)", async () => {
  const sent = [];
  let releaseFirstHold;
  let notifyFirstEntered;
  const firstHoldBlocked = new Promise((r) => {
    releaseFirstHold = r;
  });
  const firstHoldEntered = new Promise((r) => {
    notifyFirstEntered = r;
  });
  let callIndex = 0;

  const coord = new AeroDeskHandoffCoordinator({
    enabled: true,
    pipePath: "\\\\.\\pipe\\catlink-test-mock-race",
    eventEnabled: false,
    async sendControl(action) {
      callIndex += 1;
      sent.push(action);
      if (callIndex === 1) {
        notifyFirstEntered();
        await firstHoldBlocked;
      }
      return { delivered: true, ok: true, reason: "ok" };
    },
  });

  // 1. Hold #1 is actively in-flight; release #2 arrives and is immediately superseded by hold #3.
  const p1 = coord.hold({ reason: "s1" });
  await firstHoldEntered;
  const p2 = coord.release({ reason: "s1_stop" });
  const p3 = coord.hold({ reason: "s2_reacquire" });

  releaseFirstHold();
  await Promise.all([p1, p2, p3]);

  // Superseded release #2 MUST NOT emit remote_release between hold #1 and hold #3.
  assert.equal(coord.isHeld, true);
  assert.deepEqual(sent, ["remote_hold", "remote_hold"]);

  await coord.release({ reason: "final_idle" });
  assert.equal(coord.isHeld, false);
  assert.deepEqual(sent, ["remote_hold", "remote_hold", "remote_release"]);

  // 2. Same-tick hold -> release collapses cleanly without emitting a stale remote_hold after release.
  const sent2 = [];
  const coord2 = new AeroDeskHandoffCoordinator({
    enabled: true,
    pipePath: "\\\\.\\pipe\\catlink-test-mock-race-2",
    eventEnabled: false,
    async sendControl(action) {
      sent2.push(action);
      return { delivered: true, ok: true, reason: "ok" };
    },
  });
  const h = coord2.hold({ reason: "ephemeral" });
  const r = coord2.release({ reason: "cancelled_immediately" });
  await Promise.all([h, r]);
  assert.equal(coord2.isHeld, false);
  assert.deepEqual(sent2, []);
});

test("CatLinkRemoteControl: proxied remote prepare never triggers local AeroDesk & stale-session pruning releases hold", async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-aerodesk-proxy-prune-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(workDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_test_aerodesk_proxy",
    machineId: "dev_test",
    clusterSecret: "test-cluster-secret-aerodesk-proxy-0123456789",
    ringStore,
  });

  const pipePath = makeIsolatedPipePath("proxy-prune");
  const server = await startMockAeroDeskPipeServer(pipePath);
  const fakeHost = createFakeHost({ activeStream: false });
  const rc = new CatLinkRemoteControl({
    pool,
    authToken: "test-auth-token-0123456789",
    broadcastWs: () => {},
    hostAdapter: fakeHost,
    workDir,
    remoteConfig: {
      rate_limit_disabled: true,
      session_max_idle_ms: 220,
      idle_shutdown_sec: 1,
      aerodesk_handoff_enabled: true,
      aerodesk_pipe_path: pipePath,
      aerodesk_event_enabled: false,
      aerodesk_handoff_timeout_ms: 200,
    },
  });

  let proxiedCalls = 0;
  rc.setPeerSync({
    getRemotePeer(id) {
      if (id === "dev_training") {
        return { machine_id: "training", device_id: "dev_training", active_session_count: 0 };
      }
      return null;
    },
    async callPeerRpc(_machineId, req) {
      proxiedCalls += 1;
      return { status: 200, body: { ok: true, data: { session_id: "rsess_remote_1", path: req.path } } };
    },
    patchRemoteDeviceState() {},
    broadcastLocalPresence: async () => {},
  });

  try {
    // 1. Proxied prepare targeting another machine must NOT hold local AeroDesk
    const proxiedRes = await rc.handleSessionPrepare({
      body: { device_id: "dev_training", client_name: "Phone-Proxy" },
    });
    assert.equal(proxiedRes.status, 200);
    assert.equal(proxiedCalls, 1);
    assert.equal(server.requests.length, 0, "Proxied remote prepare must not touch local AeroDesk");

    // 2. Local prepare acquires hold, then stale-session sweep releases hold automatically
    const localRes = await rc.handleSessionPrepare({
      body: { client_name: "Phone-Local-Stale" },
    });
    assert.equal(localRes.status, 200);
    assert.equal(server.requests.filter((r) => r.frame.params?.action === "remote_hold").length, 1);

    // Wait for session_max_idle_ms (220ms) + clipboard poll sweep (~80ms) to prune & release
    const deadline = Date.now() + 2_500;
    while (
      Date.now() < deadline &&
      server.requests.filter((r) => r.frame.params?.action === "remote_release").length === 0
    ) {
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(
      server.requests.filter((r) => r.frame.params?.action === "remote_release").length,
      1,
      "Stale-session pruning must release AeroDesk remote_hold once sessions reach 0 and no Apollo stream is live"
    );
  } finally {
    rc.close();
    await pool.close();
    ringStore.close();
    await server.close();
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});
