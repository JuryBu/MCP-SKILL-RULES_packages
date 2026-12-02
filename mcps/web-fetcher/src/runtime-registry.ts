/**
 * 零重依赖运行时注册表（v7.5.0）
 *
 * 供延迟加载的重模块（local-server / sessions / desktop / human-browser / antigravity-cli / browser）
 * 在首次实际加载时自注册 cleanup hook、页面池状态提供者与浏览器空闲释放检查。
 * 确保 MCP 空载启动、只读查询与空闲退出均不会反手拉起 playwright / jsdom / sharp 等重依赖。
 */

export type CleanupHook = () => unknown | Promise<unknown>;

export interface RegisteredCleanupHook {
    name: string;
    priority: number;
    fn: CleanupHook;
}

export interface PoolStatsSnapshot {
    activePages: number;
    maxConcurrentPages: number;
    warningThreshold: number;
    isNearLimit: boolean;
    admission?: unknown;
}

export type PoolStatsProvider = () => PoolStatsSnapshot;
export type IdleBrowserCheck = (idleMs: number) => void | Promise<void>;

export const CLEANUP_PRIORITIES = {
    localServer: 10,
    sessions: 20,
    desktop: 30,
    humanBrowser: 40,
    antigravityCli: 50,
    browser: 60,
} as const;

interface CleanupEntry extends RegisteredCleanupHook {
    order: number;
}

const cleanupHooks = new Map<string, CleanupEntry>();
let nextOrder = 0;
let poolStatsProvider: PoolStatsProvider | undefined;
let idleBrowserCheck: IdleBrowserCheck | undefined;

function readPositiveIntEnv(name: string, fallback: number): number {
    const raw = process.env[name];
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function registerCleanupHook(name: string, priority: number, fn: CleanupHook): void {
    const existing = cleanupHooks.get(name);
    cleanupHooks.set(name, {
        name,
        priority,
        fn,
        order: existing ? existing.order : nextOrder++,
    });
}

export function unregisterCleanupHook(name: string): boolean {
    return cleanupHooks.delete(name);
}

export function getRegisteredCleanupNames(): string[] {
    return [...cleanupHooks.values()]
        .sort((left, right) => left.priority - right.priority || left.order - right.order)
        .map(entry => entry.name);
}

export async function runRegisteredCleanups(
    onError?: (name: string, error: unknown) => void,
): Promise<void> {
    const ordered = [...cleanupHooks.values()]
        .sort((left, right) => left.priority - right.priority || left.order - right.order);
    for (const entry of ordered) {
        try {
            await entry.fn();
        } catch (error) {
            if (onError) {
                onError(entry.name, error);
            } else {
                console.error(`[web-fetcher] ${entry.name} 关闭失败: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
}

export function registerPoolStatsProvider(fn: PoolStatsProvider): void {
    poolStatsProvider = fn;
}

export function getRegisteredPoolStats(): PoolStatsSnapshot {
    if (poolStatsProvider) return poolStatsProvider();
    return {
        activePages: 0,
        maxConcurrentPages: readPositiveIntEnv("WEB_FETCHER_MAX_CONCURRENT_PAGES", 8),
        warningThreshold: readPositiveIntEnv("WEB_FETCHER_PAGE_POOL_WARNING_THRESHOLD", 3),
        isNearLimit: false,
        admission: undefined,
    };
}

export function registerIdleBrowserCheck(fn: IdleBrowserCheck): void {
    idleBrowserCheck = fn;
}

export async function runIdleBrowserCheck(idleMs: number): Promise<void> {
    if (!idleBrowserCheck) return;
    await idleBrowserCheck(idleMs);
}

export function resetRuntimeRegistryForTest(): void {
    cleanupHooks.clear();
    nextOrder = 0;
    poolStatsProvider = undefined;
    idleBrowserCheck = undefined;
}
