import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { constants, zstdCompressSync } from 'node:zlib';
import { BinaryObjectFiles } from '../../../src/agent-server/media/binary-files.ts';
import { MEDIA_PAYLOAD_CODEC } from '../../../src/agent-server/media/payload-codec.ts';
import { canonicalJson } from '../../../src/agent-server/protocol.ts';
import { loadMigrations, migrateDatabase } from '../../../src/agent-server/storage/migrations.ts';
import { ObjectFiles, sha256 } from '../../../src/agent-server/storage/objects.ts';

const objectLimit = 32 * 1024 * 1024;
const coldKind = 'provider_raw_response';
const isolated = { isolatedColdProviderRawCodec: 'zstd-v1' };
const corrupt = { code: 'STORAGE_SEGMENT_CORRUPT' };

function highEntropyText() {
    const alphabet = Array.from({ length: 95 }, (_, index) => String.fromCharCode(index + 32)).filter(char => !['"', '\\'].includes(char));
    const parts = [];
    for (let index = 0; index < 3_072; index++) {
        const block = createHash('sha256').update(`sandbox-object-entropy:${index}`).digest();
        parts.push(Array.from(block, byte => alphabet[byte % alphabet.length]).join(''));
    }
    return parts.join('');
}

function fixture(context, options, maxBytes = objectLimit, initialize = database => migrateDatabase(database, loadMigrations(), true)) {
    const temp = fs.realpathSync(tmpdir());
    const root = fs.mkdtempSync(join(temp, 'sandbox-object-slice-1215-'));
    const database = new DatabaseSync(join(root, 'fixture.sqlite'));
    context.after(() => {
        database.close();
        assert.equal(dirname(fs.realpathSync(root)), temp);
        fs.rmSync(root, { recursive: true });
        assert.equal(fs.existsSync(root), false);
    });
    initialize(database);
    return { root, database, files: new ObjectFiles(root, maxBytes, options) };
}

function index(database, hash) {
    return database.prepare('SELECT kind,path,codec,raw_bytes,stored_bytes,stored_hash FROM objects WHERE hash=?').get(hash);
}

function trackReads(context, action) {
    let bytesRead = 0;
    const originalRead = fs.readSync;
    const read = context.mock.method(fs, 'readSync', (...args) => {
        const count = originalRead(...args);
        bytesRead += count;
        return count;
    });
    syncBuiltinESMExports();
    try {
        const value = action();
        return { bytesRead, value };
    } finally {
        read.mock.restore();
        syncBuiltinESMExports();
    }
}

function persist({ files, database }, value, kind = 'test_object') {
    const object = files.prepare(value, kind);
    files.insert(database, object);
    return object;
}

function slices(files, database, hash, maxBytes) {
    const parts = [];
    let offset = 0;
    do {
        const page = files.readSlice(database, hash, offset, maxBytes);
        assert.equal(page.offset, offset);
        assert.equal(page.sha256, hash);
        assert.equal(page.complete, page.nextOffset === null);
        parts.push(Buffer.from(page.dataBase64, 'base64'));
        offset = page.nextOffset;
    } while (offset !== null);
    return parts;
}

test('19 pages of the 4,768,572-byte counterexample read and verify the file only once', context => {
    const storage = fixture(context);
    const totalBytes = 4_768_572;
    const value = { text: 'x'.repeat(totalBytes - Buffer.byteLength('{"text":""}')) };
    const { hash, bytes } = persist(storage, value);
    assert.equal(bytes, totalBytes);
    const { bytesRead, value: parts } = trackReads(context, () => slices(storage.files, storage.database, hash, 256 * 1024));
    assert.equal(parts.length, 19);
    assert.equal(sha256(Buffer.concat(parts)), hash);
    context.diagnostic(`pages=${parts.length} objectBytes=${totalBytes} filesystemBytes=${bytesRead}`);
    assert.equal(bytesRead, totalBytes);
});

test('same-size in-place damage outside the requested page is rejected even with mtime restored', context => {
    const storage = fixture(context);
    const { hash, path, bytes } = persist(storage, { text: 'a'.repeat(160_000) });
    const file = join(storage.root, path);
    const fixed = new Date('2025-06-15T00:00:00.000Z');
    fs.utimesSync(file, fixed, fixed);
    const before = fs.statSync(file, { bigint: true });
    storage.files.readSlice(storage.database, hash, 0, 13);
    const descriptor = fs.openSync(file, 'r+');
    try {
        fs.writeSync(descriptor, Buffer.from('!'), 0, 1, bytes - 5);
    } finally {
        fs.closeSync(descriptor);
    }
    fs.utimesSync(file, fixed, fixed);
    const after = fs.statSync(file, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeNs, before.mtimeNs);
    assert.notEqual(after.ctimeNs, before.ctimeNs);
    assert.throws(() => storage.files.readSlice(storage.database, hash, 13, 13), corrupt);
    fs.unlinkSync(file);
    assert.throws(() => storage.files.readSlice(storage.database, hash, 13, 13), corrupt);
});

test('replacement and index generation invalidate the last verified snapshot without mixing objects', context => {
    const storage = fixture(context);
    const first = persist(storage, { text: 'o'.repeat(70_000) });
    const second = persist(storage, { text: 'p'.repeat(70_000) });
    const path = join(storage.root, first.path);
    const replacement = join(storage.root, 'replacement');
    const originals = fs.readFileSync(path);
    const fixed = new Date('2025-06-15T00:00:00.000Z');
    fs.utimesSync(path, fixed, fixed);
    const before = fs.statSync(path, { bigint: true });
    storage.files.readSlice(storage.database, first.hash, 0, 7);
    assert.equal(trackReads(context, () => storage.files.readSlice(storage.database, first.hash, 7, 7)).bytesRead, 0);
    storage.files.readSlice(storage.database, second.hash, 0, 7);
    assert.equal(trackReads(context, () => storage.files.readSlice(storage.database, first.hash, 7, 7)).bytesRead, first.bytes);
    storage.database.prepare('UPDATE objects SET generation=generation+1 WHERE hash=?').run(first.hash);
    assert.equal(trackReads(context, () => storage.files.readSlice(storage.database, first.hash, 7, 7)).bytesRead, first.bytes);
    fs.writeFileSync(replacement, originals);
    fs.utimesSync(replacement, fixed, fixed);
    fs.renameSync(replacement, path);
    const after = fs.statSync(path, { bigint: true });
    assert.notEqual(after.ino, before.ino);
    assert.equal(after.mtimeNs, before.mtimeNs);
    assert.equal(trackReads(context, () => storage.files.readSlice(storage.database, first.hash, 7, 7)).bytesRead, first.bytes);
    fs.writeFileSync(replacement, fs.readFileSync(join(storage.root, second.path)));
    fs.utimesSync(replacement, fixed, fixed);
    fs.renameSync(replacement, path);
    assert.throws(() => storage.files.readSlice(storage.database, first.hash, 7, 7), corrupt);
    storage.database.prepare("UPDATE objects SET state='corrupt' WHERE hash=?").run(second.hash);
    assert.throws(() => storage.files.readSlice(storage.database, second.hash, 7, 7), corrupt);
});

test('a path swapped during verification cannot publish a page from the old descriptor', context => {
    const storage = fixture(context);
    const { hash, path } = persist(storage, { text: 'z'.repeat(140_000) });
    const fullPath = join(storage.root, path);
    const replacement = join(storage.root, 'during-read');
    const retired = join(storage.root, 'retired');
    fs.writeFileSync(replacement, fs.readFileSync(fullPath));
    let swapped = false;
    const originalRead = fs.readSync;
    const read = context.mock.method(fs, 'readSync', (...args) => {
        const count = originalRead(...args);
        if (!swapped) {
            fs.renameSync(fullPath, retired);
            fs.renameSync(replacement, fullPath);
            swapped = true;
        }
        return count;
    });
    syncBuiltinESMExports();
    try {
        assert.throws(() => storage.files.readSlice(storage.database, hash, 0, 20), corrupt);
        assert.equal(swapped, true);
    } finally {
        read.mock.restore();
        syncBuiltinESMExports();
    }
    assert.equal(storage.files.readSlice(storage.database, hash, 0, 20).nextOffset, 20);
});

test('an object over the byte budget still streams and verifies each requested page', context => {
    const storage = fixture(context, undefined, objectLimit + 1024);
    const bytes = objectLimit + 17;
    const hash = sha256(Buffer.alloc(bytes, 42));
    const storedPath = join('objects', hash);
    fs.mkdirSync(join(storage.root, 'objects'));
    fs.writeFileSync(join(storage.root, storedPath), Buffer.alloc(bytes, 42));
    storage.files.insert(storage.database, { hash, kind: 'test_object', bytes, path: storedPath, created: false });
    const { bytesRead } = trackReads(context, () => {
        const first = storage.files.readSlice(storage.database, hash, 0, 13);
        const second = storage.files.readSlice(storage.database, hash, bytes - 7, 13);
        assert.deepEqual(Buffer.from(first.dataBase64, 'base64'), Buffer.alloc(13, 42));
        assert.deepEqual(Buffer.from(second.dataBase64, 'base64'), Buffer.alloc(7, 42));
        assert.equal(second.nextOffset, null);
    });
    assert.equal(bytesRead, bytes * 2);
    const eof = storage.files.readSlice(storage.database, hash, bytes, 13);
    assert.equal(eof.dataBase64, '');
    assert.equal(eof.complete, true);
    assert.throws(() => storage.files.readSlice(storage.database, hash, bytes + 1, 13), { code: 'INVALID_PARAMS' });
    assert.throws(() => storage.files.readSlice(storage.database, hash, 0, 512 * 1024 + 1), { code: 'INVALID_PARAMS' });
});

test('only explicitly enabled, compressible cold raw objects use zstd-v1 and reopen with exact original bytes', context => {
    const normal = fixture(context);
    const storage = fixture(context, isolated);
    const raw = { body: '合成响应\r\n'.repeat(24_000), httpStatus: 200 };
    const knownIdentity = persist(normal, raw, coldKind);
    assert.equal(knownIdentity.codec, 'identity');
    const object = persist(storage, raw, coldKind);
    assert.equal(object.codec, 'zstd-v1');
    assert.equal(object.hash, knownIdentity.hash);
    const stored = fs.readFileSync(join(storage.root, object.path));
    assert.equal(sha256(stored), object.storedHash);
    assert.ok(stored.length <= Math.floor(object.bytes * 4 / 5));
    assert.equal(persist(storage, { body: raw.body }, 'provider_response').codec, 'identity');
    assert.equal(persist(storage, { body: 'short' }, coldKind).codec, 'identity');
    assert.equal(persist(storage, { body: highEntropyText() }, coldKind).codec, 'identity');
    const reader = new ObjectFiles(storage.root, objectLimit);
    const reopened = new DatabaseSync(join(storage.root, 'fixture.sqlite'), { readOnly: true });
    try {
        assert.deepEqual(reader.read(reopened, object.hash), raw);
        const { bytesRead, value: parts } = trackReads(context, () => slices(reader, reopened, object.hash, 18_239));
        assert.deepEqual(Buffer.concat(parts), Buffer.from(canonicalJson(raw)));
        assert.equal(bytesRead, stored.length);
        context.diagnostic(`zstd-v1 rawBytes=${object.bytes} storedBytes=${stored.length} filesystemBytes=${bytesRead}`);
    } finally {
        reopened.close();
    }
});

test('deduplication keeps the indexed format and removes only unused or rolled-back candidates', context => {
    const storage = fixture(context, isolated);
    const defaultFiles = new ObjectFiles(storage.root, objectLimit);
    const identityValue = { body: 'identity before zstd'.repeat(10_000) };
    const oldObject = persist({ ...storage, files: defaultFiles }, identityValue, coldKind);
    const reused = persist(storage, identityValue, coldKind);
    assert.equal(reused.path, oldObject.path);
    assert.equal(reused.codec, 'identity');
    assert.equal(reused.created, false);
    const shared = { body: 'zstd before identity'.repeat(10_000) };
    const compressed = persist(storage, shared, coldKind);
    assert.equal(compressed.codec, 'zstd-v1');
    assert.equal(persist(storage, shared, coldKind).created, false);
    const alternate = persist({ ...storage, files: defaultFiles }, shared, 'other');
    assert.equal(alternate.hash, compressed.hash);
    assert.equal(index(storage.database, alternate.hash).path, compressed.path);
    assert.equal(fs.existsSync(join(storage.root, alternate.path)), false);
    assert.deepEqual(defaultFiles.read(storage.database, compressed.hash), shared);
    storage.database.exec('BEGIN');
    const pending = persist(storage, { body: 'rolled back'.repeat(10_000) }, coldKind);
    storage.database.exec('ROLLBACK');
    storage.files.discardUncommitted(storage.database, [pending, oldObject]);
    assert.equal(fs.existsSync(join(storage.root, pending.path)), false);
    assert.equal(fs.existsSync(join(storage.root, oldObject.path)), true);
});

test('compressed reads reject damaged stored bytes, altered raw hash, improper codec and over-limit frames', context => {
    const storage = fixture(context, isolated);
    const original = persist(storage, { body: 'a'.repeat(180_000) }, coldKind);
    const other = persist(storage, { body: 'b'.repeat(180_000) }, coldKind);
    const file = join(storage.root, original.path);
    const correct = fs.readFileSync(file);
    storage.files.readSlice(storage.database, original.hash, 0, 9);
    const damaged = Buffer.from(correct);
    damaged[damaged.length - 1] ^= 1;
    fs.writeFileSync(file, damaged);
    assert.throws(() => storage.files.readSlice(storage.database, original.hash, 9, 9), corrupt);
    const replacement = fs.readFileSync(join(storage.root, other.path));
    fs.writeFileSync(file, replacement);
    const update = storage.database.prepare('UPDATE objects SET stored_hash=?,stored_bytes=?,raw_bytes=? WHERE hash=?');
    update.run(sha256(replacement), replacement.length, original.bytes, original.hash);
    assert.throws(() => storage.files.read(storage.database, original.hash), corrupt);
    update.run(sha256(replacement), replacement.length, 32_768, original.hash);
    assert.throws(() => storage.files.readSlice(storage.database, original.hash, 0, 10), { code: 'STORAGE_DECOMPRESS_LIMIT' });
    const wide = zstdCompressSync(Buffer.alloc(6 * 1024 * 1024, 65), { params: { [constants.ZSTD_c_windowLog]: 24 } });
    fs.writeFileSync(file, wide);
    update.run(sha256(wide), wide.length, 6 * 1024 * 1024, original.hash);
    assert.throws(() => storage.files.read(storage.database, original.hash), { code: 'STORAGE_DECOMPRESS_LIMIT' });
    storage.database.prepare("UPDATE objects SET codec='unknown-v9' WHERE hash=?").run(original.hash);
    assert.throws(() => storage.files.read(storage.database, original.hash), corrupt);
    storage.database.prepare("UPDATE objects SET codec='zstd-v1',kind='provider_response' WHERE hash=?").run(original.hash);
    assert.throws(() => storage.files.read(storage.database, original.hash), corrupt);
});

test('existing media envelopes and binary bytes remain on the original codecs with cold compression enabled', context => {
    const storage = fixture(context, isolated);
    const media = Buffer.alloc(100_000, 23);
    const pngHeader = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLZkAAAAASUVORK5CYII=', 'base64');
    pngHeader.copy(media);
    const value = { body: 'avoid wrapping a media envelope in zstd'.repeat(2_000),
        json: { inlineData: { mimeType: 'image/png', data: media.toString('base64') } } };
    const object = persist(storage, value, coldKind);
    assert.equal(object.codec, MEDIA_PAYLOAD_CODEC);
    assert.deepEqual(storage.files.read(storage.database, object.hash), value);
    assert.deepEqual(Buffer.concat(slices(storage.files, storage.database, object.hash, 31_000)), Buffer.from(canonicalJson(value)));
    const reference = index(storage.database, sha256(media));
    assert.equal(reference.kind, 'media_payload');
    assert.equal(reference.codec, 'identity');
    assert.deepEqual(fs.readFileSync(join(storage.root, reference.path)), media);
    const binary = new BinaryObjectFiles(storage.root, objectLimit);
    const binaryRef = { path: reference.path, sha256: sha256(media), byteLength: media.length, mime: 'image/png' };
    assert.deepEqual(Buffer.concat([...binary.chunks(binaryRef, 1_001)]), media);
    const damaged = Buffer.from(media);
    damaged[damaged.length - 1] ^= 1;
    fs.writeFileSync(join(storage.root, reference.path), damaged);
    assert.throws(() => storage.files.readSlice(storage.database, object.hash, 0, 7), corrupt);
});

const legacyRelease = process.env.SANDBOX_OBJECT_LEGACY_RELEASE;
test('the 1.20.13 reader opens its old synthetic catalog and default new writes; opt-in exports without changing the source',
    { skip: !legacyRelease && 'provide the existing 1.20.13 release path' }, async context => {
        const loadOld = entry => import(pathToFileURL(join(legacyRelease, 'dist/agent-server/storage', entry)).href);
        const { ObjectFiles: OldObjectFiles } = await loadOld('objects.js');
        const oldSchema = await loadOld('migrations.js');
        const migrations = oldSchema.loadMigrations();
        const oldInit = database => oldSchema.migrateDatabase(database, migrations, true);
        const regular = fixture(context, undefined, objectLimit, oldInit);
        const old = new OldObjectFiles(regular.root, objectLimit);
        const legacyValue = { text: 'legacy original'.repeat(8_000) };
        const original = persist({ ...regular, files: old }, legacyValue, coldKind);
        const oldCatalog = new DatabaseSync(join(regular.root, 'fixture.sqlite'), { readOnly: true });
        try {
            assert.deepEqual(regular.files.read(oldCatalog, original.hash), legacyValue);
        } finally {
            oldCatalog.close();
        }
        const normalValue = { text: 'new default writer'.repeat(8_000) };
        const defaultObject = persist(regular, normalValue, coldKind);
        assert.equal(defaultObject.codec, 'identity');
        const reopened = new DatabaseSync(join(regular.root, 'fixture.sqlite'), { readOnly: true });
        try {
            assert.deepEqual(old.read(reopened, defaultObject.hash), normalValue);
            assert.equal(oldSchema.validateDatabaseVersion(reopened, migrations, false), migrations.length);
            assert.equal(sha256(Buffer.concat(slices(old, reopened, defaultObject.hash, 30_000))), defaultObject.hash);
        } finally {
            reopened.close();
        }
        const experiment = fixture(context, isolated);
        const compressed = persist(experiment, normalValue, coldKind);
        assert.equal(compressed.codec, 'zstd-v1');
        assert.throws(() => new OldObjectFiles(experiment.root, objectLimit).read(experiment.database, compressed.hash), corrupt);
        const rollback = fixture(context, undefined, objectLimit, oldInit);
        const materialized = persist(rollback, experiment.files.read(experiment.database, compressed.hash), coldKind);
        assert.equal(materialized.hash, compressed.hash);
        assert.deepEqual(new OldObjectFiles(rollback.root, objectLimit).read(rollback.database, materialized.hash), normalValue);
        assert.equal(index(experiment.database, compressed.hash).codec, 'zstd-v1');
    });
