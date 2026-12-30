import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('real server advertises additive 7.3 tool and resource contracts', { timeout: 45000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'web-fetcher-contract-'));
    const retainedProfile = path.join(root, 'mcp-chrome-login-retained-fixture');
    const staleVideo = path.join(root, 'mcp-video-stale-fixture');
    const recentVideo = path.join(root, 'mcp-video-recent-fixture');
    const unrelatedDirectory = path.join(root, 'unrelated-retained-fixture');
    const marker = 'synthetic recovery evidence';
    const aged = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const directory of [retainedProfile, staleVideo, recentVideo, unrelatedDirectory]) {
        await fs.mkdir(directory);
        await fs.writeFile(path.join(directory, 'sentinel.txt'), marker);
        if (directory !== recentVideo) await fs.utimes(directory, aged, aged);
    }
    const client = new Client({ name: 'host-neutral-contract-test', version: '1' });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['dist/index.js'],
        cwd: process.cwd(),
        env: { ...process.env, TEMP: root, TMP: root, WEB_FETCHER_PROFILE_BASE_DIR: path.join(root, 'profile') },
        stderr: 'pipe',
    });
    transport.stderr?.resume();
    try {
        await client.connect(transport);
        assert.equal(await fs.readFile(path.join(retainedProfile, 'sentinel.txt'), 'utf8'), marker);
        assert.equal(await fs.readFile(path.join(recentVideo, 'sentinel.txt'), 'utf8'), marker);
        assert.equal(await fs.readFile(path.join(unrelatedDirectory, 'sentinel.txt'), 'utf8'), marker);
        const cleanupDeadline = Date.now() + 3000;
        while (Date.now() < cleanupDeadline) {
            try {
                await fs.stat(staleVideo);
                await new Promise(resolve => setTimeout(resolve, 25));
            } catch (error) {
                if (error?.code === 'ENOENT') break;
                throw error;
            }
        }
        await assert.rejects(fs.stat(staleVideo), { code: 'ENOENT' });
        assert.equal(client.getServerVersion()?.version, '7.7.3');
        const hello = await client.readResource({ uri: 'web-fetcher://test/hello' });
        assert.ok(hello.contents.some(item => item.text?.includes('v7.7.3')));
        const listed = await client.listTools();
        assert.equal(listed.tools.length, 33);
        const byName = new Map(listed.tools.map(tool => [tool.name, tool]));
        for (const name of ['web_fetch_page', 'web_fetch_screenshot', 'web_fetch_rich', 'web_interact', 'web_pipeline', 'web_inspect']) {
            const tool = byName.get(name);
            assert.ok(tool?.inputSchema.properties?.viewport, name);
            assert.ok(!tool.inputSchema.required?.includes('viewport'), name);
            assert.ok(tool.inputSchema.properties?.ownerId, name);
            assert.deepEqual(tool.inputSchema.properties?.humanAssistance.enum, ['auto', 'never']);
        }
        for (const name of ['web_fetch_screenshot', 'web_interact', 'web_pipeline', 'web_inspect', 'desktop_screenshot']) {
            assert.deepEqual(new Set(byName.get(name).inputSchema.properties.saveMode.enum), new Set(['inline', 'file']));
        }
        for (const name of ['web_fetch_page', 'web_fetch_rich', 'web_inspect']) {
            assert.ok(byName.get(name).inputSchema.properties.modelChain);
            assert.ok(byName.get(name).inputSchema.properties.chain);
        }
        const guide = await client.readResource({ uri: 'web-fetcher://guide' });
        const body = guide.contents.map(item => item.text ?? '').join('\n');
        for (const marker of ['viewport', '600', 'candidate', '全局共享', 'partial', '_meta.webFetcherTiming', 'web_human_verification', 'pageAccess', 'runtime:status', '_meta.webFetcherLifecycle', 'web-fetcher://runtime', 'restoreState', 'dedicatedProfile', 'profileRef', 'reopen', 'pages[].landing', 'pageOwnerId', 'Shadow DOM', '3 分钟', 'WEB_FETCHER_BROWSER_IDLE_TIMEOUT_MS', 'ffmpeg']) {
            assert.ok(body.includes(marker), marker);
        }
        const verification = byName.get('web_human_verification');
        assert.equal(verification.inputSchema.properties.waitSeconds.maximum, 45);
        assert.ok(verification.inputSchema.required.includes('ownerId'));
        const downloadTool = byName.get('web_download');
        for (const prop of ['referer', 'quality', 'page']) {
            assert.ok(downloadTool.inputSchema.properties[prop], `web_download.${prop}`);
        }
        for (const name of ['web_login_browser', 'web_human_browser_open']) {
            assert.ok(byName.get(name).inputSchema.properties.restoreState, `${name}.restoreState`);
            assert.ok(byName.get(name).inputSchema.properties.dedicatedProfile, `${name}.dedicatedProfile`);
            assert.ok(byName.get(name).inputSchema.properties.profileRef, `${name}.profileRef`);
        }
        assert.ok(byName.get('web_human_browser_open').inputSchema.properties.headless, 'web_human_browser_open.headless');
        const loginTool = byName.get('web_login_browser');
        for (const prop of ['ownerId', 'cancel']) {
            assert.ok(loginTool.inputSchema.properties[prop], `web_login_browser.${prop}`);
        }
        const missingFileDownload = await client.callTool({
            name: 'web_download',
            arguments: { url: 'file:///C:/nonexistent-web-fetcher-contract-sentinel-760.bin' },
        });
        assert.notEqual(missingFileDownload.isError, true, 'regular web_download business error should not set MCP isError:true');
        assert.equal(missingFileDownload.structuredContent?.ok, false);
        assert.equal(missingFileDownload.structuredContent?.error?.code, 'FILE_NOT_FOUND');
        const screenshotTool = byName.get('web_fetch_screenshot');
        assert.ok(screenshotTool.inputSchema.properties.allowedLocalImages, 'web_fetch_screenshot.allowedLocalImages');
        for (const name of ['web_fetch_page', 'web_fetch_rich', 'web_fetch_screenshot']) assert.ok(byName.get(name).inputSchema.properties.sessionId);
        const sessions = await client.callTool({ name: 'web_list_sessions', arguments: { ownerId: 'release-contract' } });
        assert.ok(!sessions.isError);
        assert.ok(sessions._meta?.webFetcherTiming);
        assert.ok(sessions._meta?.webFetcherPool);
        assert.equal(sessions._meta?.webFetcherLifecycle.state, 'ready');
        assert.equal(sessions._meta?.webFetcherLifecycle.resumedFromIdle, false);
        const runtime = await client.readResource({ uri: 'web-fetcher://runtime' });
        assert.equal(JSON.parse(runtime.contents[0].text).state, 'ready');
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        assert.ok(path.basename(root).startsWith('web-fetcher-contract-'));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
