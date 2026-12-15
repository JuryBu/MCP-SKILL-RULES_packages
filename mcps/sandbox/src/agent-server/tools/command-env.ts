import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { AgentFault } from '../protocol.js';
import { isWithin } from '../security/policy.js';
import { helperEnvironment } from './native.js';
import type { TrustedToolContext } from './types.js';

const WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD';

export function isBareWindowsCommand(application: unknown): boolean {
    return process.platform === 'win32' && typeof application === 'string' && application === application.trim()
        && /^[a-z0-9_][a-z0-9_-]{0,250}(?:\.exe)?$/i.test(application)
        && !/^(?:con|prn|aux|nul|(?:com|lpt)[0-9])(?:\.exe)?$/i.test(application);
}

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

export async function prepareOrdinaryCommand(application: string, cwd: string, context: Pick<TrustedToolContext, 'roots' | 'protectedPaths'>):
    Promise<{ application: string; environment: NodeJS.ProcessEnv }> {
    const environment = await ordinaryCommandEnvironment(cwd, context);
    if (!isBareWindowsCommand(application)) return { application, environment };
    const filename = application.toLowerCase().endsWith('.exe') ? application : application + '.exe';
    for (const directory of (environment.PATH ?? '').split(';')) {
        if (!directory) continue;
        const candidate = await canonicalPath(path.join(directory, filename));
        if (!candidate || !isWithin(candidate, directory) || path.extname(candidate).toLowerCase() !== '.exe') continue;
        try {
            if ((await stat(candidate)).isFile()) return { application: candidate, environment };
        } catch {}
    }
    throw new AgentFault('COMMAND_START_FAILED', '未在可信 PATH 找到可直接启动的 .exe，请检查安装位置或指定程序的完整绝对路径',
        { application, startErrorType: 'application_not_found' });
}
