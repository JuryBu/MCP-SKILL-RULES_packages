import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeJsonValueDigest, writeIndexedOrigins } from "../src/storage-index-write.ts";

const backupName = "fixture.json";
const fixturePrefix = "web-fetcher-index-write-";

function fileStamp(filePath) {
    const { size, mtimeNs, ctimeNs, ino } = fs.statSync(filePath, { bigint: true });
    return { size, mtimeNs, ctimeNs, ino };
}

function fixture(context, document, slices = []) {
    const base = fs.realpathSync(os.tmpdir());
    const directory = fs.mkdtempSync(path.join(base, fixturePrefix));
    context.after(() => {
        assert.equal(path.dirname(path.resolve(directory)), base);
        assert.ok(path.basename(directory).startsWith(fixturePrefix));
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const filePath = path.join(directory, backupName);
    const original = Buffer.from(document);
    fs.writeFileSync(filePath, original);
    const entries = new Map();
    let cursor = 0;
    for (const [encodedKey, encodedValue, digestInput = encodedValue] of slices) {
        const keyStart = original.indexOf(encodedKey, cursor);
        assert.ok(keyStart >= cursor);
        const keyEnd = keyStart + Buffer.byteLength(encodedKey);
        const start = original.indexOf(encodedValue, keyEnd);
        assert.ok(start > keyEnd);
        const end = start + Buffer.byteLength(encodedValue);
        cursor = end;
        const digest = createHash("sha256").update(digestInput, "utf8").digest("hex");
        entries.set(JSON.parse(encodedKey), { keyStart, keyEnd, start, end, digest });
    }
    return { directory, filePath, original, index: { filePath, ...fileStamp(filePath), entries } };
}

function assertUnchanged(sample, expected = sample.original, neighbors = []) {
    assert.deepEqual(fs.readFileSync(sample.filePath), expected);
    assert.deepEqual(fs.readdirSync(sample.directory).sort(), [backupName, ...neighbors].sort());
}

test("the single-buffer digest removes only JSON whitespace outside strings", () => {
    const literal = String.raw`" 原样  \"引号\" \\ \n\t \u0041 "`;
    const pretty = Buffer.from(` \r\n{ \t"literal" : ${literal},\r\n "number" : 1e+1 \t}\n`);
    const compact = `{"literal":${literal},"number":1e+1}`;
    const expected = createHash("sha256").update(compact, "utf8").digest("hex");
    assert.equal(computeJsonValueDigest(pretty), expected);
    assert.notEqual(computeJsonValueDigest(Buffer.from(compact.replace("原样  ", "原 样 "))), expected);
});

test("rewrites indexed values while retaining escaped strings and formatting across chunk boundaries", context => {
    const firstKey = '"https://雪.example/\\u0061"';
    const firstValue = '{ "old" : "鑫\\t😺" }';
    const untouchedKey = '"legacy.example"';
    const payloadPrefix = '{ "保留" : "';
    const chunkBytes = 256 * 1024;
    const escapedBoundary = String.raw`\" 内 有 空 格\n\t `;
    const firstPadding = "x".repeat(chunkBytes - Buffer.byteLength(payloadPrefix) - 1);
    const secondPadding = "y".repeat(chunkBytes - Buffer.byteLength(escapedBoundary));
    const payload = `${firstPadding}${escapedBoundary}${secondPadding}雨\\u003a`;
    const untouchedValue = `${payloadPrefix}${payload}" }`;
    const untouchedDigestInput = `{"保留":"${payload}"}`;
    const lastKey = '"https://last.example"';
    const lastValue = '{"old":"x"}';
    const document = (first, last, inserted = "") =>
        ` \r\n{\t${firstKey} \t: ${first} \r\n,\t${untouchedKey}:${untouchedValue}, ${lastKey} :\n${last}${inserted}\n }\r\n`;
    const sample = fixture(context, document(firstValue, lastValue), [
        [firstKey, firstValue, '{"old":"鑫\\t😺"}'],
        [untouchedKey, untouchedValue, untouchedDigestInput], [lastKey, lastValue],
    ]);
    sample.index.entries = new Map([...sample.index.entries].reverse());
    const firstNew = { "\"项目": "新值\n📎" };
    const lastNew = { "改": "末尾" };
    const additionKey = 'https://新.example/"';
    const additionValue = { name: "纪录\t" };
    const secondAddition = Object.assign(Object.create(null), { "toJSON": "属性" });
    Object.defineProperty(secondAddition, "__proto__", { value: "数据", enumerable: true });
    const updates = new Map([
        [JSON.parse(lastKey), lastNew], [additionKey, additionValue],
        [JSON.parse(firstKey), firstNew], ["另一域名.example", secondAddition],
    ]);

    assert.equal(writeIndexedOrigins(sample.index, updates), undefined);
    const output = fs.readFileSync(sample.filePath);
    const addedText = `,${JSON.stringify(additionKey)}:${JSON.stringify(additionValue)},"另一域名.example":${JSON.stringify(secondAddition)}`;
    assert.deepEqual(output, Buffer.from(document(JSON.stringify(firstNew), JSON.stringify(lastNew), addedText)));
    const parsed = JSON.parse(output.toString("utf8"));
    assert.deepEqual(parsed[additionKey], additionValue);
    assert.equal(parsed["另一域名.example"].__proto__, "数据");
    assert.deepEqual(fs.readdirSync(sample.directory), [backupName]);
});

test("inserts into empty objects with or without JSON whitespace", context => {
    for (const [beforeClose, suffix] of [["{", "}"], ["\t \r\n{ \r\n\t", "} \r\n"]]) {
        const sample = fixture(context, beforeClose + suffix);
        writeIndexedOrigins(sample.index, new Map([["新站.example", { ready: "是" }], ["two.example", {}]]));
        assertUnchanged(sample, Buffer.from(`${beforeClose}"新站.example":{"ready":"是"},"two.example":{}${suffix}`));
    }
});

test("an empty update leaves the original file untouched", context => {
    const sample = fixture(context, '{"one":{}}', [['"one"', "{}"]]);
    writeIndexedOrigins(sample.index, new Map());
    assertUnchanged(sample);
    assert.deepEqual(fileStamp(sample.filePath), fileStampFromIndex(sample.index));
});

function fileStampFromIndex({ size, mtimeNs, ctimeNs, ino }) {
    return { size, mtimeNs, ctimeNs, ino };
}

test("rejects missing fields, out-of-range offsets, overlaps, and mismatched keys", context => {
    const sample = fixture(context, '{"one":{},"two":[]}', [['"one"', "{}"], ['"two"', "[]"]]);
    const entry = sample.index.entries.get("one");
    const second = sample.index.entries.get("two");
    const updates = new Map([["one", { new: "x" }]]);
    const malformed = [
        { ...sample.index, mtimeNs: undefined },
        { ...sample.index, entries: undefined },
        { ...sample.index, entries: new Map([["one", { ...entry, digest: undefined }]]) },
        { ...sample.index, entries: new Map([["one", { ...entry, end: Number(sample.index.size) + 1 }]]) },
        { ...sample.index, entries: new Map([["one", entry], ["two", { ...second, keyStart: entry.end - 1 }]]) },
        { ...sample.index, entries: new Map([["won", entry], ["two", second]]) },
        { ...sample.index, entries: new Map([["one", entry]]) },
    ];
    for (const badIndex of malformed) {
        assert.throws(() => writeIndexedOrigins(badIndex, updates), /localStorage .*index/);
        assertUnchanged(sample);
    }
});

test("rejects unsafe values without invoking an accessor", context => {
    const sample = fixture(context, '{"one":{}}', [['"one"', "{}"]]);
    let accessorCalled = false;
    const accessor = { get secret() { accessorCalled = true; return "x"; } };
    for (const values of [null, [], { bad: 1 }, { toJSON: () => ({}) }, accessor]) {
        assert.throws(() => writeIndexedOrigins(sample.index, new Map([["one", values]])), /invalid localStorage origin values/);
        assertUnchanged(sample);
    }
    assert.equal(accessorCalled, false);
    assert.throws(() => writeIndexedOrigins(sample.index, new Map([[12, {}]])), /invalid localStorage origin/);
    assertUnchanged(sample);
});

test("refuses a new file at the indexed path even with identical contents", context => {
    const sample = fixture(context, '{"one":{}}', [['"one"', "{}"]]);
    const retired = path.join(sample.directory, "old-fixture.json");
    fs.renameSync(sample.filePath, retired);
    fs.writeFileSync(sample.filePath, sample.original);
    assert.throws(() => writeIndexedOrigins(sample.index, new Map([["one", { new: "x" }]])), /stale localStorage index/);
    assertUnchanged(sample, sample.original, [path.basename(retired)]);
    assert.deepEqual(fs.readFileSync(retired), sample.original);
});

test("rejects equal-length edits even when the value offsets and stamp describe the current file", context => {
    const sample = fixture(context, '{"one":{},"untouched":"before"}', [['"one"', "{}"], ['"untouched"', '"before"']]);
    const modified = Buffer.from('{"one":{},"untouched":"edited"}');
    assert.equal(modified.length, sample.original.length);
    fs.writeFileSync(sample.filePath, modified);
    const updates = new Map([["one", { new: "x" }]]);
    assert.throws(() => writeIndexedOrigins(sample.index, updates), /stale localStorage index/);
    assert.throws(() => writeIndexedOrigins({ ...sample.index, ...fileStamp(sample.filePath) }, updates), /stale localStorage index/);
    assertUnchanged(sample, modified);
});

test("detects an edit while writing the temporary file", context => {
    const sample = fixture(context, '{"one":"before"}', [['"one"', '"before"']]);
    const sync = fs.fsyncSync;
    const modified = Buffer.from('{"one":"edited"}');
    context.mock.method(fs, "fsyncSync", descriptor => {
        sync(descriptor);
        fs.writeFileSync(sample.filePath, modified);
        const changedTime = new Date("2001-01-01T00:00:00Z");
        fs.utimesSync(sample.filePath, changedTime, changedTime);
    });
    assert.throws(() => writeIndexedOrigins(sample.index, new Map([["one", { new: "x" }]])), /stale localStorage index/);
    assertUnchanged(sample, modified);
});

test("exclusive temporary creation never overwrites or removes a preexisting file", context => {
    const sample = fixture(context, '{"one":{}}', [['"one"', "{}"]]);
    const open = fs.openSync;
    let collision;
    context.mock.method(fs, "openSync", (filePath, flags, mode) => {
        if (flags === "wx") {
            collision = filePath;
            fs.writeFileSync(collision, "collision");
        }
        return open(filePath, flags, mode);
    });
    assert.throws(() => writeIndexedOrigins(sample.index, new Map([["one", { new: "x" }]])), { code: "EEXIST" });
    assert.equal(fs.readFileSync(collision, "utf8"), "collision");
    assertUnchanged(sample, sample.original, [path.basename(collision)]);
});

test("a failed atomic rename preserves the original and removes the completed temporary file", context => {
    const sample = fixture(context, '{"one":{}}', [['"one"', "{}"]]);
    const failure = new Error("synthetic rename failure");
    context.mock.method(fs, "renameSync", (temporaryPath, targetPath) => {
        assert.equal(path.dirname(temporaryPath), sample.directory);
        assert.equal(targetPath, sample.filePath);
        assert.deepEqual(fs.readFileSync(targetPath), sample.original);
        assert.equal(fs.readFileSync(temporaryPath, "utf8"), '{"one":{"new":"x"}}');
        throw failure;
    });
    assert.throws(() => writeIndexedOrigins(sample.index, new Map([["one", { new: "x" }]])), failure);
    assertUnchanged(sample);
});
