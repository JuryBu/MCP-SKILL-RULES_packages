import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const readTool = "sandbox_read";
const bin = process.env.SANDBOX_MCP_BIN ?? ["debug", "release"]
    .map(profile => path.join(root, "rust", "target", profile, process.platform === "win32" ? "sandbox-mcp.exe" : "sandbox-mcp"))
    .filter(file => fs.existsSync(file))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0];

async function nodeReader() {
    return process.env.SANDBOX_READ_DIST
        ? await import(pathToFileURL(path.resolve(process.env.SANDBOX_READ_DIST, "tools/read.js")).href)
        : await (await import("tsx/esm/api")).tsImport("../../src/tools/read.ts", import.meta.url);
}

async function withClient(kind, directory, callback) {
    const client = new Client({ name: "local-read-check", version: "1" });
    const daemon = new McpServer({ name: "read-standalone", version: "1" });
    try {
        if (kind === "rust") {
            const env = {
                SANDBOX_DATA_ROOT: path.join(directory, "state"),
                SANDBOX_LAUNCH_DIR: path.join(directory, "state", "launches"),
                SANDBOX_COLD_NODE_CMD: path.join(directory, "absent-node"),
            };
            await client.connect(new StdioClientTransport({
                command: path.resolve(bin), cwd: directory, args: [], env, stderr: "ignore",
            }));
        } else {
            const { registerRead } = await nodeReader();
            registerRead(daemon);
            const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
            await daemon.connect(serverSide);
            await client.connect(clientSide);
        }
        const tools = (await client.listTools()).tools;
        const schema = tools.find(tool => tool.name === readTool);
        assert.ok(schema, "read tool missing in tools/list");
        assert.equal(schema.annotations.readOnlyHint, true);
        assert.deepEqual(schema.inputSchema.required, ["path"]);
        assert.equal(schema.inputSchema.additionalProperties, false);
        assert.equal(schema.inputSchema.properties.limit.maximum, 300);
        for (const key of ["path", "action", "startLine", "offset", "limit", "ifVersion"]) {
            assert.ok(schema.inputSchema.properties[key], "missing " + key);
        }
        await callback(async (args, code) => {
            const result = await client.callTool({ name: readTool, arguments: args });
            assert.notEqual(result.isError, true, JSON.stringify(result.content).slice(0, 180));
            const data = result.structuredContent;
            assert.equal(data?.ok, !code, JSON.stringify(result.content).slice(0, 180));
            assert.equal(data.error?.code, code);
            if (code) {
                assert.equal(JSON.stringify(result).includes(directory), false);
                assert.equal(JSON.stringify(result).includes("private-content-marker"), false);
            } else {
                assert.equal(data.text, result.content[0].text);
            }
            return data;
        });
    } finally {
        await client.close();
        await daemon.close();
    }
}

async function roundTrip(call, filename, expected, limit = 2) {
    let offset = 0;
    let version;
    const pages = [];
    do {
        const page = await call({ path: filename, offset, limit, ...(version ? { ifVersion: version } : {}) });
        version ??= page.version;
        assert.equal(page.version, version);
        assert.equal(page.hasMore, page.nextOffset !== null);
        assert.ok(Buffer.byteLength(page.content) <= 8192);
        assert.equal(page.content.includes("\uFFFD"), false);
        if (page.hasMore) {
            assert.ok(page.nextOffset > offset);
            assert.equal(page.nextOffset, page.offset + Buffer.byteLength(page.content));
        }
        pages.push(page.content);
        offset = page.nextOffset;
        assert.ok(pages.length < 300);
    } while (offset !== null);
    assert.equal(pages.join(""), expected);
    return pages;
}

for (const kind of ["node", "rust"]) {
    test(kind + " sandbox_read: exact text, paging, limits and local paths", { skip: kind === "rust" && !bin }, async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-read-222-"));
        const area = path.join(directory, "日 常");
        fs.mkdirSync(area);
        const filename = path.join(area, "file.txt");
        const subdir = path.join(area, "子目录");
        fs.mkdirSync(subdir);
        try {
            await withClient(kind, directory, async call => {
                const sample = "首行\r\n\n\r第二段🧪\n尾";
                fs.writeFileSync(filename, "\uFEFF" + sample);
                for (const invalid of [{ unexpected: 1 }, { startLine: null }, { limit: 0 }, { offset: -1 },
                    { action: null }, { ifVersion: null }, { path: null }, { startLine: 0 }, { ownerId: null }]) {
                    await call({ path: filename, ...invalid }, "INVALID_PARAMS");
                }
                await call({}, "INVALID_PARAMS");
                await call({ path: filename + "/" }, "READ_PATH");
                const first = await call({ path: filename, limit: 1 });
                assert.equal(first.content, "首行\r\n");
                assert.equal(first.nextOffset, 11);
                assert.equal(first.version, createHash("sha256").update("\uFEFF" + sample).digest("hex").slice(0, 16));
                assert.equal((await call({ path: filename, startLine: 2, limit: 2 })).content, "\n\r");
                assert.equal((await call({ path: filename, startLine: 4 })).content, "第二段🧪\n尾");
                assert.equal((await call({ action: "stat", path: filename })).sizeBytes, Buffer.byteLength(sample) + 3);
                assert.equal((await call({ action: "stat", path: area })).type, "directory");
                assert.deepEqual(await roundTrip(call, filename, sample, 1), ["首行\r\n", "\n", "\r", "第二段🧪\n", "尾"]);
                for (const offset of [1, 4, 10, 200]) await call({ path: filename, offset }, "READ_PAGE");
                await call({ path: filename, startLine: 10 }, "READ_PAGE");
                await call({ path: filename, startLine: 2, offset: 3 }, "INVALID_PARAMS");
                await call({ path: filename, action: "stat", limit: 1 }, "INVALID_PARAMS");
                await call({ path: area, action: "list", startLine: 1 }, "INVALID_PARAMS");
                fs.writeFileSync(filename, "changed");
                await call({ path: filename, offset: first.nextOffset, ifVersion: first.version }, "READ_CHANGED");
                for (const content of ["", "\r\n\n\r", "😀\n", "首行\n\n", "无尾换行", "e\u0301🌳\r\n末尾"]) {
                    fs.writeFileSync(filename, content);
                    await roundTrip(call, filename, content, 1);
                }
                for (const suffix of ["🧪续读", "\r\n结尾", "汉字\n下一行"]) {
                    const long = "a".repeat(8191) + suffix;
                    fs.writeFileSync(filename, long);
                    const parts = await roundTrip(call, filename, long);
                    assert.equal(parts[0].length, 8191);
                    const rest = await call({ path: filename, offset: 8191 });
                    assert.equal(rest.continuedLine, true);
                }
                for (const bytes of [[0xff, 0xfe], [1, 0], [0xe2, 0x82], [0x61, 0, 0x62]]) {
                    fs.writeFileSync(filename, Buffer.from(bytes));
                    await call({ path: filename }, "READ_ENCODING");
                    await call({ path: filename, ifVersion: first.version, offset: first.nextOffset }, "READ_CHANGED");
                }
                fs.writeFileSync(filename, "z".repeat(2 * 1024 * 1024));
                assert.equal((await call({ path: filename })).nextOffset, 8192);
                fs.appendFileSync(filename, "x");
                await call({ path: filename }, "READ_TOO_LARGE");
                assert.equal((await call({ path: filename, action: "stat" })).sizeBytes, 2097153);

                const linked = path.join(area, "linked.txt");
                fs.linkSync(filename, linked);
                try {
                    await call({ path: linked }, "READ_PROTECTED");
                    await call({ action: "stat", path: linked }, "READ_PROTECTED");
                } finally {
                    fs.unlinkSync(linked);
                }
                const secret = path.join(area, ".env");
                const hidden = path.join(area, ".ssh");
                fs.writeFileSync(secret, "private-content-marker");
                fs.mkdirSync(hidden);
                for (const action of ["text", "list", "stat"]) {
                    await call({ path: secret, action }, "READ_PROTECTED");
                    await call({ path: path.join(hidden, "file"), action }, "READ_PROTECTED");
                }
                for (const name of ["backup.PPK", ".git-credentials", ".gitconfig", ".envrc", "_netrc", "opencode.json", "opencode.jsonc",
                    "client_secret_123-abc.apps.googleusercontent.com.json", "service-account.demo.testing.json"]) {
                    const config = path.join(area, name);
                    fs.writeFileSync(config, "private-content-marker");
                    await call({ path: config }, "READ_PROTECTED");
                    await call({ action: "stat", path: config }, "READ_PROTECTED");
                }
                await call({ path: path.join(area, ".claude", "data") }, "READ_PROTECTED");
                const link = path.join(area, "linked-folder");
                fs.symlinkSync(subdir, link, process.platform === "win32" ? "junction" : "dir");
                try {
                    await call({ path: link, action: "list" }, "READ_PROTECTED");
                    await call({ path: path.join(link, "file.txt") }, "READ_PROTECTED");
                    const page = await call({ path: area, action: "list", limit: 1 });
                    assert.equal(page.omitted, true);
                    assert.equal(page.total, 2);
                    assert.deepEqual(page.items, [{ name: "file.txt", type: "file" }]);
                    const next = { path: area, action: "list", offset: page.nextOffset, ifVersion: page.version };
                    assert.deepEqual((await call(next)).items, [{ name: "子目录", type: "directory" }]);
                    fs.writeFileSync(path.join(area, "extra"), "a");
                    await call(next, "READ_CHANGED");
                } finally {
                    fs.unlinkSync(link);
                }

                await call({ path: area }, "READ_KIND");
                await call({ path: filename, action: "list" }, "READ_KIND");
                await call({ path: path.join(area, "absent") }, "READ_NOT_FOUND");
                await call({ path: area, action: "list", offset: 15 }, "READ_PAGE");
                for (const invalid of ["file.txt", "//host/path", "\\\\?\\C:\\name", "C:relative",
                    filename + ":stream", area + "/NUL.txt", area + "/../file.txt"]) {
                    await call({ path: invalid }, "READ_PATH");
                }
                assert.equal((await call({ path: area, action: "stat" })).sizeBytes, null);
            });
        } finally {
            const actual = fs.realpathSync.native(directory);
            assert.equal(path.dirname(actual), fs.realpathSync.native(os.tmpdir()));
            assert.match(path.basename(actual), /^sandbox-read-222-[\w-]+$/);
            for (const name of fs.readdirSync(actual, { recursive: true })) {
                const info = fs.lstatSync(path.join(actual, name));
                assert.equal(info.isSymbolicLink(), false);
                if (info.isFile()) assert.equal(info.nlink, 1);
            }
            fs.rmSync(actual, { recursive: true, maxRetries: 3 });
        }
    });
}

test("node sandbox_read: cancelled and timed-out requests release their slots after I/O", async context => {
    const { handleReadCall } = await nodeReader();
    const args = { action: "stat", path: os.tmpdir() };
    const cancelled = new AbortController();
    cancelled.abort();
    const early = await handleReadCall(args, cancelled.signal);
    assert.equal(early.structuredContent.error.code, "READ_CANCELLED");
    context.mock.timers.enable({ apis: ["setTimeout"] });
    try {
        const reads = Array.from({ length: 4 }, () => handleReadCall(args));
        const busy = handleReadCall(args);
        context.mock.timers.tick(5000);
        assert.equal((await busy).structuredContent.error.code, "READ_BUSY");
        const timeouts = await Promise.all(reads);
        for (const result of timeouts) assert.equal(result.structuredContent.error.code, "READ_TIMEOUT");
    } finally {
        context.mock.timers.reset();
    }
    const end = performance.now() + 3000;
    for (;;) {
        const result = await handleReadCall(args);
        if (result.structuredContent.ok) break;
        assert.equal(result.structuredContent.error.code, "READ_BUSY");
        assert.ok(performance.now() < end, "read slots did not drain");
        await new Promise(resolve => setTimeout(resolve, 20));
    }
});
