import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { extractContent } from '../dist/extractor.js';

test('importing the extractor keeps jsdom unloaded and preparation shares one load', () => {
    const script = `
        import assert from 'node:assert/strict';
        import { createRequire } from 'node:module';
        const require = createRequire(import.meta.url);
        const parser = require.resolve('jsdom');
        const extractor = await import('./dist/extractor.js');
        assert.equal(require.cache[parser], undefined);
        const firstLoad = extractor.prepareContentExtraction();
        assert.equal(extractor.prepareContentExtraction(), firstLoad);
        await firstLoad;
        assert.ok(require.cache[parser]);
        const result = extractor.extractContent('<title>Fixture</title><article><p>Expected text</p></article>', 'https://example.com');
        assert.match(result.content, /Expected text/u);
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
});

test('each extraction closes its parsing window without changing the returned text', () => {
    const descriptor = Object.getOwnPropertyDescriptor(JSDOM.prototype, 'window');
    const observed = new WeakSet();
    let windows = 0;
    let closes = 0;
    let failNext = false;
    Object.defineProperty(JSDOM.prototype, 'window', { ...descriptor, get() {
        const window = descriptor.get.call(this);
        if (!observed.has(window)) {
            observed.add(window);
            windows++;
            const close = window.close.bind(window);
            window.close = () => { closes++; close(); };
            if (failNext) {
                Object.defineProperty(window.document, 'title', { get() { throw new Error('fixture parse interrupted'); } });
                failNext = false;
            }
        }
        return window;
    } });
    try {
        const html = '<!doctype html><title>Test newsroom</title><article><h1>Morning report</h1>'
            + '<p>The library will host a meeting for all members of the community, and ticket information is available at the end of this report.</p>'.repeat(3)
            + '<p><a href="/visit">Visit details</a></p></article>';
        const article = extractContent(html, 'https://example.com/report');
        assert.match(article.content, /library will host/);
        assert.match(article.content, /Visit details/);
        const short = extractContent('<title>Quick note</title><body>Open at 9</body>', 'https://example.com/note');
        assert.match(short.content, /Open at 9/);
        failNext = true;
        assert.throws(() => extractContent(html, 'https://example.com/interrupted'), /fixture parse interrupted/);
        assert.equal(windows, 3);
        assert.equal(closes, windows);
    } finally {
        Object.defineProperty(JSDOM.prototype, 'window', descriptor);
    }
});

test('platform extraction keeps video description siblings and excludes nested noise', () => {
    const html = '<!doctype html><title>Fixture video</title><main><div class="video-desc">'
        + '<p>The first practice paragraph explains how the community garden chooses what to plant each season.</p>'
        + '<aside class="ad-report"><p>Sponsored fixture block must not appear in the article.</p></aside>'
        + '<p>The last practice paragraph explains how neighbors share the harvest with the local food pantry.</p>'
        + '</div></main>';
    const result = extractContent(html, 'https://www.bilibili.com/video/BVfixture');
    assert.equal(result.title, 'Fixture video');
    assert.match(result.content, /how the community garden chooses/);
    assert.match(result.content, /with the local food pantry/);
    assert.doesNotMatch(result.content, /Sponsored fixture block/);
});
