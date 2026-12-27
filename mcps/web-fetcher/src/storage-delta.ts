import fs from "node:fs";
import { createHash } from "node:crypto";

export type StorageSource = "observed" | "managed" | "recovery";

export function readCookieSnapshot(file: string): { version: string; bytes?: Buffer } {
    const stats = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stats) return { version: "missing" };
    if (!stats.isFile()) throw new Error("Cookie backup is not a regular file");
    const bytes = fs.readFileSync(file);
    return { version: createHash("sha256").update(bytes).digest("hex"), bytes };
}

export function cookieFileVersion(file: string): string {
    return readCookieSnapshot(file).version;
}

export function cookieStorageKey(cookie: any): string {
    const partition = cookie.partitionKey ?? null;
    return JSON.stringify([cookie.domain, cookie.name, cookie.path || "/", partition,
        partition === null ? null : cookie._crHasCrossSiteAncestor ?? true]);
}

export function cookieState(cookie: any): string {
    if (cookie === undefined) return "absent";
    return JSON.stringify(Object.keys(cookie).sort().map(key => [key, cookie[key]]));
}

export function mergeCookies(existing: any[], incoming: any[]): any[] {
    const merged = new Map(existing.map(cookie => [cookieStorageKey(cookie), cookie]));
    for (const cookie of incoming) merged.set(cookieStorageKey(cookie), cookie);
    return [...merged.values()];
}

export class StorageWitness {
    private readonly witnessed = new Set<string>();
    private readonly removed = new Set<string>();

    missing(current: Set<string>): string[] {
        return [...this.witnessed].filter(key => !current.has(key));
    }

    covers(current: Set<string>): boolean {
        return current.size === this.witnessed.size && [...current].every(key => this.witnessed.has(key));
    }

    mayApply(key: string, source: StorageSource): boolean {
        return source !== "recovery" || !this.removed.has(key);
    }

    confirm(accepted: Iterable<string>, removed: Iterable<string>): void {
        for (const key of accepted) {
            this.witnessed.add(key);
            this.removed.delete(key);
        }
        for (const key of removed) {
            this.witnessed.delete(key);
            this.removed.add(key);
        }
    }
}

export function cookieDomainMatches(domain: string, host: string): boolean {
    const name = domain.toLowerCase();
    return name === host || (name.startsWith(".") && (name.slice(1) === host || host.endsWith(name)));
}

export function planCookieChanges(existing: any[], cookies: any[], base: Map<string, any> | undefined, removals: string[], blocked?: ReadonlySet<string>) {
    const current = new Map(existing.map(cookie => [cookieStorageKey(cookie), cookie]));
    const acceptedCookies: any[] = [];
    const deletedKeys: string[] = [];
    let changedCount = 0;
    let rejectedCount = 0;
    for (const cookie of cookies) {
        const key = cookieStorageKey(cookie);
        if (blocked?.has(key)) {
            rejectedCount++;
            continue;
        }
        const stored = cookieState(current.get(key));
        if (stored !== cookieState(cookie)) {
            if (base && stored !== cookieState(base.get(key))) {
                rejectedCount++;
                continue;
            }
            current.set(key, cookie);
            changedCount++;
        }
        acceptedCookies.push({ ...cookie });
    }
    for (const key of removals) {
        if (blocked?.has(key)) {
            rejectedCount++;
            continue;
        }
        if (current.has(key)) {
            if (!base?.has(key) || cookieState(current.get(key)) !== cookieState(base.get(key))) {
                rejectedCount++;
                continue;
            }
            current.delete(key);
        }
        deletedKeys.push(key);
    }
    return { next: [...current.values()], acceptedCookies, changedCount, deletedKeys, rejectedCount };
}

export function cookiesForOrigin(cookies: any[], target: URL, now = Date.now()) {
    const host = target.hostname;
    return cookies.filter(cookie => {
        if (!cookie || typeof cookie.domain !== "string" || !cookie.domain) return false;
        if (cookie.secure && target.protocol !== "https:") return false;
        if (cookie.expires !== undefined && cookie.expires !== -1 && !(cookie.expires > now / 1000)) return false;
        return cookieDomainMatches(cookie.domain, host);
    });
}
