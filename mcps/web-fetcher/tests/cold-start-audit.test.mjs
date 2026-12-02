import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { installToolConcurrency } from '../src/tool-concurrency.ts';
import { registerAllLazyTools } from '../src/tool-schemas.ts';

const HEAVY_PACKAGES = ['playwright', 'jsdom', 'sharp', 'turndown', '@mozilla/readability', 'iconv-lite'];

function readProcessWorkingSetMB(pid) {
    if (process.platform === 'win32') {
        const out = execFileSync(
            'powershell.exe',
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`],
            { encoding: 'utf8', windowsHide: true, timeout: 5000 },
        ).trim();
        const bytes = Number(out);
        assert.ok(Number.isFinite(bytes) && bytes > 0, `无法读取子进程 PID=${pid} WorkingSet64: ${out}`);
        return bytes / (1024 * 1024);
    }
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).trim();
    const kb = Number(out);
    assert.ok(Number.isFinite(kb) && kb > 0, `无法读取子进程 PID=${pid} RSS: ${out}`);
    return kb / 1024;
}

test('lazy tool registration matches eager tool schemas, descriptions, annotations and order 100%', async () => {
    const lazyServer = new McpServer({ name: 'lazy-audit', version: '7.5.0' });
    installToolConcurrency(lazyServer);
    registerAllLazyTools(lazyServer);

    const eagerServer = new McpServer({ name: 'eager-audit', version: '7.5.0' });
    installToolConcurrency(eagerServer);
    const { registerFetchPage } = await import('../src/tools/fetch-page.ts');
    const { registerFetchHtml } = await import('../src/tools/fetch-html.ts');
    const { registerFetchScreenshot } = await import('../src/tools/fetch-screenshot.ts');
    const { registerFetchRich } = await import('../src/tools/fetch-rich.ts');
    const { registerListCookies } = await import('../src/tools/list-cookies.ts');
    const { registerLoginBrowser } = await import('../src/tools/login-browser.ts');
    const { registerInteract } = await import('../src/tools/interact.ts');
    const { registerExtractLinks } = await import('../src/tools/extract-links.ts');
    const { registerRecordVideo } = await import('../src/tools/record-video.ts');
    const { registerPipeline } = await import('../src/tools/pipeline.ts');
    const { registerSessionTools } = await import('../src/tools/sessions.ts');
    const { registerFetchDownload } = await import('../src/tools/fetch-download.ts');
    const { registerConvertTool } = await import('../src/tools/convert-tool.ts');
    const { registerBatchScreenshot } = await import('../src/tools/batch-screenshot.ts');
    const { registerExtractTables } = await import('../src/tools/extract-tables.ts');
    const { registerInspect } = await import('../src/tools/inspect.ts');
    const { registerDesktopTools } = await import('../src/tools/desktop.ts');
    const { registerHumanBrowserTools } = await import('../src/tools/human-browser.ts');
    const { registerHumanVerification } = await import('../src/tools/human-verification.ts');

    registerFetchPage(eagerServer);
    registerFetchHtml(eagerServer);
    registerFetchScreenshot(eagerServer);
    registerFetchRich(eagerServer);
    registerListCookies(eagerServer);
    registerLoginBrowser(eagerServer);
    registerInteract(eagerServer);
    registerExtractLinks(eagerServer);
    registerRecordVideo(eagerServer);
    registerPipeline(eagerServer);
    registerSessionTools(eagerServer);
    registerFetchDownload(eagerServer);
    registerConvertTool(eagerServer);
    registerBatchScreenshot(eagerServer);
    registerExtractTables(eagerServer);
    registerInspect(eagerServer);
    registerDesktopTools(eagerServer);
    registerHumanBrowserTools(eagerServer);
    registerHumanVerification(eagerServer);

    const [lazyClientTransport, lazyServerTransport] = InMemoryTransport.createLinkedPair();
    const [eagerClientTransport, eagerServerTransport] = InMemoryTransport.createLinkedPair();
    const lazyClient = new Client({ name: 'lazy-client', version: '1' });
    const eagerClient = new Client({ name: 'eager-client', version: '1' });

    await Promise.all([
        lazyServer.connect(lazyServerTransport),
        eagerServer.connect(eagerServerTransport),
        lazyClient.connect(lazyClientTransport),
        eagerClient.connect(eagerClientTransport),
    ]);
    try {
        const [lazyTools, eagerTools] = await Promise.all([
            lazyClient.listTools(),
            eagerClient.listTools(),
        ]);
        assert.equal(lazyTools.tools.length, 33);
        assert.equal(eagerTools.tools.length, 33);
        assert.deepEqual(
            lazyTools.tools.map(t => t.name),
            eagerTools.tools.map(t => t.name),
        );
        for (let i = 0; i < eagerTools.tools.length; i++) {
            assert.deepEqual(lazyTools.tools[i], eagerTools.tools[i], `tool schema mismatch for ${eagerTools.tools[i].name}`);
        }
    } finally {
        await Promise.all([
            lazyClient.close().catch(() => {}),
            eagerClient.close().catch(() => {}),
            lazyServer.close().catch(() => {}),
            eagerServer.close().catch(() => {}),
        ]);
    }
});

test('built dist/index.js loads zero heavy packages through ready, listTools, web_list_sessions and graceful shutdown', { timeout: 30000 }, async () => {
    const distEntry = path.resolve(process.cwd(), 'dist', 'index.js');
    await fs.access(distEntry);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'web-fetcher-cold-mod-audit-'));
    const reportPath = path.join(root, 'module-audit.json');
    const hookPath = path.join(root, 'audit-hook.mjs');
    const preloadPath = path.join(root, 'audit-preload.mjs');

    await fs.writeFile(hookPath, `
import fs from 'node:fs';
const reportPath = process.env.WF_COLD_AUDIT_REPORT;
const seen = new Set();
export async function resolve(specifier, context, nextResolve) {
    const res = await nextResolve(specifier, context);
    seen.add(specifier);
    if (res?.url) seen.add(res.url);
    return res;
}
export async function load(url, context, nextLoad) {
    seen.add(url);
    try {
        fs.writeFileSync(reportPath + '.mods', JSON.stringify([...seen]));
    } catch {}
    return nextLoad(url, context);
}
`, 'utf8');

    await fs.writeFile(preloadPath, `
import fs from 'node:fs';
import { createRequire, register } from 'node:module';
const reportPath = process.env.WF_COLD_AUDIT_REPORT;
const hookUrl = ${JSON.stringify(pathToFileURL(hookPath).href)};
const cjsRequire = createRequire(import.meta.url);
register(hookUrl, import.meta.url);
const writeReport = () => {
    try {
        let mods = [];
        try { mods = JSON.parse(fs.readFileSync(reportPath + '.mods', 'utf8')); } catch {}
        const cjsMods = Object.keys(cjsRequire.cache || {});
        const merged = [...new Set([...mods, ...cjsMods])];
        fs.writeFileSync(reportPath, JSON.stringify({ mods: merged }, null, 2));
    } catch {}
};
process.on('beforeExit', writeReport);
process.on('exit', writeReport);
`, 'utf8');

    const client = new Client({ name: 'cold-mod-audit-client', version: '1' });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', pathToFileURL(preloadPath).href, 'dist/index.js'],
        cwd: process.cwd(),
        env: {
            ...process.env,
            TEMP: root,
            TMP: root,
            WEB_FETCHER_PROFILE_BASE_DIR: path.join(root, 'profile'),
            WEB_FETCHER_RUNTIME_STATE_FILE: path.join(root, 'runtime-state.json'),
            WF_COLD_AUDIT_REPORT: reportPath,
        },
        stderr: 'pipe',
    });
    transport.stderr?.resume();

    try {
        await client.connect(transport);
        const listed = await client.listTools();
        assert.equal(listed.tools.length, 33);
        const sessions = await client.callTool({ name: 'web_list_sessions', arguments: { ownerId: 'cold-audit' } });
        assert.ok(!sessions.isError);
        const runtimeRes = await client.readResource({ uri: 'web-fetcher://runtime' });
        const runtime = JSON.parse(runtimeRes.contents[0].text);
        assert.equal(runtime.state, 'ready');

        await client.close();
        await transport.close();

        const deadline = Date.now() + 6000;
        let report = null;
        while (Date.now() < deadline) {
            try {
                report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
                break;
            } catch {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
        assert.ok(report && Array.isArray(report.mods) && report.mods.length > 0, '未收到有效的子进程模块加载审计报告');

        const loadedHeavy = [];
        for (const pkg of HEAVY_PACKAGES) {
            const pattern = new RegExp(`(^|[\\\\/]node_modules[\\\\/])${pkg.replace('/', '[\\\\/]')}([\\\\/]|$)`, 'i');
            const hit = report.mods.find(entry => entry === pkg || pattern.test(entry));
            if (hit) loadedHeavy.push({ pkg, hit });
        }

        console.error(`[cold-mod-audit] totalLoadedEntries=${report.mods.length} loadedHeavy=${loadedHeavy.length}`);
        assert.deepEqual(loadedHeavy, [], `空载启动不应加载重依赖: ${JSON.stringify(loadedHeavy)}`);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        assert.ok(path.basename(root).startsWith('web-fetcher-cold-mod-audit-'));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('uninstrumented dist/index.js cold start stays fast (<2000ms) and lean (<85MB WorkingSet)', { timeout: 30000 }, async () => {
    const distEntry = path.resolve(process.cwd(), 'dist', 'index.js');
    await fs.access(distEntry);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'web-fetcher-cold-rss-audit-'));
    const client = new Client({ name: 'cold-rss-audit-client', version: '1' });
    const t0 = Date.now();
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['dist/index.js'],
        cwd: process.cwd(),
        env: {
            ...process.env,
            TEMP: root,
            TMP: root,
            WEB_FETCHER_PROFILE_BASE_DIR: path.join(root, 'profile'),
            WEB_FETCHER_RUNTIME_STATE_FILE: path.join(root, 'runtime-state.json'),
        },
        stderr: 'pipe',
    });
    transport.stderr?.resume();

    try {
        await client.connect(transport);
        const connectMs = Date.now() - t0;
        const tList0 = Date.now();
        const listed = await client.listTools();
        const listToolsMs = Date.now() - tList0;
        assert.equal(listed.tools.length, 33);

        const sessions = await client.callTool({ name: 'web_list_sessions', arguments: { ownerId: 'cold-rss' } });
        assert.ok(!sessions.isError);
        const runtimeRes = await client.readResource({ uri: 'web-fetcher://runtime' });
        const runtime = JSON.parse(runtimeRes.contents[0].text);
        assert.equal(runtime.state, 'ready');
        assert.ok(Number.isSafeInteger(runtime.pid) && runtime.pid > 0);

        const workingSetMB = readProcessWorkingSetMB(runtime.pid);
        console.error(`[cold-rss-audit] pid=${runtime.pid} connectMs=${connectMs}ms listToolsMs=${listToolsMs}ms startupMs=${runtime.startupMs}ms workingSet=${workingSetMB.toFixed(1)}MB`);

        assert.ok(workingSetMB < 85, `空载裸进程 WorkingSet 应 < 85MB，实测 ${workingSetMB.toFixed(1)}MB`);
        assert.ok(runtime.startupMs !== null && runtime.startupMs < 2000, `startupMs 应 < 2000ms，实测 ${runtime.startupMs}ms`);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        assert.ok(path.basename(root).startsWith('web-fetcher-cold-rss-audit-'));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
