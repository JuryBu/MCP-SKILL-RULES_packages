import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "guard-checksum-1351-"));
const originalEnv = { ...process.env };
process.env.MEMORY_STORE_DATA_ROOT = path.join(workspaceRoot, "isolated");
process.env.MEMORY_STORE_AUTO_RECORD = "0";
process.env.MEMORY_STORE_GUARD_EVIDENCE_CLI_MODE = "auto";
process.env.MEMORY_STORE_GUARD_EVIDENCE_TOTAL_CHARS = "80000";

const guardTool = await import("../src/tools/stage-guard.js");
const guardEngine = await import("../src/guard-engine.js");
const guardStore = await import("../src/guard-store.js");
const { buildGuardEvidenceIndexes } = await import("../src/guard-evidence-index.js");
const { guardAttachmentSummary } = await import("../src/guard-evidence-feedback.js");
const { guardEvidenceReuseMarker, mergeGuardEvidenceReuse } = await import("../src/guard-evidence-reuse.js");
const { startBackgroundTask, waitForBackgroundTask, stableJsonHash } = await import("../src/background-tasks.js");

const client = new Client({ name: "guard-checksum-1351-client", version: "1" });
const server = new McpServer({ name: "guard-checksum-1351-server", version: "1" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
guardTool.registerStageGuard(server);
await server.connect(serverTransport);
await client.connect(clientTransport);

after(async () => {
    await client.close();
    await server.close();
    guardTool.__testSetStageGuardCheckRunner();
    guardTool.__testSetStageGuardConversationLoader();
    process.env = originalEnv;
    if (path.dirname(workspaceRoot) === os.tmpdir() && path.basename(workspaceRoot).startsWith("guard-checksum-1351-") && !fs.lstatSync(workspaceRoot).isSymbolicLink()) {
        fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
});

const writeUtf8 = (relativeName: string, content: string): string => {
    const filePath = path.join(workspaceRoot, relativeName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    return filePath;
};

const writeBytes = (relativeName: string, data: Buffer): string => {
    const filePath = path.join(workspaceRoot, relativeName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data);
    return filePath;
};

const callGuard = async (args: Record<string, unknown>): Promise<string> => {
    const result = await client.callTool({ name: "stage_guard", arguments: { dataChain: "codex", modelChain: "codex", ...args } });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return (result.content as Array<{ text: string }>).map(item => item.text).join("\n");
};

const sampleHash = (seed: string): string => crypto.createHash("sha256").update(seed).digest("hex");

test("支持标准 UTF-8 校验清单后缀、BOM、CRLF、注释、非英文文件名、Get-FileHash 与行范围，预检与检查一致", async () => {
    const supportedNames = [
        "release-bundle.sha256",
        "release-bundle.SHA256",
        "artifacts.sha256sum",
        "artifacts.sha256sums",
        "archive.sha384",
        "archive.sha512",
        "archive.sha512sum",
        "legacy.sha1",
        "legacy.md5",
    ];
    for (const fileName of supportedNames) {
        const samplePath = writeUtf8(fileName, `${sampleHash(fileName)}  sample-artifact.bin\n`);
        const autoPreview = await buildGuardEvidenceIndexes([{ path: samplePath }], { preview: true });
        assert.equal(autoPreview.items[0].ok, true, fileName);
        assert.equal(autoPreview.items[0].kind, "text", fileName);
        assert.equal(autoPreview.items[0].parser, "utf8-checksum-text", fileName);
        assert.equal(autoPreview.items[0].readStatus, "complete", fileName);
        const binaryOverride = await buildGuardEvidenceIndexes([{ path: samplePath, type: "binary" }], { preview: true });
        assert.equal(binaryOverride.items[0].ok, false, fileName);
        assert.equal(binaryOverride.items[0].kind, "binary", fileName);
    }
    const opaqueCustom = writeUtf8("opaque.custom", "plain content\n");
    const opaqueBin = writeUtf8("opaque.bin", "plain content\n");
    const opaqueIndexed = await buildGuardEvidenceIndexes([{ path: opaqueCustom }, { path: opaqueBin }], { preview: true });
    assert.equal(opaqueIndexed.items[0].kind, "binary");
    assert.equal(opaqueIndexed.items[1].kind, "binary");

    const bomContent = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from([
            "# 校验清单注释行",
            `${sampleHash("item-a")}\t发布包 (测试版)/主程序.bin`,
            `${sampleHash("item-b")} *日本語ファイル 名.zip`,
            "Algorithm       Hash                                                                   Path",
            `SHA256          ${sampleHash("item-c").toUpperCase()}       C:\\Artifacts\\样本_01.txt`,
            "",
        ].join("\r\n"), "utf8"),
    ]);
    const manifestSha256 = writeBytes("release-bom.sha256", bomContent);
    const manifestSums = writeUtf8("release-utf8.sha256sums", [
        `${sampleHash("line-1")}  first-file.txt`,
        `${sampleHash("line-2")}  中文报告-第2份.md`,
        `${sampleHash("line-3")}  third-file.json`,
        "",
    ].join("\n"));

    for (const previewFlag of [true, false]) {
        const indexed = await buildGuardEvidenceIndexes(
            [{ path: manifestSha256, label: "发布摘要清单" }, { path: manifestSums, range: "#2-3" }],
            { preview: previewFlag },
        );
        assert.equal(indexed.coverage.completeAssets, 2);
        assert.equal(indexed.coverage.unreadAssets, 0);
        const firstItem = indexed.items[0];
        assert.equal(firstItem.ok, true);
        assert.equal(firstItem.kind, "text");
        assert.equal(firstItem.ingestMode, "direct_text");
        assert.equal(firstItem.parser, "utf8-checksum-text");
        assert.equal(firstItem.sourceReadStatus, "complete");
        assert.equal(firstItem.readStatus, "complete");
        assert.equal(firstItem.truncated, false);
        assert.ok(firstItem.text.includes("发布包 (测试版)/主程序.bin"));
        assert.ok(firstItem.text.includes("日本語ファイル 名.zip"));
        assert.ok(firstItem.text.includes("未自动核对清单内所列文件的实际摘要"));
        assert.ok(!firstItem.text.includes("\uFEFF"));

        const rangedItem = indexed.items[1];
        assert.equal(rangedItem.ok, true);
        assert.equal(rangedItem.parser, "utf8-checksum-text");
        assert.equal(rangedItem.readStatus, "complete");
        assert.ok(rangedItem.text.includes("中文报告-第2份.md"));
        assert.ok(rangedItem.text.includes("third-file.json"));
        assert.ok(!rangedItem.text.includes("first-file.txt"));
    }

    const explicitBinary = await buildGuardEvidenceIndexes([{ path: manifestSha256, type: "binary" }], { preview: true });
    assert.equal(explicitBinary.items[0].ok, false);
    assert.equal(explicitBinary.items[0].kind, "binary");
    assert.equal(explicitBinary.items[0].readStatus, "unread");
    assert.ok(explicitBinary.items[0].coverageGaps.some(gap => gap.includes("当前类型 binary")));
});

test("拒绝二进制伪装、非法 UTF-8、控制字符、空文件、目录、符号链接与读中替换，显式 type=text 也不可绕过", async () => {
    const pngSpoof = writeBytes("spoof-png.sha256", Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]));
    const zipSpoof = writeBytes("spoof-zip.sha256sum", Buffer.from([
        0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0xff, 0xfe,
    ]));
    const utf16Bom = writeBytes("utf16-bom.sha256", Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00]));
    const invalidUtf8 = writeBytes("bad-utf8.sha512", Buffer.from([0x61, 0x62, 0xc0, 0xaf, 0x80, 0x0a]));
    const controlChar = writeBytes("ctrl-char.sha256", Buffer.from(`${sampleHash("ctrl")}  good\x07name.txt\n`, "utf8"));
    const deleteChar = writeBytes("del-char.sha256", Buffer.from(`${sampleHash("del")}  bad\x7fname.txt\n`, "utf8"));
    const c1CsiChar = writeBytes("c1-csi.sha256", Buffer.from(`${sampleHash("c1csi")}  bad\u009bname.txt\n`, "utf8"));
    const c1StartChar = writeBytes("c1-start.sha256", Buffer.from(`${sampleHash("c1start")}  bad\u0080name.txt\n`, "utf8"));
    const emptyFile = writeBytes("empty.sha256", Buffer.alloc(0));
    const whitespaceOnly = writeUtf8("blank.sha256", "   \r\n\t \n");
    const bomOnly = writeBytes("bom-only.sha256", Buffer.from([0xef, 0xbb, 0xbf]));
    const dirAsSha256 = path.join(workspaceRoot, "folder.sha256");
    fs.mkdirSync(dirAsSha256, { recursive: true });
    const unknownBinary = writeUtf8("custom-report.custom", "plain content inside unknown extension\n");

    const binaryCases: Array<{ filePath: string; expectedGap: string }> = [
        { filePath: pngSpoof, expectedGap: "checksum_manifest_binary:" },
        { filePath: zipSpoof, expectedGap: "checksum_manifest_binary:" },
        { filePath: utf16Bom, expectedGap: "checksum_manifest_binary:" },
        { filePath: invalidUtf8, expectedGap: "checksum_manifest_binary:" },
        { filePath: controlChar, expectedGap: "checksum_manifest_binary:" },
        { filePath: deleteChar, expectedGap: "checksum_manifest_binary:" },
        { filePath: c1CsiChar, expectedGap: "checksum_manifest_binary:" },
        { filePath: c1StartChar, expectedGap: "checksum_manifest_binary:" },
        { filePath: emptyFile, expectedGap: "checksum_manifest_empty:" },
        { filePath: whitespaceOnly, expectedGap: "checksum_manifest_empty:" },
        { filePath: bomOnly, expectedGap: "checksum_manifest_empty:" },
        { filePath: dirAsSha256, expectedGap: "需要常规文件" },
    ];

    for (const testCase of binaryCases) {
        for (const explicitType of [undefined, "text", "csv", " CSV "]) {
            for (const previewFlag of [true, false]) {
                const indexed = await buildGuardEvidenceIndexes(
                    [{ path: testCase.filePath, type: explicitType }],
                    { preview: previewFlag },
                );
                const item = indexed.items[0];
                assert.equal(item.ok, false, `${testCase.filePath} type=${explicitType} preview=${previewFlag}`);
                assert.equal(item.ingestMode, "unreadable_stub");
                assert.equal(item.readStatus, "unread");
                assert.equal(item.sourceReadStatus, "unread");
                assert.ok(
                    item.coverageGaps.some(gap => gap.includes(testCase.expectedGap)),
                    `${testCase.filePath} expected ${testCase.expectedGap}, got ${JSON.stringify(item.coverageGaps)}`,
                );
            }
        }
    }

    if (process.platform === "win32") {
        const adsSpoof = await buildGuardEvidenceIndexes([{ path: `${pngSpoof}::$DATA`, type: "text" }], { preview: true });
        assert.equal(adsSpoof.items[0].ok, false);
        assert.ok(adsSpoof.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_binary:")));
        const extendedSpoofPath = `\\\\?\\${path.resolve(pngSpoof)}`;
        const extendedSpoof = await buildGuardEvidenceIndexes([{ path: extendedSpoofPath }], { preview: true });
        assert.equal(extendedSpoof.items[0].ok, false);
        assert.ok(extendedSpoof.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_binary:")));
        const extendedAdsSpoof = await buildGuardEvidenceIndexes([{ path: `${extendedSpoofPath}::$DATA`, type: "text" }], { preview: true });
        assert.equal(extendedAdsSpoof.items[0].ok, false);
        assert.ok(extendedAdsSpoof.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_binary:")));
    }

    const videoFixture = writeUtf8("clip.mp4", "fixture only\n");
    const previewDirBefore = fs.existsSync(path.join(workspaceRoot, "isolated"))
        ? fs.readdirSync(path.join(workspaceRoot, "isolated"), { recursive: true }).length
        : 0;
    const videoPreview = await buildGuardEvidenceIndexes([{ path: videoFixture }], { preview: true });
    assert.ok(videoPreview.items[0].coverageGaps.some(gap => gap.startsWith("preview_only:")));
    const previewDirAfter = fs.existsSync(path.join(workspaceRoot, "isolated"))
        ? fs.readdirSync(path.join(workspaceRoot, "isolated"), { recursive: true }).length
        : 0;
    assert.equal(previewDirAfter, previewDirBefore);

    for (const previewFlag of [true, false]) {
        const unknownIndexed = await buildGuardEvidenceIndexes([{ path: unknownBinary }], { preview: previewFlag });
        const unknownItem = unknownIndexed.items[0];
        assert.equal(unknownItem.ok, false);
        assert.equal(unknownItem.kind, "binary");
        assert.equal(unknownItem.readStatus, "unread");
        assert.ok(unknownItem.coverageGaps.some(gap => gap.includes("当前类型 binary")));
        assert.ok(!unknownItem.coverageGaps.some(gap => gap.startsWith("preview_only:")));
        const feedback = guardAttachmentSummary(unknownIndexed, previewFlag);
        assert.ok(feedback.includes("不要传 reuseTaskId"), feedback);
        assert.ok(!feedback.includes("预检未调用模型"), feedback);
    }

    const normalTarget = writeUtf8("symlink-target.sha256", `${sampleHash("sym")}  target.bin\n`);
    const danglingTarget = path.join(workspaceRoot, "dangling-link.sha256");
    const mutableFs = fs as unknown as { lstatSync: typeof fs.lstatSync; fstatSync: typeof fs.fstatSync };
    const originalLstat = mutableFs.lstatSync;
    try {
        mutableFs.lstatSync = ((targetPath: fs.PathLike, options?: unknown) => {
            const resolved = path.resolve(String(targetPath));
            if (resolved === path.resolve(normalTarget) || resolved === path.resolve(danglingTarget)) {
                return {
                    isSymbolicLink: () => true,
                    isFile: () => false,
                    dev: 1n,
                    ino: 1n,
                    size: 10n,
                    mtimeMs: 1n,
                    mtimeNs: 1000000n,
                    ctimeMs: 1n,
                    ctimeNs: 1000000n,
                } as unknown as fs.Stats;
            }
            return (originalLstat as (...callArgs: unknown[]) => fs.Stats)(targetPath, options);
        }) as typeof fs.lstatSync;
        const symlinkIndexed = await buildGuardEvidenceIndexes([{ path: normalTarget }], { preview: true });
        assert.equal(symlinkIndexed.items[0].ok, false);
        assert.ok(symlinkIndexed.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_symlink:")));
        const danglingIndexed = await buildGuardEvidenceIndexes([{ path: danglingTarget }], { preview: false });
        assert.equal(danglingIndexed.items[0].ok, false);
        assert.ok(danglingIndexed.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_symlink:")));
    } finally {
        mutableFs.lstatSync = originalLstat;
    }

    const originalFstat = mutableFs.fstatSync;
    let fstatCalls = 0;
    try {
        mutableFs.fstatSync = ((descriptor: number, options?: unknown) => {
            const realStat = (originalFstat as (...callArgs: unknown[]) => fs.BigIntStats)(descriptor, options);
            fstatCalls += 1;
            if (fstatCalls === 2) {
                return Object.assign(Object.create(Object.getPrototypeOf(realStat)), realStat, {
                    size: realStat.size + 16n,
                    mtimeMs: realStat.mtimeMs + 1000n,
                    mtimeNs: realStat.mtimeNs + 1000000000n,
                });
            }
            return realStat;
        }) as typeof fs.fstatSync;
        const raceIndexed = await buildGuardEvidenceIndexes([{ path: normalTarget }], { preview: false });
        assert.equal(raceIndexed.items[0].ok, false);
        assert.ok(raceIndexed.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_changed:")));
    } finally {
        mutableFs.fstatSync = originalFstat;
    }

    let lstatCalls = 0;
    try {
        mutableFs.lstatSync = ((targetPath: fs.PathLike, options?: unknown) => {
            if (path.resolve(String(targetPath)) === path.resolve(normalTarget)) {
                lstatCalls += 1;
                if (lstatCalls === 3) {
                    const missingError = new Error("deleted mid-read") as NodeJS.ErrnoException;
                    missingError.code = "ENOENT";
                    throw missingError;
                }
            }
            return (originalLstat as (...callArgs: unknown[]) => fs.Stats)(targetPath, options);
        }) as typeof fs.lstatSync;
        const deletedMidRead = await buildGuardEvidenceIndexes([{ path: normalTarget }], { preview: false });
        assert.equal(deletedMidRead.items[0].ok, false);
        assert.ok(deletedMidRead.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_changed:")));
    } finally {
        mutableFs.lstatSync = originalLstat;
    }
});

test("超限校验清单在多字节 UTF-8 截断边界安全解码且必标 partial，截断处非法字节仍拒读", async () => {
    const directLimitBytes = 2 * 1024 * 1024;
    const lineUnit = `${sampleHash("big-line")}  alpha-file-entry.txt\n`;
    const unitBytes = Buffer.byteLength(lineUnit, "utf8");
    const headerLine = `${sampleHash("head")}  首行中文文件名.txt\n`;
    const repeatCount = Math.floor((directLimitBytes - Buffer.byteLength(headerLine, "utf8") - 16) / unitBytes);
    const baseBody = headerLine + lineUnit.repeat(repeatCount);
    const baseBytes = Buffer.byteLength(baseBody, "utf8");
    const exactPadCount = directLimitBytes - baseBytes - 1;
    const exactLimitValidPath = writeBytes("exact-2m-valid.sha256", Buffer.concat([
        Buffer.from(baseBody, "utf8"),
        Buffer.from("z".repeat(exactPadCount), "utf8"),
        Buffer.from("\n", "utf8"),
    ]));
    const indexedExactValid = await buildGuardEvidenceIndexes([{ path: exactLimitValidPath, range: "#1-1" }], { preview: true });
    assert.equal(indexedExactValid.items[0].ok, true);
    assert.equal(indexedExactValid.items[0].sourceReadStatus, "complete");
    assert.equal(indexedExactValid.items[0].readStatus, "complete");
    assert.equal(indexedExactValid.items[0].truncated, false);
    assert.ok(indexedExactValid.items[0].sourceSha256 && !indexedExactValid.items[0].prefixSha256);

    const exactLimitBrokenUtf8Path = writeBytes("exact-2m-broken.sha256", Buffer.concat([
        Buffer.from(baseBody, "utf8"),
        Buffer.from("z".repeat(exactPadCount), "utf8"),
        Buffer.from([0xe4]),
    ]));
    const indexedExactBroken = await buildGuardEvidenceIndexes([{ path: exactLimitBrokenUtf8Path }], { preview: true });
    assert.equal(indexedExactBroken.items[0].ok, false);
    assert.ok(indexedExactBroken.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_binary:")));

    const padCount = directLimitBytes - baseBytes - 1;
    assert.ok(padCount >= 0);
    const splitChineseBuffer = Buffer.concat([
        Buffer.from(baseBody, "utf8"),
        Buffer.from("a".repeat(padCount), "utf8"),
        Buffer.from("中", "utf8"),
        Buffer.from("尾行.txt\n", "utf8"),
    ]);
    assert.ok(splitChineseBuffer.length > directLimitBytes);
    const largeValidPath = writeBytes("large-split-utf8.sha256", splitChineseBuffer);

    const indexedLarge = await buildGuardEvidenceIndexes([{ path: largeValidPath }], { preview: false, maxFileChars: 12000, maxTotalChars: 24000 });
    const largeItem = indexedLarge.items[0];
    assert.equal(largeItem.ok, true);
    assert.equal(largeItem.parser, "utf8-checksum-text");
    assert.equal(largeItem.sourceReadStatus, "partial");
    assert.equal(largeItem.readStatus, "partial");
    assert.equal(largeItem.truncated, true);
    assert.ok(largeItem.prefixSha256 && !largeItem.sourceSha256);
    assert.ok(!largeItem.text.includes("\uFFFD"));

    const normalLargeLogPath = writeBytes("large-normal-log.log", splitChineseBuffer);
    const indexedNormalHead = await buildGuardEvidenceIndexes([{ path: normalLargeLogPath, range: "#1-2" }], { preview: true });
    assert.equal(indexedNormalHead.items[0].ok, true);
    assert.equal(indexedNormalHead.items[0].sourceReadStatus, "complete");
    assert.equal(indexedNormalHead.items[0].readStatus, "complete");
    assert.equal(indexedNormalHead.items[0].truncated, false);
    assert.equal(indexedNormalHead.coverage.truncated, false);

    const tailRangeLarge = await buildGuardEvidenceIndexes([{ path: largeValidPath, range: "last2" }], { preview: true });
    assert.equal(tailRangeLarge.items[0].sourceReadStatus, "unread");
    assert.ok(tailRangeLarge.items[0].coverageGaps.some(gap => gap.includes("requested_range_unreached")));

    for (const headRange of ["#1-2", "first2"]) {
        for (const previewFlag of [true, false]) {
            const rangedLarge = await buildGuardEvidenceIndexes([{ path: largeValidPath, range: headRange }], { preview: previewFlag });
            assert.equal(rangedLarge.items[0].ok, true, `${headRange} preview=${previewFlag}`);
            assert.equal(rangedLarge.items[0].sourceReadStatus, "partial", `${headRange} preview=${previewFlag}`);
            assert.equal(rangedLarge.items[0].readStatus, "partial", `${headRange} preview=${previewFlag}`);
            assert.equal(rangedLarge.items[0].truncated, true, `${headRange} preview=${previewFlag}`);
            assert.ok(rangedLarge.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_truncated:")));
        }
    }

    const poisonedCachePath = largeItem.cachePath!;
    const poisonedPayload = JSON.parse(fs.readFileSync(poisonedCachePath, "utf8")) as Record<string, unknown>;
    poisonedPayload.sourceReadStatus = "complete";
    poisonedPayload.readStatus = "complete";
    poisonedPayload.truncated = false;
    fs.writeFileSync(poisonedCachePath, JSON.stringify(poisonedPayload, null, 2), "utf8");
    const reusePoisonedLarge = await buildGuardEvidenceIndexes([{ path: largeValidPath }], { indexMode: "reuse" });
    assert.equal(reusePoisonedLarge.items[0].ok, false);
    const autoPoisonedLarge = await buildGuardEvidenceIndexes([{ path: largeValidPath }], { indexMode: "auto", maxFileChars: 12000, maxTotalChars: 24000 });
    assert.equal(autoPoisonedLarge.items[0].ok, true);
    assert.equal(autoPoisonedLarge.items[0].sourceReadStatus, "partial");
    assert.equal(autoPoisonedLarge.items[0].readStatus, "partial");
    assert.equal(autoPoisonedLarge.items[0].truncated, true);

    const badTailPad = directLimitBytes - baseBytes - 2;
    const badTailBuffer = Buffer.concat([
        Buffer.from(baseBody, "utf8"),
        Buffer.from("b".repeat(badTailPad), "utf8"),
        Buffer.from([0xf4, 0x90, 0x80, 0x80]),
        Buffer.from("\n", "utf8"),
    ]);
    const largeInvalidTail = writeBytes("large-bad-tail.sha256", badTailBuffer);
    const indexedBadTail = await buildGuardEvidenceIndexes([{ path: largeInvalidTail }], { preview: true });
    assert.equal(indexedBadTail.items[0].ok, false);
    assert.ok(indexedBadTail.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_binary:")));
});

test("防缓存污染：同大小同修改时间伪装替换、内容篡改与旧版 utf8-prefix 缓存均不误复用", async () => {
    const manifestPath = writeUtf8("cache-guard.sha256", `${sampleHash("v1")}  payload-alpha.bin\n`);
    const fixedTime = new Date("2026-12-30T00:00:00.000Z");
    fs.utimesSync(manifestPath, fixedTime, fixedTime);
    const originalStat = fs.statSync(manifestPath);
    const initial = await buildGuardEvidenceIndexes([{ path: manifestPath }], { indexMode: "auto" });
    assert.equal(initial.items[0].ok, true);
    assert.equal(initial.items[0].parser, "utf8-checksum-text");
    assert.ok(initial.items[0].cachePath && fs.existsSync(initial.items[0].cachePath));
    const initialSha = initial.items[0].sourceSha256;

    const spoofSameSize = Buffer.alloc(originalStat.size, 0x41);
    spoofSameSize[0] = 0x89;
    spoofSameSize[1] = 0x50;
    spoofSameSize[2] = 0x4e;
    spoofSameSize[3] = 0x47;
    spoofSameSize[4] = 0x00;
    fs.writeFileSync(manifestPath, spoofSameSize);
    fs.utimesSync(manifestPath, fixedTime, fixedTime);

    for (const mode of ["reuse", "auto"] as const) {
        const afterSpoof = await buildGuardEvidenceIndexes([{ path: manifestPath }], { indexMode: mode });
        assert.equal(afterSpoof.items[0].ok, false, mode);
        assert.equal(afterSpoof.items[0].readStatus, "unread", mode);
        assert.ok(afterSpoof.items[0].coverageGaps.some(gap => gap.includes("checksum_manifest_binary:")));
    }

    const alternateText = `${sampleHash("v2")}  payload-omega.bin\n`;
    assert.equal(Buffer.byteLength(alternateText, "utf8"), originalStat.size);
    fs.writeFileSync(manifestPath, alternateText, "utf8");
    fs.utimesSync(manifestPath, fixedTime, fixedTime);

    const reuseChanged = await buildGuardEvidenceIndexes([{ path: manifestPath }], { indexMode: "reuse" });
    assert.equal(reuseChanged.items[0].ok, false);
    assert.ok(reuseChanged.items[0].coverageGaps.some(gap => gap.includes("原件SHA已变化")));

    const autoRefreshed = await buildGuardEvidenceIndexes([{ path: manifestPath }], { indexMode: "auto" });
    assert.equal(autoRefreshed.items[0].ok, true);
    assert.notEqual(autoRefreshed.items[0].sourceSha256, initialSha);
    assert.ok(autoRefreshed.items[0].text.includes("payload-omega.bin"));

    const cacheFilePath = autoRefreshed.items[0].cachePath!;
    const legacyCachePayload = JSON.parse(fs.readFileSync(cacheFilePath, "utf8")) as Record<string, unknown>;
    legacyCachePayload.parser = "utf8-prefix";
    fs.writeFileSync(cacheFilePath, JSON.stringify(legacyCachePayload, null, 2), "utf8");

    const reuseLegacyParser = await buildGuardEvidenceIndexes([{ path: manifestPath }], { indexMode: "reuse" });
    assert.equal(reuseLegacyParser.items[0].ok, false);
    assert.equal(reuseLegacyParser.items[0].readStatus, "unread");
    assert.ok(reuseLegacyParser.items[0].coverageGaps.some(gap => gap.includes("旧缓存解析器已升级")));
    const autoLegacyUpgrade = await buildGuardEvidenceIndexes([{ path: manifestPath }], { indexMode: "auto" });
    assert.equal(autoLegacyUpgrade.items[0].ok, true);
    assert.equal(autoLegacyUpgrade.items[0].parser, "utf8-checksum-text");

    const csvTypedValid = await buildGuardEvidenceIndexes([{ path: manifestPath, type: "csv" }], { indexMode: "auto" });
    assert.equal(csvTypedValid.items[0].ok, true);
    assert.equal(csvTypedValid.items[0].parser, "utf8-checksum-text");
    const csvTypedReuse = await buildGuardEvidenceIndexes([{ path: manifestPath, type: "csv" }], { indexMode: "reuse" });
    assert.equal(csvTypedReuse.items[0].ok, true);
    assert.equal(csvTypedReuse.items[0].parser, "utf8-checksum-text");
});

test("真实 MCP stage_guard 闭环：.sha256 直过、未知后缀冲突保留并指引非复用路径一次通过、旧任务兼容", async () => {
    const taskAutoSha = writeUtf8("Task-Sha256.md", "# Task\n\n## Stage 1\n- [ ] 核对发布摘要清单。\n");
    const taskCustomFlow = writeUtf8("Task-CustomFlow.md", "# Task\n\n## Stage 2\n- [ ] 核对自定义后缀报告与补件。\n");
    const taskLegacyReuse = writeUtf8("Task-LegacyType.md", "# Task\n\n## Stage 3\n- [ ] 核对旧复用任务类型冲突保护。\n");
    const manifestFiveLines = writeUtf8("release-5lines.sha256", [
        `${sampleHash("f1")}  manifest.json`,
        `${sampleHash("f2")}  dist/index.js`,
        `${sampleHash("f3")}  memory-store.exe`,
        `${sampleHash("f4")}  docs/guide.md`,
        `${sampleHash("f5")}  CHANGELOG.md`,
        "",
    ].join("\n"));
    const customFile = writeUtf8("report.custom", "验证日志第 1 行：全部通过\n");
    const extraReceipt = writeUtf8("receipt.txt", "补充回执：核验一致\n");

    guardTool.__testSetStageGuardCheckRunner(async (_state, _appeal, _evidence, options) => {
        const indexed = await buildGuardEvidenceIndexes(options?.evidenceAssets);
        if (indexed.coverage.unreadAssets > 0 || indexed.coverage.partialAssets > 0) {
            return {
                passed: false,
                summary: "外部证据材料未完整读取，未调用审核模型。",
                missingItems: indexed.coverage.coverageGaps,
                rawResponse: "",
                evidenceInsufficient: true,
                evidenceInsufficientReason: "REQUIRED_EVIDENCE_INCOMPLETE" as const,
                infrastructureError: false,
                attachmentAdvice: guardAttachmentSummary(indexed, false),
            } as Awaited<ReturnType<typeof guardEngine.runGuardCheck>>;
        }
        return guardEngine.parseGuardResult("PASS\n全部外部证据已完整核实");
    });

    const shaIdentity = { conversationId: "guard-sha256-direct", stageId: "Stage 1" };
    assert.match(await callGuard({ ...shaIdentity, action: "start", taskFiles: [taskAutoSha], startRound: 1 }), /已激活/u);
    const shaPreflight = await callGuard({ ...shaIdentity, action: "preflight", evidenceFiles: [manifestFiveLines] });
    assert.match(shaPreflight, /必需 1\/1 份完整/u);
    const shaCheck = await callGuard({ ...shaIdentity, action: "check", evidenceFiles: [manifestFiveLines], background: false });
    assert.match(shaCheck, /✅ 通过/u);
    assert.equal(guardStore.readGuardState(shaIdentity.conversationId, shaIdentity.stageId), null);
    assert.equal(guardStore.getGuardLocks(taskAutoSha).length, 0);

    const customIdentity = { conversationId: "guard-custom-conflict", stageId: "Stage 2" };
    assert.match(await callGuard({ ...customIdentity, action: "start", taskFiles: [taskCustomFlow], startRound: 1 }), /已激活/u);
    const customPreflight = await callGuard({ ...customIdentity, action: "preflight", evidenceFiles: [customFile] });
    assert.match(customPreflight, /未识别为可读文本/u);
    assert.match(customPreflight, /不要传 reuseTaskId/u);

    const firstFailure = await callGuard({ ...customIdentity, action: "check", evidenceFiles: [customFile], background: false });
    assert.match(firstFailure, /REQUIRED_EVIDENCE_INCOMPLETE/u);
    assert.match(firstFailure, /附件补交复用边界/u);
    assert.match(firstFailure, /不要传 reuseTaskId/u);
    assert.equal(firstFailure.split("reuseTaskId=").length, 2, firstFailure);
    const firstTaskId = firstFailure.match(/reuseTaskId="([^"]+)"/u)?.[1];
    assert.ok(firstTaskId, firstFailure);
    assert.equal(firstFailure.trimEnd().split("\n").at(-1), guardEvidenceReuseMarker(firstTaskId));
    assert.equal(guardStore.readGuardState(customIdentity.conversationId, customIdentity.stageId)?.checkHistory.length, 0);

    const typeConflict = await callGuard({
        ...customIdentity,
        action: "check",
        reuseTaskId: firstTaskId,
        evidenceAssets: [{ path: customFile, type: "text" }, { path: extraReceipt }],
        background: false,
    });
    assert.match(typeConflict, /EVIDENCE_CONFLICT/u);
    assert.match(typeConflict, /原证据类型与补交不一致/u);
    assert.match(typeConflict, /不要传 reuseTaskId/u);
    assert.match(typeConflict, /不用重新 start/u);
    assert.match(typeConflict, /列齐全部原件及新增项/u);
    assert.equal(guardStore.readGuardState(customIdentity.conversationId, customIdentity.stageId)?.checkHistory.length, 0);

    const normalPass = await callGuard({
        ...customIdentity,
        action: "check",
        evidenceAssets: [{ path: customFile, type: "text" }, { path: extraReceipt }],
        background: false,
    });
    assert.match(normalPass, /✅ 通过/u);
    assert.equal(guardStore.readGuardState(customIdentity.conversationId, customIdentity.stageId), null);
    assert.equal(guardStore.getGuardLocks(taskCustomFlow).length, 0);

    const legacyIdentity = { conversationId: "guard-legacy-type-lock", stageId: "Stage 3" };
    assert.match(await callGuard({ ...legacyIdentity, action: "start", taskFiles: [taskLegacyReuse], startRound: 1 }), /已激活/u);
    const activeState = guardStore.readGuardState(legacyIdentity.conversationId, legacyIdentity.stageId)!;
    const guardKey = stableJsonHash({ guardId: activeState.guardId }).slice(0, 24);
    const legacyTaskId = `stage-guard-check-${guardKey}-${"c".repeat(64)}`;
    const legacyMarker = `💡 只补交新增或变更的材料，带上 reuseTaskId="${legacyTaskId}"。`;
    const legacyBackground = startBackgroundTask("stage-guard-check", async () => `证据不足。\n${legacyMarker}`, {
        taskId: legacyTaskId,
        resumePayload: {
            version: 2,
            guardId: activeState.guardId,
            guardStartedAt: activeState.startedAt,
            conversationId: activeState.conversationId,
            stageId: activeState.stageId,
            childScopeId: activeState.childScopeId,
            scopeSelectors: [...activeState.scopeSelectors],
            planFiles: [...activeState.planFiles],
            taskFiles: [...activeState.taskFiles],
            evidenceRevision: "d".repeat(64),
            executionEvidenceRole: "required",
            evidenceIndexMode: "auto",
            evidenceAssets: [{ path: manifestFiveLines }],
        },
    });
    await waitForBackgroundTask(legacyBackground.id, 5);

    const legacyTypeConflict = mergeGuardEvidenceReuse({
        reuseTaskId: legacyTaskId,
        previousTask: {
            id: legacyTaskId,
            kind: "stage-guard-check",
            status: "done",
            startedAt: activeState.startedAt,
            finishedAt: new Date(Date.parse(activeState.startedAt) + 1000).toISOString(),
            result: `证据不足。\n${legacyMarker}`,
            resumePayload: legacyBackground.resumePayload,
        },
        guard: activeState,
        updates: { evidenceAssets: [{ path: manifestFiveLines, type: "text" }] },
    });
    assert.equal(legacyTypeConflict.ok, false);
    if (!legacyTypeConflict.ok) {
        assert.equal(legacyTypeConflict.code, "EVIDENCE_CONFLICT");
        assert.match(legacyTypeConflict.message, /不要传 reuseTaskId/u);
    }

    const legacyValidPass = await callGuard({
        ...legacyIdentity,
        action: "check",
        reuseTaskId: legacyTaskId,
        evidenceFiles: [extraReceipt],
        background: false,
    });
    assert.match(legacyValidPass, /✅ 通过/u);
    assert.equal(guardStore.readGuardState(legacyIdentity.conversationId, legacyIdentity.stageId), null);

    const rangeConflict = mergeGuardEvidenceReuse({
        reuseTaskId: legacyTaskId,
        previousTask: {
            id: legacyTaskId,
            kind: "stage-guard-check",
            status: "done",
            startedAt: activeState.startedAt,
            finishedAt: new Date(Date.parse(activeState.startedAt) + 1000).toISOString(),
            result: `证据不足。\n${legacyMarker}`,
            resumePayload: {
                ...(legacyBackground.resumePayload as Record<string, unknown>),
                evidenceAssets: [{ path: manifestFiveLines, range: "#1-2" }],
            },
        },
        guard: activeState,
        updates: { evidenceAssets: [{ path: manifestFiveLines, range: "#1-5" }] },
    });
    assert.equal(rangeConflict.ok, false);
    if (!rangeConflict.ok) {
        assert.equal(rangeConflict.code, "EVIDENCE_CONFLICT");
        assert.match(rangeConflict.message, /原核验范围与补交不一致/u);
        assert.match(rangeConflict.message, /不要传 reuseTaskId/u);
    }

    const fileRoleConflict = mergeGuardEvidenceReuse({
        reuseTaskId: legacyTaskId,
        previousTask: {
            id: legacyTaskId,
            kind: "stage-guard-check",
            status: "done",
            startedAt: activeState.startedAt,
            finishedAt: new Date(Date.parse(activeState.startedAt) + 1000).toISOString(),
            result: `证据不足。\n${legacyMarker}`,
            resumePayload: {
                ...(legacyBackground.resumePayload as Record<string, unknown>),
                evidenceAssets: [{ path: extraReceipt, role: "reference" }],
            },
        },
        guard: activeState,
        updates: { evidenceFiles: [extraReceipt] },
    });
    assert.equal(fileRoleConflict.ok, false);
    if (!fileRoleConflict.ok) {
        assert.equal(fileRoleConflict.code, "EVIDENCE_CONFLICT");
        assert.match(fileRoleConflict.message, /不要传 reuseTaskId/u);
    }

    const execOnlyTask = writeUtf8("Task-ExecOnly.md", "# Task\n\n## Stage 4\n- [ ] 验证纯执行记录缺口不误出附件复用边界。\n");
    const execOnlyIdentity = { conversationId: "guard-exec-only-gap", stageId: "Stage 4" };
    guardTool.__testSetStageGuardCheckRunner(async () => ({
        passed: false,
        summary: "执行聊天记录未覆盖完整。",
        missingItems: ["executionRecord:incomplete"],
        rawResponse: "",
        evidenceInsufficient: true,
        evidenceInsufficientReason: "REQUIRED_EVIDENCE_INCOMPLETE" as const,
        infrastructureError: false,
        attachmentAdvice: "附件索引：500/80000 字符，余 79500；单件默认 24000。\n必需 1/1 份完整；全部 1 份中，0 份只读到部分，0 份未读。",
        coverage: {
            confidence: "low" as const,
            requiredGaps: ["executionRecord:incomplete"],
            executionEvidence: { role: "required" as const, coverageGaps: ["executionRecord:incomplete"] },
            externalEvidence: {
                requestedAssets: 1,
                completeAssets: 1,
                partialAssets: 0,
                unreadAssets: 0,
                sourceChars: 500,
                includedChars: 500,
                truncated: false,
                coverageGaps: [],
            },
        },
    }) as unknown as Awaited<ReturnType<typeof guardEngine.runGuardCheck>>);
    assert.match(await callGuard({ ...execOnlyIdentity, action: "start", taskFiles: [execOnlyTask], startRound: 1 }), /已激活/u);
    const execOnlyOutput = await callGuard({ ...execOnlyIdentity, action: "check", evidenceFiles: [extraReceipt], background: false });
    assert.match(execOnlyOutput, /执行记录补审二选一/u);
    assert.ok(!execOnlyOutput.includes("附件补交复用边界"), execOnlyOutput);
    assert.equal(execOnlyOutput.split("reuseTaskId=").length, 2);
    await callGuard({ ...execOnlyIdentity, action: "cancel", reason: "test cleanup" });
});
