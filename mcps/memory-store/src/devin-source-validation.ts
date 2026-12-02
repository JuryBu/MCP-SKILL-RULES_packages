import { desktopFiles, devinPaths, digest, isFile, sqliteSourceState } from "./devin-sqlite-store.js";
import type { ConversationSourceFingerprint } from "./conversation-source-cache.js";

export function devinDesktopMappingRevision(): string | null {
    const { state } = devinPaths();
    return isFile(state) ? digest(sqliteSourceState(state)) : null;
}

export function devinSourceValidationRevision(maxDesktopFiles = 512, check?: () => void): string {
    const paths = devinPaths();
    const filenames = [...(isFile(paths.cli) ? [paths.cli] : []), ...(isFile(paths.state) ? [paths.state] : []),
        ...desktopFiles(paths.desktop, maxDesktopFiles, check)].sort();
    const states = filenames.map(filename => {
        check?.();
        return sqliteSourceState(filename);
    });
    return `devin-sqlite/source-v2:${digest([paths, states])}`;
}

export function devinSourceValidationFingerprint(sourcePath: string, maxDesktopFiles?: number, check?: () => void): ConversationSourceFingerprint {
    return { path: sourcePath, revision: devinSourceValidationRevision(maxDesktopFiles, check) };
}

export function isDevinSourceValidationFingerprint(fingerprint: ConversationSourceFingerprint | null | undefined): boolean {
    return fingerprint?.revision?.startsWith("devin-sqlite/source-v2:") === true;
}
