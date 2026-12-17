import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import iconv from 'iconv-lite';
import { chromium } from 'playwright';

const enabled = process.env.WEB_FETCHER_BROWSER_TESTS === '1';
const compiled = process.env.WEB_FETCHER_TEST_BUILD === 'dist';
const load = name => import(new URL(compiled ? `../dist/${name}.js` : `../src/${name}.ts`, import.meta.url));

test('browser-native navigation and one-shot requests in isolated Edge', { skip: !enabled, timeout: 120_000 }, async suite => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-fetcher-native-'));
    const previous = process.env.WEB_FETCHER_PROFILE_BASE_DIR;
    process.env.WEB_FETCHER_PROFILE_BASE_DIR = path.join(root, 'data');
    const { browserManager } = await load('browser');
    const { runWithRequestContext } = await load('request-context');
    const requests = [];
    const usedSockets = new WeakSet();
    const seen = pathname => requests.filter(record => record.path === pathname);
    const article = '浏览器原生加载与正确编码。'.repeat(30);
    let revision = 'first';
    const serve = async (request, response) => {
        const target = new URL(request.url, `http://${request.headers.host}`);
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        requests.push({
            path: target.pathname, method: request.method, body: Buffer.concat(chunks).toString(),
            headers: request.headers, reused: usedSockets.has(request.socket),
        });
        usedSockets.add(request.socket);
        if (['/drop', '/partial', '/reused'].includes(target.pathname)) {
            response.setHeader('Access-Control-Allow-Origin', '*');
            if (seen(target.pathname).length > 1) return response.end('duplicate');
            if (target.pathname === '/partial') {
                response.writeHead(200, { 'Content-Length': '1000' });
                response.write('part', () => response.destroy());
            } else request.socket.destroy();
            return;
        }
        if (target.pathname === '/record') return response.end('received');
        if (target.pathname === '/empty') {
            response.writeHead(200, { 'Content-Type': 'text/html' });
            return response.end('<html><body></body></html>');
        }
        if (target.pathname === '/out') {
            response.writeHead(302, { Location: 'http://outside.invalid/landing' });
            return response.end();
        }
        if (target.pathname === '/landing') {
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return response.end(`<article>${article}</article>`);
        }
        if (target.pathname === '/jump') {
            response.writeHead(301, { Location: 'http://destination.invalid/books/header' });
            return response.end();
        }
        if (target.pathname === '/books/cover.svg') {
            response.writeHead(200, { 'Content-Type': 'image/svg+xml' });
            return response.end('<svg xmlns="http://www.w3.org/2000/svg" width="23" height="10"><rect width="23" height="10"/></svg>');
        }
        if (target.pathname === '/books/header' || target.pathname === '/books/meta') {
            const meta = target.pathname.endsWith('/meta');
            response.writeHead(200, { 'Content-Type': meta ? 'text/html' : 'text/html; charset=gbk' });
            return response.end(iconv.encode(`<!doctype html><head>${meta ? '<meta charset="gb2312">' : ''}<title>编码测试</title></head><body><article>${article}</article><img src="cover.svg"></body>`, 'gbk'));
        }
        if (target.pathname === '/cors') {
            response.setHeader('Access-Control-Allow-Origin', '*');
            return response.end('cross-origin');
        }
        if (target.pathname === '/counter') {
            response.setHeader('Cache-Control', 'max-age=3600');
            return response.end(revision);
        }
        if (target.pathname === '/form' || target.pathname === '/commit') {
            const script = target.pathname === '/commit'
                ? '<script>window.committed = fetch("/record",{method:"POST",body:"commit-once"}).then(reply=>reply.text())</script>' : '';
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'max-age=3600' });
            return response.end(`<!doctype html><title>Network fixture</title><article>${article}</article>${script}`);
        }
        response.writeHead(404);
        response.end();
    };
    const servers = [0, 1].map(() => http.createServer((request, response) => {
        serve(request, response).catch(() => response.destroy());
    }));
    const ownerId = 'native-navigation-fixture';
    const navigate = url => runWithRequestContext({ ownerId, timeoutMs: 14000, humanAssistance: 'never', intent: 'native-navigation' },
        () => browserManager.navigateTo(url, { timeout: 6500 }));
    let context;
    try {
        for (const server of servers) {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
        }
        const [origin, other] = servers.map(server => `http://127.0.0.1:${server.address().port}`);
        context = await chromium.launchPersistentContext(path.join(root, 'edge'), {
            channel: 'msedge', headless: true, proxy: { server: origin, bypass: '127.0.0.1,localhost' },
        });
        if (!compiled) await context.addInitScript(() => {
            Object.defineProperty(window, '__name', { value: target => target, configurable: true });
        });
        browserManager.context = context;
        const withPage = async (url, action) => {
            const page = await navigate(url);
            try { await action(page); } finally { await page.close(); }
        };

        const submit = (page, url) => page.evaluate(async target => {
            try {
                const reply = await fetch(target, { method: 'POST', body: 'once' });
                return await reply.text();
            } catch { return 'network-error'; }
        }, url);

        await suite.test('no POST replay after a fresh connection drops or the response body breaks', async () => {
            await withPage(origin + '/form', async page => {
                for (const [base, pathname] of [[other, '/drop'], [origin, '/partial']]) {
                    const result = await submit(page, base + pathname);
                    console.log('server POST count', pathname, seen(pathname).length, result);
                    assert.deepEqual(seen(pathname).map(entry => [entry.method, entry.body]), [['POST', 'once']]);
                    assert.equal(result, 'network-error');
                }
                assert.equal(seen('/drop')[0].reused, false);
            });
        });

        await suite.test('a reused socket closing before headers never triggers a second tool request', async () => {
            await withPage(origin + '/form', async page => {
                let intercepted = 0;
                let apiFetches = 0;
                await page.route('**/reused', route => {
                    intercepted++;
                    const original = route.fetch.bind(route);
                    route.fetch = options => { apiFetches++; return original(options); };
                    return route.fallback();
                });
                const result = await submit(page, '/reused');
                const attempts = seen('/reused');
                console.log('server reused socket', { intercepted, apiFetches, reused: attempts.map(entry => entry.reused), result });
                assert.equal(intercepted, 1);
                assert.equal(apiFetches, 0);
                assert.equal(attempts[0].reused, true);
                assert.ok(attempts.every(entry => entry.body === 'once' && entry.method === 'POST'));
                if (attempts.length === 2) {
                    assert.deepEqual(attempts.map(entry => entry.reused), [true, false]);
                    assert.equal(result, 'duplicate');
                } else {
                    assert.equal(attempts.length, 1);
                    assert.equal(result, 'network-error');
                }
            });
        });

        await suite.test('readiness failure cannot replay an already committed page', async () => {
            const original = browserManager.waitForContentReady;
            const start = seen('/commit').length;
            browserManager.waitForContentReady = async page => {
                assert.equal(await page.evaluate(() => window.committed), 'received');
                throw new Error('timeout after document commit');
            };
            try {
                await assert.rejects(navigate(origin + '/commit'), /timeout|navigation/i);
                console.log('committed page GET and POST counts', seen('/commit').length - start, seen('/record').length);
                assert.equal(seen('/commit').length - start, 1);
                assert.equal(seen('/record').length, 1);
            } finally { browserManager.waitForContentReady = original; }
        });

        for (const kind of ['header', 'meta']) {
            await suite.test(`non-loopback ${kind} GBK text and relative image from final document`, async () => {
                const url = kind === 'header' ? 'http://source.invalid/jump' : 'http://destination.invalid/books/meta';
                await withPage(url, async page => {
                    assert.equal(page.url(), `http://destination.invalid/books/${kind}`);
                    assert.equal(await page.title(), '编码测试');
                    assert.equal(await page.locator('article').textContent(), article);
                    const image = await page.locator('img').evaluate(async element => {
                        await element.decode();
                        return [element.naturalWidth, element.currentSrc];
                    });
                    assert.deepEqual(image, [23, 'http://destination.invalid/books/cover.svg']);
                });
            });
        }

        await suite.test('loopback refresh stays fresh without changing cross-origin request headers', async () => {
            await withPage(origin + '/form', async page => {
                const read = () => page.evaluate(() => fetch('/counter').then(reply => reply.text()));
                assert.equal(await read(), 'first');
                revision = 'second';
                assert.equal(await read(), 'second');
                assert.equal(seen('/counter').length, 2);
                assert.match(seen('/counter')[0].headers['cache-control'] ?? '', /no-cache/);
                assert.equal(await page.evaluate(url => fetch(url).then(reply => reply.text()), other + '/cors'), 'cross-origin');
                assert.deepEqual(seen('/cors').map(entry => entry.method), ['GET']);
                assert.notEqual(seen('/cors')[0].headers.expires, '0');
            });
        });

        await suite.test('a local redirect never forwards the local cache policy to the destination', async () => {
            await withPage(origin + '/out', async page => {
                assert.equal(page.url(), 'http://outside.invalid/landing');
                assert.equal(seen('/out').length, 1);
                assert.equal(seen('/out')[0].headers.expires, '0');
                assert.match(seen('/out')[0].headers['cache-control'] ?? '', /no-store/);
                assert.equal(seen('/landing').length, 1);
                const headers = seen('/landing')[0].headers;
                console.log('destination cache override', headers.expires, headers['cache-control']);
                assert.notEqual(headers.expires, '0');
                assert.doesNotMatch(headers['cache-control'] ?? '', /no-store/);
            });
        });

        await suite.test('a blank successful document is not opened twice', async () => {
            const original = browserManager.getBareContext;
            browserManager.getBareContext = async () => context;
            try {
                await withPage(origin + '/empty', async page => {
                    assert.equal(page.url(), origin + '/empty');
                    assert.equal(seen('/empty').length, 1);
                });
            } finally { browserManager.getBareContext = original; }
        });
    } finally {
        await browserManager.shutdown();
        await context?.close();
        for (const server of servers) {
            server.closeAllConnections();
            if (server.listening) await new Promise(resolve => server.close(resolve));
        }
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('web-fetcher-native-'));
        await rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 });
        if (previous === undefined) delete process.env.WEB_FETCHER_PROFILE_BASE_DIR;
        else process.env.WEB_FETCHER_PROFILE_BASE_DIR = previous;
        console.log('closed isolated Edge and both loopback fixtures; profile removed');
    }
});
