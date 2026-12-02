import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { extractEpubDocument, formatEpubAsMarkdown } from '../src/ebook/epub.ts';

function crc32(buffer) {
    let checksum = -1;
    for (const byte of buffer) {
        checksum ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            checksum = (checksum >>> 1) ^ (checksum & 1 ? 0xedb88320 : 0);
        }
    }
    return (checksum ^ -1) >>> 0;
}

function makeStoredZip(entries) {
    const files = [];
    const directory = [];
    let offset = 0;
    for (const [filename, text] of entries) {
        const name = Buffer.from(filename);
        const body = Buffer.from(text);
        const checksum = crc32(body);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50);
        local.writeUInt16LE(20, 4);
        local.writeUInt32LE(checksum, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(body.length, 22);
        local.writeUInt16LE(name.length, 26);
        files.push(local, name, body);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt32LE(checksum, 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(body.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt32LE(offset, 42);
        directory.push(central, name);
        offset += local.length + name.length + body.length;
    }
    const centralDirectory = Buffer.concat(directory);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralDirectory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...files, centralDirectory, end]);
}

test('reading an EPUB keeps the table of contents and chapter text after closing every parsing window', async (context) => {
    const filename = join(tmpdir(), 'web-fetcher-epub-' + randomUUID() + '.epub');
    await writeFile(filename, makeStoredZip([
        ['mimetype', 'application/epub+zip'],
        ['META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
        ['OPS/book.opf', '<package><metadata><title>Smaller Book</title></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>'],
        ['OPS/nav.xhtml', '<nav role="doc-toc"><ol><li><a href="chapter.xhtml">First Chapter</a></li></ol></nav>'],
        ['OPS/chapter.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter</title></head><body><h1>First Chapter</h1><p>A page worth rereading.</p></body></html>'],
    ]), { flag: 'wx' });
    context.after(() => rm(filename, { force: true }));
    const descriptor = Object.getOwnPropertyDescriptor(JSDOM.prototype, 'window');
    const inspected = new WeakSet();
    let windows = 0;
    let closes = 0;
    Object.defineProperty(JSDOM.prototype, 'window', { ...descriptor, get() {
        const window = descriptor.get.call(this);
        if (!inspected.has(window)) {
            inspected.add(window);
            windows++;
            const close = window.close.bind(window);
            window.close = () => { closes++; close(); };
        }
        return window;
    } });
    try {
        const book = extractEpubDocument(filename);
        assert.equal(book.metadata.title, 'Smaller Book');
        assert.equal(book.toc[0]?.title, 'First Chapter');
        assert.match(formatEpubAsMarkdown(book), /A page worth rereading\./);
        assert.equal(windows, 4);
        assert.equal(closes, windows);
    } finally {
        Object.defineProperty(JSDOM.prototype, 'window', descriptor);
    }
});
