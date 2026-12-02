/**
 * MCP Memory Store LRU 索引缓存
 * 
 * 设计：
 * - 启动时只加载 _global_index.json（极小）
 * - 首次查询某工作区时加载其 _index.json 到缓存
 * - LRU 保留最近 N 个工作区索引
 * - 超出容量时驱逐最久未访问的
 * 
 * 与 web-fetcher 的 cache.ts 的区别：
 * - web-fetcher 缓存的是页面内容（60秒TTL）
 * - 这里缓存的是工作区索引（无TTL，由 LRU 驱逐控制）
 */

/** 工作区索引中的单条记忆索引项 */
export interface MemoryIndexEntry {
    id: string;
    title: string;
    searchSummary: string;
    autoSummary?: string;  // v1.5: Flash 自动生成的搜索摘要
    autoSummaryProvenance?: string;
    tags: string[];
    category: string;
    createdAt: string;
    updatedAt: string;
    lastAccessed: string;
    sizeBytes: number;
    lineCount: number;
    conversationId?: string;
    pinned?: boolean;
}

/** 工作区索引文件 (_index.json) 的内存表示 */
export interface WorkspaceIndex {
    version: number;
    entries: MemoryIndexEntry[];
}

/** 缓存条目 */
interface CacheItem {
    index: WorkspaceIndex;
    stamp?: string;
}

export class BoundedLru<Key, Value> {
    private readonly items = new Map<Key, { value: Value; bytes: number }>();
    private usedBytes = 0;

    constructor(readonly maxEntries: number, readonly maxBytes: number) {}

    get size(): number { return this.items.size; }
    get bytes(): number { return this.usedBytes; }
    keys(): IterableIterator<Key> { return this.items.keys(); }
    has(key: Key): boolean { return this.items.has(key); }

    get(key: Key): Value | undefined {
        const item = this.items.get(key);
        if (!item) return undefined;
        this.items.delete(key);
        this.items.set(key, item);
        return item.value;
    }

    set(key: Key, value: Value, bytes: number): void {
        this.delete(key);
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.maxBytes || this.maxEntries <= 0) return;
        this.items.set(key, { value, bytes });
        this.usedBytes += bytes;
        while (this.items.size > this.maxEntries || this.usedBytes > this.maxBytes) {
            const first = this.items.keys().next();
            if (first.done) break;
            this.delete(first.value);
        }
    }

    delete(key: Key): void {
        const item = this.items.get(key);
        if (!item) return;
        this.items.delete(key);
        this.usedBytes -= item.bytes;
    }

    clear(): void {
        this.items.clear();
        this.usedBytes = 0;
    }
}

export const memoryIdLocationCache = new BoundedLru<string, string>(4096, 1 * 1024 * 1024);

/**
 * LRU 工作区索引缓存
 */
export class IndexCache {
    private readonly cache: BoundedLru<string, CacheItem>;

    constructor(maxSize = 256, maxBytes = 6 * 1024 * 1024) {
        this.cache = new BoundedLru(maxSize, maxBytes);
    }

    private clearFileCaches?: (hash?: string) => void;

    setFileCacheInvalidator(clear: (hash?: string) => void): void {
        this.clearFileCaches = clear;
    }

    /**
     * 获取工作区索引（命中时更新 LRU 时间戳）
     */
    get(hash: string, stamp?: string): WorkspaceIndex | null {
        const item = this.cache.get(hash);
        if (!item) return null;
        if (stamp !== undefined && item.stamp !== stamp) {
            this.cache.delete(hash);
            return null;
        }
        return item.index;
    }

    /**
     * 设置工作区索引（超出容量时驱逐最旧）
     */
    set(hash: string, index: WorkspaceIndex, stamp?: string, jsonBytes = Buffer.byteLength(JSON.stringify(index))): void {
        this.cache.set(hash, { index, stamp }, jsonBytes * 2 + index.entries.length * 160 + hash.length * 2 + 128);
    }

    /**
     * 手动驱逐某工作区的索引缓存
     */
    evict(hash: string): void {
        this.cache.delete(hash);
        memoryIdLocationCache.clear();
        this.clearFileCaches?.(hash);
    }

    /**
     * 清空全部缓存
     */
    clear(): void {
        this.cache.clear();
        memoryIdLocationCache.clear();
        this.clearFileCaches?.();
    }

    /**
     * 判断某工作区索引是否在缓存中（"热"状态）
     */
    has(hash: string): boolean {
        return this.cache.has(hash);
    }

    /**
     * 获取缓存状态（用于 memory_stats）
     */
    getStats(): { size: number; maxSize: number; keys: string[] } {
        return {
            size: this.cache.size,
            maxSize: this.cache.maxEntries,
            keys: Array.from(this.cache.keys()),
        };
    }
}

// 全局单例
export const indexCache = new IndexCache();
