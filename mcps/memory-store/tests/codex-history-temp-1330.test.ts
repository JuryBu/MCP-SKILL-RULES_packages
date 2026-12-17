import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { materializeCodexHistoryArchive, materializeCodexHistoryArchiveSync } from "../src/codex-history-archive.ts";
import { codexTemporaryRoot, reserveTemporaryView, sweepTemporaryCodexViews } from "../src/codex-history-view-retention.ts";

const options = { minFreeBytes: 0, maxDecompressedBytes: 65536 };
const input = Buffer.from("a short archive with history\n");
const tempVars = ["TEMP", "TMP", "TMPDIR", "MEMORY_STORE_DATA_ROOT"];
const source = process.argv[2];
if (source && process.argv[3] === "expired-reader") {
    const result = materializeCodexHistoryArchiveSync(source, options);
    process.stdout.write(result.viewPath);
} else {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-view-")));
    const previous = tempVars.map(key => [key, process.env[key]] as const);
    const dataRoot = path.join(base, "persistent");
    const systemTemp = path.join(base, "temp");
    for (const directory of [dataRoot, systemTemp]) fs.mkdirSync(directory);
    for (const key of tempVars.slice(0, 3)) process.env[key] = systemTemp;
    process.env.MEMORY_STORE_DATA_ROOT = dataRoot;
    const fixture = (name: string) => {
        const file = path.join(base, name + ".jsonl.zst");
        fs.writeFileSync(file, zstdCompressSync(input));
        return file;
    };
    const expire = (viewPath: string) => {
        const directory = path.dirname(viewPath);
        for (const item of fs.readdirSync(directory)) fs.utimesSync(path.join(directory, item), 100, 100);
    };
    const inactive = (file: string) => {
        const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), file, "expired-reader"], {
            encoding: "utf8", windowsHide: true, timeout: 15000,
        });
        assert.equal(child.status, 0, child.stderr);
        assert.ok(child.stdout.startsWith(codexTemporaryRoot() + path.sep));
        return child.stdout;
    };
    try {
        assert.equal(path.dirname(codexTemporaryRoot()), systemTemp);
        const file = fixture("stable");
        const live = await materializeCodexHistoryArchive(file, options);
        assert.ok(live.viewPath.startsWith(codexTemporaryRoot() + path.sep));
        assert.equal(materializeCodexHistoryArchiveSync(file, options).viewPath, live.viewPath);
        const custom = materializeCodexHistoryArchiveSync(file, { ...options, cacheRoot: path.join(base, "private") });
        expire(live.viewPath);
        expire(custom.viewPath);
        assert.equal(sweepTemporaryCodexViews(), 0);
        assert.deepEqual(fs.readFileSync(live.viewPath), input);
        assert.deepEqual(fs.readFileSync(custom.viewPath), input);

        const past = fixture("old");
        const oldView = inactive(past);
        expire(oldView);
        assert.equal(sweepTemporaryCodexViews(), input.length);
        assert.ok(!fs.existsSync(oldView));
        const oldDirectory = path.dirname(oldView);
        assert.ok(!fs.existsSync(path.join(path.dirname(oldDirectory), path.basename(oldDirectory).slice(0, 64) + ".pointer.json")));
        const exited = spawnSync(process.execPath, ["-e", "process.exitCode=0"], { windowsHide: true, timeout: 10000 });
        assert.equal(exited.status, 0);
        const staged = fs.mkdtempSync(path.join(path.dirname(oldDirectory), ".partial-" + exited.pid + "-"));
        const partial = path.join(staged, "content.jsonl");
        fs.writeFileSync(partial, "unfinished");
        expire(partial);
        sweepTemporaryCodexViews();
        assert.ok(fs.existsSync(partial), "a matching name without the process marker is not owned");
        fs.writeFileSync(path.join(staged, ".reader-" + exited.pid), "");
        expire(partial);
        sweepTemporaryCodexViews();
        assert.ok(!fs.existsSync(staged));
        const again = await materializeCodexHistoryArchive(past, options);
        assert.notEqual(again.viewPath, oldView);
        assert.deepEqual(fs.readFileSync(again.viewPath), input);
        assert.equal(again.logicalSha256, live.logicalSha256);

        const replaced = fixture("superseded");
        const previousView = inactive(replaced);
        fs.writeFileSync(previousView, Buffer.alloc(input.length, 1));
        const repaired = inactive(replaced);
        assert.notEqual(repaired, previousView);
        assert.equal(fs.existsSync(previousView), false);
        assert.deepEqual(fs.readFileSync(repaired), input);
        assert.equal(sweepTemporaryCodexViews(1), input.length);
        assert.equal(fs.existsSync(repaired), false);
        assert.equal(fs.existsSync(live.viewPath), true);

        const staleSource = fixture("reaper");
        const staleView = inactive(staleSource);
        const staleDir = path.dirname(staleView);
        const lock = path.join(staleDir, ".reaping");
        const deadClaim = path.join(staleDir, ".reaping-" + exited.pid + "-" + randomUUID());
        const activeClaim = path.join(staleDir, ".reaping-" + process.pid + "-" + randomUUID());
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
        expire(staleView);
        assert.equal(sweepTemporaryCodexViews(), 0);
        assert.equal(reserveTemporaryView(staleDir), undefined);
        fs.writeFileSync(lock, "{");
        assert.equal(sweepTemporaryCodexViews(), 0);
        assert.equal(reserveTemporaryView(staleDir), undefined);
        fs.writeFileSync(lock, JSON.stringify({ pid: exited.pid }));
        fs.writeFileSync(deadClaim, "");
        fs.writeFileSync(activeClaim, "");
        assert.equal(sweepTemporaryCodexViews(), 0);
        fs.unlinkSync(activeClaim);
        const unrelated = path.join(base, "do-not-remove");
        fs.writeFileSync(unrelated, "");
        fs.linkSync(unrelated, activeClaim);
        const beforeConflict = fs.readdirSync(staleDir).sort();
        assert.equal(reserveTemporaryView(staleDir), undefined);
        assert.deepEqual(fs.readdirSync(staleDir).sort(), beforeConflict);
        assert.equal(sweepTemporaryCodexViews(), 0);
        assert.equal(fs.statSync(unrelated).nlink, 2);
        fs.unlinkSync(activeClaim);
        const originalList = fs.readdirSync;
        try {
            fs.readdirSync = ((directory: fs.PathLike) => {
                const names = originalList(directory);
                if (directory === staleDir) names.push(path.basename(activeClaim));
                return names;
            }) as typeof fs.readdirSync;
            assert.equal(reserveTemporaryView(staleDir), undefined);
        } finally { fs.readdirSync = originalList; }
        assert.ok(!fs.readdirSync(staleDir).some(name => name.startsWith(".reader-" + process.pid + "-")));
        const recovered = reserveTemporaryView(staleDir)!;
        assert.ok(recovered);
        assert.equal(sweepTemporaryCodexViews(), 0);
        recovered.release();
        assert.equal(sweepTemporaryCodexViews(), input.length);
        assert.equal(fs.existsSync(staleDir), false);

        const contested = fixture("races");
        const first = materializeCodexHistoryArchiveSync(contested, options);
        const viewDir = path.dirname(first.viewPath);
        const pointer = path.join(path.dirname(viewDir), path.basename(viewDir).slice(0, 64) + ".pointer.json");
        const fault = async (method: "readFileSync" | "writeFileSync" | "renameSync" | "unlinkSync" | "lstatSync",
            code: string, matches: (target: string, second: string) => boolean, work: () => Promise<void>) => {
            const original = fs[method];
            let injected = false;
            Object.defineProperty(fs, method, { configurable: true, value: (...args: unknown[]) => {
                if (!injected && matches(String(args[0]), String(args[1]))) {
                    injected = true;
                    throw Object.assign(new Error("simulated " + code), { code });
                }
                return Reflect.apply(original, fs, args);
            } });
            try {
                await work();
                assert.ok(injected, "missing injected file conflict for " + method);
            } finally {
                Object.defineProperty(fs, method, { configurable: true, value: original });
            }
        };
        const readBoth = async () => {
            const view = await materializeCodexHistoryArchive(contested, options);
            assert.deepEqual(fs.readFileSync(view.viewPath), input);
            assert.deepEqual(fs.readFileSync(materializeCodexHistoryArchiveSync(contested, options).viewPath), input);
        };
        const reservation = (target: string) => path.basename(target).startsWith(".reader-" + process.pid + "-");
        const readSync = async () => { assert.deepEqual(fs.readFileSync(materializeCodexHistoryArchiveSync(contested, options).viewPath), input); };
        for (const read of [readBoth, readSync]) {
            await fault("readFileSync", "ENOENT", target => target === pointer, read);
            await fault("writeFileSync", "EACCES", reservation, read);
            await fault("unlinkSync", "EBUSY", reservation, read);
            fs.unlinkSync(pointer);
            await fault("renameSync", "EPERM", (_source, destination) => destination === pointer, read);
        }
        await fault("lstatSync", "EACCES", target => target === contested, async () => {
            assert.throws(() => materializeCodexHistoryArchiveSync(contested, options), /simulated EACCES/);
        });
        assert.deepEqual(fs.readFileSync(first.viewPath), input);
        console.log("PASS: interrupted and active cleaners, concurrent pointer ENOENT/EPERM, reader EACCES/EBUSY, source denial still fatal");

        const cancelled = fixture("cancelled");
        const idle = inactive(cancelled);
        const parent = path.dirname(idle);
        expire(idle);
        const sibling = reserveTemporaryView(parent)!;
        const duringVerification = () => fs.readdirSync(parent).filter(name => name.startsWith(".reader-" + process.pid + "-")).length === 2;
        const abort = { ...options, isCancelled: duringVerification };
        assert.throws(() => materializeCodexHistoryArchiveSync(cancelled, abort), { name: "AbortError" });
        await assert.rejects(() => materializeCodexHistoryArchive(cancelled, abort), { name: "AbortError" });
        assert.equal(sweepTemporaryCodexViews(), 0);
        assert.deepEqual(fs.readFileSync(idle), input);
        sibling.release();
        assert.equal(sweepTemporaryCodexViews(), input.length);
        assert.ok(!fs.existsSync(idle));

        const held = fixture("held");
        const heldView = inactive(held);
        const unknown = path.join(path.dirname(heldView), "not-a-view");
        fs.writeFileSync(unknown, "private");
        expire(heldView);
        assert.equal(sweepTemporaryCodexViews(), 0);
        assert.equal(fs.readFileSync(unknown, "utf8"), "private");
        fs.unlinkSync(unknown);
        fs.unlinkSync(held);
        assert.equal(sweepTemporaryCodexViews(), 0);
        assert.deepEqual(fs.readFileSync(heldView), input);

        const linked = fixture("linked");
        const linkedView = inactive(linked);
        const outside = path.join(base, "outside");
        fs.linkSync(linkedView, outside);
        expire(linkedView);
        assert.equal(sweepTemporaryCodexViews(), 0);
        assert.deepEqual(fs.readFileSync(outside), input);
        assert.deepEqual(fs.readFileSync(linkedView), input);
        assert.ok(!fs.existsSync(path.join(dataRoot, "codex-history-views")));
        console.log("PASS: default Temp, sync/async, cancelled readers, busy sibling, expired reader, budget, rebuild, superseded pointer, explicit root, missing archive, foreign file and hardlink protection");
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        fs.rmSync(base, { recursive: true, force: true });
    }
}
