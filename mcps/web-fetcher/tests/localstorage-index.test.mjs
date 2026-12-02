import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test, { after } from "node:test";

const tempBase = path.resolve(os.tmpdir());
const root = fs.mkdtempSync(path.join(tempBase, "web-fetcher-ls-index-"));
process.env.WEB_FETCHER_PROFILE_BASE_DIR = root;

const { LOCALSTORAGE_BACKUP_FILE } = await import("../src/constants.ts");
assert.equal(path.dirname(path.resolve(LOCALSTORAGE_BACKUP_FILE)), path.resolve(root));

const {
    StorageWriteState,
    getLocalStorageForOrigin,
    invalidateLocalStorageIndex,
    isLoopbackOrigin,
    loadLocalStorageBackup,
    saveLocalStorageChangesToBackup,
    saveLocalStorageToBackup,
} = await import("../src/chrome-helper.ts");
const { BrowserAuthState } = await import("../src/browser-auth-state.ts");
const { captureBrowserStorage } = await import("../src/storage-snapshot.ts");

after(() => {
    assert.equal(path.dirname(path.resolve(root)), tempBase);
    assert.ok(path.basename(path.resolve(root)).startsWith("web-fetcher-ls-index-"));
    fs.rmSync(root, { recursive: true, force: true });
});

function removeBackupFile() {
    invalidateLocalStorageIndex();
    fs.rmSync(LOCALSTORAGE_BACKUP_FILE, { force: true });
    fs.rmSync(`${LOCALSTORAGE_BACKUP_FILE}.lock`, { force: true });
}

/**
 * 流式写入 ~65 MiB 合成 localstorage-backup.json，并精确构造多个跨越 256 KiB 块边界的：
 * - UTF-8 多字节中文与 emoji
 * - JSON 转义 \"、\\"（双反斜杠+闭合引号跨块）、\uXXXX
 * - 顶层含转义字符且跨 256 KiB 块边界的 key
 */
function createSyntheticLargeBackup(filePath) {
    const CHUNK = 256 * 1024;
    const TARGET_LOCALHOST_BYTES = 65 * 1024 * 1024;
    const fd = fs.openSync(filePath, "w");
    let offset = 0;

    const writeBuf = (buf) => {
        let written = 0;
        while (written < buf.length) {
            written += fs.writeSync(fd, buf, written, buf.length - written);
        }
        offset += buf.length;
    };
    const writeStr = (str) => writeBuf(Buffer.from(str, "utf8"));
    const padAsciiTo = (targetOffset, fillByte = 0x61) => {
        const needed = targetOffset - offset;
        assert.ok(needed >= 0, `padAsciiTo target ${targetOffset} < current offset ${offset}`);
        if (needed === 0) return;
        const block = Buffer.alloc(Math.min(needed, 64 * 1024), fillByte);
        let remaining = needed;
        while (remaining > 0) {
            const len = Math.min(remaining, block.length);
            writeBuf(len === block.length ? block : block.subarray(0, len));
            remaining -= len;
        }
    };

    try {
        // 1. 巨型 http://localhost:5173（~65 MiB），内部故意把转义与 UTF-8 卡在 256 KiB 块边界
        writeStr('{\n  "http://localhost:5173": {\n    "edge1": "');
        // 边界 1 (256 KiB): \" 跨块（\ 在 CHUNK-1，" 在 CHUNK）
        padAsciiTo(CHUNK - 1);
        writeStr('\\"after-escaped-quote');

        // 边界 2 (512 KiB): \\" 跨块（第一个 \ 在 2*CHUNK-2，第二个 \ 在 2*CHUNK-1，结束 " 在 2*CHUNK）
        padAsciiTo(2 * CHUNK - 2);
        writeStr('\\\\"');

        // 边界 3 (768 KiB): \\" 另一种切法（第一个 \ 在 3*CHUNK-1，第二个 \ 在 3*CHUNK，结束 " 在 3*CHUNK+1）
        writeStr(',\n    "edge2": "');
        padAsciiTo(3 * CHUNK - 1);
        writeStr('\\\\"');

        // 边界 4 (1024 KiB): 3 字节中文 "中" (E4 B8 AD) 和 4 字节 emoji "🚀" (F0 9F 9A 80) + \u4e2d 跨块
        writeStr(',\n    "edge3": "');
        padAsciiTo(4 * CHUNK - 1);
        writeStr("中文边界测试");
        padAsciiTo(5 * CHUNK - 2);
        writeStr("🚀emoji跨块");
        padAsciiTo(6 * CHUNK - 3);
        writeStr("\\u4e2d_unicode跨块");

        // 填充剩余体积至 ~65 MiB（纯流式复写 256 KiB Buffer，避免在测试进程堆上分配 65 MB 字符串）
        writeStr('",\n    "huge_dev_cache": "');
        const filler = Buffer.alloc(CHUNK, 0x78); // 'x'
        while (offset < TARGET_LOCALHOST_BYTES) {
            writeBuf(filler);
        }
        writeStr('"\n  },\n');

        // 2. 跨 256 KiB 块边界的外网 origin，确保精确切片可完整还原中文 + emoji + 转义符
        const nextBoundary = (Math.floor(offset / CHUNK) + 1) * CHUNK;
        const boundaryOrigin = "https://boundary-cn.example.test";
        const boundaryPrefix = `  "${boundaryOrigin}": {\n    "cn_escape": "`;
        const padBeforeOrigin = nextBoundary - offset - Buffer.byteLength(boundaryPrefix, "utf8") - 1;
        // 通过 JSON 合法空白（空格）把该 origin 内的 \" 精准推到 nextBoundary - 1
        assert.ok(padBeforeOrigin >= 0);
        padAsciiTo(offset + padBeforeOrigin, 0x20);
        writeStr(boundaryPrefix);
        assert.equal(offset, nextBoundary - 1, "expected \\\" to straddle 256 KiB boundary");
        const boundaryValPart1 = '\\"中文🚀\\\\slash\\u4e2d';
        writeStr(boundaryValPart1);
        writeStr('",\n    "trailing_backslash": "end\\\\"\n  },\n');

        // 3. 顶层 key 本身含 JSON 转义且跨越 256 KiB 块边界
        const keyBoundary = (Math.floor(offset / CHUNK) + 1) * CHUNK;
        const escapedKeyRawPrefix = '  "https://escaped-key.example.test/prefix_';
        const keyPad = keyBoundary - offset - Buffer.byteLength(escapedKeyRawPrefix, "utf8") - 1;
        assert.ok(keyPad >= 0);
        padAsciiTo(offset + keyPad, 0x20);
        writeStr(escapedKeyRawPrefix);
        assert.equal(offset, keyBoundary - 1, "expected top-level key escape to straddle 256 KiB boundary");
        writeStr('\\"中\\u0031\\\\tail": {\n    "token": "escaped-key-ok"\n  },\n');

        // 4. 常规外网 origin + 合法但非普通对象的顶层条目（数组/嵌套/原始值）
        writeStr('  "https://non-object.example.test": [1, -2.5e+3, true, false, null, {"nested": ["ok"]}],\n');
        writeStr('  "https://remote-tail.example.test": {\n    "auth_token": "tail-token-中文-\\"quoted\\"-\\\\ok",\n    "theme": "dark"\n  }\n}\n');
    } finally {
        fs.closeSync(fd);
    }

    return {
        fileSize: fs.statSync(filePath).size,
        boundaryOrigin: "https://boundary-cn.example.test",
        expectedBoundaryRecord: {
            cn_escape: '"中文🚀\\slash中',
            trailing_backslash: "end\\",
        },
        escapedTopKey: 'https://escaped-key.example.test/prefix_"中1\\tail',
        remoteOrigin: "https://remote-tail.example.test",
        expectedRemoteRecord: {
            auth_token: 'tail-token-中文-"quoted"-\\ok',
            theme: "dark",
        },
    };
}

test("65MB streaming byte-offset index: boundary escapes, O(1) misses, low RSS, lazy StorageWriteState", () => {
    removeBackupFile();
    const fixture = createSyntheticLargeBackup(LOCALSTORAGE_BACKUP_FILE);
    assert.ok(fixture.fileSize >= 65 * 1024 * 1024, `expected >= 65 MiB synthetic file, got ${fixture.fileSize}`);

    const memBefore = process.memoryUsage();
    const coldStart = performance.now();
    const remote = loadLocalStorageBackup(fixture.remoteOrigin);
    const coldMs = performance.now() - coldStart;
    assert.deepEqual(remote, fixture.expectedRemoteRecord);

    // 验证跨越 256 KiB 块边界的中文/emoji/转义值 & 跨块转义顶层 key & 非对象顶层值
    assert.deepEqual(loadLocalStorageBackup(fixture.boundaryOrigin), fixture.expectedBoundaryRecord);
    assert.deepEqual(getLocalStorageForOrigin(fixture.boundaryOrigin), fixture.expectedBoundaryRecord);
    assert.deepEqual(loadLocalStorageBackup(fixture.escapedTopKey), { token: "escaped-key-ok" });
    assert.equal(loadLocalStorageBackup("https://non-object.example.test"), null);

    // 20 次未命中查询必须走 O(1) 索引缓存（< 50ms）且不吞 65MB 内存
    const missStart = performance.now();
    for (let i = 0; i < 20; i++) {
        assert.equal(loadLocalStorageBackup(`https://miss-${i}.example.test`), null);
    }
    const missMs = performance.now() - missStart;
    const memAfterReads = process.memoryUsage();

    // 构造 StorageWriteState（包括冷索引状态）不应整份 JSON.parse 65MB 驻堆
    invalidateLocalStorageIndex();
    const stateStart = performance.now();
    const writeState = new StorageWriteState();
    const stateMs = performance.now() - stateStart;
    const memAfterState = process.memoryUsage();

    // 无变更 saveLocalStorageChangesToBackup 直接早退，不读/重写 65MB 文件
    const statBeforeNoop = fs.statSync(LOCALSTORAGE_BACKUP_FILE, { bigint: true });
    const noopStart = performance.now();
    const noopResult = saveLocalStorageChangesToBackup(
        fixture.remoteOrigin,
        fixture.expectedRemoteRecord,
        fixture.expectedRemoteRecord,
    );
    const noopMs = performance.now() - noopStart;
    const statAfterNoop = fs.statSync(LOCALSTORAGE_BACKUP_FILE, { bigint: true });

    assert.deepEqual(noopResult, { acceptedValues: {}, rejectedKeys: [] });
    assert.equal(statAfterNoop.ino, statBeforeNoop.ino);
    assert.equal(statAfterNoop.mtimeNs, statBeforeNoop.mtimeNs);

    // 通过 writeState 执行无变更保存也不应把 65MB 塞入内存
    assert.equal(writeState.saveLocalStorage(fixture.remoteOrigin, fixture.expectedRemoteRecord, 5000), 2);

    const rssDeltaMb = (memAfterState.rss - memBefore.rss) / (1024 * 1024);
    const heapDeltaMb = (memAfterState.heapUsed - memBefore.heapUsed) / (1024 * 1024);
    console.log(
        `[localstorage-index benchmark] file=${(fixture.fileSize / (1024 * 1024)).toFixed(2)} MiB`
        + ` coldIndexRead=${coldMs.toFixed(2)}ms`
        + ` 20xMiss=${missMs.toFixed(2)}ms`
        + ` stateInit=${stateMs.toFixed(2)}ms`
        + ` noopCas=${noopMs.toFixed(2)}ms`
        + ` rssDelta=${rssDeltaMb.toFixed(2)} MiB`
        + ` heapDelta=${heapDeltaMb.toFixed(2)} MiB`,
    );

    assert.ok(missMs < 50, `20 missed lookups took ${missMs.toFixed(2)}ms (expected < 50ms)`);
    assert.ok(rssDeltaMb < 40, `RSS grew by ${rssDeltaMb.toFixed(2)} MiB on 65 MiB file (expected < 40 MiB)`);
    assert.ok(heapDeltaMb < 25, `Heap grew by ${heapDeltaMb.toFixed(2)} MiB on 65 MiB file (expected < 25 MiB)`);
    assert.ok(memAfterReads.heapUsed < 120 * 1024 * 1024, "heapUsed should stay bounded");

    // 实测 65 MiB 历史大文件下写入一个小 origin 的耗时与内存峰值（已知全量 JSON 重写边界，如实记录不隐藏）
    const memBeforeSmallWrite = process.memoryUsage();
    const smallWriteStart = performance.now();
    const smallOrigin = "https://small-write-on-65mb.example.test";
    assert.equal(saveLocalStorageToBackup(smallOrigin, { token: "small-update-ok" }), 1);
    const smallWriteMs = performance.now() - smallWriteStart;
    const memAfterSmallWrite = process.memoryUsage();
    assert.deepEqual(getLocalStorageForOrigin(smallOrigin), { token: "small-update-ok" });
    assert.deepEqual(getLocalStorageForOrigin(fixture.boundaryOrigin), fixture.expectedBoundaryRecord);
    console.log(
        `[localstorage-index 65MB small-write] smallWriteMs=${smallWriteMs.toFixed(2)}ms`
        + ` rssBefore=${(memBeforeSmallWrite.rss / (1024 * 1024)).toFixed(2)}MiB`
        + ` rssAfter=${(memAfterSmallWrite.rss / (1024 * 1024)).toFixed(2)}MiB`
        + ` rssDelta=${((memAfterSmallWrite.rss - memBeforeSmallWrite.rss) / (1024 * 1024)).toFixed(2)}MiB`
        + ` heapAfter=${(memAfterSmallWrite.heapUsed / (1024 * 1024)).toFixed(2)}MiB`,
    );

    removeBackupFile();
});

test("equal-length rewrite invalidation prevents stale cached reads", () => {
    removeBackupFile();
    const origin = "https://equal-length.example.test";

    // 1. 通过 saveLocalStorageToBackup 原子等长改写
    saveLocalStorageToBackup(origin, { token: "aaaa" });
    assert.deepEqual(loadLocalStorageBackup(origin), { token: "aaaa" });
    saveLocalStorageToBackup(origin, { token: "bbbb" });
    assert.deepEqual(loadLocalStorageBackup(origin), { token: "bbbb" });

    // 2. 外部进程原地等长直接覆写（连续多轮刻意冲击同时间戳滴答）
    for (let i = 0; i < 10; i++) {
        const value = String(i).repeat(4);
        fs.writeFileSync(LOCALSTORAGE_BACKUP_FILE, JSON.stringify({ [origin]: { token: value } }), "utf8");
        assert.deepEqual(loadLocalStorageBackup(origin), { token: value });
    }

    // 3. 总字节长度完全一致但内部偏移变化
    const firstPayload = '{"https://a.test":{"k":"12345"},"https://b.test":{"k":"6"}}';
    const secondPayload = '{"https://a.test":{"k":"1"},"https://b.test":{"k":"23456"}}';
    assert.equal(Buffer.byteLength(firstPayload, "utf8"), Buffer.byteLength(secondPayload, "utf8"));
    fs.writeFileSync(LOCALSTORAGE_BACKUP_FILE, firstPayload, "utf8");
    assert.deepEqual(loadLocalStorageBackup("https://a.test"), { k: "12345" });
    assert.deepEqual(loadLocalStorageBackup("https://b.test"), { k: "6" });
    fs.writeFileSync(LOCALSTORAGE_BACKUP_FILE, secondPayload, "utf8");
    assert.deepEqual(loadLocalStorageBackup("https://a.test"), { k: "1" });
    assert.deepEqual(loadLocalStorageBackup("https://b.test"), { k: "23456" });

    // 4. 等长原地改写后，旧 StorageWriteState 仍能精确检测 backup-conflict，不覆盖新值
    fs.writeFileSync(LOCALSTORAGE_BACKUP_FILE, JSON.stringify({ [origin]: { token: "aaaa" } }), "utf8");
    const olderState = new StorageWriteState();
    fs.writeFileSync(LOCALSTORAGE_BACKUP_FILE, JSON.stringify({ [origin]: { token: "bbbb" } }), "utf8");
    assert.throws(
        () => olderState.saveLocalStorage(origin, { token: "aaaa" }, 5000),
        (err) => err?.code === "backup-conflict",
    );
    assert.deepEqual(loadLocalStorageBackup(origin), { token: "bbbb" });

    // 5. 紧凑 JSON 因无关 origin 写入变为缩进格式时，未变更 origin 的 StorageWriteState 不误报冲突
    fs.writeFileSync(LOCALSTORAGE_BACKUP_FILE, '{"https://compact-a.test":{"token":"v1"}}', "utf8");
    const compactState = new StorageWriteState();
    saveLocalStorageToBackup("https://unrelated-b.test", { other: "ok" });
    assert.equal(compactState.saveLocalStorage("https://compact-a.test", { token: "v2" }, 5000), 1);
    assert.deepEqual(loadLocalStorageBackup("https://compact-a.test"), { token: "v2" });
});

test("corrupt localStorage backup preserves error semantics without overwriting file", () => {
    const corruptCases = [
        "{invalid-json",
        "[]",
        "",
        '{"https://a.test":{"k":"v"}',
        '{"https://a.test":{"k":"v",}}',
        '{"https://a.test":{"k":"bad\\x"}}',
        '{"https://a.test":{"k":"\\u123g"}}',
        '{"https://a.test":{"k":"v"}} trailing',
    ];
    for (const payload of corruptCases) {
        removeBackupFile();
        fs.writeFileSync(LOCALSTORAGE_BACKUP_FILE, payload, "utf8");
        assert.equal(loadLocalStorageBackup("https://a.test"), null);
        const state = new StorageWriteState();
        assert.throws(() => state.saveLocalStorage("https://a.test", { k: "new" }, 1000), /invalid localStorage backup/);
        assert.throws(() => saveLocalStorageChangesToBackup("https://a.test", { k: "new" }, {}), /invalid localStorage backup/);
        assert.equal(fs.readFileSync(LOCALSTORAGE_BACKUP_FILE, "utf8"), payload);
    }
});

test("isLoopbackOrigin and tiered loopback handling: auto enforces 64KB cap while explicit preserves 2MB", async () => {
    removeBackupFile();

    for (const loopback of [
        "http://localhost:5173",
        "https://localhost",
        "http://app.localhost:3000",
        "http://127.0.0.1:3000",
        "http://[::1]:5173",
        "::1",
        "[::1]",
        "http://0.0.0.0:8080",
    ]) {
        assert.equal(isLoopbackOrigin(loopback), true, `expected loopback: ${loopback}`);
    }
    for (const nonLoopback of [
        "https://remote.test",
        "https://notlocalhost.test",
        "https://localhost.evil.test",
        "file:///C:/localhost",
        "",
    ]) {
        assert.equal(isLoopbackOrigin(nonLoopback), false, `expected non-loopback: ${nonLoopback}`);
    }

    // 常规无头自动落盘：允许合乎 64 KiB 容量上限的回环小登录落盘，熔断超大本地开发缓存并返回 false 以保留原 profile
    const auth = new BrowserAuthState();
    const oversizeLoopback = "d".repeat(70 * 1024);
    const fakeContext = {
        async storageState() {
            return {
                origins: [
                    { origin: "http://localhost:5173", localStorage: [{ name: "dev_blob", value: oversizeLoopback }] },
                    { origin: "http://127.0.0.1:3000", localStorage: [{ name: "closed_page_auth", value: "small-login-ok" }] },
                    { origin: "http://[::1]:8080", localStorage: [{ name: "ipv6_dev", value: oversizeLoopback }] },
                    { origin: "http://sub.localhost:5173", localStorage: [{ name: "sub_auth", value: "small-sub-ok" }] },
                    { origin: "http://0.0.0.0:8000", localStorage: [{ name: "zero_dev", value: oversizeLoopback }] },
                    { origin: "https://remote.test", localStorage: [{ name: "session_token", value: "keep-remote" }] },
                ],
            };
        },
    };
    assert.equal(await auth.saveLocalStorage(fakeContext), false);
    assert.equal(getLocalStorageForOrigin("http://localhost:5173"), null);
    assert.deepEqual(getLocalStorageForOrigin("http://127.0.0.1:3000"), { closed_page_auth: "small-login-ok" });
    assert.equal(getLocalStorageForOrigin("http://[::1]:8080"), null);
    assert.deepEqual(getLocalStorageForOrigin("http://sub.localhost:5173"), { sub_auth: "small-sub-ok" });
    assert.equal(getLocalStorageForOrigin("http://0.0.0.0:8000"), null);
    assert.deepEqual(getLocalStorageForOrigin("https://remote.test"), { session_token: "keep-remote" });

    // 仅含小回环登录 + 仅私有恢复 marker（哪怕 marker 超大）或空项时，返回 true（真正区分空/未变与超限）
    const cleanContext = {
        async storageState() {
            return {
                origins: [
                    { origin: "http://127.0.0.1:3001", localStorage: [{ name: "small_key", value: "ok" }] },
                    { origin: "http://localhost:5174", localStorage: [{ name: "__mcp_web_fetcher_restore_revision__", value: oversizeLoopback }] },
                    { origin: "http://localhost:5175", localStorage: [] },
                ],
            };
        },
    };
    assert.equal(await auth.saveLocalStorage(cleanContext), true);
    assert.deepEqual(getLocalStorageForOrigin("http://127.0.0.1:3001"), { small_key: "ok" });
    assert.equal(getLocalStorageForOrigin("http://localhost:5174"), null);

    // 显式登录 / 恢复路径：保留回环 origin 原 2 MiB 容量上限（可写 > 64 KiB）
    const explicitMediumLoopback = "e".repeat(80 * 1024);
    assert.equal(saveLocalStorageToBackup("http://127.0.0.1:3000", { explicit_local: explicitMediumLoopback }), 1);
    assert.deepEqual(getLocalStorageForOrigin("http://127.0.0.1:3000"), {
        closed_page_auth: "small-login-ok",
        explicit_local: explicitMediumLoopback,
    });

    const state = new StorageWriteState();
    assert.equal(state.saveLocalStorage("http://localhost:5173", { explicit_state: explicitMediumLoopback }, 5000), 1);
    assert.deepEqual(getLocalStorageForOrigin("http://localhost:5173"), { explicit_state: explicitMediumLoopback });
});

test("single-origin size circuit breakers propagate failure status, retain backups, and distinguish empty/unchanged", async () => {
    removeBackupFile();
    saveLocalStorageToBackup("https://existing.test", { token: "untouched" });

    // 1. 自动路径 512 KiB 熔断：返回 false（使上层保留原 profile），同时照常保存同批合法 origin 且不损坏已有备份
    const auth = new BrowserAuthState();
    const oversizeAutoPayload = "a".repeat(520 * 1024);
    const autoContext = {
        async storageState() {
            return {
                origins: [
                    { origin: "https://oversize-auto.test", localStorage: [{ name: "big", value: oversizeAutoPayload }] },
                    { origin: "https://valid-auto.test", localStorage: [{ name: "ok", value: "saved" }] },
                ],
            };
        },
    };
    assert.equal(await auth.saveLocalStorage(autoContext), false);
    assert.equal(getLocalStorageForOrigin("https://oversize-auto.test"), null);
    assert.deepEqual(getLocalStorageForOrigin("https://valid-auto.test"), { ok: "saved" });
    assert.deepEqual(getLocalStorageForOrigin("https://existing.test"), { token: "untouched" });

    // 1b. 仅合并后超限（已有 400 KiB + 新增 200 KiB > 512 KiB）：返回 false，完整保留原有 400 KiB
    const partA = "m".repeat(400 * 1024);
    const partB = "n".repeat(200 * 1024);
    assert.equal(saveLocalStorageToBackup("https://merged-auto.test", { partA }), 1);
    const mergedAutoSaved = await auth.saveLocalStorage({
        async storageState() {
            return {
                origins: [
                    { origin: "https://merged-auto.test", localStorage: [{ name: "partB", value: partB }] },
                ],
            };
        },
    });
    assert.equal(mergedAutoSaved, false);
    assert.deepEqual(getLocalStorageForOrigin("https://merged-auto.test"), { partA });

    // 2. 显式路径 2 MiB 熔断：与真正空/未变截然区分，超限抛 origin-size-limit 或返 skippedTooLarge: true
    const oversizeExplicitPayload = "b".repeat(2 * 1024 * 1024 + 1024);
    assert.equal(saveLocalStorageToBackup("https://empty-only.test", {}), 0);
    assert.equal(
        saveLocalStorageToBackup("https://marker-only.test", { __mcp_web_fetcher_restore_revision__: oversizeExplicitPayload }),
        0,
    );
    assert.throws(
        () => saveLocalStorageToBackup("https://oversize-explicit.test", { big: oversizeExplicitPayload }),
        (err) => err?.code === "origin-size-limit",
    );
    assert.equal(getLocalStorageForOrigin("https://oversize-explicit.test"), null);

    // 仅合并后超 2 MiB（saveLocalStorageToBackup）
    const explicitPartA = "p".repeat(1500 * 1024);
    const explicitPartB = "q".repeat(700 * 1024);
    assert.equal(saveLocalStorageToBackup("https://merged-explicit.test", { partA: explicitPartA }), 1);
    assert.throws(
        () => saveLocalStorageToBackup("https://merged-explicit.test", { partB: explicitPartB }),
        (err) => err?.code === "origin-size-limit",
    );
    assert.deepEqual(getLocalStorageForOrigin("https://merged-explicit.test"), { partA: explicitPartA });

    // saveLocalStorageChangesToBackup 超限透出 skippedTooLarge: true，未变仍精确为 { acceptedValues: {}, rejectedKeys: [] }
    assert.deepEqual(
        saveLocalStorageChangesToBackup("https://oversize-cas.test", { big: oversizeExplicitPayload }, {}),
        { acceptedValues: {}, rejectedKeys: [], skippedTooLarge: true },
    );
    assert.equal(getLocalStorageForOrigin("https://oversize-cas.test"), null);
    assert.deepEqual(
        saveLocalStorageChangesToBackup("https://existing.test", { token: "untouched" }, { token: "untouched" }),
        { acceptedValues: {}, rejectedKeys: [] },
    );

    // 2b. 显式 StorageWriteState + captureBrowserStorage：单值超限与仅合并超限均标 persist-failed (origin-size-limit)，绝非 empty
    const state = new StorageWriteState();
    assert.throws(
        () => state.saveLocalStorage("https://oversize-state.test", { big: oversizeExplicitPayload }, 5000),
        (err) => err?.code === "origin-size-limit",
    );
    assert.equal(getLocalStorageForOrigin("https://oversize-state.test"), null);

    const makeMockPage = (origin, data) => ({
        url: () => `${origin}/`,
        isClosed: () => false,
        async evaluate() {
            return { origin, data };
        },
    });
    const snapshotState = new StorageWriteState();
    const snapshot = await captureBrowserStorage(
        {
            pages: () => [
                makeMockPage("https://snap-small.test", { ok: "yes" }),
                makeMockPage("https://snap-marker-only.test", { __mcp_web_fetcher_restore_revision__: oversizeExplicitPayload }),
                makeMockPage("https://snap-oversize.test", { huge: oversizeExplicitPayload }),
                makeMockPage("https://merged-explicit.test", { partA: explicitPartA, partB: explicitPartB }),
            ],
        },
        {
            saveCookies: () => 0,
            saveLocalStorage: (origin, values, budget) => snapshotState.saveLocalStorage(origin, values, budget),
        },
        { reason: "explicit-capacity-check", saveCookies: false },
    );
    const byOrigin = new Map(snapshot.originEvidence.map(entry => [entry.origin, entry]));
    assert.equal(byOrigin.get("https://snap-small.test")?.status, "saved");
    assert.equal(byOrigin.get("https://snap-marker-only.test")?.status, "empty");
    assert.equal(byOrigin.get("https://snap-oversize.test")?.status, "persist-failed");
    assert.equal(byOrigin.get("https://merged-explicit.test")?.status, "persist-failed");
    assert.ok(snapshot.issues.some(i => i.origin === "https://snap-oversize.test" && i.code === "origin-size-limit" && i.phase === "persist"));
    assert.ok(snapshot.issues.some(i => i.origin === "https://merged-explicit.test" && i.code === "origin-size-limit" && i.phase === "persist"));
    assert.deepEqual(getLocalStorageForOrigin("https://snap-small.test"), { ok: "yes" });
    assert.deepEqual(getLocalStorageForOrigin("https://merged-explicit.test"), { partA: explicitPartA });
    assert.deepEqual(getLocalStorageForOrigin("https://existing.test"), { token: "untouched" });

    // 3. 环境变量覆盖上限生效（含回环自动、外网自动、显式三档）
    const prevLoopbackEnv = process.env.WEB_FETCHER_MAX_AUTO_LOOPBACK_LOCALSTORAGE_ORIGIN_BYTES;
    const prevAutoEnv = process.env.WEB_FETCHER_MAX_AUTO_LOCALSTORAGE_ORIGIN_BYTES;
    const prevExplicitEnv = process.env.WEB_FETCHER_MAX_LOCALSTORAGE_ORIGIN_BYTES;
    try {
        process.env.WEB_FETCHER_MAX_AUTO_LOOPBACK_LOCALSTORAGE_ORIGIN_BYTES = "48";
        process.env.WEB_FETCHER_MAX_AUTO_LOCALSTORAGE_ORIGIN_BYTES = "64";
        process.env.WEB_FETCHER_MAX_LOCALSTORAGE_ORIGIN_BYTES = "128";
        const envAuth = new BrowserAuthState();
        const envSaved = await envAuth.saveLocalStorage({
            async storageState() {
                return {
                    origins: [
                        { origin: "http://127.0.0.1:4321", localStorage: [{ name: "k", value: "z".repeat(60) }] },
                        { origin: "http://127.0.0.1:4322", localStorage: [{ name: "k", value: "ok" }] },
                        { origin: "https://env-auto-blocked.test", localStorage: [{ name: "k", value: "x".repeat(80) }] },
                        { origin: "https://env-auto-ok.test", localStorage: [{ name: "k", value: "ok" }] },
                    ],
                };
            },
        });
        assert.equal(envSaved, false);
        assert.equal(getLocalStorageForOrigin("http://127.0.0.1:4321"), null);
        assert.deepEqual(getLocalStorageForOrigin("http://127.0.0.1:4322"), { k: "ok" });
        assert.equal(getLocalStorageForOrigin("https://env-auto-blocked.test"), null);
        assert.deepEqual(getLocalStorageForOrigin("https://env-auto-ok.test"), { k: "ok" });

        assert.throws(
            () => saveLocalStorageToBackup("https://env-explicit-blocked.test", { k: "y".repeat(150) }),
            (err) => err?.code === "origin-size-limit",
        );
        assert.equal(getLocalStorageForOrigin("https://env-explicit-blocked.test"), null);
        assert.equal(saveLocalStorageToBackup("https://env-explicit-ok.test", { k: "small" }), 1);
        assert.deepEqual(getLocalStorageForOrigin("https://env-explicit-ok.test"), { k: "small" });
    } finally {
        if (prevLoopbackEnv === undefined) delete process.env.WEB_FETCHER_MAX_AUTO_LOOPBACK_LOCALSTORAGE_ORIGIN_BYTES;
        else process.env.WEB_FETCHER_MAX_AUTO_LOOPBACK_LOCALSTORAGE_ORIGIN_BYTES = prevLoopbackEnv;
        if (prevAutoEnv === undefined) delete process.env.WEB_FETCHER_MAX_AUTO_LOCALSTORAGE_ORIGIN_BYTES;
        else process.env.WEB_FETCHER_MAX_AUTO_LOCALSTORAGE_ORIGIN_BYTES = prevAutoEnv;
        if (prevExplicitEnv === undefined) delete process.env.WEB_FETCHER_MAX_LOCALSTORAGE_ORIGIN_BYTES;
        else process.env.WEB_FETCHER_MAX_LOCALSTORAGE_ORIGIN_BYTES = prevExplicitEnv;
    }

    assert.deepEqual(getLocalStorageForOrigin("https://existing.test"), { token: "untouched" });
});

test("StorageWriteState failed saves (conflict / invalid origin / size limit) do not pollute previousStorage", () => {
    removeBackupFile();
    const origin = "https://no-pollute.test";
    saveLocalStorageToBackup(origin, { base_key: "v1" });

    const state = new StorageWriteState();
    // 1. 首次正常保存确立 previousStorage = { base_key: "v1" }
    assert.equal(state.saveLocalStorage(origin, { base_key: "v1" }, 5000), 1);

    // 2. 外部并发改动同 origin，导致本次含 temp_key 的保存因 backup-conflict 失败
    saveLocalStorageToBackup(origin, { base_key: "v2-external" });
    assert.throws(
        () => state.saveLocalStorage(origin, { base_key: "v1-local", temp_key: "ephemeral" }, 5000),
        (err) => err?.code === "backup-conflict",
    );

    // 3. 随后即便移除了未落盘的 temp_key，只保存原 base_key 也不应被误判为 deletion-unresolved
    saveLocalStorageToBackup(origin, { base_key: "v1" });
    assert.equal(state.saveLocalStorage(origin, { base_key: "v1" }, 5000), 1);

    // 4. 非法 origin 抛错也不污染合法 origin 状态
    assert.throws(() => state.saveLocalStorage("https://no-pollute.test/subpath", { a: "1" }, 5000));
});
