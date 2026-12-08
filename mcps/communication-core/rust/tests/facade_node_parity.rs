use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

#[test]
#[ignore = "uses the existing communication-core Node dependencies and real local MCP SDK"]
fn node_sdk_and_isolated_core_parity() {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut child = Command::new("node")
        .args(["--input-type=module", "-"])
        .current_dir(workspace)
        .env("SYNTHETIC_RUST_FACADE_EXE", env!("CARGO_BIN_EXE_comm-core"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run the installed Node MCP contract suite");
    child
        .stdin
        .take()
        .expect("pipe the test script")
        .write_all(PARITY_SUITE.as_bytes())
        .expect("feed the Node test driver");
    let output = child
        .wait_with_output()
        .expect("read the Node test results");
    print!("{}", String::from_utf8_lossy(&output.stdout));
    eprint!("{}", String::from_utf8_lossy(&output.stderr));
    assert!(
        output.status.success(),
        "isolated Node/Rust facade comparison failed"
    );
}

const PARITY_SUITE: &str = r#"
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CommunicationCore } from "./src/core.mjs";
import { MessageStore } from "./src/store.mjs";
import { MockAdapter } from "./src/adapters/mock.mjs";
import { createMcpHttpServer, listCommunicationToolDefinitions } from "./src/mcp-server.mjs";
import { FACADE_INSTRUCTIONS } from "./src/mcp-stdio-facade.mjs";

const devices = {
    self: { machine_id: "isolated", host: "codex", surface: "desktop", conversation_id: "facade-test-sender" },
    peer: { machine_id: "isolated", host: "antigravity", surface: "desktop", conversation_id: "facade-test-receiver" },
};
const shortCaller = { host: "codex", conversation_id: devices.self.conversation_id };
const toolList = "communication_list_conversations";
const toolSend = "communication_send_message";
const toolContacts = "communication_contacts";
const features = { includeContacts: true, includeMultiRecipient: true, includeBoard: true, includeEvents: true };
const exe = process.env.SYNTHETIC_RUST_FACADE_EXE;
const timeout = { timeout: 15_000 };
const probeToken = "synthetic-facade-test-token-0";
const placeholder = "SYNTHETIC_TEST_ONLY_NOT_A_REAL_SECRET";

async function writeJson(file, value) {
    await writeFile(file, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
}

async function fixture(context, scoped = false) {
    const parent = await realpath(tmpdir());
    const prefix = "comm-rust-facade-门面 test-";
    const root = await mkdtemp(join(parent, prefix));
    const closers = [];
    context.after(async () => {
        try {
            for (const close of closers.reverse()) await close();
        } finally {
            const owned = await realpath(root);
            assert.equal(dirname(owned), parent);
            assert.ok(basename(owned).startsWith(prefix));
            await rm(owned, { recursive: true });
        }
    });
    const endpointFile = join(root, "endpoint.json");
    const endpoint = {
        version: 1, state: "listening", owner_id: "fixture-lease-1", pid: process.pid,
        endpoint_file: endpointFile, config_path: join(root, "unused.json"), state_dir: root,
        started_at: "2026-12-08T12:00:00Z", url: "http://127.0.0.1:1/mcp",
    };
    const profiles = Object.values(devices).map((identity, index) => ({
        endpoint_file: endpointFile, identity, token: "synthetic-facade-test-token-" + index,
    }));
    if (scoped) {
        const { conversation_id: ignored, ...scope } = devices.self;
        profiles[0].identity = { ...scope, conversation_id: "*" };
        profiles[0].caller_scope = scope;
    }
    const profileFiles = profiles.map((profile, index) => join(root, "profile-" + index + ".json"));
    const registryFile = join(root, "registry.json");
    const registry = { version: 1, connections: profileFiles.map(connection_file => ({ connection_file })) };
    await writeJson(endpointFile, endpoint);
    for (const [index, file] of profileFiles.entries()) await writeJson(file, profiles[index]);
    await writeJson(registryFile, registry);
    return { root, endpoint, endpointFile, profiles, profileFiles, registry, registryFile, own: close => closers.push(close) };
}

function invocation(files, kind, flags = features, pin = false) {
    const env = { ...process.env, COMMUNICATION_CORE_FACADE_REGISTRY: files.registryFile };
    for (const [key, active] of [
        ["CONTACTS", flags.includeContacts], ["MULTI_RECIPIENT", flags.includeMultiRecipient],
        ["BOARD", flags.includeBoard], ["EVENTS", flags.includeEvents],
    ]) env["COMMUNICATION_CORE_FACADE_" + key] = active === true ? "1" : active || "0";
    const args = kind === "rust" ? ["facade"] : [resolve("scripts/broker-stdio.mjs")];
    if (Array.isArray(pin)) args.push(...pin);
    else if (pin) args.push("--expect-registry", files.registryFile, "--expect-connection", files.profileFiles[0]);
    return { command: kind === "rust" ? exe : process.execPath, args, env, cwd: process.cwd(), stderr: "pipe" };
}

async function attach(files, kind, flags = features, pin = false) {
    const transport = new StdioClientTransport(invocation(files, kind, flags, pin));
    const client = new Client({ name: "synthetic-sdk-client", version: "1" });
    const errors = [];
    let stderr = "";
    transport.stderr.on("data", chunk => { stderr += chunk; });
    client.onerror = error => errors.push(error);
    files.own(() => client.close());
    await client.connect(transport, { timeout: 4_000 });
    return {
        client, transport, call: (name, args, options) => client.callTool({ name, arguments: args }, undefined, { timeout: 6_000, ...options }),
        assertClean() { assert.deepEqual(errors, []); assert.equal(stderr, ""); },
    };
}

function good(value) {
    return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

function rpc(id, result) {
    return { jsonrpc: "2.0", id, result };
}

function jsonResponse(response, value) {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(value));
}

function errorCode(value) {
    return value.structuredContent?.error?.code;
}

function processMemory(pids) {
    if (process.platform !== "win32" || process.env.SYNTHETIC_MEASURE_FACADE !== "1") return;
    assert.ok(pids.every(Number.isSafeInteger));
    const counter = spawnSync("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        "Get-Process -Id " + pids.join(",") + " | Select-Object Id,PrivateMemorySize64,WorkingSet64 | ConvertTo-Json -Compress",
    ], { windowsHide: true, timeout: 3_000, encoding: "utf8" });
    assert.equal(counter.status, 0);
    const samples = JSON.parse(counter.stdout);
    return pids.map(id => {
        const item = samples.find(sample => sample.Id === id);
        return { private_bytes: item.PrivateMemorySize64, working_set_bytes: item.WorkingSet64 };
    });
}

function sampleMemory(node, rust) {
    const samples = processMemory([node.transport._process?.pid, rust.transport._process?.pid]);
    if (!samples) return;
    console.log("same synthetic tool request, isolated stdio processes:", JSON.stringify({ node: samples[0], rust: samples[1] }));
}

async function mock(files, trigger, options) {
    const entries = [];
    const errors = [];
    let sockets = 0, activeSockets = 0, peakSockets = 0;
    const socketIds = new WeakMap();
    const server = createServer(async (request, response) => {
        try {
            let body = "";
            for await (const chunk of request) body += chunk;
            if (request.method === "GET") {
                response.writeHead(405).end();
                return;
            }
            const message = JSON.parse(body);
            const record = {
                ...message, authorization: request.headers.authorization, protocol: request.headers["mcp-protocol-version"],
                session: request.headers["mcp-session-id"], socket: socketIds.get(request.socket), connection: request.headers.connection,
            };
            entries.push(record);
            assert.equal(request.method, "POST");
            assert.equal(request.url, "/mcp");
            assert.equal(request.headers["x-communication-core-shared-facade"], "1");
            assert.equal(request.headers.accept, "application/json, text/event-stream");
            if (await trigger?.(record, response)) return;
            if (record.method === "initialize") {
                response.setHeader("Mcp-Session-Id", "fixture-session");
                jsonResponse(response, rpc(record.id, {
                    protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
                }));
            } else if (record.method === "tools/call") {
                jsonResponse(response, rpc(record.id, good({ caller: record.params.arguments.caller, port: server.address().port })));
            } else {
                response.writeHead(202).end();
            }
        } catch (error) {
            errors.push(error);
            response.destroy();
        }
    });
    server.on("connection", socket => {
        socketIds.set(socket, ++sockets);
        activeSockets += 1;
        peakSockets = Math.max(peakSockets, activeSockets);
        socket.once("close", () => { activeSockets -= 1; });
    });
    if (options?.shortIdle) {
        server.maxConnections = 32;
        server.keepAliveTimeout = 1_000;
        server.keepAliveTimeoutBuffer = 0;
    }
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    files.own(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        assert.deepEqual(errors, []);
    });
    return {
        url: "http://127.0.0.1:" + server.address().port + "/mcp",
        port: server.address().port, entries, calls: () => entries.filter(item => item.method === "tools/call"),
        activeSockets: () => activeSockets, peakSockets: () => peakSockets,
    };
}

async function useEndpoint(files, peer, owner) {
    const pointer = { ...files.endpoint, url: peer.url, owner_id: owner };
    const staged = files.endpointFile + ".new";
    await writeJson(staged, pointer);
    const { rename } = await import("node:fs/promises");
    await rename(staged, files.endpointFile);
}

async function seen(predicate) {
    for (let remaining = 150; remaining > 0; remaining -= 1) {
        if (predicate()) return;
        await delay(20);
    }
    assert.fail("expected synthetic request never arrived");
}

test("Node and Rust list identical catalogs with 11, 13 and 14 tools", timeout, async context => {
    const files = await fixture(context);
    for (const [chosen, count] of [
        [{ includeEvents: "true" }, 11],
        [{ ...features, includeEvents: false }, 13],
        [features, 14],
    ]) {
        const node = await attach(files, "node", chosen);
        const rust = await attach(files, "rust", chosen);
        const [reference, candidate] = await Promise.all([node.client.listTools(), rust.client.listTools()]);
        assert.equal(candidate.tools.length, count);
        assert.deepEqual(candidate, reference);
        assert.deepEqual(candidate.tools, listCommunicationToolDefinitions(Object.fromEntries(
            Object.entries(chosen).map(([key, value]) => [key, value === true]),
        )));
        assert.equal(rust.client.getInstructions(), FACADE_INSTRUCTIONS);
        assert.deepEqual(rust.client.getServerVersion(), node.client.getServerVersion());
        assert.deepEqual(rust.client.getServerCapabilities(), node.client.getServerCapabilities());
        const child = rust.transport._process;
        assert.ok(child?.stdin);
        const exit = once(child, "exit", { signal: AbortSignal.timeout(2_500) });
        child.stdin.end();
        assert.deepEqual(await exit, [0, null]);
        await node.client.close();
        rust.assertClean();
    }
});

test("Real core keeps original ACL and dedupe through Node and Rust stdio", timeout, async context => {
    const files = await fixture(context);
    const targets = Object.values(devices).map((identity, index) => ({
        ...identity, binding_id: "fixture-binding-" + index, binding_generation: 1,
        adapter_id: "mock", capabilities: { next_model_boundary: true, when_idle: true }, evidence: "simulated",
    }));
    const principals = files.profiles.map((profile, index) => ({
        id: "fixture-principal-" + index, ...profile,
        allowed_targets: ["fixture-binding-" + (1 - index)], origin_kinds: ["agent_message"],
    }));
    const store = new MessageStore({ filePath: join(files.root, "fixture.sqlite") });
    const core = new CommunicationCore({ store, targets, principals, adapters: { mock: new MockAdapter() } });
    files.own(async () => { await core.close(); store.close(); });
    await core.start();
    const http = await createMcpHttpServer({ core, principals });
    files.own(() => http.close());
    await useEndpoint(files, http, "real-fixture-core");
    const node = await attach(files, "node");
    const rust = await attach(files, "rust");
    const [listedNode, listedRust] = await Promise.all([node.call(toolList, { caller: shortCaller }), rust.call(toolList, { caller: shortCaller })]);
    assert.deepEqual(listedRust.structuredContent, listedNode.structuredContent);
    assert.equal(listedRust.structuredContent.targets[0].conversation_id, devices.peer.conversation_id);
    sampleMemory(node, rust);
    const candidate = {
        caller: shortCaller, text: "Only for the isolated test.",
        origin: { kind: "agent_message", channel: "synthetic", source_ref: "synthetic-facade-source" },
        target: { ...devices.peer, binding_id: targets[1].binding_id, binding_generation: 1 },
        dedupe_key: "fixture-one-send", expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    const rejected = { ...candidate, target: { ...devices.self, binding_id: targets[0].binding_id, binding_generation: 1 } };
    const deniedByNode = await node.call(toolSend, rejected);
    const deniedByRust = await rust.call(toolSend, rejected);
    assert.equal(errorCode(deniedByRust), "forbidden");
    assert.deepEqual(deniedByRust, deniedByNode);
    assert.equal(deniedByRust.isError, false);
    assert.equal(deniedByRust.structuredContent.ok, false);
    const sent = await node.call(toolSend, candidate);
    assert.notEqual(sent.isError, true);
    const replayOfSameKey = await rust.call(toolSend, candidate);
    const messageId = sent.structuredContent.message.message_id;
    assert.equal(replayOfSameKey.structuredContent.duplicate, true);
    assert.equal(replayOfSameKey.structuredContent.message.message_id, messageId);
    const received = await rust.call("communication_get_message", { caller: devices.peer, message_id: messageId });
    assert.equal(received.structuredContent.message.message_id, messageId);
    assert.equal(store.getMessage(messageId).envelope.text, candidate.text);
    rust.assertClean();
});

test("Scoped calls forward only the completed caller; old and new endpoints drain independently", timeout, async context => {
    const files = await fixture(context, true);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const old = await mock(files, async (record, response) => {
        if (record.method !== "tools/call" || record.params.arguments.caller.conversation_id !== "fixture-held") return false;
        await gate;
        jsonResponse(response, rpc(record.id, good({ endpoint: "old" })));
        return true;
    });
    const next = await mock(files);
    await useEndpoint(files, old, "before");
    const rust = await attach(files, "rust");
    const fresh = { host: "codex", conversation_id: "fixture-fresh-cid" };
    const odd = { ...fresh, surface: "not-approved" };
    assert.equal(errorCode(await rust.call(toolList, { caller: odd })), "caller_unregistered");
    assert.equal(errorCode(await rust.call(toolList, { caller: { ...fresh, conversation_id: "*" } })), "invalid_input");
    assert.equal(errorCode(await rust.call(toolList, { caller: fresh, model: "not-in-tool-schema" })), "invalid_input");
    assert.equal(old.entries.length, 0);
    const saved = await rust.call(toolContacts, { caller: fresh, action: "list" });
    assert.deepEqual(saved.structuredContent.caller, fresh);
    assert.deepEqual(old.calls()[0].params.arguments.caller, { ...devices.self, conversation_id: fresh.conversation_id });
    assert.equal(old.calls()[0].authorization, "Bearer " + probeToken);
    assert.equal(old.calls()[0].session, "fixture-session");
    assert.equal(old.calls()[0].protocol, "2025-06-18");
    const held = rust.call(toolList, { caller: { ...fresh, conversation_id: "fixture-held" } });
    try {
        await seen(() => old.calls().length === 2);
        await useEndpoint(files, next, "after");
        assert.equal((await rust.call(toolList, { caller: fresh })).structuredContent.port, next.port);
        assert.equal(next.calls().length, 1);
    } finally {
        release();
    }
    assert.equal((await held).structuredContent.endpoint, "old");
    assert.equal(old.calls().length, 2);
    assert.equal(old.entries.filter(item => item.method === "initialize").length, 1);
    rust.assertClean();
});

test("Antigravity-style pins reject changed configuration before sending", timeout, async context => {
    const files = await fixture(context);
    await writeJson(files.registryFile, { version: 1, connections: [files.registry.connections[0]] });
    const server = await mock(files);
    await useEndpoint(files, server, "pinned");
    const pinned = invocation(files, "rust", features, true);
    const failure = spawnSync(pinned.command, [
        "facade", "--expect-registry", join(files.root, placeholder), "--expect-connection", files.profileFiles[0],
    ], { env: pinned.env, cwd: pinned.cwd, encoding: "utf8", timeout: 3_000, input: "" });
    assert.equal(failure.status, 1);
    assert.equal(failure.stdout, "");
    assert.match(failure.stderr, /^communication-core facade startup failed\r?\n$/);
    assert.ok(!failure.stderr.includes(placeholder));
    const rust = await attach(files, "rust", features, true);
    assert.notEqual((await rust.call(toolList, { caller: shortCaller })).isError, true);
    await writeJson(files.registryFile, files.registry);
    const refused = await rust.call(toolList, { caller: shortCaller });
    assert.equal(errorCode(refused), "facade_config_invalid");
    assert.equal(refused.isError, true);
    assert.equal(server.calls().length, 1);
    const approved = { version: 1, connections: [files.registry.connections[0]] };
    await writeFile(files.registryFile, JSON.stringify(approved).padEnd(2_049, " "));
    assert.equal(errorCode(await rust.call(toolList, { caller: shortCaller })), "facade_config_invalid");
    assert.equal(server.calls().length, 1);
    await writeJson(files.registryFile, approved);
    assert.notEqual((await rust.call(toolList, { caller: shortCaller })).isError, true);
    assert.equal(server.calls().length, 2);
});

test("Authority is checked again after initialize before any tool request is submitted", timeout, async context => {
    const files = await fixture(context, true);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const old = await mock(files, async (record, response) => {
        if (record.method !== "initialize") return false;
        await gate;
        jsonResponse(response, rpc(record.id, {
            protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
        }));
        return true;
    });
    const next = await mock(files);
    await useEndpoint(files, old, "before-handshake");
    const rust = await attach(files, "rust");
    const loading = rust.call(toolList, { caller: shortCaller });
    try {
        await seen(() => old.entries.some(record => record.method === "initialize"));
        await useEndpoint(files, next, "changed-during-handshake");
    } finally {
        release();
    }
    const refused = await loading;
    assert.equal(errorCode(refused), "caller_unregistered");
    assert.equal(refused.isError, false);
    assert.equal(old.calls().length, 0);
    assert.equal(next.calls().length, 0);
    assert.equal((await rust.call(toolList, { caller: shortCaller })).structuredContent.port, next.port);
});

test("Cancelling an initialize waiter does not cancel another caller or submit the cancelled tool", timeout, async context => {
    const files = await fixture(context, true);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const server = await mock(files, async (record, response) => {
        if (record.method !== "initialize") return false;
        await gate;
        jsonResponse(response, rpc(record.id, {
            protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
        }));
        return true;
    });
    await useEndpoint(files, server, "waiters");
    const rust = await attach(files, "rust");
    const cancel = new AbortController();
    const cancelled = assert.rejects(rust.call(toolList, { caller: shortCaller }, { signal: cancel.signal }));
    let remaining;
    try {
        await seen(() => server.entries.some(record => record.method === "initialize"));
        remaining = rust.call(toolList, { caller: { ...shortCaller, conversation_id: "fixture-waiter" } });
        cancel.abort();
        await cancelled;
        assert.equal(server.calls().length, 0);
    } finally {
        release();
        cancel.abort();
    }
    assert.equal((await remaining).structuredContent.caller.conversation_id, "fixture-waiter");
    assert.equal(server.entries.filter(record => record.method === "initialize").length, 1);
    assert.equal(server.calls().length, 1);
    assert.equal(server.entries.filter(record => record.method === "notifications/cancelled").length, 0);
});

test("Cancelling one overlapping call sends only its own upstream request ID", timeout, async context => {
    const files = await fixture(context, true);
    let releaseCancelled, releaseKept;
    const firstGate = new Promise(resolve => { releaseCancelled = resolve; });
    const secondGate = new Promise(resolve => { releaseKept = resolve; });
    const server = await mock(files, async (record, response) => {
        if (record.method !== "tools/call") return false;
        const caller = record.params.arguments.caller;
        await (caller.conversation_id === "fixture-cancel" ? firstGate : secondGate);
        if (!response.destroyed) jsonResponse(response, rpc(record.id, good({ caller })));
        return true;
    });
    await useEndpoint(files, server, "cancel-test");
    const rust = await attach(files, "rust");
    const cancel = new AbortController();
    const cancelled = assert.rejects(
        rust.call(toolList, { caller: { ...shortCaller, conversation_id: "fixture-cancel" } }, { signal: cancel.signal }),
    );
    let kept;
    try {
        await seen(() => server.calls().length === 1);
        kept = rust.call(toolList, { caller: { ...shortCaller, conversation_id: "fixture-kept" } });
        await seen(() => server.calls().length === 2);
        cancel.abort("synthetic cancellation");
        await cancelled;
        await seen(() => server.entries.some(record => record.method === "notifications/cancelled"));
        const cancels = server.entries.filter(record => record.method === "notifications/cancelled");
        assert.equal(cancels.length, 1);
        assert.equal(cancels[0].params.requestId, server.calls()[0].id);
        assert.notEqual(cancels[0].params.requestId, server.calls()[1].id);
        assert.equal(server.entries.filter(record => record.method === "initialize").length, 1);
        releaseKept();
        assert.equal((await kept).structuredContent.caller.conversation_id, "fixture-kept");
    } finally {
        releaseCancelled();
        releaseKept();
        cancel.abort();
    }
    await cancelled;
});

test("Streamed result, lost response, 202, 404 and redirect never replay a tool POST", timeout, async context => {
    const files = await fixture(context);
    const unapproved = await mock(files);
    const server = await mock(files, async (record, response) => {
        if (record.method !== "tools/call") return false;
        if (record.params.name === toolList) {
            const result = rpc(record.id, good({ message: "分帧结果" }));
            response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
            response.write(": heartbeat\r");
            await delay(10);
            response.write("\n\r\nid: fixture-0\r\n\r\nevent: message\r\ndata: " + JSON.stringify(result) + "\r\n\r");
            await delay(10);
            response.end("\n");
        } else if (record.params.name === toolSend) {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.write('{"jsonrpc":"2.0","partial":"' + placeholder);
            await delay(5);
            response.destroy();
        } else if (record.params.name === "communication_get_status") {
            response.writeHead(202, { "Content-Type": "application/json" });
            response.end(JSON.stringify(rpc(record.id, good({ notAnActualReceipt: true }))));
        } else if (record.params.name === "communication_get_message") {
            response.writeHead(404);
            response.end(placeholder);
        } else {
            response.writeHead(302, { Location: unapproved.url });
            response.end(placeholder);
        }
        return true;
    });
    await useEndpoint(files, server, "stream-and-error");
    const rust = await attach(files, "rust");
    assert.equal((await rust.call(toolList, { caller: shortCaller })).structuredContent.message, "分帧结果");
    const dropped = await rust.call(toolSend, {
        caller: shortCaller, text: "One synthetic tool POST.", target: devices.peer, dedupe_key: "fixture-no-replay",
    });
    assert.equal(errorCode(dropped), "core_call_failed");
    assert.equal(dropped.isError, true);
    assert.ok(!JSON.stringify(dropped).includes(placeholder));
    assert.equal(server.calls().filter(record => record.params.name === toolSend).length, 1);
    for (const [name, args] of [
        ["communication_get_status", { caller: shortCaller, ...devices.peer }],
        ["communication_get_message", { caller: shortCaller, message_id: "fixture-original" }],
    ]) {
        const failure = await rust.call(name, args);
        assert.equal(errorCode(failure), "core_call_failed");
        assert.equal(failure.isError, true);
        assert.ok(!JSON.stringify(failure).includes(placeholder));
        assert.equal(server.calls().filter(record => record.params.name === name).length, 1);
    }
    const redirected = await rust.call(toolContacts, { caller: shortCaller, action: "list" });
    assert.equal(errorCode(redirected), "core_call_failed");
    assert.equal(redirected.isError, true);
    assert.equal(unapproved.entries.length, 0);
    assert.equal(server.calls().filter(record => record.params.name === toolContacts).length, 1);
});

test("Disabled tools and malformed JSON-RPC envelopes do not reach the core", timeout, async context => {
    const files = await fixture(context);
    const server = await mock(files);
    await useEndpoint(files, server, "input-test");
    const rust = await attach(files, "rust", { ...features, includeEvents: false });
    const disabled = await rust.call("communication_events", { caller: shortCaller, action: "list" });
    assert.equal(errorCode(disabled), "invalid_input");
    assert.equal(server.entries.length, 0);

    const config = invocation(files, "rust");
    const child = spawn(config.command, config.args, { env: config.env, cwd: config.cwd, stdio: ["pipe", "pipe", "pipe"] });
    files.own(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const ending = once(child, "exit");
        child.kill();
        await ending;
    });
    const output = createInterface({ input: child.stdout });
    const lines = output[Symbol.asyncIterator]();
    const validPayload = { name: toolSend, arguments: { caller: shortCaller, target: devices.peer, text: "Synthetic only." } };
    const inputs = [
        { jsonrpc: "2.0", id: 30, method: "tools/call", params: validPayload, extra: true },
        { jsonrpc: "2.0", id: 31, method: "tools/call", params: { ...validPayload, _meta: "not-an-object" } },
        { jsonrpc: "2.0", id: 32, method: "tools/call", params: { ...validPayload, task: { ttl: "not-a-number" } } },
        { jsonrpc: "2.0", id: 33, method: "tools/call", params: { ...validPayload, _meta: { progressToken: 1.2 } } },
    ];
    for (const [index, request] of inputs.entries()) {
        child.stdin.write(JSON.stringify(request) + "\n");
        const item = await lines.next();
        assert.equal(item.done, false);
        const reply = JSON.parse(item.value);
        assert.equal(reply.error.code, index === 0 ? -32600 : -32602);
        assert.equal(reply.result, undefined);
    }
    const exit = once(child, "exit", { signal: AbortSignal.timeout(2_500) });
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
    assert.equal(server.entries.length, 0);
});

test("One-second Core keepalive and idle gaps leave no reusable sockets", timeout, async context => {
    const files = await fixture(context);
    const server = await mock(files, undefined, { shortIdle: true });
    await useEndpoint(files, server, "short-idle");
    const rust = await attach(files, "rust");
    for (let round = 0; round < 2; round += 1) {
        if (round) await delay(1_650);
        const receipt = await rust.call(toolList, { caller: shortCaller });
        assert.equal(receipt.structuredContent.port, server.port);
    }
    assert.equal(server.calls().length, 2);
    assert.equal(server.entries.filter(record => record.method === "initialize").length, 1);
    assert.ok(server.entries.every(record => record.connection === "close"));
    assert.equal(new Set(server.entries.map(record => record.socket)).size, server.entries.length);
    await seen(() => server.activeSockets() === 0);
});

test("Notifications finish draining before tools; oversized notification bodies fail before forwarding", timeout, async context => {
    const files = await fixture(context);
    let drained = false, oversized = false;
    const server = await mock(files, async (record, response) => {
        if (record.method === "tools/call") {
            jsonResponse(response, rpc(record.id, good({ drained })));
            return true;
        }
        if (record.method !== "notifications/initialized") return false;
        response.writeHead(200, { "Content-Type": "text/plain" });
        if (oversized) {
            response.end("x".repeat(65_537));
        } else {
            response.write("notice-");
            await delay(220);
            drained = true;
            response.end("done");
        }
        return true;
    });
    await useEndpoint(files, server, "drain-small");
    const rust = await attach(files, "rust");
    const small = await rust.call(toolList, { caller: shortCaller });
    assert.equal(small.structuredContent.drained, true);
    oversized = true;
    await useEndpoint(files, server, "drain-too-large");
    const rejected = await rust.call(toolList, { caller: shortCaller });
    assert.equal(errorCode(rejected), "core_connect_failed");
    assert.equal(server.calls().length, 1);
});

test("The next call replaces a failed initialize abandoned by its only waiter", timeout, async context => {
    const files = await fixture(context);
    let release, confirmFailure, tries = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const failed = new Promise(resolve => { confirmFailure = resolve; });
    const server = await mock(files, async (record, response) => {
        if (record.method !== "initialize" || ++tries !== 1) return false;
        await gate;
        response.writeHead(503);
        response.end("synthetic startup failure", confirmFailure);
        return true;
    });
    await useEndpoint(files, server, "orphaned-initialize");
    const rust = await attach(files, "rust");
    const cancel = new AbortController();
    const abandoned = assert.rejects(rust.call(toolList, { caller: shortCaller }, { signal: cancel.signal }));
    try {
        await seen(() => tries === 1);
        cancel.abort();
        await abandoned;
        await delay(100);
    } finally {
        cancel.abort();
        release();
    }
    await failed;
    await delay(140);
    const confirming = await rust.call(toolList, { caller: shortCaller });
    assert.equal(confirming.structuredContent.port, server.port);
    assert.equal(tries, 2);
    assert.equal(server.calls().length, 1);
    assert.ok(!server.entries.some(record => record.method === "notifications/cancelled"));
});

test("Either pin alone enforces the scoped registry size and encoding", timeout, async context => {
    const files = await fixture(context);
    const server = await mock(files);
    await useEndpoint(files, server, "single-pin");
    const approved = { version: 1, connections: [files.registry.connections[0]] };
    for (const [flag, file] of [["--expect-registry", files.registryFile], ["--expect-connection", files.profileFiles[0]]]) {
        await writeJson(files.registryFile, approved);
        const rust = await attach(files, "rust", features, [flag, file]);
        const before = server.calls().length;
        for (const damaged of [JSON.stringify(approved).padEnd(2_049, " "), "\ufeff" + JSON.stringify(approved)]) {
            await writeFile(files.registryFile, damaged, "utf8");
            assert.equal(errorCode(await rust.call(toolList, { caller: shortCaller })), "facade_config_invalid");
        }
        assert.equal(server.calls().length, before);
        await writeJson(files.registryFile, approved);
        assert.equal((await rust.call(toolList, { caller: shortCaller })).structuredContent.port, server.port);
        await rust.client.close();
    }
});

test("Canonical path pins accept the same file alias and reject retargeted registry or profile links", timeout, async context => {
    const files = await fixture(context);
    const server = await mock(files);
    await useEndpoint(files, server, "physical-pin");
    const [registryGood, registryOther, profileGood, profileOther, registryLink, profileLink] =
        ["registry approved", "registry other", "profile approved", "profile other", "registry alias", "profile alias"]
            .map(name => join(files.root, name));
    for (const directory of [registryGood, registryOther, profileGood, profileOther]) await mkdir(directory);
    for (const dir of [profileGood, profileOther]) await writeJson(join(dir, "connection.json"), files.profiles[0]);
    const approved = { version: 1, connections: [{ connection_file: join(profileLink, "connection.json") }] };
    for (const dir of [registryGood, registryOther]) await writeJson(join(dir, "registry.json"), approved);
    const kind = process.platform === "win32" ? "junction" : "dir";
    await symlink(registryGood, registryLink, kind);
    await symlink(profileGood, profileLink, kind);
    const registryFile = join(registryLink, "registry.json");
    const pinned = await attach({ ...files, registryFile }, "rust", features,
        ["--expect-registry", registryFile, "--expect-connection", join(profileGood, "connection.json")]);
    assert.equal((await pinned.call(toolList, { caller: shortCaller })).structuredContent.port, server.port);
    const retarget = async (link, expected, replacement) => {
        assert.equal(dirname(link), files.root);
        assert.equal(dirname(replacement), files.root);
        assert.equal(await realpath(link), await realpath(expected));
        assert.ok((await lstat(link)).isSymbolicLink());
        await rm(link);
        await symlink(replacement, link, kind);
    };
    await retarget(profileLink, profileGood, profileOther);
    assert.equal(errorCode(await pinned.call(toolList, { caller: shortCaller })), "facade_config_invalid");
    await retarget(profileLink, profileOther, profileGood);
    assert.equal((await pinned.call(toolList, { caller: shortCaller })).structuredContent.port, server.port);
    await retarget(registryLink, registryGood, registryOther);
    assert.equal(errorCode(await pinned.call(toolList, { caller: shortCaller })), "facade_config_invalid");
    assert.equal(server.calls().length, 2);
});

test("Ten isolated facade processes finish four waves with no idle sockets", { timeout: 30_000 }, async context => {
    const files = await fixture(context, true);
    const server = await mock(files, undefined, { shortIdle: true });
    await useEndpoint(files, server, "ten-facades");
    const facades = await Promise.all(Array.from({ length: 10 }, () => attach(files, "rust")));
    let successes = 0;
    for (let wave = 0; wave < 4; wave += 1) {
        if (wave) await delay(1_600);
        const receipts = await Promise.all(facades.map((entry, index) =>
            entry.call(toolList, { caller: { ...shortCaller, conversation_id: "fixture-load-" + index } })));
        for (const [index, receipt] of receipts.entries()) {
            assert.equal(receipt.structuredContent.caller.conversation_id, "fixture-load-" + index);
            successes += 1;
        }
    }
    assert.equal(successes, 40);
    assert.equal(server.calls().length, 40);
    assert.equal(server.entries.filter(record => record.method === "initialize").length, 10);
    assert.ok(server.entries.every(record => record.connection === "close"));
    assert.ok(server.peakSockets() <= 32);
    await seen(() => server.activeSockets() === 0);
    const samples = processMemory(facades.map(entry => entry.transport._process?.pid));
    const sum = key => samples?.reduce((value, item) => value + item[key], 0);
    console.log("ten-facade sample:", JSON.stringify({
        successes, total: 40, peak_sockets: server.peakSockets(), idle_sockets: server.activeSockets(),
        private_bytes: sum("private_bytes"), working_set_bytes: sum("working_set_bytes"),
    }));
    for (const facade of facades) facade.assertClean();
});
"#;
