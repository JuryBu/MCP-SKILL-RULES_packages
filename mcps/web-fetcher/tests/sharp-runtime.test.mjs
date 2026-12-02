import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getSharp } from '../src/sharp-runtime.ts';

test('shared image runtime initializes once and can still encode a PNG', async () => {
    const [sharp, second] = await Promise.all([getSharp(), getSharp()]);
    assert.equal(second, sharp);
    const { memory, files, items } = sharp.cache();
    assert.equal(memory.max, 8);
    assert.equal(files.max, 0);
    assert.equal(items.max, 8);
    assert.equal(sharp.concurrency(), 1);
    const png = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#2459ae' },
    }).png().toBuffer();
    const metadata = await sharp(png).metadata();
    assert.equal(metadata.format, 'png');
    assert.equal(metadata.width, 8);
    assert.equal(metadata.height, 8);
});
