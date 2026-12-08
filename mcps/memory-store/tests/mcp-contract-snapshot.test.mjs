import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { withIsolatedClient } from "../scripts/export-mcp-contract.mjs";

const execFileAsync = promisify(execFile);
const exporter = fileURLToPath(new URL("../scripts/export-mcp-contract.mjs", import.meta.url));
const entry = process.env.MEMORY_STORE_TEST_ENTRY
    ? resolve(process.env.MEMORY_STORE_TEST_ENTRY)
    : fileURLToPath(new URL("../dist/index.js", import.meta.url));
const uri = "memory-store://guide";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("contract snapshot matches a separate Memory Store MCP stdio session", async (context) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "memory-store-contract-test-"));
    const outputDir = join(root, "snapshot output");
    const exporterTemp = join(root, "exporter temp");
    const ambientDataRoot = join(root, "inherited-data-root");
    await mkdir(exporterTemp);
    try {
        const { stdout } = await execFileAsync(process.execPath, [exporter, "--output-dir", outputDir, "--entry", entry], {
            cwd: root,
            env: { ...process.env, MEMORY_STORE_DATA_ROOT: ambientDataRoot, TMPDIR: exporterTemp, TEMP: exporterTemp, TMP: exporterTemp },
            windowsHide: true,
        });
        assert.deepEqual(await readdir(exporterTemp), [], "exporter left temporary state");
        await assert.rejects(stat(ambientDataRoot), { code: "ENOENT" });
        assert.deepEqual((await readdir(outputDir)).sort(), ["guide-text.txt", "tools-list-snapshot.json"]);

        const expected = await withIsolatedClient(entry, async (client, transport) => {
            const wireTools = [];
            const receive = transport.onmessage;
            transport.onmessage = (message, extra) => {
                if (Array.isArray(message.result?.tools)) {
                    wireTools.push(...message.result.tools);
                }
                receive?.(message, extra);
            };
            const tools = [];
            let cursor;
            do {
                const page = await client.listTools(cursor === undefined ? undefined : { cursor });
                tools.push(...page.tools);
                cursor = page.nextCursor;
            } while (cursor !== undefined);
            assert.deepEqual(tools, wireTools, "SDK tool descriptors differ from the wire response");
            const result = await client.readResource({ uri });
            assert.equal(result.contents.length, 1);
            assert.equal(result.contents[0].uri, uri);
            return { version: client.getServerVersion().version, tools: wireTools, guide: result.contents[0].text };
        });

        const snapshotFile = await readFile(join(outputDir, "tools-list-snapshot.json"));
        const guideFile = await readFile(join(outputDir, "guide-text.txt"));
        const snapshot = JSON.parse(snapshotFile.toString("utf8"));
        assert.deepEqual(Object.keys(snapshot), ["version", "tools"]);
        assert.deepEqual(snapshot, { version: expected.version, tools: expected.tools });
        assert.deepEqual(snapshot.tools.map(({ name }) => name), [
            "memory_write", "memory_query", "memory_read", "memory_update", "memory_delete",
            "memory_batch", "memory_stats", "conversation_read_original", "conversation_golden_extract",
            "record_manage", "stage_guard", "background_task_status", "background_task_cancel",
        ]);
        assert.ok(snapshot.tools.every(({ inputSchema }) => inputSchema.type === "object"));
        const expectedGuide = Buffer.from(expected.guide, "utf8");
        assert.ok(guideFile.equals(expectedGuide), `guide bytes differ: ${sha256(guideFile)} != ${sha256(expectedGuide)}`);
        context.diagnostic(stdout.trim());
        context.diagnostic(`tools-list-snapshot.json: ${snapshotFile.length} bytes; SHA-256 ${sha256(snapshotFile)}`);
        context.diagnostic(`guide-text.txt: ${guideFile.length} bytes; SHA-256 ${sha256(guideFile)}`);
    } finally {
        if ((await readdir(exporterTemp)).length === 0) {
            await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
            context.diagnostic("Temporary outputs removed; inherited data root unused.");
        } else {
            context.diagnostic(`Preserved ${root}: exporter did not dispose its isolated directory.`);
        }
    }
});
