/**
 * 简单内存缓存
 * 避免短时间内重复抓取同一页面
 */

interface CacheEntry {
    content: string;
    timestamp: number;
    bytes: number;
}

const CACHE_TTL = 60 * 1000; // 60 秒过期
const CACHE_MAX_ENTRIES = 50;
const CACHE_MAX_BYTES = 6 * 1024 * 1024;

export function isLoopbackPageUrl(url: string): boolean {
    try {
        const { protocol, hostname } = new URL(url);
        if (protocol !== 'http:' && protocol !== 'https:') return false;
        const host = hostname.replace(/\.$/, '');
        return host === 'localhost' || host.endsWith('.localhost')
            || host === '0.0.0.0' || host === '[::]' || host === '[::1]'
            || /^127(?:\.\d{1,3}){3}$/.test(host)
            || /^\[::ffff:(?:7f[\da-f]{2}:[\da-f]{1,4}|0:0)\]$/.test(host);
    } catch {
        return false;
    }
}

class PageCache {
    private cache = new Map<string, CacheEntry>();
    private totalBytes = 0;

    /**
     * 获取缓存内容
     */
    get(url: string): string | null {
        if (isLoopbackPageUrl(url)) return null;
        const entry = this.cache.get(url);
        if (!entry) return null;

        if (Date.now() - entry.timestamp > CACHE_TTL) {
            this.delete(url);
            return null;
        }

        this.cache.delete(url);
        this.cache.set(url, entry);
        console.error(`[web-fetcher] 缓存命中: ${url}`);
        return entry.content;
    }

    /**
     * 设置缓存
     */
    set(url: string, content: string): void {
        this.delete(url);
        if (isLoopbackPageUrl(url)) return;
        const bytes = (url.length + content.length) * 2;
        if (bytes > CACHE_MAX_BYTES) return;
        while (this.cache.size >= CACHE_MAX_ENTRIES || this.totalBytes + bytes > CACHE_MAX_BYTES) {
            const oldest = this.cache.keys().next().value;
            if (oldest === undefined) break;
            this.delete(oldest);
        }
        this.cache.set(url, { content, timestamp: Date.now(), bytes });
        this.totalBytes += bytes;
    }

    /**
     * 检查是否有有效缓存
     */
    has(url: string): boolean {
        return this.get(url) !== null;
    }

    delete(url: string): void {
        const entry = this.cache.get(url);
        if (!entry) return;
        this.cache.delete(url);
        this.totalBytes -= entry.bytes;
    }

    /**
     * 清空缓存
     */
    clear(): void {
        this.cache.clear();
        this.totalBytes = 0;
    }
}

export const pageCache = new PageCache();
