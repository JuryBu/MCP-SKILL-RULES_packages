import fs from "fs";
import { createHash } from "node:crypto";
import type { BrowserContext, Page } from "playwright";
import { COOKIES_BACKUP_FILE } from "./constants.js";
import { cookieFileVersion } from "./storage-delta.js";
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
    backupCookies: StoredCookie[];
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
            state = { baseline: new Map(), backupCookies: [], expiresAt: Infinity };
            this.states.set(context, state);
        }
        return state;
    }

    async refresh(context: BrowserContext): Promise<void> {
        await this.serialized(context, async () => {
            const state = this.state(context);
            const version = cookieFileVersion(COOKIES_BACKUP_FILE);
            const now = Date.now();
            if (version === state.version && now < state.expiresAt) return;
            if (version === "missing" && state.backupCookies.length) throw new Error("Cookie backup unavailable");
            const backup: StoredCookie[] = version === "missing" ? [] : JSON.parse(fs.readFileSync(COOKIES_BACKUP_FILE, "utf8"));
            if (!Array.isArray(backup)) throw new Error("Cookie backup must be an array");
            let expiresAt = Infinity;
            const cookies = backup.filter(cookie => {
                if (!cookie || typeof cookie.name !== "string" || typeof cookie.domain !== "string"
                    || typeof cookie.value !== "string" || !cookie.domain) throw new Error("Invalid cookie record");
                if (cookie.expires === undefined || cookie.expires === -1) return true;
                if (!Number.isFinite(cookie.expires)) throw new Error("Invalid cookie expiry");
                if (cookie.expires * 1000 <= now) return false;
                expiresAt = Math.min(expiresAt, cookie.expires * 1000);
                return true;
            });
            const previous = new Map(state.backupCookies.map(cookie => [cookieStorageKey(cookie), cookie]));
            const current = new Map(cookies.map(cookie => [cookieStorageKey(cookie), cookie]));
            const changed = cookies.filter(cookie => cookieSignature(cookie) !== cookieSignature(previous.get(cookieStorageKey(cookie))));
            const removed = [...previous].filter(([key]) => !current.has(key));
            if (removed.length) {
                const actual = new Map((await context.cookies()).map(cookie => [cookieStorageKey(cookie), cookie]));
                const expired = removed.flatMap(([key]) => {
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
                for (const [key] of removed) state.baseline.delete(key);
            }
            if (changed.length) {
                await context.addCookies(changed);
                const actual = new Map((await context.cookies()).map(cookie => [cookieStorageKey(cookie), cookie]));
                for (const cookie of changed) {
                    const key = cookieStorageKey(cookie);
                    const imported = actual.get(key);
                    if (imported) state.baseline.set(key, imported);
                }
            }
            state.backupCookies = cookies;
            state.version = version;
            state.expiresAt = expiresAt;
        });
    }

    async save(context: BrowserContext): Promise<boolean> {
        let allSaved = true;
        await this.serialized(context, async () => {
            const state = this.state(context);
            const cookies = await context.cookies();
            const changed = cookies.filter(cookie => cookieSignature(cookie) !== cookieSignature(state.baseline.get(cookieStorageKey(cookie))));
            if (changed.length) {
                const result = saveCookieChangesToBackup(changed, state.backupCookies);
                allSaved = result.acceptedCookies.length === changed.length;
                const updated = new Map(state.backupCookies.map(cookie => [cookieStorageKey(cookie), cookie]));
                for (const cookie of result.acceptedCookies) {
                    const key = cookieStorageKey(cookie);
                    updated.set(key, cookie);
                    state.baseline.set(key, cookie);
                }
                state.backupCookies = [...updated.values()];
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
