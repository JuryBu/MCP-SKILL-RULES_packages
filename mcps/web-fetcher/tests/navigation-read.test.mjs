import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { readDuringNavigation, isNavigationReadError, NavigationReadError, pageReadFailure } from '../src/navigation-read.ts';
import { localCacheHeaders, observeNavigation } from '../src/native-navigation.ts';
import { runWithRequestContext, getRequestContext } from '../src/request-context.ts';

function cacheFixture({ url, method = 'GET', navigation = false, frameUrl = url, headers = {} }) {
    return { url, method, navigation, frameUrl, headers: { ':authority': 'fixture', accept: 'text/html', pragma: 'stale', ...headers } };
}

function requestFixture({ method = 'GET', navigation = false, failure, redirected = false } = {}) {
    return {
        method: () => method,
        isNavigationRequest: () => navigation, failure: () => failure && ({ errorText: failure }),
        redirectedFrom: () => redirected ? {} : null,
    };
}

test('remote documents, background traffic and local submissions use unmodified browser requests', () => {
    for (const url of ['https://example.test/', 'http://example.test/', 'file:///cover.png']) {
        for (const navigation of [true, false]) {
            assert.equal(localCacheHeaders(cacheFixture({ url, navigation })), undefined);
        }
    }
    const url = 'http://127.0.0.1:8000/app';
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
        assert.equal(localCacheHeaders(cacheFixture({ url, method })), undefined);
    }
    assert.equal(localCacheHeaders(cacheFixture({ url, frameUrl: 'http://127.0.0.1:8001/' })), undefined);
    assert.equal(localCacheHeaders(cacheFixture({ url, frameUrl: 'about:blank' })), undefined);
    assert.equal(localCacheHeaders(cacheFixture({ url, headers: { Origin: 'http://127.0.0.1:8001' } })), undefined);
    assert.equal(localCacheHeaders(cacheFixture({ url, headers: { 'Sec-Fetch-Site': 'same-site' } })), undefined);
});

test('only local navigations and safe same-origin resources receive clean cache overrides', () => {
    const url = 'http://127.0.0.1:8000/app';
    for (const request of [cacheFixture({ url, navigation: true, frameUrl: 'about:blank' }), cacheFixture({ url })]) {
        const headers = localCacheHeaders(request);
        assert.match(headers['Cache-Control'], /no-cache/);
        assert.equal(headers.Pragma, 'no-cache');
        assert.equal(headers.accept, 'text/html');
        assert.equal(headers.pragma, undefined);
        assert.equal(headers[':authority'], undefined);
    }
});

test('retry only a known first-hop connection failure, never after a commit, redirect or submission', () => {
    for (const scenario of ['refused', 'dns', 'timeout', 'response-lost', 'unknown', 'committed', 'redirect', 'second', 'submitted']) {
        const main = { url: () => 'https://example.test/' };
        const page = Object.assign(new EventEmitter(), { mainFrame: () => main });
        const tracker = observeNavigation(page);
        const failures = { dns: 'net::ERR_NAME_NOT_RESOLVED', timeout: 'net::ERR_TIMED_OUT', 'response-lost': 'net::ERR_CONNECTION_RESET', unknown: null };
        const failure = scenario in failures ? failures[scenario] : 'net::ERR_CONNECTION_REFUSED';
        page.emit('request', requestFixture({ navigation: true, failure, redirected: scenario === 'redirect' }));
        if (scenario === 'committed') page.emit('framenavigated', main);
        if (scenario === 'second') page.emit('request', requestFixture({ navigation: true }));
        if (scenario === 'submitted') page.emit('request', requestFixture({ method: 'POST' }));
        assert.equal(tracker.hasSubmitted(), scenario === 'submitted');
        assert.equal(tracker.canRetryFirstConnection(), ['refused', 'dns'].includes(scenario), scenario);
        tracker.dispose();
        assert.equal(page.listenerCount('request') + page.listenerCount('framenavigated'), 0);
    }
});

function makePage() {
    const page = new EventEmitter();
    const frame = {};
    page.currentUrl = 'http://example.test/start';
    page.closed = false;
    page.url = () => page.currentUrl;
    page.isClosed = () => page.closed;
    page.mainFrame = () => frame;
    page.waitForLoadState = async () => {};
    page.navigate = url => { page.currentUrl = url; page.emit('framenavigated', frame); };
    return page;
}

test('stable read runs exactly once without adding recovery wait', async () => {
    const page = makePage();
    let calls = 0;
    const started = performance.now();
    assert.equal(await readDuringNavigation(page, async () => { calls++; return 'body'; }, { phase: 'unit.content' }), 'body');
    assert.equal(calls, 1);
    assert.ok(performance.now() - started < 250);
    assert.equal(page.listenerCount('framenavigated'), 0);
});

for (const message of ['Execution context was destroyed, most likely because of a navigation', 'Unable to retrieve content because the page is navigating and changing the content.']) {
    test(`bounded read recovers supported navigation error: ${message}`, async () => {
        const page = makePage();
        let calls = 0;
        const result = await readDuringNavigation(page, async () => {
            calls++;
            if (calls === 1) { page.navigate('http://example.test/final'); throw new Error(message); }
            return 'final body';
        }, { phase: 'unit.content' });
        assert.equal(result, 'final body');
        assert.equal(calls, 2);
        assert.equal(page.listenerCount('framenavigated'), 0);
    });
}

test('a commit observed during a successful read invalidates the old result', async () => {
    const page = makePage();
    let calls = 0;
    const result = await readDuringNavigation(page, async () => {
        calls++;
        if (calls === 1) { page.navigate('http://example.test/final'); return 'stale'; }
        return 'current';
    }, { phase: 'unit.content' });
    assert.equal(result, 'current');
    assert.equal(calls, 2);
});

test('unrelated child-frame commit does not replay a main-frame read', async () => {
    const page = makePage();
    let calls = 0;
    assert.equal(await readDuringNavigation(page, async () => { calls++; page.emit('framenavigated', {}); return 'body'; }, { phase: 'unit.content' }), 'body');
    assert.equal(calls, 1);
});

test('non-navigation errors never replay', async () => {
    const page = makePage();
    let calls = 0;
    await assert.rejects(readDuringNavigation(page, async () => { calls++; throw new Error('Script syntax failed'); }, { phase: 'unit.content' }), error => {
        assert.ok(error instanceof NavigationReadError);
        assert.equal(error.diagnostics.retries, 0);
        return /Script syntax/.test(error.message);
    });
    assert.equal(calls, 1);
});

test('repeated navigation stops at the original retry bound and retains exact phase and URLs', async () => {
    const page = makePage();
    let calls = 0;
    await assert.rejects(readDuringNavigation(page, async () => { calls++; page.navigate('http://example.test/final'); throw new Error('Execution context was destroyed'); }, { phase: 'html.selector', maxRetries: 2 }), error => {
        const failure = pageReadFailure(error, 'fallback', 'http://example.test/start');
        assert.equal(failure.phase, 'html.selector');
        assert.equal(failure.finalUrl, 'http://example.test/final');
        assert.equal(failure.retries, 2);
        assert.equal(failure.code, 'navigation_read_interrupted');
        return true;
    });
    assert.equal(calls, 3);
    assert.equal(page.listenerCount('framenavigated'), 0);
});

test('closed page is not retried', async () => {
    const page = makePage();
    let calls = 0;
    await assert.rejects(readDuringNavigation(page, async () => { calls++; page.closed = true; throw new Error('Execution context was destroyed'); }, { phase: 'unit.content' }), /页面已关闭/);
    assert.equal(calls, 1);
    assert.equal(page.listenerCount('framenavigated'), 0);
});

test('detached frame is not retried', async () => {
    const page = makePage();
    let calls = 0;
    const frame = { page: () => page, isDetached: () => true, url: () => page.url() };
    await assert.rejects(readDuringNavigation(frame, async () => { calls++; return 'stale'; }, { phase: 'unit.frame' }), /frame 已脱离/);
    assert.equal(calls, 0);
});

test('cancel interrupts an outstanding read without replay and releases its event listener', async () => {
    const page = makePage();
    const controller = new AbortController();
    let calls = 0;
    await runWithRequestContext({ signal: controller.signal, timeoutMs: 2000 }, async () => {
        const timer = setTimeout(() => controller.abort(), 25);
        try {
            await assert.rejects(readDuringNavigation(page, async () => { calls++; return new Promise(() => {}); }, { phase: 'unit.cancel' }), error => error.code === 'request_cancelled');
        } finally { clearTimeout(timer); }
    });
    assert.equal(calls, 1);
    assert.equal(page.listenerCount('framenavigated'), 0);
});

test('request deadline is not extended while recovering navigation', async () => {
    const page = makePage();
    const started = performance.now();
    let calls = 0;
    await runWithRequestContext({ timeoutMs: 80 }, async () => {
        const original = getRequestContext().deadline;
        page.waitForLoadState = () => new Promise(() => {});
        await assert.rejects(readDuringNavigation(page, async () => { calls++; throw new Error('Execution context was destroyed'); }, { phase: 'unit.deadline' }), error => error.code === 'request_deadline_exceeded');
        assert.equal(getRequestContext().deadline, original);
    });
    assert.equal(calls, 1);
    assert.ok(performance.now() - started < 600);
    assert.equal(page.listenerCount('framenavigated'), 0);
});

test('already-expired request never starts the read', async () => {
    const page = makePage();
    let calls = 0;
    await runWithRequestContext({ deadline: performance.now() - 1 }, async () => {
        await assert.rejects(readDuringNavigation(page, async () => { calls++; return 'body'; }, { phase: 'unit.expired' }), error => error.code === 'request_deadline_exceeded');
    });
    assert.equal(calls, 0);
});

test('a local zero read budget never starts the read', async () => {
    const page = makePage();
    let calls = 0;
    await assert.rejects(readDuringNavigation(page, async () => { calls++; return 'body'; }, { phase: 'unit.local-expired', timeoutMs: 0 }), /读取期限已到/);
    assert.equal(calls, 0);
});

test('page and frame closure messages are excluded from navigation recovery', () => {
    assert.equal(isNavigationReadError(new Error('Target page, context or browser has been closed')), false);
    assert.equal(isNavigationReadError(new Error('Frame was detached')), false);
    assert.equal(isNavigationReadError(new Error('Execution context user validation failed')), false);
});
