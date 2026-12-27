import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    browserManager,
    cleanupStaleProfileEntries,
    computeRemainingPostLoadDelay,
    shouldReleaseIdleBrowser,
} from '../src/browser.ts';
import { runWithRequestContext } from '../src/request-context.ts';

test('computeRemainingPostLoadDelay subtracts readiness wait time and skips local loopback URLs', () => {
    assert.equal(computeRemainingPostLoadDelay(1500, 0, true), 0);
    assert.equal(computeRemainingPostLoadDelay(1000, 1400, false), 0);
    assert.equal(computeRemainingPostLoadDelay(1000, 350, false), 650);
    assert.equal(computeRemainingPostLoadDelay(800, -100, false), 800);
});

test('shouldReleaseIdleBrowser enforces normal idle timeout and accelerates release under low physical memory', () => {
    const base = {
        normalTimeoutMs: 180_000,
        lowMemoryTimeoutMs: 45_000,
        lowMemoryThresholdMB: 2560,
    };

    assert.deepEqual(
        shouldReleaseIdleBrowser({ ...base, idleMs: 60_000, physicalAvailableMB: 8192 }),
        { shouldRelease: false, reason: 'active' },
    );
    assert.deepEqual(
        shouldReleaseIdleBrowser({ ...base, idleMs: 180_000, physicalAvailableMB: 8192 }),
        { shouldRelease: true, reason: 'idle-timeout' },
    );
    assert.deepEqual(
        shouldReleaseIdleBrowser({ ...base, idleMs: 44_999, physicalAvailableMB: 1800 }),
        { shouldRelease: false, reason: 'active' },
    );
    assert.deepEqual(
        shouldReleaseIdleBrowser({ ...base, idleMs: 45_000, physicalAvailableMB: 1800 }),
        { shouldRelease: true, reason: 'low-memory-idle' },
    );
    assert.deepEqual(
        shouldReleaseIdleBrowser({ ...base, idleMs: 60_000, physicalAvailableMB: undefined }),
        { shouldRelease: false, reason: 'active' },
    );
});

test('getRecentVerifiedAccess only returns confirmed content_ready, rejects loading/unknown, and clears on invalidate', () => {
    const manager = new browserManager.constructor();
    const fakePage = { url: () => 'https://example.com/page' };

    // 1. 直接写入非 content_ready 状态 -> 必须拒绝复用
    manager.recentVerifiedAccess.set(fakePage, {
        url: 'https://example.com/page',
        documentVersion: 100,
        assessment: { status: 'loading', blocked: false, url: 'https://example.com/page', reasonCodes: [], targetMatched: true, contentConfirmed: false },
        verifiedAt: Date.now(),
    });
    assert.equal(manager.getRecentVerifiedAccess(fakePage, 'https://example.com/page', 100), undefined);

    // 2. 写入完整 content_ready -> 同 URL/docVersion 可复用，URL 或 docVersion 变化立刻拒用，invalidate 后立刻清空
    const confirmed = { status: 'content_ready', blocked: false, url: 'https://example.com/page', reasonCodes: [], targetMatched: true, contentConfirmed: true };
    manager.recentVerifiedAccess.set(fakePage, {
        url: 'https://example.com/page',
        documentVersion: 100,
        assessment: confirmed,
        verifiedAt: Date.now(),
    });
    assert.deepEqual(manager.getRecentVerifiedAccess(fakePage, 'https://example.com/page', 100), confirmed);
    assert.equal(manager.getRecentVerifiedAccess(fakePage, 'https://example.com/other', 100), undefined);
    assert.equal(manager.getRecentVerifiedAccess(fakePage, 'https://example.com/page', 101), undefined);

    manager.invalidateRecentVerifiedAccess(fakePage);
    assert.equal(manager.getRecentVerifiedAccess(fakePage, 'https://example.com/page', 100), undefined);
});

test('releaseIdleBrowser never closes browser while an active request is in flight even under low memory', async () => {
    const manager = new browserManager.constructor();
    let closedCalled = false;
    manager.context = { pages: () => [] };
    manager.closeBrowser = async () => { closedCalled = true; };

    await runWithRequestContext({ ownerId: 'active-dl' }, async () => {
        await manager.releaseIdleBrowser(600_000, 512);
        assert.equal(closedCalled, false, 'must NOT close browser while getActiveRequestCount() > 0');
    });

    await manager.releaseIdleBrowser(60_000, 512);
    assert.equal(closedCalled, true, 'should close idle browser once no requests are active under low memory');
});

test('cleanupStaleProfileEntries removes dead profile/-bare dirs, rejects profile-0, preserves WebStorage/auth and skips inner symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-profile-cleanup-test-'));
    const externalSafe = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-profile-ext-target-'));
    const nowMs = Date.now();
    const alivePids = new Set([1001]);

    const mk = async (base, rel, content = 'x') => {
        const full = path.join(base, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, content, 'utf8');
        return full;
    };

    try {
        // 1. 当前进程、存活进程、非法 profile-0 -> 绝不动
        await mk(root, 'profile-9999/Default/Cookies', 'self');
        await mk(root, 'profile-1001/Default/Cookies', 'alive');
        await mk(root, 'profile-0/Default/Cookies', 'invalid-pid');

        // 2. 已死进程普通目录与 -bare 目录（无 recovery 标记）-> 全部清除
        await mk(root, 'profile-2001/Default/Cache/blob', 'dead1');
        await mk(root, 'profile-2002-bare/Default/Cache/blob', 'dead2');

        // 3. 已死进程带新鲜 recovery 标记（1 小时前）-> 整目录与缓存全保留
        const freshMarker = await mk(root, 'profile-2003/.web-fetcher-recovery.json', '{"version":1}');
        await mk(root, 'profile-2003/Default/Cookies', 'fresh-cookie');
        await mk(root, 'profile-2003/Default/Cache/keep.bin', 'fresh-cache');
        const oneHourAgo = new Date(nowMs - 60 * 60 * 1000);
        await fs.utimes(freshMarker, oneHourAgo, oneHourAgo);

        // 4. 已死进程带超期 recovery 标记（96 小时前）-> 保留 Cookies/Local Storage/WebStorage/标记，仅清理纯二进制缓存，且跳过内部 symlink
        const agedMarker = await mk(root, 'profile-2004/.web-fetcher-recovery.json', '{"version":1}');
        await mk(root, 'profile-2004/Default/Network/Cookies', 'aged-cookie');
        await mk(root, 'profile-2004/Default/Local Storage/leveldb/000003.log', 'aged-ls');
        await mk(root, 'profile-2004/Default/WebStorage/keep.db', 'keep-webstorage');
        await mk(root, 'profile-2004/Default/Cache/big.bin', 'trash1');
        await mk(root, 'profile-2004/Default/Code Cache/big.bin', 'trash2');
        await mk(externalSafe, 'precious.txt', 'must-survive');
        await fs.symlink(externalSafe, path.join(root, 'profile-2004/GPUCache'), 'junction');
        const fourDaysAgo = new Date(nowMs - 96 * 60 * 60 * 1000);
        await fs.utimes(agedMarker, fourDaysAgo, fourDaysAgo);

        // 5. 共享备份文件与无关目录 -> 绝不动
        await mk(root, 'cookies-backup.json', '[]');
        await mk(root, 'unrelated-dir/a.txt', 'keep');

        const summary = cleanupStaleProfileEntries(root, {
            currentPid: 9999,
            isPidAlive: (pid) => alivePids.has(pid),
            nowMs,
        });

        assert.equal(summary.removedProfiles, 2, 'should remove profile-2001 and profile-2002-bare only');
        assert.equal(summary.cleanedRecoveryCaches, 2, 'should trim Cache & Code Cache, skipping symlink GPUCache');

        // 校验保留项全部完好
        assert.equal(await fs.readFile(path.join(root, 'profile-9999/Default/Cookies'), 'utf8'), 'self');
        assert.equal(await fs.readFile(path.join(root, 'profile-1001/Default/Cookies'), 'utf8'), 'alive');
        assert.equal(await fs.readFile(path.join(root, 'profile-0/Default/Cookies'), 'utf8'), 'invalid-pid');
        assert.equal(await fs.readFile(path.join(root, 'profile-2003/Default/Cache/keep.bin'), 'utf8'), 'fresh-cache');
        assert.equal(await fs.readFile(path.join(root, 'profile-2004/.web-fetcher-recovery.json'), 'utf8'), '{"version":1}');
        assert.equal(await fs.readFile(path.join(root, 'profile-2004/Default/Network/Cookies'), 'utf8'), 'aged-cookie');
        assert.equal(await fs.readFile(path.join(root, 'profile-2004/Default/Local Storage/leveldb/000003.log'), 'utf8'), 'aged-ls');
        assert.equal(await fs.readFile(path.join(root, 'profile-2004/Default/WebStorage/keep.db'), 'utf8'), 'keep-webstorage');
        assert.equal(await fs.readFile(path.join(externalSafe, 'precious.txt'), 'utf8'), 'must-survive');
        assert.equal(await fs.readFile(path.join(root, 'cookies-backup.json'), 'utf8'), '[]');

        // 校验应删项全部移除
        await assert.rejects(fs.stat(path.join(root, 'profile-2001')), { code: 'ENOENT' });
        await assert.rejects(fs.stat(path.join(root, 'profile-2002-bare')), { code: 'ENOENT' });
        await assert.rejects(fs.stat(path.join(root, 'profile-2004/Default/Cache')), { code: 'ENOENT' });
        await assert.rejects(fs.stat(path.join(root, 'profile-2004/Default/Code Cache')), { code: 'ENOENT' });
    } finally {
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
        await fs.rm(externalSafe, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
});

test('saveCookiesFromContext skips saveLocalStorage when cookie save returns false or throws, but proceeds on success/void', async () => {
    const manager = new browserManager.constructor();
    const fakeContext = {};

    let lsCallsOnFalse = 0;
    manager.authState = {
        async save() { return false; },
        async saveLocalStorage() { lsCallsOnFalse++; return true; },
    };
    assert.equal(await manager.saveCookiesFromContext(fakeContext, 'test-false'), false);
    assert.equal(lsCallsOnFalse, 0, 'must NOT overwrite localStorage when cookie save returned false');

    let lsCallsOnThrow = 0;
    manager.authState = {
        async save() { throw new Error('synthetic-cookie-save-err'); },
        async saveLocalStorage() { lsCallsOnThrow++; return true; },
    };
    assert.equal(await manager.saveCookiesFromContext(fakeContext, 'test-throw'), false);
    assert.equal(lsCallsOnThrow, 0, 'must NOT overwrite localStorage when cookie save threw');

    let lsCallsOnVoid = 0;
    manager.authState = {
        async save() { return undefined; },
        async saveLocalStorage() { lsCallsOnVoid++; return true; },
    };
    assert.equal(await manager.saveCookiesFromContext(fakeContext, 'test-void'), true);
    assert.equal(lsCallsOnVoid, 1, 'must continue saving localStorage on void/successful cookie save');
});

test('getCookies delegates to authState.cookiesForListing, filters by domain, and strips cookie values', async () => {
    const manager = new browserManager.constructor();
    const fakeContext = {
        async cookies() { throw new Error('must not bypass cookiesForListing'); },
    };
    manager.getContext = async () => fakeContext;
    manager.authState = {
        async cookiesForListing(ctx) {
            assert.equal(ctx, fakeContext);
            return [
                { name: 'SID', value: 'SECRET-VAL-1', domain: '.google.com', path: '/', expires: 1900000000, httpOnly: true, secure: true, sameSite: 'Lax' },
                { name: 'SESSDATA', value: 'SECRET-VAL-2', domain: '.bilibili.com', path: '/', expires: 1900000000, httpOnly: true, secure: true, sameSite: 'None' },
            ];
        },
    };

    const googleOnly = await manager.getCookies('google.com');
    assert.equal(googleOnly.length, 1);
    assert.equal(googleOnly[0].name, 'SID');
    assert.equal(googleOnly[0].domain, '.google.com');
    assert.equal('value' in googleOnly[0], false, 'cookie value must be stripped');

    const all = await manager.getCookies();
    assert.equal(all.length, 2);
});

test('prepareAuthForUrl forwards target url to authState.refresh and isolates refresh failures', async () => {
    const manager = new browserManager.constructor();
    const calls = [];
    const fakeContext = { tag: 'ctx' };
    manager.authState = {
        async refresh(ctx, url) { calls.push([ctx, url]); },
    };
    await manager.prepareAuthForUrl(fakeContext, 'https://mail.google.com/mail/u/0/');
    assert.deepEqual(calls, [[fakeContext, 'https://mail.google.com/mail/u/0/']]);

    manager.authState = {
        async refresh() { throw new Error('synthetic-refresh-failure'); },
    };
    await assert.doesNotReject(() => manager.prepareAuthForUrl(fakeContext, 'https://mail.google.com/mail/u/0/'));
});
