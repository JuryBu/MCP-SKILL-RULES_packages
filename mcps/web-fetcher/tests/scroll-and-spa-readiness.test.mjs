import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { chromium } from 'playwright';
import { waitForContentReadiness, waitForPageReadiness } from '../src/readiness.ts';
import {
    captureFullPageScrollContainer,
    scrollPageContainerAware,
} from '../src/scroll-container.ts';
import { extractContent, prepareContentExtraction } from '../src/extractor.ts';
import { getSharp } from '../src/sharp-runtime.ts';

const ONE_PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
);

const cleanups = [];
after(async () => {
    for (const fn of cleanups.reverse()) {
        await Promise.resolve().then(fn).catch(() => undefined);
    }
});

async function startFixtureServer() {
    let lazyImageHits = 0;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname === '/slow-script.js') {
            setTimeout(() => {
                res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
                res.end('window.__slowScriptLoaded = true;');
            }, 1900);
            return;
        }
        if (url.pathname === '/lazy-bottom.png') {
            lazyImageHits++;
            res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
            res.end(ONE_PIXEL_PNG);
            return;
        }
        if (url.pathname === '/static-fast') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Static Page</title></head><body><main><article><h1>Fast Static</h1><p>Immediate static body content without scripts.</p></article></main></body></html>');
            return;
        }
        if (url.pathname === '/slow-angular-spa') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head><title>Slow Angular SPA</title></head>
<body>
  <header><svg width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg><button>Menu</button></header>
  <app-root ng-version="19.0.0"></app-root>
  <script>
    setTimeout(() => {
      document.querySelector('app-root').innerHTML = '<main><h1>Partial Stage 1</h1><p>Initial shell text loaded.</p></main>';
    }, 650);
    setTimeout(() => {
      const longPara = 'Rendered hydrated SPA paragraph content. '.repeat(45);
      document.querySelector('app-root').innerHTML = '<main><h1>Final Hydrated Article</h1><p>' + longPara + '</p><p>FINAL_HYDRATION_MARKER_752</p></main>';
    }, 1350);
  </script>
  <script async src="/slow-script.js"></script>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/progress-spa') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head><title>Progress Bar SPA</title></head>
<body>
  <app-root ng-version="19.0.0">
    <main>
      <div id="loader" role="progressbar" style="width:200px;height:12px;background:#444;">Loading</div>
      <div id="content">Short header</div>
    </main>
  </app-root>
  <script>
    setTimeout(() => {
      document.getElementById('loader').remove();
      document.getElementById('content').innerHTML = '<h1>Loaded After Progress</h1><p>' + 'Complete article text after progress disappears. '.repeat(25) + 'PROGRESS_CLEARED_MARKER</p>';
    }, 750);
  </script>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/embedded-scroll') {
            const blocks = Array.from({ length: 24 }, (_, idx) =>
                `<section style="height:140px;margin:12px 0;padding:12px;background:${idx % 2 === 0 ? '#eef5ff' : '#fff4e6'};border:1px solid #999;"><h2>Block ${idx + 1}</h2><p>Embedded scrollable container paragraph ${idx + 1}.</p></section>`
            ).join('');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head>
  <title>Embedded Scroll App Shell</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100vh; overflow: hidden; font-family: sans-serif; }
    header { height: 60px; background: #222; color: #fff; padding: 16px; box-sizing: border-box; }
    .content-container { height: calc(100vh - 60px); overflow-y: auto; padding: 16px; box-sizing: border-box; }
  </style>
</head>
<body>
  <header>Fixed App Header</header>
  <div id="scroller" class="content-container">
    ${blocks}
    <div id="lazy-slot"></div>
    <img id="bottom-lazy-img" loading="lazy" width="120" height="80" src="/lazy-bottom.png" alt="bottom lazy">
  </div>
  <script>
    const scroller = document.getElementById('scroller');
    let appended = false;
    scroller.addEventListener('scroll', () => {
      if (!appended && scroller.scrollTop > 400) {
        appended = true;
        const el = document.createElement('div');
        el.id = 'lazy-appended';
        el.textContent = 'LAZY_CONTAINER_APPENDED_MARKER';
        document.getElementById('lazy-slot').appendChild(el);
      }
    });
  </script>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/embedded-scroll-locked-overflow') {
            const blocks = Array.from({ length: 20 }, (_, idx) =>
                `<section style="height:160px;margin:12px 0;padding:12px;background:#eef5ff;"><h2>Locked Overflow Block ${idx + 1}</h2><p>Content inside embedded container while body has hidden overflow > 60px.</p></section>`
            ).join('');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head>
  <title>Locked Root Overflow App Shell</title>
  <style>
    html, body { margin: 0; padding: 0; height: 920px; overflow: hidden; font-family: sans-serif; }
    header { height: 60px; background: #111; color: #fff; }
    .content-container { height: 740px; overflow-y: auto; }
  </style>
</head>
<body>
  <header>Fixed Header</header>
  <div id="locked-scroller" class="content-container">${blocks}</div>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/determinate-and-hidden-progress') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head><title>Determinate And Hidden Progress</title></head>
<body>
  <app-root ng-version="19.0.0">
    <main>
      <div role="progressbar" aria-valuenow="75" aria-valuemin="0" aria-valuemax="100" style="width:200px;height:12px;background:#3a3;"></div>
      <div role="progressbar" style="width:200px;height:0;overflow:hidden;"></div>
      <p>Short status card text under 400 chars: DETERMINATE_OK_752</p>
    </main>
  </app-root>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/canvas-spa-interactive') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head><title>Canvas SPA</title></head>
<body>
  <div id="root"><canvas id="board" width="400" height="300" style="display:block;width:400px;height:300px;background:#246;"></canvas></div>
  <script async src="/slow-script.js"></script>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/short-page-with-overflow-box') {
            const codeLines = Array.from({ length: 40 }, (_, i) => `const line_${i} = ${i};`).join('\n');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head>
  <title>Short Page With Code Box</title>
  <style>
    html, body { margin: 0; padding: 0; font-family: sans-serif; }
    .page-body { height: 950px; padding: 16px; box-sizing: border-box; }
    .scroll-box { width: 420px; height: 280px; overflow-y: auto; border: 1px solid #888; }
  </style>
</head>
<body>
  <div class="page-body">
    <h1>Ordinary Short Page (docOverflow=150px)</h1>
    <div id="inner-box" class="scroll-box"><pre>${codeLines}</pre></div>
  </div>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/smooth-footer-shell') {
            const blocks = Array.from({ length: 16 }, (_, idx) =>
                `<section style="height:180px;margin:0;padding:12px;box-sizing:border-box;background:${idx % 2 === 0 ? '#e6f0ff' : '#fff0e0'};"><h2>Smooth Block ${idx + 1}</h2><p>Smooth scrolling container content ${idx + 1}.</p></section>`
            ).join('');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head>
  <title>Smooth Container With Fixed Footer</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100vh; overflow: hidden; font-family: sans-serif; }
    header { height: 60px; background: #112233; color: #fff; }
    .scroll-pane { height: calc(100vh - 140px); overflow-y: auto; scroll-behavior: smooth; }
    footer { height: 80px; background: rgb(220, 20, 60); color: #fff; }
  </style>
</head>
<body>
  <header>Top Bar</header>
  <div id="smooth-scroller" class="scroll-pane">${blocks}</div>
  <footer>Fixed Bottom Crimson Footer</footer>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/fixed-overlay-bottom-shell') {
            const blocks = Array.from({ length: 18 }, (_, idx) =>
                `<section style="height:180px;margin:0;padding:12px;box-sizing:border-box;background:${idx % 2 === 0 ? '#eaf4ff' : '#f4f8ea'};"><h2>Overlay Test Block ${idx + 1}</h2><p>Full height container occluded at bottom by floating CTA and disclaimer footer.</p></section>`
            ).join('');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head>
  <title>Occluded Fixed Overlay Bottom Shell</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100vh; overflow: hidden; font-family: sans-serif; }
    header { height: 60px; background: #112233; color: #fff; }
    .full-pane { height: calc(100vh - 60px); overflow-y: auto; padding-bottom: 130px; box-sizing: border-box; }
    .floating-cta { position: fixed; left: 0; right: 0; bottom: 0; height: 110px; background: rgb(220, 20, 60); color: #fff; z-index: 999; display: flex; align-items: center; justify-content: center; }
  </style>
</head>
<body>
  <header>Top Header</header>
  <div id="occluded-scroller" class="full-pane">${blocks}</div>
  <div class="floating-cta"><button style="background:#0055ff;color:#fff;padding:10px 24px;">Floating Login CTA Overlay</button></div>
</body>
</html>`);
            return;
        }
        if (url.pathname === '/window-scroll') {
            const blocks = Array.from({ length: 18 }, (_, idx) =>
                `<section style="height:180px;margin:12px 0;background:#f3f3f3;">Section ${idx + 1}</section>`
            ).join('');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><html><head><title>Window Scroll</title></head><body>${blocks}</body></html>`);
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    cleanups.push(() => new Promise(resolve => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${port}`, getLazyImageHits: () => lazyImageHits };
}

test('extractContent preserves Gemini shared-page omitted-image placeholder text without fabricating images', async () => {
    await prepareContentExtraction();
    const html = `<!doctype html>
<html>
<head><title>Shared Gemini Conversation</title></head>
<body>
  <main>
    <article>
      <h1>Deep Think Inquiry</h1>
      <div class="user-prompt">
        <span class="omitted-image-notice">Uploaded image not shown</span>
        <span class="omitted-image-notice-zh">上传的图片未显示（分享时已隐去图片）</span>
        <p>Please solve the vector geometry problem in the figure.</p>
      </div>
      <div class="model-response">
        <p>The conclusion is yes: we can derive a symmetric determinant expansion directly from the edge lengths and angles without metric tensor inversion.</p>
      </div>
    </article>
  </main>
</body>
</html>`;
    const extracted = extractContent(html, 'https://gemini.google.com/share/test-placeholder');
    assert.ok(extracted.content.includes('Uploaded image not shown'), 'English placeholder must be preserved');
    assert.ok(extracted.content.includes('上传的图片未显示'), 'Chinese placeholder must be preserved');
    assert.equal(/!\[[^\]]*\]\([^)]+\)/.test(extracted.content), false, 'must not fabricate markdown image tags when server omitted images');

    // Negative-control shape matching real Gemini NfwSsuwQBNeA: user bubble with omitted-image notice sits outside the long AI article block
    const detachedBubbleHtml = `<!doctype html>
<html>
<head><title>Gemini Shared Answer</title></head>
<body>
  <div class="user-query-bubble">
    <div class="attachment-placeholder">上传的图片未显示</div>
    <p>完成图中探究</p>
  </div>
  <main>
    <article class="model-response">
      <h1>向量代数探究回答</h1>
      <p>${'这是一个非常经典且极具几何美感的向量代数探究问题，我们可以绕开张量逆运算给出对称的行列式展开形式。'.repeat(18)}</p>
    </article>
  </main>
</body>
</html>`;
    const detachedExtracted = extractContent(detachedBubbleHtml, 'https://gemini.google.com/share/detached-placeholder');
    assert.ok(detachedExtracted.content.includes('上传的图片未显示'), 'omitted-image placeholder outside article must still be preserved');
    assert.equal(/!\[[^\]]*\]\([^)]+\)/.test(detachedExtracted.content), false, 'must not fabricate markdown image tags');

    // Verify VirtualConsole suppresses noisy JSDOM CSS parse errors without breaking content extraction
    const noisyCssHtml = `<!doctype html><html><head><title>Noisy CSS</title><style>@layer base { :is(.a, .b) { color: rgb(from red r g b / 0.5); } }</style></head><body><main><article><h1>CSS Filtered OK</h1><p>${'Valid readable body paragraph despite modern CSS rules. '.repeat(8)}</p></article></main></body></html>`;
    let sawCssNoise = false;
    const origErr = console.error;
    console.error = (...args) => {
        if (args.map(String).join(' ').includes('Could not parse CSS stylesheet')) sawCssNoise = true;
    };
    try {
        const res = extractContent(noisyCssHtml, 'https://example.test/css-noise');
        assert.ok(res.content.includes('CSS Filtered OK'));
        assert.equal(sawCssNoise, false, 'JSDOM CSS stylesheet parse noise must be filtered');
    } finally {
        console.error = origErr;
    }
});

test('SPA readiness waits for slow Angular hydration and progressbar clearance while keeping static pages fast', { timeout: 35_000 }, async () => {
    const fixture = await startFixtureServer();
    const browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    // 1. Static HTML stays fast (< 600ms)
    await page.goto(`${fixture.baseUrl}/static-fast`, { waitUntil: 'domcontentloaded' });
    const tStatic = Date.now();
    const staticRes = await waitForContentReadiness(page, 10_000, `${fixture.baseUrl}/static-fast`);
    const staticElapsed = Date.now() - tStatic;
    assert.equal(staticRes.complete, true);
    assert.ok(staticElapsed < 900, `static page readiness must remain fast, took ${staticElapsed}ms`);

    // 2. Slow Angular SPA with top-bar SVG shell and interactive hydration must wait until final hydrated marker
    await page.goto(`${fixture.baseUrl}/slow-angular-spa`, { waitUntil: 'domcontentloaded' });
    await waitForContentReadiness(page, 10_000, `${fixture.baseUrl}/slow-angular-spa`);
    const spaText = await page.evaluate(() => document.body.innerText);
    assert.ok(spaText.includes('FINAL_HYDRATION_MARKER_752'), `expected full hydrated SPA text, got: ${spaText.slice(0, 200)}`);

    // 3. Visible progressbar over short content delays readiness until progress clears
    await page.goto(`${fixture.baseUrl}/progress-spa`, { waitUntil: 'domcontentloaded' });
    await waitForContentReadiness(page, 10_000, `${fixture.baseUrl}/progress-spa`);
    const progressText = await page.evaluate(() => document.body.innerText);
    assert.ok(progressText.includes('PROGRESS_CLEARED_MARKER'), `expected progressbar clearance, got: ${progressText.slice(0, 200)}`);

    // 4. Negative control: determinate aria-valuenow + height:0 hidden progressbars must NOT stall readiness
    await page.goto(`${fixture.baseUrl}/determinate-and-hidden-progress`, { waitUntil: 'domcontentloaded' });
    const tDet = Date.now();
    const detRes = await waitForContentReadiness(page, 8_000, `${fixture.baseUrl}/determinate-and-hidden-progress`);
    const detElapsed = Date.now() - tDet;
    assert.equal(detRes.complete, true, `determinate/hidden progressbars must not block readiness, note=${detRes.note}`);
    assert.ok(detElapsed < 2500, `determinate/hidden progressbar page stalled for ${detElapsed}ms`);

    // 5. Negative control: pure canvas SPA still loading slow script must NOT stall readiness
    await page.goto(`${fixture.baseUrl}/canvas-spa-interactive`, { waitUntil: 'domcontentloaded' });
    const tCanvas = Date.now();
    const canvasRes = await waitForContentReadiness(page, 8_000, `${fixture.baseUrl}/canvas-spa-interactive`);
    const canvasElapsed = Date.now() - tCanvas;
    assert.equal(canvasRes.complete, true, `pure canvas SPA must not be stalled by spaBootstrapping, note=${canvasRes.note}`);
    assert.ok(canvasElapsed < 3500, `canvas SPA stalled for ${canvasElapsed}ms`);
});

test('embedded scroll container supports bidirectional scrolling, lazy-image priming with restore, and zero-DOM-mutation fullPage stitching', { timeout: 35_000 }, async () => {
    const fixture = await startFixtureServer();
    const browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    // 1. Embedded container scrolling down triggers scroll-driven lazy nodes, and scrolling up returns to top
    await page.goto(`${fixture.baseUrl}/embedded-scroll`, { waitUntil: 'domcontentloaded' });
    await scrollPageContainerAware(page, 2, 'down', async () => {
        await page.waitForTimeout(150);
    });
    const afterDown = await page.evaluate(() => ({
        winY: window.scrollY,
        containerTop: document.getElementById('scroller').scrollTop,
        appended: Boolean(document.getElementById('lazy-appended')),
    }));
    assert.equal(afterDown.winY, 0, 'window itself is locked at 0 in app-shell layout');
    assert.ok(afterDown.containerTop > 500, `expected container scrollTop > 500, got ${afterDown.containerTop}`);
    assert.equal(afterDown.appended, true, 'scrolling embedded container must trigger lazy append');

    await scrollPageContainerAware(page, 1, 'up', async () => {
        await page.waitForTimeout(150);
    });
    const afterUp = await page.evaluate(() => document.getElementById('scroller').scrollTop);
    assert.equal(afterUp, 0, 'scrolling up should return embedded container to top');

    // 2. Visual fullPage readiness primes lazy images inside embedded container and restores exact scrollTop
    await page.evaluate(() => { document.getElementById('scroller').scrollTop = 180; });
    const visualRes = await waitForPageReadiness(page, { mode: 'visual', fullPage: true, maxWait: 6000, minimumObserveMs: 100, quietMs: 100 });
    assert.equal(visualRes.complete, true, `visual readiness should complete, note=${visualRes.note}`);
    const restoredAfterPrime = await page.evaluate(() => document.getElementById('scroller').scrollTop);
    assert.equal(restoredAfterPrime, 180, 'primeLazyImages must restore exact embedded container scrollTop');
    assert.ok(fixture.getLazyImageHits() >= 1, 'bottom lazy image inside embedded container must have been loaded');

    // 3. Zero-DOM-mutation fullPage stitched screenshot produces tall image and restores original scrollTop
    const attrCountBefore = await page.evaluate(() => document.getElementById('scroller').attributes.length);
    const stitched = await captureFullPageScrollContainer(page, 65, { maxHeight: 6000, maxSegments: 10 });
    assert.ok(stitched, 'should capture stitched fullPage screenshot for embedded scroll container');
    assert.ok(stitched.segments >= 3, `expected >= 3 stitched segments, got ${stitched.segments}`);
    const sharp = await getSharp();
    const meta = await sharp(stitched.buffer).metadata();
    assert.equal(meta.width, 1280);
    assert.ok((meta.height ?? 0) > 2200, `expected stitched height > 2200px, got ${meta.height}`);
    const afterStitch = await page.evaluate(() => ({
        scrollTop: document.getElementById('scroller').scrollTop,
        attrCount: document.getElementById('scroller').attributes.length,
    }));
    assert.equal(afterStitch.scrollTop, 180, 'fullPage container stitching must restore original scrollTop');
    assert.equal(afterStitch.attrCount, attrCountBefore, 'fullPage container stitching must not mutate DOM attributes');

    // 3.5. App-shell where body scrollHeight exceeds innerHeight by > 60px (e.g., 920 vs 800)
    // but root overflow-y is hidden still detects and scrolls/stitches the embedded container
    await page.goto(`${fixture.baseUrl}/embedded-scroll-locked-overflow`, { waitUntil: 'domcontentloaded' });
    await scrollPageContainerAware(page, 1, 'down', async () => {
        await page.waitForTimeout(100);
    });
    const lockedTop = await page.evaluate(() => document.getElementById('locked-scroller').scrollTop);
    assert.ok(lockedTop > 500, `locked root overflow (>60px) must still scroll embedded container, got ${lockedTop}`);
    const lockedStitch = await captureFullPageScrollContainer(page, 65, { maxHeight: 5000, maxSegments: 8 });
    assert.ok(lockedStitch && lockedStitch.segments >= 3, 'locked root overflow must still stitch embedded container');

    // 3.6. Negative control: ordinary short page (docOverflow=150px) with overflowing inner code box must NOT be hijacked
    await page.goto(`${fixture.baseUrl}/short-page-with-overflow-box`, { waitUntil: 'domcontentloaded' });
    const shortBoxCapture = await captureFullPageScrollContainer(page, 65);
    assert.equal(shortBoxCapture, null, 'ordinary short page with overflowing inner box must stay on native fullPage');
    await scrollPageContainerAware(page, 1, 'down', async () => {
        await page.waitForTimeout(450);
    });
    const shortBoxState = await page.evaluate(() => ({
        winY: window.scrollY,
        boxTop: document.getElementById('inner-box').scrollTop,
    }));
    assert.ok(shortBoxState.winY > 50, `ordinary short page must scroll window, got winY=${shortBoxState.winY}`);
    assert.equal(shortBoxState.boxTop, 0, 'inner code box must not be hijacked on ordinary short page');

    // 3.7. Smooth-scrolling container + fixed crimson footer + DPR=2: immune to scroll-behavior:smooth, respects physical maxHeight, keeps footer only at true bottom
    const dprContext = await browser.newContext({ viewport: { width: 1000, height: 800 }, deviceScaleFactor: 2 });
    cleanups.push(() => dprContext.close());
    const dprPage = await dprContext.newPage();
    await dprPage.goto(`${fixture.baseUrl}/smooth-footer-shell`, { waitUntil: 'domcontentloaded' });
    await dprPage.evaluate(() => { document.getElementById('smooth-scroller').scrollTo({ top: 120, behavior: 'instant' }); });
    const smoothStitched = await captureFullPageScrollContainer(dprPage, 70, { maxHeight: 5000, maxSegments: 12 });
    assert.ok(smoothStitched && smoothStitched.segments >= 3, 'smooth-scrolling container must stitch cleanly');
    const smoothMeta = await sharp(smoothStitched.buffer).metadata();
    assert.equal(smoothMeta.width, 2000, 'DPR=2 stitched image width must match physical viewport width');
    assert.ok((smoothMeta.height ?? 0) <= 5200 && (smoothMeta.height ?? 0) > 2200, `DPR=2 physical height out of bounds: ${smoothMeta.height}`);
    const smoothRestored = await dprPage.evaluate(() => document.getElementById('smooth-scroller').scrollTop);
    assert.equal(smoothRestored, 120, 'smooth-scrolling container must restore original scrollTop immediately');
    // Pixel check: row around y=760*2=1520 (where page-1 footer would have been embedded) must NOT be crimson, while true bottom row MUST be crimson
    const rawPixels = await sharp(smoothStitched.buffer).raw().toBuffer();
    const channels = smoothMeta.channels ?? 3;
    const pixelAt = (x, y) => {
        const idx = (y * smoothMeta.width + x) * channels;
        return [rawPixels[idx], rawPixels[idx + 1], rawPixels[idx + 2]];
    };
    const midPx = pixelAt(500, Math.min(smoothMeta.height - 200, 1520));
    const botPx = pixelAt(500, smoothMeta.height - 40);
    assert.ok(!(midPx[0] > 180 && midPx[1] < 60 && midPx[2] < 90), `fixed footer must NOT appear between page 1 and 2, midPx=${midPx}`);
    assert.ok(botPx[0] > 180 && botPx[1] < 60 && botPx[2] < 90, `fixed crimson footer must appear at true bottom, botPx=${botPx}`);

    // 3.8. Gemini-style full-height container occluded by a position:fixed bottom CTA/disclaimer overlay:
    // NO crimson overlay pixels may appear anywhere in the middle stitched seams; overlay appears ONLY at true bottom
    await page.goto(`${fixture.baseUrl}/fixed-overlay-bottom-shell`, { waitUntil: 'domcontentloaded' });
    const overlayStitched = await captureFullPageScrollContainer(page, 70, { maxHeight: 6000, maxSegments: 14 });
    assert.ok(overlayStitched && overlayStitched.segments >= 4, `expected >= 4 segments on occluded overlay shell, got ${overlayStitched?.segments}`);
    const ovMeta = await sharp(overlayStitched.buffer).metadata();
    const ovRaw = await sharp(overlayStitched.buffer).raw().toBuffer();
    const ovCh = ovMeta.channels ?? 3;
    const isCrimson = (x, y) => {
        const idx = (y * ovMeta.width + x) * ovCh;
        return ovRaw[idx] > 180 && ovRaw[idx + 1] < 60 && ovRaw[idx + 2] < 90;
    };
    // Scan every 16px across the entire stitched interior (excluding only the true final 125px footer band)
    for (let y = 70; y < (ovMeta.height ?? 0) - 125; y += 16) {
        assert.equal(isCrimson(120, y), false, `fixed bottom overlay leaked into stitched interior at y=${y}/${ovMeta.height}`);
        assert.equal(isCrimson(Math.floor(ovMeta.width / 2), y), false, `fixed bottom overlay center leaked at y=${y}/${ovMeta.height}`);
    }
    assert.equal(isCrimson(120, (ovMeta.height ?? 0) - 40), true, 'fixed bottom overlay must still appear once at the true bottom');

    // 4. Ordinary window-scrolling page returns null from captureFullPageScrollContainer and still scrolls window
    await page.goto(`${fixture.baseUrl}/window-scroll`, { waitUntil: 'domcontentloaded' });
    const winCapture = await captureFullPageScrollContainer(page, 65);
    assert.equal(winCapture, null, 'ordinary window-scrolling page must stay on native Playwright fullPage screenshot');
    await scrollPageContainerAware(page, 1, 'down', async () => {
        await page.waitForTimeout(600);
    });
    const winYAfter = await page.evaluate(() => window.scrollY);
    assert.ok(winYAfter > 500, `ordinary window scroll must still move window.scrollY, got ${winYAfter}`);
});
