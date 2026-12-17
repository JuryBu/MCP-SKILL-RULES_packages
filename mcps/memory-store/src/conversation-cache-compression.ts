import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const threshold = 1024 * 1024;
const privateSpool = /^\.(?:rounds|record-projection)-build-(\d+)-[0-9a-f-]{36}\.tmp$/;

export function createCacheCompressionHint(directory: string, files: { path: string; descriptor: number }[]) {
    let attempted = false;
    return (nextBytes: number): void => {
        if (attempted || nextBytes < threshold || process.platform !== "win32") return;
        attempted = true;
        const systemRoot = process.env.SystemRoot;
        if (!systemRoot || !/^[a-z]:\\/i.test(systemRoot) || !/^[a-z]:\\/i.test(directory) || !files.length) return;
        try {
            if (path.relative(fs.realpathSync.native(directory), directory) || /[*?]/.test(directory)) return;
            for (const file of files) {
                if (path.dirname(file.path) !== directory || privateSpool.exec(path.basename(file.path))?.[1] !== String(process.pid)) return;
                const named = fs.lstatSync(file.path, { bigint: true });
                const opened = fs.fstatSync(file.descriptor, { bigint: true });
                if (!named.isFile() || named.nlink !== 1n || named.ino !== opened.ino || named.dev !== opened.dev) return;
            }
            execFileSync(path.join(systemRoot, "System32", "compact.exe"), ["/C", "/Q", ...files.map(file => file.path)], {
                windowsHide: true, stdio: "ignore", timeout: 2000,
            });
        } catch { return; }
    };
}
