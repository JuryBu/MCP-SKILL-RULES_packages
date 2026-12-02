import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { DevinIdentityCache, discoverDevinConversations, listDevinConversationIdentities, readDevinRawConversation, resolveDevinConversation } from "../src/devin-sqlite.js";
import { devinSourceValidationRevision } from "../src/devin-source-validation.js";
import { schedulePublishedDevinIdentityVerification } from "../src/devin-identity-cache-flight.js";
import { ReadBudget } from "../src/devin-sqlite-store.js";

const sessionPrefix = "windsurf.acp.messageStore.session.acp/";
const desktopOnlyId = "a".repeat(40);
const desktopCliId = "b".repeat(40);
const cloudId = "c".repeat(40);
const oldId = "d1111111-2222-3333-4444-555555555555";
const unrelatedId = "e1111111-2222-3333-4444-555555555555";

function fixture(context: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "devin-desktop-mapping-1282-"));
    const desktop = path.join(root, "User", "acp-messages");
    const state = path.join(root, "User", "globalStorage", "state.vscdb");
    const cli = path.join(root, "sessions.db");
    fs.mkdirSync(path.dirname(state), { recursive: true });
    fs.mkdirSync(desktop, { recursive: true });
    const settings = {
        MEMORY_STORE_DEVIN_CLI_DB_PATH: cli,
        MEMORY_STORE_DEVIN_DESKTOP_ROOT: desktop,
        MEMORY_STORE_DATA_ROOT: path.join(root, "data"),
        MEMORY_STORE_WINDSURF_PB_ACTIVE_ROOT: path.join(root, "absent-pb"),
        MEMORY_STORE_WINDSURF_PB_IMPLICIT_ROOT: path.join(root, "absent-implicit"),
        MEMORY_STORE_AUTO_RECORD: "0",
        MEMORY_STORE_LIFECYCLE_ENABLED: "false",
    };
    const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
    Object.assign(process.env, settings);
    const cache = new DevinIdentityCache();
    const writers = new Set<DatabaseSync>();
    context.after(() => {
        cache.close();
        for (const writer of writers) writer.close();
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        fs.rmSync(root, { recursive: true, force: true });
    });
    function makeDesktop(id: string, withChild = false) {
        const filename = path.join(desktop, id + ".db");
        const database = new DatabaseSync(filename);
        try {
            database.exec("PRAGMA journal_mode=WAL; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE messages(position INTEGER PRIMARY KEY,kind TEXT,payload TEXT);");
            database.prepare("INSERT INTO meta VALUES ('schema_version',?), ('info',?)").run(id.length === 40 ? "6" : "5", '{"title":"Same title"}');
            database.prepare("INSERT INTO messages VALUES (1,'user_message',?)").run(JSON.stringify({
                content: [{ content: { type: "text", text: "Desktop fixture prompt" }, _meta: { "cognition.ai/clientMessageId": id } }],
            }));
            if (withChild) database.prepare("INSERT INTO messages VALUES (2,'subagent',?)").run(JSON.stringify({
                agentId: "worker", task: "Child fixture", childMessages: [{ kind: "agent_message", content: [{ content: { type: "text", text: "Child reply" } }] }],
            }));
        } finally { database.close(); }
        return filename;
    }
    function makeState() {
        const database = new DatabaseSync(state);
        writers.add(database);
        database.exec("PRAGMA journal_mode=WAL; CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB); PRAGMA wal_checkpoint(TRUNCATE);");
        return database;
    }
    function makeCli(ids: string[], messageIds: Record<string, string> = {}) {
        const database = new DatabaseSync(cli);
        try {
            database.exec("PRAGMA journal_mode=WAL; CREATE TABLE sessions(id TEXT PRIMARY KEY,main_chain_id INTEGER,last_activity_at INTEGER,title TEXT); CREATE TABLE message_nodes(session_id TEXT,node_id INTEGER,parent_node_id INTEGER,chat_message TEXT,created_at INTEGER,metadata TEXT);");
            for (const id of ids) {
                database.prepare("INSERT INTO sessions VALUES (?,1,1700000000,'Same title')").run(id);
                database.prepare("INSERT INTO message_nodes VALUES (?,1,NULL,?,1700000000,'{}')").run(id, JSON.stringify({
                    role: "user", content: "CLI fixture prompt", metadata: { is_user_input: true, extensions: { "chisel/client-message-id": messageIds[id] ?? id } },
                }));
            }
        } finally { database.close(); }
    }
    function closeWriter(database: DatabaseSync) {
        database.close();
        writers.delete(database);
    }
    return { desktop, state, cli, cache, makeDesktop, makeState, closeWriter, makeCli };
}

function mapSession(database: DatabaseSync, scope: string, sessionId: string, desktopId: string, blob = false) {
    const value = JSON.stringify({ uuid: desktopId });
    database.prepare("INSERT INTO ItemTable VALUES (?,?)").run(sessionPrefix + scope + "/" + sessionId, blob ? Buffer.from(value) : value);
}

function dbWalContent(filenames: string[]) {
    return filenames.flatMap(filename => [filename, filename + "-wal"].map(source =>
        fs.existsSync(source) ? createHash("sha256").update(fs.readFileSync(source)).digest("hex") : null));
}

test("v6 and old UUID histories list and read both IDs without accepting other scopes or same-title matches", async context => {
    const { desktop, state, cli, cache, makeDesktop, makeState, makeCli } = fixture(context);
    const deskFiles = [makeDesktop(desktopOnlyId.toUpperCase(), true), makeDesktop(desktopCliId), makeDesktop(oldId), makeDesktop(unrelatedId), makeDesktop(cloudId)];
    fs.writeFileSync(path.join(desktop, "f".repeat(39) + ".db"), "not a valid filename");
    fs.writeFileSync(path.join(desktop, "f".repeat(41) + ".db"), "not a valid filename");
    fs.mkdirSync(path.join(desktop, "f".repeat(40) + ".db"));
    const mapping = makeState();
    mapSession(mapping, "devin-cli", "glass-falcon", desktopOnlyId.toUpperCase(), true);
    mapSession(mapping, "devin-cli", "silver-otter", desktopCliId);
    mapSession(mapping, "devin-cli", "vintage-raven", oldId);
    mapSession(mapping, "devin-cloud", "remote-moose", cloudId);
    mapSession(mapping, "devin-cli-extra", "extra-moose", cloudId);
    mapSession(mapping, "devin-cli", "escape-moose", "../" + unrelatedId);
    mapSession(mapping, "devin-cli", "missing-hare", "f".repeat(40));
    makeCli(["silver-otter", "alone-bird", "shared-bird"], { "shared-bird": cloudId });
    const sources = [state, cli, ...deskFiles];
    const before = dbWalContent(sources);
    const options = { identityCache: cache };
    const fast = await discoverDevinConversations({ ...options, verifyAliases: false });
    const full = await listDevinConversationIdentities(options);
    assert.equal(fast.scannedDesktopFiles, 5);
    assert.equal(fast.conversations.length, 7);
    for (const summary of [fast.conversations, full]) {
        assert.deepEqual(summary.find(item => item.id === desktopOnlyId)?.aliases, [desktopOnlyId, "glass-falcon"]);
        assert.deepEqual(summary.find(item => item.id === desktopCliId), undefined);
        assert.deepEqual(summary.find(item => item.id === "silver-otter")?.aliases, ["silver-otter", desktopCliId]);
        assert.deepEqual(summary.find(item => item.id === oldId)?.aliases, [oldId, "vintage-raven"]);
        for (const id of [cloudId, unrelatedId, "alone-bird", "shared-bird"]) assert.deepEqual(summary.find(item => item.id === id)?.aliases, [id]);
    }
    for (const [physical, alternate, canonical, kind] of [
        [desktopOnlyId.toUpperCase(), "glass-falcon", desktopOnlyId, "devin-desktop"],
        [desktopCliId, "silver-otter", "silver-otter", "devin-cli"],
        [oldId, "vintage-raven", oldId, "devin-desktop"],
    ]) {
        for (const id of [physical, alternate]) {
            const found = await discoverDevinConversations({ ...options, verifyAliases: false, conversationIds: [id] });
            assert.deepEqual(found.conversations.map(item => item.id), [canonical]);
            const summary = await resolveDevinConversation(id, options);
            assert.equal(summary?.id, canonical);
            assert.equal(summary?.sourceKind, kind);
            assert.equal(summary?.identityEvidence, "desktop-session-map");
        }
        const byFile = await readDevinRawConversation(physical, options);
        const bySession = await readDevinRawConversation(alternate, options);
        assert.ok(byFile?.fingerprint.revision && byFile.desktopMessages.length > 0);
        assert.deepEqual(byFile.fingerprint, bySession?.fingerprint);
        assert.deepEqual(byFile.desktopMessages, bySession?.desktopMessages);
    }
    for (const id of ["remote-moose", "extra-moose", "escape-moose", "missing-hare", "../" + oldId, desktopOnlyId.slice(0, 39)]) {
        assert.equal(await resolveDevinConversation(id, options), null);
    }
    const physical = await readDevinRawConversation(desktopOnlyId.toUpperCase(), { ...options, identityMode: "physical", physicalSourceKind: "devin-desktop" });
    assert.deepEqual(physical?.summary.aliases, [desktopOnlyId]);
    assert.equal(physical?.summary.identityStatus, "pending");
    assert.deepEqual(dbWalContent(sources), before);
});

test("WAL-only remapping invalidates cached identities; duplicate claims stay separate", async context => {
    const { state, cache, makeDesktop, makeState } = fixture(context);
    const files = [makeDesktop(desktopOnlyId), makeDesktop(desktopCliId)];
    const mapping = makeState();
    mapSession(mapping, "devin-cli", "glass-falcon", desktopOnlyId);
    const options = { identityCache: cache };
    const firstRevision = devinSourceValidationRevision();
    const verifyPublished = () => schedulePublishedDevinIdentityVerification(desktopOnlyId, "fixture-generation",
        { path: files[0], revision: firstRevision }, [desktopOnlyId, "glass-falcon"]);
    assert.equal(verifyPublished().status, "pending");
    await yieldImmediate();
    assert.equal(verifyPublished().status, "verified");
    assert.equal((await readDevinRawConversation("glass-falcon", options))?.summary.canonicalId, desktopOnlyId);
    assert.equal((await readDevinRawConversation("glass-falcon", options))?.readMetrics?.identityCacheHit, true);
    mapSession(mapping, "devin-cli", "glass-falcon", desktopCliId);
    assert.notEqual(devinSourceValidationRevision(), firstRevision);
    const afterRemap = dbWalContent([state, ...files]);
    const refreshed = await readDevinRawConversation("glass-falcon", options);
    assert.equal(refreshed?.summary.canonicalId, desktopCliId);
    assert.equal(refreshed?.readMetrics?.identityCacheHit, false);
    assert.deepEqual((await resolveDevinConversation(desktopOnlyId, options))?.aliases, [desktopOnlyId]);
    assert.deepEqual(dbWalContent([state, ...files]), afterRemap);
    const refreshedFingerprint = { path: files[0], revision: devinSourceValidationRevision() };
    const verifyRefreshed = () => schedulePublishedDevinIdentityVerification(desktopOnlyId, "fixture-generation",
        refreshedFingerprint, [desktopOnlyId]);
    assert.equal(verifyRefreshed().status, "pending");
    await yieldImmediate();
    assert.equal(verifyRefreshed().status, "verified");
    mapSession(mapping, "devin-cli", "duplicate-falcon", desktopCliId);
    assert.equal(await resolveDevinConversation("glass-falcon", options), null);
    assert.equal(await resolveDevinConversation("duplicate-falcon", options), null);
    const discovered = await discoverDevinConversations({ ...options, verifyAliases: false });
    assert.ok(discovered.diagnostics.some(item => item.code === "DEVIN_ALIAS_AMBIGUOUS"));
    assert.deepEqual(discovered.conversations.find(item => item.id === desktopCliId)?.aliases, [desktopCliId]);
});

test("a Desktop ID claimed by an independent CLI row is not advertised as a mapped alias", async context => {
    const { cache, makeDesktop, makeState, makeCli } = fixture(context);
    makeDesktop(desktopOnlyId);
    const mapping = makeState();
    mapSession(mapping, "devin-cli", "glass-falcon", desktopOnlyId);
    makeCli([desktopOnlyId, "glass-falcon"]);
    const options = { identityCache: cache };
    const discovered = await discoverDevinConversations({ ...options, verifyAliases: false });
    assert.ok(discovered.diagnostics.some(item => item.code === "DEVIN_ALIAS_AMBIGUOUS"));
    assert.deepEqual(discovered.conversations.find(item => item.id === "glass-falcon")?.aliases, ["glass-falcon"]);
    assert.deepEqual((await readDevinRawConversation("glass-falcon", options))?.summary.aliases, ["glass-falcon"]);
    await assert.rejects(resolveDevinConversation(desktopOnlyId, options), { code: "DEVIN_ALIAS_AMBIGUOUS" });
    const physical = await resolveDevinConversation(desktopOnlyId, { ...options, identityMode: "physical", physicalSourceKind: "devin-desktop" });
    assert.equal(physical?.sourceKind, "devin-desktop");
});

test("host list, tail and child lookup use mapped IDs; closed WAL-mode sources acquire no WAL", async context => {
    const { state, cache, makeDesktop, makeState, closeWriter } = fixture(context);
    const filename = makeDesktop(desktopOnlyId, true);
    const mapping = makeState();
    mapSession(mapping, "devin-cli", "glass-falcon", desktopOnlyId);
    closeWriter(mapping);
    const { createBinaryHostReader, listBinaryHostConversations, corpusProjectionIdentityMatches } = await import("../src/conversation-host-binary.js");
    const options = { devinOptions: { identityCache: cache } };
    const control = { isCancelled: () => false };
    const before = dbWalContent([state, filename]);
    const { conversations } = await listBinaryHostConversations("windsurf", { conversationIds: ["glass-falcon"] }, control, options);
    assert.deepEqual(conversations.map(item => item.id), [desktopOnlyId]);
    const reader = createBinaryHostReader("windsurf", options);
    const snapshot = await reader.read(conversations[0], { lastRounds: 1 }, control);
    assert.equal(snapshot.conversation.id, desktopOnlyId);
    assert.equal(snapshot.roundNumbering, "relative");
    assert.equal((await reader.read(conversations[0], undefined, control)).revision, snapshot.revision);
    assert.equal(corpusProjectionIdentityMatches(snapshot.conversation, { ...conversations[0], id: "glass-falcon", canonicalId: "glass-falcon" }), true);
    assert.equal(corpusProjectionIdentityMatches(snapshot.conversation, { ...conversations[0], id: desktopOnlyId.toUpperCase(), canonicalId: desktopOnlyId.toUpperCase() }), true);
    const children = await listBinaryHostConversations("windsurf", { conversationIds: ["glass-falcon--subagent-worker"] }, control, options);
    const child = children.conversations.find(item => item.isChildThread);
    assert.equal(child?.id, desktopOnlyId + "--subagent-worker");
    assert.ok(child?.aliases?.includes("glass-falcon--subagent-worker"));
    assert.deepEqual(dbWalContent([state, filename]), before);
    assert.ok([state, filename].every(source => !fs.existsSync(source + "-wal")));
});

test("byte budget errors report cumulative attempted bytes and skip oversized map values", async context => {
    const { cache, makeDesktop, makeState, makeCli } = fixture(context);
    const budget = new ReadBudget({ maxBytes: 11 });
    await budget.take(8);
    await assert.rejects(budget.take(4), { code: "DEVIN_BYTE_BUDGET", message: /maxBytes=11 bytes \(attempted 12 bytes\)/u });
    makeDesktop(desktopOnlyId);
    const mapping = makeState();
    mapping.prepare("INSERT INTO ItemTable VALUES (?,?)").run(sessionPrefix + "devin-cli/huge-otter", "x".repeat(32 * 1024));
    makeCli(["alone-bird"]);
    const discovered = await discoverDevinConversations({ identityCache: cache, verifyAliases: false, maxBytes: 4096 });
    assert.ok(discovered.conversations.some(item => item.id === "alone-bird"));
    assert.ok(discovered.conversations.some(item => item.id === desktopOnlyId));
    assert.ok(discovered.diagnostics.some(item => item.code === "DEVIN_BYTE_BUDGET" && /maxBytes=4096 bytes \(attempted \d+ bytes\)/u.test(item.message)));
});
