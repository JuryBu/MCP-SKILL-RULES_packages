import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ms-cache-compression-")));
const systemRoot = process.env.SystemRoot;
const powershellExe = systemRoot ? path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "";
const compactExe = systemRoot ? path.join(systemRoot, "System32", "compact.exe") : "";

function readWindowsAttributes(targetPath: string, filter?: string): string[] {
    const script = filter
        ? "Get-ChildItem -LiteralPath $env:MS_TEST_TARGET -Filter $env:MS_TEST_FILTER | ForEach-Object { $_.Attributes.ToString() }"
        : "(Get-Item -LiteralPath $env:MS_TEST_TARGET -Force).Attributes.ToString()";
    const output = execFileSync(powershellExe, ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        timeout: 10000,
        env: { ...process.env, MS_TEST_TARGET: targetPath, ...(filter ? { MS_TEST_FILTER: filter } : {}) },
    }).toString().trim();
    return output ? output.split(/\r?\n/u) : [];
}

function probeVolumeCompressionSupport(directory: string): { supported: boolean; parentCompressed: boolean } {
    if (process.platform !== "win32" || !systemRoot || !fs.existsSync(powershellExe) || !fs.existsSync(compactExe)) {
        return { supported: false, parentCompressed: false };
    }
    const parentAttrs = readWindowsAttributes(directory).join(" ");
    const parentCompressed = /\bCompressed\b/u.test(parentAttrs);
    const probeFile = path.join(directory, ".ntfs-compression-probe.tmp");
    fs.writeFileSync(probeFile, Buffer.alloc(65536, 0x41));
    try {
        execFileSync(compactExe, ["/C", "/Q", probeFile], { windowsHide: true, stdio: "ignore", timeout: 5000 });
        const probeAttrs = readWindowsAttributes(probeFile).join(" ");
        return { supported: /\bCompressed\b/u.test(probeAttrs), parentCompressed };
    } catch {
        return { supported: false, parentCompressed };
    } finally {
        fs.rmSync(probeFile, { force: true });
    }
}

process.env.MEMORY_STORE_DATA_ROOT = base;
const cache = await import("../src/conversation-source-cache.ts");
const body = "test-索引-😀".repeat(16000);
const fingerprint = { path: "fixture.jsonl", size: 2, mtime: 1, revision: "v1" };
const fakeWindowsRoot = path.join(base, "fake-system-root");
fs.mkdirSync(path.join(fakeWindowsRoot, "System32"), { recursive: true });
fs.writeFileSync(path.join(fakeWindowsRoot, "System32", "compact.exe"), "not-a-valid-pe-executable");

try {
    const volumeProbe = probeVolumeCompressionSupport(base);
    const requireCompression = volumeProbe.supported || process.env.MS_TEST_NTFS === "1";
    cache.setConversationSourceCacheDataRootForTests(base);

    for (const mode of ["small", "large", "unsupported", "exec-fail"] as const) {
        const key = { source: "codex", conversationId: "ntfs-" + mode };
        const rows = Array.from({ length: 12 }, (_, index) => ({ index, message: mode === "small" ? "tiny" : body }));
        const spool = cache.createConversationSourceCacheRoundSpool<typeof rows[number]>({
            key, projectRecordRound: row => ({ original: row }),
        });
        if (mode === "unsupported") delete process.env.SystemRoot;
        else if (mode === "exec-fail") process.env.SystemRoot = fakeWindowsRoot;
        try {
            for (const row of rows) spool.append(row);
        } finally {
            if (systemRoot) process.env.SystemRoot = systemRoot;
            else delete process.env.SystemRoot;
        }
        const preparedRounds = spool.finish();
        await cache.readOrBuild({ key, fingerprint, build: () => ({ snapshot: { mode }, preparedRounds }) });
        const current = cache.readCachedRounds({ key });
        assert.deepEqual(current?.rounds, rows);
        const generation = current!.generation;
        for (const ordinal of [12, 1, 7]) {
            const range = { key, generation, startRound: ordinal, endRound: ordinal };
            assert.deepEqual(cache.readCachedRounds(range)?.rounds, [rows[ordinal - 1]]);
            assert.deepEqual(cache.readConversationSourceCacheRecordProjection(range)?.projections, [{ original: rows[ordinal - 1] }]);
        }
        const directory = cache.getConversationSourceCacheEntryDirectory(key);
        const files = fs.readdirSync(directory).filter(name => name.endsWith(".jsonl"));
        assert.equal(files.length, 2);
        for (const file of files) {
            const contents = fs.readFileSync(path.join(directory, file));
            const digest = createHash("sha256").update(contents).digest("hex");
            assert.equal(digest, file.startsWith("rounds.") ? preparedRounds.sha256 : preparedRounds.recordProjection?.sha256);
        }
        if (process.platform === "win32" && systemRoot && fs.existsSync(powershellExe)) {
            const attrs = readWindowsAttributes(directory, "*.jsonl");
            const compressedCount = attrs.filter(line => /\bCompressed\b/u.test(line)).length;
            console.log(mode, attrs, { volumeSupported: volumeProbe.supported, parentCompressed: volumeProbe.parentCompressed });
            if (mode === "large" && requireCompression) {
                assert.equal(compressedCount, 2, `Expected both large .jsonl files to be NTFS-compressed, got: ${JSON.stringify(attrs)}`);
            }
            if ((mode === "small" || mode === "unsupported" || mode === "exec-fail") && !volumeProbe.parentCompressed) {
                assert.equal(compressedCount, 0, `Expected ${mode} .jsonl files to stay uncompressed, got: ${JSON.stringify(attrs)}`);
            }
        }
    }
    console.log("PASS: small/large/unsupported/exec-fail, volume probe, full byte SHA, same generation, out-of-order rounds and Record projection");
} finally {
    if (systemRoot) process.env.SystemRoot = systemRoot;
    else delete process.env.SystemRoot;
    cache.resetConversationSourceCacheForTests();
    fs.rmSync(base, { recursive: true, force: true });
}
