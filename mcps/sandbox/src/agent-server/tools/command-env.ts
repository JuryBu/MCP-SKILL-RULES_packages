import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isWithin } from '../security/policy.js';
import { helperEnvironment } from './native.js';
import type { TrustedToolContext } from './types.js';

const WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function normalizeSearchDirectory(value: string): string | undefined {
    const entry = value.trim().replace(/^"([^"]*)"$/, '$1');
    if (!/^[a-z]:[\\/]/i.test(entry) || /[\x00-\x1f<>:"|?*;]/.test(entry.slice(2))) return undefined;
    const normalized = path.win32.normalize(entry);
    return normalized !== path.win32.parse(normalized).root ? normalized : undefined;
}

async function canonicalPath(entry: string): Promise<string | undefined> {
    try { return await realpath(entry); } catch { return undefined; }
}

export async function ordinaryCommandEnvironment(cwd: string, context: Pick<TrustedToolContext, 'roots' | 'protectedPaths'>,
    hostPath = process.env.PATH): Promise<NodeJS.ProcessEnv> {
    const environment = helperEnvironment();
    if (process.platform !== 'win32') return environment;
    const blockedPaths = [...new Set([cwd, ...context.roots, ...(context.protectedPaths ?? [])])];
    const blocked = [...blockedPaths, ...(await Promise.all(blockedPaths.map(canonicalPath)))
        .filter((entry): entry is string => !!entry)];
    const isBlocked = (entry: string) => blocked.some(root => isWithin(entry, root) || isWithin(root, entry));
    const candidates = [environment.PATH ?? '', ...(hostPath ?? '').split(';')].map(normalizeSearchDirectory);
    const directories = await Promise.all(candidates.map(async entry => {
        if (!entry || isBlocked(entry)) return undefined;
        const canonical = normalizeSearchDirectory(await canonicalPath(entry) ?? '');
        if (!canonical || isBlocked(canonical)) return undefined;
        try { return (await stat(canonical)).isDirectory() ? canonical : undefined; }
        catch { return undefined; }
    }));
    const seen = new Set<string>();
    environment.PATH = directories.filter(directory => {
        if (!directory || seen.has(directory.toLowerCase())) return false;
        seen.add(directory.toLowerCase());
        return true;
    }).join(';');
    environment.PATHEXT = WINDOWS_PATHEXT;
    return environment;
}
