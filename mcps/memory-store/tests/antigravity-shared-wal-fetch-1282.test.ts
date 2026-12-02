import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "memory-store-agy-shared-wal-1282-"));
const gui = path.join(fixtureRoot, "gui");
const cli = path.join(fixtureRoot, "cli");
const store = path.join(fixtureRoot, "store");
const prevEnv = {
    MEMORY_STORE_DATA_ROOT: process.env.MEMORY_STORE_DATA_ROOT,
    MEMORY_STORE_ANTIGRAVITY_ROOT: process.env.MEMORY_STORE_ANTIGRAVITY_ROOT,
    MEMORY_STORE_ANTIGRAVITY_CLI_ROOT: process.env.MEMORY_STORE_ANTIGRAVITY_CLI_ROOT,
    MEMORY_STORE_AUTO_RECORD: process.env.MEMORY_STORE_AUTO_RECORD,
    MEMORY_STORE_LIFECYCLE_ENABLED: process.env.MEMORY_STORE_LIFECYCLE_ENABLED,
};
process.env.MEMORY_STORE_DATA_ROOT = store;
process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = gui;
process.env.MEMORY_STORE_ANTIGRAVITY_CLI_ROOT = cli;
process.env.MEMORY_STORE_AUTO_RECORD = "0";
process.env.MEMORY_STORE_LIFECYCLE_ENABLED = "false";

const { loadConversationData } = await import("../src/conversation-bridge.ts");
const { fingerprintAntigravityLocalConversation, loadAntigravityLocalConversation } = await import("../src/antigravity-local-history.ts");
const { withAntigravitySqliteSnapshot } = await import("../src/antigravity-sqlite-snapshot.ts");
const { antigravityConversationFiles } = await import("../src/antigravity-local-sources.ts");
const { registerConversation } = await import("../src/tools/conversation.ts");

function varint(value: number): Buffer {
    const bytes: number[] = [];
    let remaining = value;
    do {
        const byte = remaining & 127;
        remaining = Math.floor(remaining / 128);
        bytes.push(remaining ? byte | 128 : byte);
    } while (remaining);
    return Buffer.from(bytes);
}

function field(number: number, value: string | Buffer): Buffer {
    const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
    return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

async function dirHashes(directory: string): Promise<Array<[string, string]>> {
    const out: Array<[string, string]> = [];
    for (const name of (await fsp.readdir(directory)).sort()) {
        const full = path.join(directory, name);
        const st = await fsp.stat(full);
        if (!st.isFile()) continue;
        const buf = await fsp.readFile(full);
        out.push([name, createHash("sha256").update(buf).digest("hex")]);
    }
    return out;
}

function createTargetConversation(id: string, userText: string, assistantText: string): { dbPath: string; walPath: string; jsonlPath: string } {
    fs.mkdirSync(path.join(gui, "conversations"), { recursive: true });
    fs.mkdirSync(path.join(gui, "brain", id, ".system_generated", "logs"), { recursive: true });
    const dbPath = path.join(gui, "conversations", `${id}.db`);
    const db = new DatabaseSync(dbPath);
    try {
        db.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_format INTEGER,step_payload BLOB); CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT)");
        db.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run(`traj-${id}`, id);
        db.prepare("INSERT INTO steps VALUES(?,?,?,?)").run(0, 14, 0, field(19, field(1, userText)));
        db.prepare("INSERT INTO steps VALUES(?,?,?,?)").run(1, 1, 0, field(20, field(1, assistantText)));
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
        db.close();
    }
    const walPath = `${dbPath}-wal`;
    fs.writeFileSync(walPath, Buffer.alloc(0));
    const jsonlPath = path.join(gui, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
    const rows = [
        { step_index: 0, type: "USER_INPUT", content: `<USER_REQUEST>${userText}</USER_REQUEST>`, created_at: "2026-12-01T00:00:00Z" },
        { step_index: 1, type: "PLANNER_RESPONSE", content: assistantText, created_at: "2026-12-01T00:00:01Z" },
    ];
    fs.writeFileSync(jsonlPath, rows.map(r => JSON.stringify(r)).join("\n") + "\n", "utf8");
    return { dbPath, walPath, jsonlPath };
}

let summaryWriter: DatabaseSync | undefined;
let targetWalWriter: DatabaseSync | undefined;
let activeTimer: NodeJS.Timeout | undefined;

try {
    fs.mkdirSync(gui, { recursive: true });
    fs.mkdirSync(cli, { recursive: true });
    summaryWriter = new DatabaseSync(path.join(gui, "conversation_summaries.db"));
    summaryWriter.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT,step_count INTEGER,last_modified_time TEXT,parent_conversation_id TEXT,agent_name TEXT,nesting_depth INTEGER)");
    const upsertSummary = summaryWriter.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?)");
    const targetId = "22222222-3333-4444-8555-666666666661";
    const otherId = "22222222-3333-4444-8555-666666666662";
    upsertSummary.run(targetId, "目标静止会话B-初始标题", JSON.stringify(["C:/ws"]), 2, "2026-12-01T00:00:00Z", "", "", 0);
    upsertSummary.run(otherId, "活跃会话A", JSON.stringify(["C:/ws"]), 1, "2026-12-01T00:00:00Z", "", "", 0);

    const target = createTargetConversation(targetId, "目标会话B原始请求", "目标会话B原始回复");

    // ===== 正例 1：活跃会话 A 持续写共享 conversation_summaries.db-wal（甚至改 B 标题）+ 反复创建/touch/删除 0 字节 <B>.db-wal =====
    let summaryTick = 0;
    const mutateUnrelated = () => {
        summaryTick += 1;
        upsertSummary.run(otherId, `活跃会话A-tick-${summaryTick}`, JSON.stringify(["C:/ws"]), summaryTick + 1, new Date().toISOString(), "", "", 0);
        upsertSummary.run(targetId, `目标静止会话B-动态标题-${summaryTick}`, JSON.stringify(["C:/ws"]), 2, "2026-12-01T00:00:00Z", "", "", 0);
        if (summaryTick % 3 === 0) {
            try { fs.unlinkSync(target.walPath); } catch {}
        } else {
            fs.writeFileSync(target.walPath, Buffer.alloc(0));
            const t = new Date(Date.now() + summaryTick * 1000);
            fs.utimesSync(target.walPath, t, t);
        }
    };
    activeTimer = setInterval(mutateUnrelated, 5);
    mutateUnrelated();

    const fpBefore = await fingerprintAntigravityLocalConversation(targetId);
    assert.ok(fpBefore?.revision, "fingerprint must exist");

    // 1a) loadConversationData(source="local", refresh=true)
    const loadedLocal = await loadConversationData("antigravity", targetId, { source: "local", refresh: true });
    assert.ok(loadedLocal);
    assert.equal(loadedLocal.sourcePartial, false, "shared summary WAL contention must not taint sourcePartial");
    assert.equal(loadedLocal.sourceCoverage?.complete, true);
    assert.ok(!(loadedLocal.sourceDiagnostics || []).some(item => item.includes("ANTIGRAVITY_METADATA_UNAVAILABLE")));
    const fpAfter = await fingerprintAntigravityLocalConversation(targetId);
    assert.equal(fpAfter?.revision, loadedLocal.cacheFingerprint?.revision, "fingerprint must match loaded cacheFingerprint under unrelated WAL churn");
    assert.equal(fpBefore.revision, fpAfter?.revision, "fingerprint must stay stable when only summary DB and 0B WAL churn");

    // 1b) 真正严格 fetch(progressive=false, background=false) 走注册工具入口
    let toolHandler: ((args: any) => Promise<any>) | undefined;
    registerConversation({
        tool: (_name: string, _desc: string, _schema: any, handler: (args: any) => Promise<any>) => { toolHandler = handler; },
    } as any);
    assert.ok(toolHandler, "conversation tool handler must register");
    const fetchResult = await toolHandler!({
        action: "fetch",
        conversationId: targetId,
        dataChain: "antigravity",
        source: "local",
        progressive: false,
        background: false,
        forceRefresh: true,
    });
    const fetchText = fetchResult?.content?.map((c: any) => c.text || "").join("\n") || "";
    assert.equal(fetchResult?.isError, undefined, `strict fetch(progressive=false, background=false) failed: ${fetchText}`);
    assert.doesNotMatch(fetchText, /source changed|ANTIGRAVITY_METADATA_UNAVAILABLE/u);
    assert.match(fetchText, /对话已抓取|已缓存|总轮次|轮|缓存/u);

    clearInterval(activeTimer);
    activeTimer = undefined;

    // ===== 正例 2：withAntigravitySqliteSnapshot 对 0B -wal 出现/touch/消失零误报且零目录污染 =====
    const snapDir = path.join(fixtureRoot, "snap-0b");
    fs.mkdirSync(snapDir, { recursive: true });
    const snapDb = path.join(snapDir, "zero-wal.db");
    const initSnap = new DatabaseSync(snapDb);
    initSnap.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY); INSERT INTO steps VALUES(42); PRAGMA wal_checkpoint(TRUNCATE)");
    initSnap.close();
    const snapWal = `${snapDb}-wal`;
    fs.writeFileSync(snapWal, Buffer.alloc(0));
    const snapFiles = [{ path: snapDb, kind: "db" as const, size: fs.statSync(snapDb).size, mtimeMs: fs.statSync(snapDb).mtimeMs, ctimeMs: fs.statSync(snapDb).ctimeMs, ino: fs.statSync(snapDb).ino }];
    let ownedSnapDir = "";
    const snapRows = await withAntigravitySqliteSnapshot({ files: snapFiles }, {}, db => {
        ownedSnapDir = path.dirname(String(db.prepare("PRAGMA database_list").get()?.file));
        // 快照期间反复 touch 和删除 0B -wal
        const future = new Date(Date.now() + 9000);
        fs.utimesSync(snapWal, future, future);
        fs.unlinkSync(snapWal);
        fs.writeFileSync(snapWal, Buffer.alloc(0));
        return db.prepare("SELECT idx FROM steps").all().map(r => r.idx);
    });
    assert.deepEqual(snapRows, [42]);
    assert.equal(fs.existsSync(ownedSnapDir), false, "snapshot temp dir must be cleaned up");

    // ===== 反例 1（防放水）：目标会话 B 自身 .db 同大小原地修改 payload（甚至还原 mtime）仍必须被指纹检出 =====
    const inplaceId = "22222222-3333-4444-8555-666666666663";
    const inplace = createTargetConversation(inplaceId, "AAAA-ORIGINAL-BODY", "BBBB-ORIGINAL-RESP");
    const inplaceFpBefore = await fingerprintAntigravityLocalConversation(inplaceId);
    assert.ok(inplaceFpBefore?.revision);
    const statBefore = fs.statSync(inplace.dbPath);
    const editDb = new DatabaseSync(inplace.dbPath);
    try {
        editDb.prepare("UPDATE steps SET step_payload = ? WHERE idx = 0").run(field(19, field(1, "ZZZZ-MUTATED!-BODY")));
        editDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
        editDb.close();
    }
    const statAfter = fs.statSync(inplace.dbPath);
    assert.equal(statAfter.size, statBefore.size, "in-place update must keep exact same file size");
    // 故意还原 mtime/atime 验证 SQLite header change counter 也能兜底检出
    fs.utimesSync(inplace.dbPath, statBefore.atime, statBefore.mtime);
    const inplaceFpAfter = await fingerprintAntigravityLocalConversation(inplaceId);
    assert.notEqual(inplaceFpAfter?.revision, inplaceFpBefore.revision, "same-size in-place target .db payload mutation must change fingerprint");

    // ===== 反例 2（防放水）：读取期间目标会话 B 自身非空 .db-wal 新增 step，必须检出 source changed =====
    const walRaceId = "22222222-3333-4444-8555-666666666664";
    const walRace = createTargetConversation(walRaceId, "目标B初始内容", "目标B初始回复");
    targetWalWriter = new DatabaseSync(walRace.dbPath);
    targetWalWriter.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    const walRaceFpBefore = await fingerprintAntigravityLocalConversation(walRaceId);
    assert.ok(walRaceFpBefore?.revision);

    // 2a) snapshot 期间从 0B WAL 变为非空写入帧 -> 必抛 source set changed 且删净临时目录
    const raceFiles = await antigravityConversationFiles({ kind: "gui", root: gui }, walRaceId);
    assert.ok(!raceFiles.some(f => f.path.endsWith("-wal")), "0B WAL should be ignored before real write");
    let raceSnapDir = "";
    await assert.rejects(
        () => withAntigravitySqliteSnapshot({ files: raceFiles }, {}, db => {
            raceSnapDir = path.dirname(String(db.prepare("PRAGMA database_list").get()?.file));
            targetWalWriter!.prepare("INSERT INTO steps VALUES(?,?,?,?)").run(2, 14, 0, field(19, field(1, "目标B真实新写入WAL")));
            return db.prepare("SELECT idx FROM steps").all();
        }),
        /source set changed/u,
    );
    assert.equal(fs.existsSync(raceSnapDir), false, "rejected snapshot temp dir must be cleaned up");

    // 2b) 非空 WAL 写入后，目标指纹必须变化；且后续再追加 WAL 帧仍必须变化
    const walRaceFpAfter1 = await fingerprintAntigravityLocalConversation(walRaceId);
    assert.notEqual(walRaceFpAfter1?.revision, walRaceFpBefore.revision, "non-empty target WAL write must change fingerprint");
    assert.ok(fs.statSync(walRace.walPath).size > 0);
    targetWalWriter.prepare("INSERT INTO steps VALUES(?,?,?,?)").run(3, 1, 0, field(20, field(1, "目标B第二条WAL追加")));
    const walRaceFpAfter2 = await fingerprintAntigravityLocalConversation(walRaceId);
    assert.notEqual(walRaceFpAfter2?.revision, walRaceFpAfter1?.revision, "subsequent target WAL append must change fingerprint");

    // 2c) loadConversationData 期间目标会话 B 自身发生真实 WAL 写入 -> 必抛 source changed
    const origStat = fsp.stat;
    let targetDbStatHits = 0;
    let injected = false;
    (fsp as any).stat = async (...args: Parameters<typeof origStat>) => {
        const res = await origStat(...args);
        if (!injected && String(args[0]) === walRace.dbPath && ++targetDbStatHits === 2) {
            injected = true;
            targetWalWriter!.prepare("INSERT INTO steps VALUES(?,?,?,?)").run(4, 14, 0, field(19, field(1, "严格读取中途目标B自身真变")));
        }
        return res;
    };
    try {
        await assert.rejects(
            () => loadConversationData("antigravity", walRaceId, { source: "local", refresh: true }),
            /source(?: set)? changed/u,
        );
        assert.equal(injected, true, "target WAL mutation must have been injected mid-read");
    } finally {
        (fsp as any).stat = origStat;
    }

    // 2d) discovery 指纹完成后、load snapshot 之前目标会话 B 自身 WAL 写入 -> bridge 两阶段必抛 source changed between discovery and readonly snapshot
    const origStat2 = fsp.stat;
    let bridgeDbStatHits = 0;
    let bridgeInjected = false;
    (fsp as any).stat = async (...args: Parameters<typeof origStat2>) => {
        const res = await origStat2(...args);
        if (!bridgeInjected && String(args[0]) === walRace.dbPath && ++bridgeDbStatHits === 3) {
            bridgeInjected = true;
            targetWalWriter!.prepare("INSERT INTO steps VALUES(?,?,?,?)").run(5, 1, 0, field(20, field(1, "两阶段快照之间目标B自身真变")));
        }
        return res;
    };
    try {
        await assert.rejects(
            () => loadConversationData("antigravity", walRaceId, { source: "local", refresh: true }),
            /source(?: set)? changed/u,
        );
        assert.equal(bridgeInjected, true, "between-stage target WAL mutation must have been injected");
    } finally {
        (fsp as any).stat = origStat2;
    }

    // 验证只读无额外污染（确保没把 snapDir 原库写坏）
    const beforeCheck = await dirHashes(snapDir);
    await loadAntigravityLocalConversation(targetId);
    assert.deepEqual(await dirHashes(snapDir), beforeCheck);

    console.log("PASS antigravity-shared-wal-fetch-1282: strict fetch resists shared summary WAL + 0B WAL churn; target in-place .db and non-empty .db-wal changes strictly detected");
} finally {
    if (activeTimer) clearInterval(activeTimer);
    try { summaryWriter?.close(); } catch {}
    try { targetWalWriter?.close(); } catch {}
    for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
