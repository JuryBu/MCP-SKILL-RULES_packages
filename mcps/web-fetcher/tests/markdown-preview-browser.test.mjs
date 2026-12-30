import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { chromium } from "playwright";
import sharp from "sharp";

const compiled = process.env.WEB_FETCHER_TEST_BUILD === "dist";
const project = name => import(compiled ? "../dist/" + name + ".js" : "../src/" + name + ".ts");
const colors = ["#3357aa", "#077045", "#a34519", "#8433cd", "#d95085"];
const swatches = colors.map(color => [...Buffer.from(color.slice(1), "hex")]);
const svg = color => '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="54"><rect width="180" height="54" fill="' + color + '"/></svg>';
const textOf = result => result.content.filter(item => item.type === "text").map(item => item.text).join("\n");

async function observedBands(buffer) {
    const { data, info } = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const bands = [];
    let last;
    for (let row = 0; row < info.height; row += 4) {
        const matches = swatches.map(() => 0);
        for (let column = 0; column < info.width; column += 5) {
            const offset = (row * info.width + column) * info.channels;
            const index = swatches.findIndex(rgb => rgb.every((value, channel) => Math.abs(data[offset + channel] - value) < 24));
            if (index !== -1) matches[index]++;
        }
        const current = matches.findIndex(count => count >= 20);
        if (current >= 0 && current !== last) bands.push(current);
        last = current;
    }
    return bands;
}

test("offline local Markdown screenshots through lazy MCP HTTP registration", { timeout: 120_000 }, async () => {
    const parent = path.resolve(os.tmpdir());
    const root = await fs.mkdtemp(path.join(parent, "wf-markdown-entry-"));
    const previous = new Map(["TEMP", "TMP", "TMPDIR", "WEB_FETCHER_PROFILE_BASE_DIR"].map(name => [name, process.env[name]]));
    process.env.TEMP = process.env.TMPDIR = process.env.TMP = root;
    process.env.WEB_FETCHER_PROFILE_BASE_DIR = path.join(root, "storage");
    const service = new McpServer({ name: "markdown-preview", version: "1" });
    const client = new Client({ name: "markdown-test", version: "1" });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    const server = http.createServer((request, response) => {
        transport.handleRequest(request, response).catch(() => response.destroy());
    });
    let edge;
    let manager;
    let originalGetContext;
    try {
        const doc = path.join(root, "文 档");
        const pagePath = path.join(doc, "test.md");
        const url = pathToFileURL(pagePath).href;
        const local = path.join(doc, "same.svg");
        const png = path.join(root, "子目录", "图片.png");
        const files = ["../cover.svg", "same.svg", "artwork/same.svg", "../子目录/图片.png"];
        await fs.mkdir(path.join(doc, "artwork"), { recursive: true });
        await fs.mkdir(path.dirname(png));
        for (const [index, name] of files.slice(0, 3).entries()) await fs.writeFile(path.resolve(doc, name), svg(colors[index]));
        await sharp({ create: { width: 180, height: 54, channels: 3, background: colors[3] } }).png().toFile(png);
        const markdown = ["# 本地预览 · UTF-8", "上级 ![a](../cover.svg)", "同级 ![b](same.svg)", "子目录 ![c](artwork/same.svg)",
            "绝对 ![d](" + pathToFileURL(local).href + ")", "中文 ![e](../子目录/图片.png)"].join("\n\n");
        await fs.writeFile(pagePath, markdown);
        const { registerAllLazyTools } = await project("tool-schemas");
        registerAllLazyTools(service);
        await service.connect(transport);
        await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
        await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + server.address().port + "/mcp")));
        const listed = (await client.listTools()).tools;
        const schema = listed.find(tool => tool.name === "web_fetch_screenshot").inputSchema;
        manager = (await project("browser")).browserManager;
        edge = await chromium.launch({ channel: "msedge", headless: true });
        const context = await edge.newContext({ viewport: { width: 1060, height: 360 }, offline: true, serviceWorkers: "block" });
        let requests = 0;
        await context.route(/^https?:/, route => { requests++; return route.abort(); });
        originalGetContext = manager.getContext;
        manager.getContext = async () => context;
        const shot = args => client.callTool({ name: "web_fetch_screenshot", arguments: { url, fullPage: true, quality: "compact", ...args } });
        const check = async (args, expected) => {
            const result = await shot(args);
            const label = textOf(result);
            assert.ok(!result.isError, label);
            let image;
            if (args.saveMode === "file") {
                const saved = label.match(/文件:\s*(.+\.jpg)/)?.[1];
                assert.ok(saved && path.resolve(saved).startsWith(root + path.sep), label);
                image = await fs.readFile(saved);
            } else {
                image = Buffer.from(result.content.find(item => item.type === "image")?.data ?? "", "base64");
            }
            assert.ok(image.length > 0, label);
            const actual = await observedBands(image);
            console.log(JSON.stringify({ compiled, edge: edge.version(), mode: args.saveMode ?? "inline", bands: actual, requests }));
            assert.deepEqual(actual, expected, label);
            assert.equal(context.pages().length, 0);
            return label;
        };
        const positive = await check({ allowedLocalImages: files }, [0, 1, 2, 1, 3]);
        assert.doesNotMatch(positive, /未授权|图片未显示|资源加载失败|长页面懒加载遍历未完成/);
        assert.equal(schema.properties.allowedLocalImages.maxItems, 32);
        assert.ok(!schema.required?.includes("allowedLocalImages"));
        assert.equal(listed.length, 33);
        await check({ selector: 'img[alt="c"]', fullPage: false, allowedLocalImages: ["artwork/same.svg"] }, [2]);
        assert.match(await check({ target: "absent-selection", allowedLocalImages: files }, [0, 1, 2, 1, 3]), /未找到文本/);
        assert.match(await check({}, []), /allowedLocalImages/);
        const missing = await shot({ url: pathToFileURL(path.join(doc, "missing.markdown")).href });
        assert.ok(!missing.isError);
        assert.equal(missing.structuredContent?.error.code, "MARKDOWN_UNREADABLE");
        assert.doesNotMatch(textOf(missing), /missing\.markdown|wf-markdown-entry-/);
        assert.equal(context.pages().length, 0);
        await check({ allowedLocalImages: [local], saveMode: "file" }, [1, 1]);
        await check({ saveMode: "file" }, []);
        await fs.writeFile(local, svg(colors[4]));
        await check({ allowedLocalImages: [pathToFileURL(local).href], saveMode: "file" }, [4, 4]);
        const embedded = "data:image/png;base64," + (await fs.readFile(png)).toString("base64");
        const truncated = (await fs.readFile(png)).subarray(0, 120);
        assert.equal((await sharp(truncated).metadata()).width, 180);
        await fs.writeFile(path.join(doc, "bad.png"), truncated);
        await fs.writeFile(path.join(doc, "tall.svg"), svg(colors[2]).replace('width="180" height="54"', 'width="1" height="20000"'));
        await fs.writeFile(pagePath, ["# 预览", "![ok](" + embedded + ")", "![missing](missing.png)", "![invalid](bad.png)", "![tall](tall.svg)", "![private](same.svg)", "![remote](https://example.invalid/test.png)"].join("\n\n"));
        const warning = await check({ allowedLocalImages: ["missing.png", "bad.png", "tall.svg"] }, [3]);
        assert.match(warning, /不存在/);
        assert.match(warning, /损坏/);
        assert.match(warning, /限制/);
        assert.match(warning, /未授权/);
        assert.match(warning, /远程/);
        assert.doesNotMatch(warning, /missing\.png|bad\.png|same\.svg|wf-markdown-entry-/);
        assert.equal(requests, 0);
        for (const other of [{ diff: url }, { url: "https://example.invalid/" }, { page: 1 }, { sessionId: "not-a-session" }]) {
            const denied = await shot({ allowedLocalImages: files, ...other });
            assert.ok(!denied.isError);
            assert.equal(denied.structuredContent?.ok, false);
            assert.equal(denied.structuredContent?.executionStarted, false);
            assert.equal(denied.content.some(item => item.type === "image"), false);
        }
        assert.equal(context.pages().length, 0);
        await fs.writeFile(path.join(doc, "control.html"), '<!doctype html><meta charset="utf-8"><p>Local HTML control</p><img src="artwork/same.svg" alt="local">');
        await check({ url: pathToFileURL(path.join(doc, "control.html")).href, fullPage: false }, [2]);
        assert.equal(requests, 0);
    } finally {
        if (originalGetContext) manager.getContext = originalGetContext;
        await client.close().catch(() => undefined);
        await service.close().catch(() => undefined);
        server.closeAllConnections();
        if (server.listening) await new Promise(resolve => server.close(resolve));
        await manager?.shutdown();
        await edge?.close();
        for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        assert.equal(path.dirname(root), parent);
        assert.ok(path.basename(root).startsWith("wf-markdown-entry-"));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
});
