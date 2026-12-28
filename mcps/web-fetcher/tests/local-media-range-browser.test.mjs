import assert from "node:assert/strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const compiled = process.env.WEB_FETCHER_TEST_BUILD === "dist";
const { serveDirectory, stopServer } = await import(compiled ? "../dist/local-server.js" : "../src/local-server.ts");

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Local audio position check</title><script defer src="./player.js"></script></head>
<body><h1>Local audio position check</h1><p>Two silent MP3 streams with the same duration and different bit rates.</p>
<audio muted preload="auto" src="./tone-a.mp3"></audio><audio muted preload="auto" src="./tone-b.mp3"></audio>
<button id="seek">Play at 4.80</button><button id="again">Repeat</button><button id="swap">Switch source</button>
<button id="early">Play at 0.75</button><button id="middle">Play at 1.45</button><output id="report">Waiting for media</output></body></html>`;
const player = `const tracks = [...document.querySelectorAll("audio")];
const report = document.getElementById("report");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const intervals = ranges => Array.from({ length: ranges.length }, (_, index) => [ranges.start(index), ranges.end(index)]);
let active = tracks[0];
window.available = () => tracks.map(track => ({ready: track.readyState, duration: track.duration, buffered: intervals(track.buffered), seekable: intervals(track.seekable), error: track.error?.code}));
const results = [];
window.historyOfJumps = results;
window.checked = Promise.resolve();
for (const [buttonId, timestamp] of Object.entries({seek:4.8,again:4.8,swap:null,early:0.75,middle:1.45})) {
    document.getElementById(buttonId).onclick = () => {
        window.checked = (async () => {
            const point = timestamp ?? active.currentTime;
            active.pause();
            if (timestamp === null) active = tracks[1];
            active.muted = true;
            active.currentTime = point;
            const immediate = active.currentTime;
            await active.play();
            await delay(160);
            const first = active.currentTime;
            await delay(165);
            const second = active.currentTime;
            active.pause();
            const row = { buttonId, track: tracks.indexOf(active), point, immediate, first, second, positioned: first >= point - 0.075 && first < point + 1.1 && second > first + 0.01 };
            results.push(row);
            report.value = JSON.stringify(row);
            return row;
        })().catch(error => ({message:error.name}));
    };
}`;

function silentMp3At48kHz(bitRateKbps) {
    const bitRateIndex = new Map([[96, 7], [128, 9]]).get(bitRateKbps);
    assert.ok(bitRateIndex);
    const samplesPerFrame = 1152;
    const bytesPerFrame = bitRateKbps * 1000 * samplesPerFrame / 8 / 48000;
    const frame = Buffer.alloc(bytesPerFrame);
    frame.set([0xff, 0xfb, (bitRateIndex << 4) | 0x04, 0xc0]);
    return Buffer.concat(Array(950).fill(frame));
}

async function observe(browser, address) {
    const page = await browser.newPage();
    const responses = [];
    try {
        page.on("response", response => {
            if (response.request().resourceType() !== "media") return;
            responses.push({
                requested: response.request().headers().range,
                status: response.status(),
                range: response.headers()["content-range"],
            });
        });
        await page.goto(address);
        await page.waitForFunction(() => window.available().every(track => track.ready >= 3 || track.error), undefined, { timeout: 8500 });
        const tracks = await page.evaluate(() => window.available());
        const jumps = [];
        for (const action of ["seek", "again", "swap", "early", "middle"]) {
            await page.locator("#" + action).click();
            jumps.push(await page.evaluate(() => window.checked));
        }
        return { tracks, jumps, responses };
    } finally {
        await page.close();
    }
}

function verifyPlayback({ tracks, jumps }) {
    for (const track of tracks) {
        assert.equal(track.error, undefined);
        assert.ok(track.duration > 20);
        assert.ok(track.seekable.some(([start, end]) => start === 0 && end >= track.duration - 0.1));
    }
    assert.deepEqual(jumps.map(jump => jump.track), [0, 0, 1, 1, 1]);
    assert.equal(jumps[2].point >= jumps[1].second - 0.05, true);
    for (const [index, expected] of [4.8, 4.8, 4.8, 0.75, 1.45].entries()) {
        const jump = jumps[index];
        assert.ok(jump.positioned && jump.first >= expected - 0.075 && jump.second > jump.first, JSON.stringify(jump));
    }
}

test("a relative MP3 seeks, repeats and switches tracks on file and local HTTP in the same Edge", { timeout: 60000 }, async suite => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-local-media-"));
    let browser;
    try {
        fs.writeFileSync(path.join(root, "index.html"), html);
        fs.writeFileSync(path.join(root, "player.js"), player);
        fs.writeFileSync(path.join(root, "tone-a.mp3"), silentMp3At48kHz(96));
        fs.writeFileSync(path.join(root, "tone-b.mp3"), silentMp3At48kHz(128));
        browser = await chromium.launch({ channel: "msedge", headless: true });
        const { url } = await serveDirectory(root);
        const direct = await observe(browser, pathToFileURL(path.join(root, "index.html")).href);
        const served = await observe(browser, url + "/index.html");
        suite.diagnostic(JSON.stringify({ compiled, engine: browser.version(), direct, served }));
        verifyPlayback(direct);
        verifyPlayback(served);
        assert.ok(served.responses.some(response => response.requested && response.status === 206 && response.range));
    } finally {
        stopServer(root);
        await browser?.close();
        fs.rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 200 });
    }
});
