import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import {
    CodexHistorySourceMismatchError,
    codexHistoryPhysicalIdentity,
    readCodexStreamingSessionMeta,
    resolveCodexStreamingHistorySource,
} from "../src/codex-history-source.js";

const threadId = "11111111-1111-4111-8111-111111111111";
const rolloutId = "22222222-2222-4222-8222-222222222222";
const headerLine = (payload: Record<string, unknown> = {}) => JSON.stringify({ type: "session_meta", payload: { id: threadId, label: "original", ...payload } }) + "\n";
const eventLine = (message: string) => JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }) + "\n";
const nextEvent = eventLine("appended");
const headerMismatch = { name: CodexHistorySourceMismatchError.name, message: "Codex history changed while reading its session header" };

function fixture(context: TestContext, original = headerLine() + eventLine("body-old"), archived = false) {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const directory = fs.mkdtempSync(path.join(tempRoot, "codex-header-1350-"));
    assert.equal(path.dirname(directory), tempRoot);
    context.after(() => fs.rmSync(directory, { recursive: true }));
    const container = archived ? path.join(directory, "archived_sessions") : directory;
    if (archived) fs.mkdirSync(container);
    const file = path.join(container, `rollout-2026-12-29T00-00-00-${threadId}.jsonl`);
    fs.writeFileSync(file, original);
    return { directory, file, original };
}

function interceptReads(context: TestContext, file: string, afterRead: (openNumber: number) => void | Promise<void>, afterClose?: () => void) {
    const originalOpen = fsPromises.open;
    const totals = { opens: 0, bytes: 0 };
    context.mock.method(fsPromises, "open", async (...args: Parameters<typeof originalOpen>) => {
        const handle = await originalOpen(...args);
        if (args[0] !== file) return handle;
        const openNumber = ++totals.opens;
        const originalRead = handle.read.bind(handle);
        let firstRead = true;
        handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
            const result = await originalRead(buffer, offset, length, position);
            totals.bytes += result.bytesRead;
            if (firstRead) {
                firstRead = false;
                await afterRead(openNumber);
            }
            return result;
        }) as typeof handle.read;
        if (afterClose && openNumber === 1) {
            const originalClose = handle.close.bind(handle);
            handle.close = async () => {
                await originalClose();
                afterClose();
            };
        }
        return handle;
    });
    return totals;
}

test("recent metadata retries growth once and only rereads the observed bytes", async context => {
    const sample = fixture(context, headerLine() + eventLine("payload".repeat(48000)));
    const totals = interceptReads(context, sample.file, openNumber => {
        if (openNumber === 1) fs.appendFileSync(sample.file, nextEvent);
    });
    const headerRetry = { used: false };
    const result = await readCodexStreamingSessionMeta(sample.file, { headerRetry });
    assert.equal(result.label, "original");
    assert.equal(headerRetry.used, true);
    assert.equal(totals.opens, 2);
    assert.equal(totals.bytes, 2 * 64 * 1024);
    assert.ok(fs.statSync(sample.file).size > totals.bytes);
    context.diagnostic(`bytes read across capture and recovery: ${totals.bytes}; source size: ${fs.statSync(sample.file).size}`);
    const source = await resolveCodexStreamingHistorySource(sample.file, { roots: [sample.directory], headerRetry });
    assert.deepEqual(source.segments[0]?.physical, codexHistoryPhysicalIdentity(fs.statSync(sample.file)));
    assert.equal(totals.opens, 2);
});

test("source resolution can recover the plain leaf and return its new size", async context => {
    const sample = fixture(context, headerLine());
    interceptReads(context, sample.file, openNumber => {
        if (openNumber === 1) fs.appendFileSync(sample.file, nextEvent);
    });
    const headerRetry = { used: false };
    const source = await resolveCodexStreamingHistorySource(sample.file, { roots: [sample.directory], headerRetry });
    assert.equal(source.segments.length, 1);
    assert.equal(source.leafPath, sample.file);
    assert.equal(source.segments[0]?.physical.size, Buffer.byteLength(sample.original + nextEvent));
    assert.equal(headerRetry.used, true);
});

test("default metadata and source reads still reject growth", async context => {
    const sample = fixture(context);
    interceptReads(context, sample.file, () => fs.appendFileSync(sample.file, nextEvent));
    await assert.rejects(readCodexStreamingSessionMeta(sample.file), headerMismatch);
    await assert.rejects(resolveCodexStreamingHistorySource(sample.file, { roots: [sample.directory] }), headerMismatch);
});

test("a stable recent header is reusable without spending the retry", async context => {
    const sample = fixture(context);
    const totals = interceptReads(context, sample.file, () => {});
    const headerRetry = { used: false };
    await readCodexStreamingSessionMeta(sample.file, { headerRetry });
    const source = await resolveCodexStreamingHistorySource(sample.file, { roots: [sample.directory], headerRetry });
    assert.deepEqual(source.segments[0]?.physical, codexHistoryPhysicalIdentity(fs.statSync(sample.file)));
    assert.equal(totals.opens, 1);
    assert.equal(headerRetry.used, false);
});

test("growth before capture is rejected when there are no old bytes to compare", async context => {
    const sample = fixture(context);
    const originalLstat = fsPromises.lstat;
    let changed = false;
    context.mock.method(fsPromises, "lstat", (async (target: string, options?: { bigint?: boolean }) => {
        const stats = await originalLstat(target, options);
        if (target === sample.file && options?.bigint && !changed) {
            changed = true;
            fs.appendFileSync(sample.file, nextEvent);
        }
        return stats;
    }) as typeof originalLstat);
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(sample.file, { headerRetry }), headerMismatch);
    assert.equal(changed, true);
    assert.equal(headerRetry.used, false);
});

test("a successful recovery exhausts the shared budget across the two APIs", async context => {
    const first = fixture(context);
    const second = fixture(context);
    interceptReads(context, first.file, openNumber => {
        if (openNumber === 1) fs.appendFileSync(first.file, nextEvent);
    });
    const totals = interceptReads(context, second.file, () => fs.appendFileSync(second.file, nextEvent));
    const headerRetry = { used: false };
    await readCodexStreamingSessionMeta(first.file, { headerRetry });
    await assert.rejects(resolveCodexStreamingHistorySource(second.file, { roots: [second.directory], headerRetry }), headerMismatch);
    assert.equal(headerRetry.used, true);
    assert.equal(totals.opens, 1);
});

test("concurrent callers with one shared budget cannot both recover", async context => {
    const first = fixture(context);
    const second = fixture(context);
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let captured = 0;
    const appendTogether = async (file: string, openNumber: number) => {
        if (openNumber !== 1) return;
        fs.appendFileSync(file, nextEvent);
        if (++captured === 2) release();
        await gate;
    };
    const firstReads = interceptReads(context, first.file, openNumber => appendTogether(first.file, openNumber));
    const secondReads = interceptReads(context, second.file, openNumber => appendTogether(second.file, openNumber));
    const headerRetry = { used: false };
    const outcomes = await Promise.allSettled([
        readCodexStreamingSessionMeta(first.file, { headerRetry }),
        resolveCodexStreamingHistorySource(second.file, { roots: [second.directory], headerRetry }),
    ]);
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(outcomes.filter(result => result.status === "rejected" && result.reason instanceof CodexHistorySourceMismatchError).length, 1);
    assert.equal(firstReads.opens + secondReads.opens, 3);
    assert.equal(headerRetry.used, true);
});

test("a second growth during verification fails and cannot start another recovery", async context => {
    const first = fixture(context);
    const second = fixture(context);
    const totals = interceptReads(context, first.file, () => fs.appendFileSync(first.file, nextEvent));
    const other = interceptReads(context, second.file, () => fs.appendFileSync(second.file, nextEvent));
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(first.file, { headerRetry }), headerMismatch);
    assert.equal(totals.opens, 2);
    assert.equal(headerRetry.used, false);
    await assert.rejects(resolveCodexStreamingHistorySource(second.file, { roots: [second.directory], headerRetry }), headerMismatch);
    assert.equal(other.opens, 1);
    assert.equal(headerRetry.used, false);
});

for (const [oldBytes, newBytes] of [["original", "modified"], ["body-old", "body-new"]] as const) {
    test(`growth cannot hide a rewrite of observed ${oldBytes} bytes`, async context => {
        const sample = fixture(context);
        const offset = Buffer.from(sample.original).indexOf(oldBytes);
        assert.ok(offset >= 0);
        interceptReads(context, sample.file, openNumber => {
            if (openNumber !== 1) return;
            const descriptor = fs.openSync(sample.file, "r+");
            try {
                const replacement = Buffer.from(newBytes);
                fs.writeSync(descriptor, replacement, 0, replacement.length, offset);
            } finally {
                fs.closeSync(descriptor);
            }
            fs.appendFileSync(sample.file, nextEvent);
        });
        const headerRetry = { used: false };
        await assert.rejects(readCodexStreamingSessionMeta(sample.file, { headerRetry }), headerMismatch);
        assert.equal(headerRetry.used, false);
    });
}

test("a truncated source is rejected even when the header survives", async context => {
    const sample = fixture(context);
    interceptReads(context, sample.file, () => fs.truncateSync(sample.file, Buffer.byteLength(headerLine())));
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(sample.file, { headerRetry }), headerMismatch);
    assert.equal(headerRetry.used, false);
});

test("a replaced file is rejected even when all observed bytes match", async context => {
    const sample = fixture(context);
    const replacement = path.join(sample.directory, "replacement.jsonl");
    fs.writeFileSync(replacement, sample.original + nextEvent);
    interceptReads(context, sample.file, () => {}, () => {
        fs.renameSync(sample.file, path.join(sample.directory, "before.jsonl"));
        fs.renameSync(replacement, sample.file);
    });
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(sample.file, { headerRetry }), headerMismatch);
    assert.equal(headerRetry.used, false);
});

test("a link introduced after header capture prevents recovery", async context => {
    const sample = fixture(context);
    interceptReads(context, sample.file, openNumber => {
        if (openNumber !== 1) return;
        fs.linkSync(sample.file, path.join(sample.directory, "alias.jsonl"));
        fs.appendFileSync(sample.file, nextEvent);
    });
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(sample.file, { headerRetry }), headerMismatch);
    assert.equal(headerRetry.used, false);
});

test("an existing directory link is rejected without opening the source", async context => {
    const sample = fixture(context);
    const alias = path.join(sample.directory, "linked");
    fs.symlinkSync(sample.directory, alias, process.platform === "win32" ? "junction" : "dir");
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(path.join(alias, path.basename(sample.file)), { headerRetry }), /must not contain symbolic links/u);
    assert.equal(headerRetry.used, false);
});

test("an old header without a newline is not recovered after growth", async context => {
    const sample = fixture(context, headerLine().trimEnd());
    interceptReads(context, sample.file, () => fs.appendFileSync(sample.file, "\n" + nextEvent));
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(sample.file, { headerRetry }), headerMismatch);
    assert.equal(headerRetry.used, false);
});

test("a header spanning several read chunks is verified across the boundary", async context => {
    const owner = "猫".repeat(23000);
    const sample = fixture(context, headerLine({ owner }) + eventLine("first"));
    const totals = interceptReads(context, sample.file, () => {}, () => fs.appendFileSync(sample.file, nextEvent));
    const headerRetry = { used: false };
    const metadata = await readCodexStreamingSessionMeta(sample.file, { headerRetry });
    assert.equal(metadata.owner, owner);
    assert.equal(totals.bytes, 2 * Buffer.byteLength(sample.original));
    assert.equal(headerRetry.used, true);
});

test("a new compressed replica prevents publication of a recovered plaintext header", async context => {
    const sample = fixture(context);
    interceptReads(context, sample.file, openNumber => {
        if (openNumber === 1) fs.appendFileSync(sample.file, nextEvent);
        else fs.writeFileSync(`${sample.file}.zst`, "unread replica");
    });
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(sample.file, { headerRetry }), headerMismatch);
    assert.equal(headerRetry.used, false);
});

test("compressed archives do not retry a change during header reading", async context => {
    const sample = fixture(context);
    const compressed = `${sample.file}.zst`;
    fs.writeFileSync(compressed, zstdCompressSync(sample.original));
    fs.unlinkSync(sample.file);
    const originalLstat = fsPromises.lstat;
    let observed = 0;
    context.mock.method(fsPromises, "lstat", (async (target: string, options?: { bigint?: boolean }) => {
        if (target === compressed && ++observed === 3) fs.appendFileSync(compressed, zstdCompressSync(nextEvent));
        return originalLstat(target, options);
    }) as typeof originalLstat);
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(compressed, { headerRetry }), headerMismatch);
    assert.equal(observed, 3);
    assert.equal(headerRetry.used, false);
    assert.equal((await readCodexStreamingSessionMeta(compressed, { headerRetry })).label, "original");
});

test("archived plaintext and an ancestor do not inherit the leaf retry", async context => {
    const archived = fixture(context, undefined, true);
    const parent = fixture(context);
    const leaf = path.join(parent.directory, `rollout-2026-12-29T00-00-01-${threadId}_${rolloutId}.jsonl`);
    fs.writeFileSync(leaf, headerLine({ history_base: {
        thread_id: threadId,
        end_ordinal_exclusive: 2,
        end_byte_offset: Buffer.byteLength(parent.original),
    } }));
    interceptReads(context, archived.file, () => fs.appendFileSync(archived.file, nextEvent));
    interceptReads(context, parent.file, () => fs.appendFileSync(parent.file, nextEvent));
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(archived.file, { headerRetry }), headerMismatch);
    await assert.rejects(resolveCodexStreamingHistorySource(leaf, { roots: [parent.directory], headerRetry }), headerMismatch);
    assert.equal(headerRetry.used, false);
});

test("cancellation raised during rereading takes precedence and is not reported as recovery", async context => {
    const sample = fixture(context);
    let cancelled = false;
    const totals = interceptReads(context, sample.file, openNumber => {
        if (openNumber === 1) fs.appendFileSync(sample.file, nextEvent);
        else cancelled = true;
    });
    const headerRetry = { used: false };
    await assert.rejects(readCodexStreamingSessionMeta(sample.file, { headerRetry, isCancelled: () => cancelled }), { name: "AbortError" });
    assert.equal(totals.opens, 2);
    assert.equal(headerRetry.used, false);
});

test("the existing deadline check still stops source resolution on the original deadline", async context => {
    const sample = fixture(context);
    const deadlineAt = 100;
    let now = 0;
    const deadlineError = new Error("test request deadline exceeded");
    interceptReads(context, sample.file, openNumber => {
        if (openNumber === 1) fs.appendFileSync(sample.file, nextEvent);
        else now = deadlineAt;
    });
    const headerRetry = { used: false };
    await assert.rejects(resolveCodexStreamingHistorySource(sample.file, {
        roots: [sample.directory],
        headerRetry,
        isCancelled: () => {
            if (now >= deadlineAt) throw deadlineError;
            return false;
        },
    }), error => error === deadlineError);
    assert.equal(headerRetry.used, false);
});
