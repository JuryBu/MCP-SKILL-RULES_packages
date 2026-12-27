import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    inferRefererForUrl,
    isBilibiliVideoUrl,
    MediaDownloadError,
    parseSafeHttpUrl,
    sanitizeFilename,
    sanitizeRefererForHop,
    selectBilibiliDashStreams,
    streamDownloadToFile,
} from '../src/media-download.ts';

test('URL/Referer/Bilibili guards enforce http(s), reject embedded credentials, and strip cross-origin query/downgrade referer', () => {
    assert.equal(inferRefererForUrl('https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/test.m4s'), 'https://www.bilibili.com/');
    assert.equal(inferRefererForUrl('https://i0.hdslb.com/bfs/archive/cover.jpg'), 'https://www.bilibili.com/');
    assert.equal(inferRefererForUrl('https://picx.zhimg.com/v2-123.jpg'), 'https://www.zhihu.com/');
    assert.equal(inferRefererForUrl('https://sns-webpic-qc.xhscdn.com/abc.webp'), 'https://www.xiaohongshu.com/');
    assert.equal(inferRefererForUrl('https://v26-web.douyinvod.com/video.mp4'), 'https://www.douyin.com/');
    assert.equal(inferRefererForUrl('https://i.pximg.net/img-original/1.png'), 'https://www.pixiv.net/');
    assert.equal(inferRefererForUrl('https://cdn.example.com/file.zip'), undefined);

    // Referer 跨源剥离路径与 query/凭据，HTTPS->HTTP 降级清零
    assert.equal(
        sanitizeRefererForHop('https://site-a.example/private/doc?token=secret#frag', new URL('https://cdn-b.example/file.bin')),
        'https://site-a.example/',
    );
    assert.equal(
        sanitizeRefererForHop('https://site-a.example/private?token=secret', new URL('http://site-a.example/file.bin')),
        undefined,
    );
    assert.equal(
        sanitizeRefererForHop('https://user:pass@site-a.example/path?a=1#h', new URL('https://site-a.example/file.bin')),
        'https://site-a.example/path?a=1',
    );

    // 仅允许 http(s)，禁止帐密
    assert.throws(() => parseSafeHttpUrl('file:///C:/Windows/win.ini'), (e) => e instanceof MediaDownloadError && e.code === 'INVALID_URL');
    assert.throws(() => parseSafeHttpUrl('http://user:pass@127.0.0.1:8080/a'), (e) => e instanceof MediaDownloadError && e.code === 'INVALID_URL');

    assert.equal(isBilibiliVideoUrl('https://www.bilibili.com/video/BV1NpSGzSENj/'), true);
    assert.equal(isBilibiliVideoUrl('https://m.bilibili.com/video/av170001?p=2'), true);
    assert.equal(isBilibiliVideoUrl('https://b23.tv/AbCdEfG'), true);
    assert.equal(isBilibiliVideoUrl('https://www.bilibili.com/read/cv12345'), false);
    assert.equal(isBilibiliVideoUrl('https://example.com/video/BV1NpSGzSENj'), false);
    assert.equal(isBilibiliVideoUrl('file:///C:/temp/video.mp4'), false);

    assert.equal(sanitizeFilename('  测试:视频/名称*?.mp4  '), '测试_视频_名称__.mp4');
});

test('selectBilibiliDashStreams picks best H.264 stream within requested quality cap and handles audio-only mode', () => {
    const videos = [
        { id: 80, codecid: 12, codecs: 'hev1.1.6.L120.90', bandwidth: 2400000, baseUrl: 'https://v/1080-hevc' },
        { id: 80, codecid: 7, codecs: 'avc1.640032', bandwidth: 2100000, baseUrl: 'https://v/1080-avc' },
        { id: 64, codecid: 7, codecs: 'avc1.640028', bandwidth: 1200000, baseUrl: 'https://v/720-avc' },
        { id: 32, codecid: 7, codecs: 'avc1.64001f', bandwidth: 600000, baseUrl: 'https://v/480-avc' },
    ];
    const audios = [
        { id: 30216, bandwidth: 64000, baseUrl: 'https://a/64k' },
        { id: 30280, bandwidth: 192000, baseUrl: 'https://a/192k' },
    ];

    const best = selectBilibiliDashStreams(videos, audios, 'best');
    assert.equal(best.video?.baseUrl, 'https://v/1080-avc');
    assert.equal(best.audio?.baseUrl, 'https://a/192k');

    const q720 = selectBilibiliDashStreams(videos, audios, '720p');
    assert.equal(q720.video?.id, 64);

    const audioOnly = selectBilibiliDashStreams(videos, audios, 'audio');
    assert.equal(audioOnly.video, null);
    assert.equal(audioOnly.audio?.baseUrl, 'https://a/192k');
});

test('two-server cross-origin redirect strips origin Cookie and sensitive Referer query, blocks bad redirects, slow streams and truncated responses with zero .part residue', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-media-dl-two-srv-'));
    const payload = Buffer.from('A'.repeat(4096) + 'CROSS_ORIGIN_SAFE_OK');

    const srvBHeaders = [];
    const srvB = http.createServer((req, res) => {
        srvBHeaders.push({ url: req.url, cookie: req.headers.cookie ?? null, referer: req.headers.referer ?? null });
        if (req.url === '/cdn-file') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
            res.end(payload);
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise((resolve) => srvB.listen(0, '127.0.0.1', resolve));
    const portB = srvB.address().port;

    const srvAHeaders = [];
    const srvA = http.createServer((req, res) => {
        srvAHeaders.push({ url: req.url, cookie: req.headers.cookie ?? null, referer: req.headers.referer ?? null });
        if (req.url === '/same-origin-redirect') {
            res.writeHead(302, { Location: '/same-origin-file' });
            res.end();
            return;
        }
        if (req.url === '/same-origin-file') {
            if (!String(req.headers.cookie || '').includes('SESSDATA=secret_a')) {
                res.writeHead(403);
                res.end('missing cookie');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) });
            res.end(payload);
            return;
        }
        if (req.url === '/cross-origin-redirect') {
            res.writeHead(302, { Location: `http://127.0.0.1:${portB}/cdn-file` });
            res.end();
            return;
        }
        if (req.url === '/bad-redirect-file') {
            res.writeHead(302, { Location: 'file:///C:/Windows/win.ini' });
            res.end();
            return;
        }
        if (req.url === '/bad-redirect-creds') {
            res.writeHead(302, { Location: `http://admin:secret@127.0.0.1:${portB}/cdn-file` });
            res.end();
            return;
        }
        if (req.url === '/oversized-chunked') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.write(Buffer.alloc(3000, 0x42));
            res.write(Buffer.alloc(3000, 0x43));
            res.end();
            return;
        }
        if (req.url === '/slow-drip') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            let ticks = 0;
            const iv = setInterval(() => {
                ticks++;
                if (res.destroyed || ticks > 30) {
                    clearInterval(iv);
                    try { res.end(); } catch { }
                    return;
                }
                res.write(Buffer.from('slow-chunk'));
            }, 120);
            req.on('close', () => clearInterval(iv));
            return;
        }
        if (req.url === '/truncated-body') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '8192' });
            res.write(Buffer.alloc(512, 0x55));
            setTimeout(() => res.socket?.destroy(), 30);
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise((resolve) => srvA.listen(0, '127.0.0.1', resolve));
    const portA = srvA.address().port;
    const baseA = `http://127.0.0.1:${portA}`;

    try {
        // 1. 同源重定向：保留同源 Cookie 并落盘一致
        const sameDest = path.join(tmpRoot, 'same.mp4');
        const sameRes = await streamDownloadToFile({
            url: `${baseA}/same-origin-redirect`,
            destPath: sameDest,
            cookieHeader: 'SESSDATA=secret_a',
            timeoutMs: 10000,
        });
        assert.equal(sameRes.bytes, payload.length);
        assert.deepEqual(await fs.readFile(sameDest), payload);

        // 2. 跨源重定向（Server A -> Server B）：覆盖固定 cookieHeader 与真实 resolveCookieHeader 回调两个分支
        //    Server A 收到原 Cookie，但 Server B 绝不能收到任何 Cookie（连 resolveCookieHeader 回调也不可被调用），且显式 Referer 必须剥离路径与 ?token=
        const crossDest = path.join(tmpRoot, 'cross.bin');
        const crossRes = await streamDownloadToFile({
            url: `${baseA}/cross-origin-redirect`,
            destPath: crossDest,
            cookieHeader: 'SESSDATA=secret_a',
            referer: `${baseA}/private/account?token=sensitive_xyz#hash`,
            timeoutMs: 10000,
        });
        assert.equal(crossRes.bytes, payload.length);
        assert.equal(srvAHeaders.at(-1)?.cookie, 'SESSDATA=secret_a', 'origin server A should receive its cookie');
        assert.equal(srvBHeaders.at(-1)?.cookie, null, 'cross-origin server B MUST NOT receive server A cookie');
        assert.equal(srvBHeaders.at(-1)?.referer, `${baseA}/`, 'cross-origin server B MUST receive origin-only Referer without path or token query');

        const callbackVisitedHosts = [];
        const crossCallbackDest = path.join(tmpRoot, 'cross-cb.bin');
        const crossCbRes = await streamDownloadToFile({
            url: `${baseA}/cross-origin-redirect`,
            destPath: crossCallbackDest,
            resolveCookieHeader: async (hopUrl) => {
                callbackVisitedHosts.push(new URL(hopUrl).origin);
                return new URL(hopUrl).port === String(portB) ? 'TARGET_PRIVATE=should_never_send' : 'SESSDATA=secret_a';
            },
            timeoutMs: 10000,
        });
        assert.equal(crossCbRes.bytes, payload.length);
        assert.deepEqual(callbackVisitedHosts, [baseA], 'resolveCookieHeader MUST NOT be invoked for cross-origin redirect targets');
        assert.equal(srvBHeaders.at(-1)?.cookie, null, 'cross-origin server B MUST NOT receive its own private cookies via third-party redirect');

        // 3. 非法重定向协议与含帐密重定向可控拒绝，不崩溃进程
        await assert.rejects(
            () => streamDownloadToFile({ url: `${baseA}/bad-redirect-file`, destPath: path.join(tmpRoot, 'bad1.bin'), timeoutMs: 5000 }),
            (e) => e instanceof MediaDownloadError && e.code === 'INVALID_REDIRECT' && e.category === 'validation',
        );
        await assert.rejects(
            () => streamDownloadToFile({ url: `${baseA}/bad-redirect-creds`, destPath: path.join(tmpRoot, 'bad2.bin'), timeoutMs: 5000 }),
            (e) => e instanceof MediaDownloadError && e.code === 'INVALID_REDIRECT' && e.category === 'validation',
        );

        // 4. 流式超上限拦截
        await assert.rejects(
            () => streamDownloadToFile({ url: `${baseA}/oversized-chunked`, destPath: path.join(tmpRoot, 'huge.bin'), maxBytes: 4096, timeoutMs: 5000 }),
            (e) => e instanceof MediaDownloadError && e.code === 'FILE_TOO_LARGE' && e.category === 'limit',
        );

        // 5. 慢滴流触发全程总超时中止（即使源端每 120ms 持续滴数据也不逃逸）
        const slowDest = path.join(tmpRoot, 'slow.bin');
        await assert.rejects(
            () => streamDownloadToFile({ url: `${baseA}/slow-drip`, destPath: slowDest, timeoutMs: 1000 }),
            (e) => e instanceof MediaDownloadError && e.code === 'DOWNLOAD_TIMEOUT',
        );
        await assert.rejects(fs.stat(slowDest), { code: 'ENOENT' });

        // 6. 服务端提前断连截断响应，必须报错且不把残缺文件落盘
        const truncDest = path.join(tmpRoot, 'trunc.bin');
        await assert.rejects(
            () => streamDownloadToFile({ url: `${baseA}/truncated-body`, destPath: truncDest, timeoutMs: 5000 }),
            (e) => e instanceof MediaDownloadError && (e.code === 'INCOMPLETE_DOWNLOAD' || e.code === 'STREAM_ERROR'),
        );
        await assert.rejects(fs.stat(truncDest), { code: 'ENOENT' });

        // 7. 严查零 .part 文件残留
        const entries = await fs.readdir(tmpRoot);
        assert.deepEqual(entries.filter((e) => e.endsWith('.part')), [], 'must leave zero .part files after all failures');
    } finally {
        await Promise.all([
            new Promise((resolve) => { srvA.closeAllConnections?.(); srvA.close(resolve); }),
            new Promise((resolve) => { srvB.closeAllConnections?.(); srvB.close(resolve); }),
        ]);
        await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    }
});
