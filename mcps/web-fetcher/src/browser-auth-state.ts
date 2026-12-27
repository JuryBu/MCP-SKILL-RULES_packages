import { createHash } from "node:crypto";
import type { BrowserContext, Page } from "playwright";
import { COOKIES_BACKUP_FILE } from "./constants.js";
import { readCookieSnapshot } from "./storage-delta.js";
import { cookieSiteMatcher, LARGE_COOKIE_POOL, navigationHost } from "./cookie-sites.js";
import {
    cookieStorageKey, getLocalStorageForOrigin, getMaxAutoLocalStorageOriginBytes,
    getMaxAutoLoopbackLocalStorageOriginBytes, isLoopbackOrigin, saveCookieChangesToBackup,
    saveLocalStorageChangesToBackup,
} from "./chrome-helper.js";

const contextStorageBases = new WeakMap<BrowserContext, Map<string, Record<string, string>>>();

function storageBases(context: BrowserContext): Map<string, Record<string, string>> {
    let origins = contextStorageBases.get(context);
    if (!origins) {
        origins = new Map();
        contextStorageBases.set(context, origins);
    }
    return origins;
}

type StoredCookie = Awaited<ReturnType<BrowserContext["cookies"]>>[number];
interface ContextState {
    baseline: Map<string, StoredCookie>;
    disk: Map<string, StoredCookie>;
    eligible: Map<string, StoredCookie>;
    loadedHosts: Set<string>;
    pendingHosts: Map<symbol, string>;
    deleted: Set<string>;
    version?: string;
    expiresAt: number;
}

function cookieSignature(cookie: StoredCookie | undefined): string {
    if (!cookie) return "";
    return JSON.stringify([cookie.name, cookie.value, cookie.domain, cookie.path, cookie.expires,
        cookie.httpOnly, cookie.secure, cookie.sameSite, (cookie as any).partitionKey ?? null]);
}

export class BrowserAuthState {
    private states = new WeakMap<BrowserContext, ContextState>();
    private operations = new WeakMap<BrowserContext, Promise<void>>();

    private async serialized(context: BrowserContext, operation: () => Promise<void>): Promise<void> {
        const previous = this.operations.get(context) ?? Promise.resolve();
        const pending = previous.catch(() => undefined).then(operation);
        this.operations.set(context, pending);
        try {
            await pending;
        } finally {
            if (this.operations.get(context) === pending) this.operations.delete(context);
        }
    }

    private state(context: BrowserContext): ContextState {
        let state = this.states.get(context);
        if (!state) {
            state = {
                baseline: new Map(), disk: new Map(), eligible: new Map(),
                loadedHosts: new Set(), pendingHosts: new Map(), deleted: new Set(), expiresAt: Infinity,
            };
            this.states.set(context, state);
        }
        return state;
    }

    reserveNavigation(context: BrowserContext, url: string): () => void {
        const host = navigationHost(url);
        if (!host) return () => {};
        const pending = this.state(context).pendingHosts;
        const id = Symbol();
        pending.set(id, host);
        return () => { pending.delete(id); };
    }

    async refresh(context: BrowserContext, url?: string): Promise<void> {
        await this.serialized(context, async () => {
            const state = this.state(context);
            const previousVersion = state.version;
            state.version = undefined;
            const { version, bytes } = readCookieSnapshot(COOKIES_BACKUP_FILE);
            const now = Date.now();
            const host = navigationHost(url);
            const cached = version === previousVersion && now < state.expiresAt;
            if (cached && (!host || state.eligible.size <= LARGE_COOKIE_POOL || state.loadedHosts.has(host))) {
                state.version = version;
                return;
            }
            if (!bytes && state.disk.size) throw new Error("Cookie backup unavailable");
            const { disk, eligible, expiresAt } = cached ? state : parseCookieFile(bytes, now);
            const scoped = eligible.size > LARGE_COOKIE_POOL;
            const matches = host && cookieSiteMatcher(host);
            const changed: StoredCookie[] = [];
            for (const [key, cookie] of eligible) {
                if (!state.baseline.has(key)) {
                    if (!scoped || (matches && matches(cookie.domain))) changed.push(cookie);
                } else if (!cached && cookieSignature(cookie) !== cookieSignature(state.disk.get(key))) {
                    changed.push(cookie);
                }
            }
            const removed = cached ? [] : [...state.baseline.keys()].filter(key => !eligible.has(key));
            if (!cached) {
                for (const key of state.disk.keys()) {
                    if (!disk.has(key)) state.deleted.add(key);
                }
            }
            if (removed.length) {
                const actual = new Map((await context.cookies()).map(cookie => [cookieStorageKey(cookie), cookie]));
                const expired = removed.flatMap(key => {
                    const local = actual.get(key);
                    return local && cookieSignature(local) === cookieSignature(state.baseline.get(key))
                        ? [{ ...local, value: "", expires: 1 }] : [];
                });
                if (expired.length) {
                    await context.addCookies(expired);
                    const remaining = await context.cookies();
                    const removedKeys = new Set(expired.map(cookieStorageKey));
                    const stale = remaining.filter(item => removedKeys.has(cookieStorageKey(item)) && item.expires === 1);
                    for (const cookie of stale) {
                        const siblings = remaining.filter(item => item.name === cookie.name && item.domain === cookie.domain
                            && item.path === cookie.path && !removedKeys.has(cookieStorageKey(item)));
                        await context.clearCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path });
                        if (siblings.length) await context.addCookies(siblings);
                    }
                }
                for (const key of removed) state.baseline.delete(key);
            }
            let complete = true;
            if (changed.length) {
                if (scoped || state.baseline.size + changed.length > 3000) {
                    await this.reserveCookieSpace(context, state, changed, host);
                }
                await context.addCookies(changed);
                const actual = new Map((await context.cookies()).map(cookie => [cookieStorageKey(cookie), cookie]));
                for (const cookie of changed) {
                    const key = cookieStorageKey(cookie);
                    const imported = actual.get(key);
                    if (imported) {
                        state.baseline.set(key, imported);
                    } else {
                        state.baseline.delete(key);
                        complete = false;
                    }
                }
            }
            if (!cached) state.loadedHosts.clear();
            if (complete && scoped && host && state.loadedHosts.size < 256) state.loadedHosts.add(host);
            state.disk = disk;
            state.eligible = eligible;
            state.version = complete || scoped ? version : undefined;
            state.expiresAt = expiresAt;
        });
    }

    async cookiesForListing(context: BrowserContext): Promise<StoredCookie[]> {
        const combined = new Map<string, StoredCookie>();
        await this.serialized(context, async () => {
            const state = this.state(context);
            for (const [key, cookie] of state.eligible) {
                if (!state.baseline.has(key)) combined.set(key, cookie);
            }
            for (const cookie of await context.cookies()) combined.set(cookieStorageKey(cookie), cookie);
        });
        return [...combined.values()];
    }

    private async reserveCookieSpace(context: BrowserContext, state: ContextState, incoming: StoredCookie[], host?: string) {
        const existing = await context.cookies();
        const additions = new Set(incoming.map(cookieStorageKey));
        const excess = existing.filter(cookie => !additions.has(cookieStorageKey(cookie))).length + additions.size - 3000;
        if (excess <= 0) return;
        const active = new Set(context.pages().map(page => navigationHost(page.url()))
            .filter((site): site is string => !!site));
        if (host) active.add(host);
        for (const pending of state.pendingHosts.values()) active.add(pending);
        const protectedSites = [...active].map(cookieSiteMatcher);
        const reclaim = existing.filter(cookie => {
            const key = cookieStorageKey(cookie);
            return !additions.has(key) && cookieSignature(state.baseline.get(key)) === cookieSignature(cookie)
                && !protectedSites.some(matches => matches(cookie.domain));
        }).slice(0, excess);
        if (reclaim.length < excess) throw new Error("Insufficient cookie space for navigation");
        await context.addCookies(reclaim.map(cookie => ({ ...cookie, value: "", expires: 1 })));
        const remaining = new Set((await context.cookies()).map(cookieStorageKey));
        for (const cookie of reclaim) {
            const key = cookieStorageKey(cookie);
            if (!remaining.has(key)) state.baseline.delete(key);
        }
        state.loadedHosts.clear();
        if (reclaim.some(cookie => remaining.has(cookieStorageKey(cookie)))) throw new Error("Cookie space not released");
    }

    async save(context: BrowserContext): Promise<boolean> {
        let allSaved = true;
        await this.serialized(context, async () => {
            const state = this.state(context);
            const cookies = await context.cookies();
            const changed = cookies.filter(cookie => {
                const key = cookieStorageKey(cookie);
                if (cookieSignature(cookie) === cookieSignature(state.baseline.get(key))) return false;
                if (state.deleted.has(key)
                    || (!state.baseline.has(key) && state.eligible.has(key))) {
                    allSaved = false;
                    return false;
                }
                return true;
            });
            if (changed.length) {
                state.version = undefined;
                const result = saveCookieChangesToBackup(changed, [...state.disk.values()]);
                if (result.acceptedCookies.length !== changed.length) allSaved = false;
                for (const cookie of result.acceptedCookies) {
                    const key = cookieStorageKey(cookie);
                    state.disk.set(key, cookie);
                    state.baseline.set(key, cookie);
                }
            }
        });
        return allSaved;
    }

    async saveLocalStorage(context: BrowserContext): Promise<boolean> {
        let allSaved = true;
        await this.serialized(context, async () => {
            const state = await context.storageState();
            const origins = storageBases(context);
            const maxRemoteOriginBytes = getMaxAutoLocalStorageOriginBytes();
            const maxLoopbackOriginBytes = getMaxAutoLoopbackLocalStorageOriginBytes();
            for (const entry of state.origins) {
                if (!/^https?:\/\//.test(entry.origin)) continue;
                const maxOriginBytes = isLoopbackOrigin(entry.origin) ? maxLoopbackOriginBytes : maxRemoteOriginBytes;
                const base = origins.get(entry.origin) ?? {};
                const changed = Object.fromEntries(entry.localStorage
                    .filter(item => item.name !== "__mcp_web_fetcher_restore_revision__" && !(Object.hasOwn(base, item.name) && base[item.name] === item.value))
                    .map(item => [item.name, item.value]));
                if (Object.keys(changed).length === 0) continue;
                const result = saveLocalStorageChangesToBackup(entry.origin, changed, base, undefined, { maxOriginBytes });
                origins.set(entry.origin, { ...base, ...result.acceptedValues });
                if (result.rejectedKeys.length > 0 || result.skippedTooLarge) allSaved = false;
            }
        });
        return allSaved;
    }
}

function parseCookieFile(bytes: Buffer | undefined, now: number) {
    const backup: StoredCookie[] = bytes ? JSON.parse(bytes.toString("utf8")) : [];
    if (!Array.isArray(backup)) throw new Error("Cookie backup must be an array");
    const disk = new Map<string, StoredCookie>();
    let expiresAt = Infinity;
    for (const cookie of backup) {
        if (!cookie || typeof cookie.name !== "string" || typeof cookie.domain !== "string"
            || typeof cookie.value !== "string" || !cookie.domain) throw new Error("Invalid cookie record");
        if (cookie.expires !== undefined && !Number.isFinite(cookie.expires)) throw new Error("Invalid cookie expiry");
        disk.set(cookieStorageKey(cookie), cookie);
    }
    const eligible = new Map<string, StoredCookie>();
    for (const [key, cookie] of disk) {
        if (cookie.expires !== undefined && cookie.expires !== -1) {
            if (cookie.expires * 1000 <= now) continue;
            expiresAt = Math.min(expiresAt, cookie.expires * 1000);
        }
        eligible.set(key, cookie);
    }
    return { disk, eligible, expiresAt };
}

export async function installOriginStorage(page: Page, url: string): Promise<void> {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return;
    const entries = getLocalStorageForOrigin(parsed.origin);
    if (!entries || Object.keys(entries).length === 0) return;
    const revision = createHash("sha256").update(JSON.stringify(Object.entries(entries).sort(([left], [right]) => left.localeCompare(right)))).digest("hex");
    await page.addInitScript(({ origin, values, revision }) => {
        if (location.origin !== origin) return;
        const marker = "__mcp_web_fetcher_restore_revision__";
        if (localStorage.getItem(marker) === revision) return;
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
        localStorage.setItem(marker, revision);
    }, { origin: parsed.origin, values: entries, revision });
    if (typeof page.context === "function") storageBases(page.context()).set(parsed.origin, { ...entries });
}
