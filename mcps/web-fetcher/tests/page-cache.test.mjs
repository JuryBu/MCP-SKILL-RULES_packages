import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { isLoopbackPageUrl, pageCache } from '../src/cache.ts';

beforeEach(() => pageCache.clear());

test('loopback pages are never cached, but similar non-loopback hosts are', () => {
    for (const url of [
        'http://localhost:5173/app',
        'https://workspace.localhost/',
        'http://127.0.0.42:5174/',
        'https://[::1]:443/',
        'http://0.0.0.0:5173/',
        'http://[::]:5173/',
        'http://[::ffff:127.0.0.1]:5173/',
        'http://[::ffff:7fff:2a]:5173/',
        'http://[::ffff:0.0.0.0]:5173/',
    ]) {
        assert.equal(isLoopbackPageUrl(url), true, url);
        pageCache.set(url, 'latest source');
        assert.equal(pageCache.get(url), null, url);
    }
    for (const remote of ['https://127.example.test/app', 'https://[::ffff:192.0.2.7]/app']) {
        assert.equal(isLoopbackPageUrl(remote), false, remote);
        pageCache.set(remote, 'remote content');
        assert.equal(pageCache.get(remote), 'remote content', remote);
    }
});

test('cache evicts the least recently read page under the total byte bound', () => {
    const first = 'https://example.test/first';
    const second = 'https://example.test/second';
    const third = 'https://example.test/third';
    const content = '字'.repeat(1024 * 1024);
    pageCache.set(first, content);
    pageCache.set(second, content);
    assert.equal(pageCache.get(first), content);
    pageCache.set(third, content);
    assert.equal(pageCache.get(second), null);
    assert.equal(pageCache.get(first), content);
    assert.equal(pageCache.get(third), content);
});

test('expiry, replacement and deletion release a slot without returning stale content', (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: 0 });
    const url = 'https://example.test/update';
    pageCache.set(url, 'old');
    context.mock.timers.tick(60001);
    assert.equal(pageCache.get(url), null);
    pageCache.set(url, 'new');
    assert.equal(pageCache.get(url), 'new');
    pageCache.set(url, 'x'.repeat(3 * 1024 * 1024));
    assert.equal(pageCache.get(url), null);
    pageCache.set(url, 'again');
    pageCache.delete(url);
    assert.equal(pageCache.get(url), null);
});
