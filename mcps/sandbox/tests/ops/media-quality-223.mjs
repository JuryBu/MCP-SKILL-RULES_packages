import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const executable = process.platform === "win32" ? "sandbox-mcp.exe" : "sandbox-mcp";
const bin = process.env.SANDBOX_MCP_BIN ?? ["debug", "release"]
    .map(profile => path.join(root, "rust", "target", profile, executable))
    .filter(filename => fs.existsSync(filename))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0];
const rate = 24_000;
const maximum = 1024 * 1024;
const ownerId = "sandbox-media-quality-test";

function convert(cwd, args) {
    const tool = process.env.SANDBOX_FFMPEG_PATH || "ffmpeg";
    const result = spawnSync(tool, [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1", "-filter_threads", "1",
        ...args,
    ], { cwd, windowsHide: true, timeout: 20_000, maxBuffer: 4 * maximum });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString().slice(0, 500));
    return result.stdout;
}

function fixtures(cwd) {
    const markers = "if(between(t,0.25,0.33)+between(t,10.17,10.25),1,0)";
    const signal = "0.21*sin(2*PI*1000*t)+0.21*sin(2*PI*10000*t)+0.17*sin(2*PI*3000*t)*" + markers;
    convert(cwd, [
        "-f", "lavfi", "-i", "aevalsrc='" + signal + "':s=48000:d=31",
        "-metadata", "title=fixture-tag-not-for-delivery", "-c:a", "pcm_s16le", "signal.wav",
    ]);
    const pixels = Buffer.alloc(1920 * 1080 * 4);
    for (let row = 0; row < 1080; row++) {
        for (let column = 0; column < 1920; column++) {
            const offset = 4 * (row * 1920 + column);
            const stripe = column >= 96 && column < 480 && row >= 96 && row < 176;
            const shade = column % 4 < 2 ? 240 : 16;
            pixels[offset] = stripe ? shade : column >> 3;
            pixels[offset + 1] = stripe ? shade : row >> 3;
            pixels[offset + 2] = stripe ? shade : (row ^ column) & 255;
            pixels[offset + 3] = column < 64 ? 128 : 255;
        }
    }
    fs.writeFileSync(path.join(cwd, "pixels.rgba"), pixels);
    convert(cwd, [
        "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "1920x1080", "-i", "pixels.rgba",
        "-frames:v", "1", "-threads", "1", "chart.png",
    ]);
    convert(cwd, [
        "-loop", "1", "-framerate", "4", "-i", "chart.png", "-i", "signal.wav", "-map_metadata", "-1",
        "-t", "11", "-vf", "drawbox=x=800:y=400:w=320:h=200:t=fill:color=white:enable='between(t,5,8)'",
        "-pix_fmt", "yuv420p", "-c:v", "mpeg4", "-threads", "1", "-g", "4", "-q:v", "2",
        "-c:a", "pcm_s16le", "scene.mov",
    ]);
    convert(cwd, ["-display_rotation", "90", "-i", "scene.mov", "-map", "0:v", "-c", "copy", "portrait.mov"]);
}

function magnitude(pcm, frequency, start, length) {
    let real = 0;
    let imaginary = 0;
    for (let index = start; index < start + length; index++) {
        const angle = 2 * Math.PI * index * frequency / rate;
        const sample = pcm.readInt16LE(index * 2) / 32768;
        real += sample * Math.cos(angle);
        imaginary += sample * Math.sin(angle);
    }
    return Math.hypot(real, imaginary) * 2 / length;
}

function unpack(block) {
    const data = Buffer.from(block.data, "base64");
    assert.ok(data.length && data.toString("base64") === block.data);
    assert.equal(data.includes("fixture-tag-not-for-delivery"), false);
    return data;
}

function signalResult(cwd, block, seconds, markers = true) {
    const bytes = unpack(block);
    const compressed = block.mimeType === "audio/mpeg";
    const filename = compressed ? "sound.mp3" : "sound.wav";
    if (compressed) {
        assert.equal(bytes.readUInt16BE(0) & 0xfffe, 0xfff2, "Expected MPEG-2 Layer III");
        const header = (bytes[1] & 1 ? 4 : 6) + 9;
        assert.match(bytes.toString("ascii", header, header + 4), /^(Info|Xing)$/u);
        const flags = bytes.readUInt32BE(header + 4);
        assert.equal(flags & 3, 3);
        assert.equal(bytes.readUInt32BE(header + 12), bytes.length);
        const frames = bytes.readUInt32BE(header + 8);
        const tag = header + 16 + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
        assert.match(bytes.toString("ascii", tag, tag + 4), /^(Lavc|Lavf|LAME)$/u);
        const trim = bytes.readUIntBE(tag + 21, 3);
        const pcmFrames = frames * 576 - (trim >> 12) - (trim & 4095);
        assert.equal(pcmFrames, Math.round(seconds * rate), "Incorrect gapless sample count");
    } else {
        assert.equal(block.mimeType, "audio/wav");
        assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
    }
    fs.writeFileSync(path.join(cwd, filename), bytes);
    const stream = dimensions(cwd, filename);
    assert.deepEqual([Number(stream.sample_rate), stream.channels], [rate, 1]);
    const pcm = convert(cwd, ["-i", filename, "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "pipe:1"]);
    const samples = pcm.length / 2;
    assert.ok(Math.abs(samples / rate - seconds) <= 0.001, "Mismatch in actual decoded window: " + samples);
    const band = frequency => magnitude(pcm, frequency, rate / 20, rate / 10);
    const low = band(1000);
    const high = band(10000);
    if (seconds === 10 && markers) {
        const marker = start => magnitude(pcm, 3000, start, 960);
        assert.ok(marker(240) > 0.08 && marker(samples - 1200) > 0.08, "Missing start or end marker");
        assert.ok(marker(rate) < 0.02, "Marker also appeared outside the requested boundary");
    }
    return { low, high, samples, bytes: bytes.length };
}

function dimensions(cwd, filename) {
    const tool = process.env.SANDBOX_FFPROBE_PATH || "ffprobe";
    const result = spawnSync(tool, [
        "-v", "error", "-show_entries", "stream=width,height,sample_rate,channels", "-of", "json", filename,
    ], { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.slice(0, 200));
    const [stream] = JSON.parse(result.stdout).streams;
    return stream;
}

function frameResult(cwd, block) {
    const extension = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" }[block.mimeType];
    assert.ok(extension, block.mimeType);
    const filename = "frame." + extension;
    fs.writeFileSync(path.join(cwd, filename), unpack(block));
    const { width, height } = dimensions(cwd, filename);
    const scan = convert(cwd, [
        "-i", filename, "-vf", "scale=1920:1080:flags=bicubic,format=rgba,crop=1024:1:0:120",
        "-frames:v", "1", "-threads", "1", "-f", "rawvideo", "pipe:1",
    ]);
    assert.equal(scan.length, 4096);
    let difference = 0;
    for (let column = 144; column < 400; column++) {
        difference += scan[column * 4] * (column % 4 < 2 ? 1 : -1);
    }
    return { width, height, contrast: difference / 128, alpha: scan[32 * 4 + 3] };
}

async function withClient(cwd, callback) {
    const state = path.join(cwd, "state");
    fs.mkdirSync(state);
    const env = {
        SANDBOX_MCP_ROOT: cwd, SANDBOX_DATA_ROOT: state,
        SANDBOX_LAUNCH_DIR: path.join(state, "launches"), CODEX_TOOLKIT_DATA_ROOT: state,
        SANDBOX_BG_TASKS_DIR: path.join(state, "background"), SANDBOX_COUNCIL_TASK_ROOT: path.join(state, "council"),
        SANDBOX_COLD_NODE_CMD: path.join(state, "absent-node"), SANDBOX_ENABLE_DUPLICATE_RETIREMENT: "0",
        SANDBOX_OUTPUT_HARD_RESPONSE_BYTES: String(maximum), SANDBOX_COUNCIL_AUTO_GC: "0",
        TMP: state, TEMP: state, TMPDIR: state, USERPROFILE: state, HOME: state, LOCALAPPDATA: state, APPDATA: state,
        PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1",
    };
    for (const key of ["SANDBOX_FFMPEG_PATH", "SANDBOX_FFPROBE_PATH"]) {
        if (process.env[key]) env[key] = process.env[key];
    }
    const client = new Client({ name: "media-quality", version: "1" });
    try {
        await client.connect(new StdioClientTransport({ command: path.resolve(bin), args: [], cwd, env, stderr: "ignore" }));
        const task = (code, language) => ({ media: true, cwd, language, code, timeout: 25_000, maxMemoryMB: 384 });
        await callback(async (code, language = "node", expectComplete = true) => {
            const batch = Array.isArray(code);
            const result = await client.callTool(batch ? {
                name: "sandbox_batch", arguments: { ownerId, parallel: false, tasks: code.map(line => task(line, language)) },
            } : {
                name: "sandbox_exec", arguments: { ownerId, ...task(code, language) },
            });
            const meta = result.structuredContent;
            assert.notEqual(result.isError, true);
            assert.equal(meta?.ok, true, result.content[0]?.text?.slice(-400));
            if (batch) assert.deepEqual(meta.tasks.map(item => item.exitCode), code.map(() => 0));
            else assert.equal(meta.exitCode, 0);
            assert.equal(meta.mediaComplete, expectComplete, meta.text);
            assert.equal(meta.media.length, result.content.length - 1);
            assert.ok(Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 100, result })) + 1 <= maximum);
            for (const [index, item] of meta.media.entries()) {
                const block = result.content[index + 1];
                assert.equal(item.contentIndex, index + 1);
                assert.equal(item.mimeType, block.mimeType);
                assert.equal(item.type, block.type);
                assert.equal(Object.hasOwn(item, "data"), false);
            }
            return result;
        });
    } finally {
        await client.close();
    }
}

function checkAudio(cwd, result, seconds, mime, clipped = false) {
    const entries = result.structuredContent.media.filter(item => item.type === "audio");
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry.mimeType, mime);
    assert.equal(entry.sampleRate, rate);
    assert.equal(entry.channels, 1);
    assert.equal(entry.truncated, clipped);
    assert.ok(Math.abs(entry.start - 0.25) <= 0.001);
    assert.ok(Math.abs(entry.end - 0.25 - seconds) <= 0.001);
    if (clipped) assert.match(result.content[0].text, /截短|截断|裁剪/u);
    const measured = signalResult(cwd, result.content[entry.contentIndex], seconds);
    assert.ok(measured.low > 0.12 && measured.high > 0.10, JSON.stringify(measured));
    return measured;
}

function oversizedPng(cwd) {
    const pixels = fs.readFileSync(path.join(cwd, "pixels.rgba"));
    let seed = 39;
    for (let pos = 0; pos < pixels.length; pos += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels[pos] ^= seed >>> 28;
        pixels[pos + 1] ^= (seed >>> 24) & 15;
    }
    fs.writeFileSync(path.join(cwd, "noise.rgba"), pixels);
    convert(cwd, [
        "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "1920x1080", "-i", "noise.rgba",
        "-frames:v", "1", "-threads", "1", "large.png",
    ]);
    assert.ok(fs.statSync(path.join(cwd, "large.png")).size > maximum);
}

test("media preserves the selected interval, 10 kHz, fine stripes and transparency", {
    skip: !bin && "Build the native Sandbox first or set SANDBOX_MCP_BIN",
}, async () => {
    const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sandbox-media-quality-"));
    try {
        fixtures(cwd);
        oversizedPng(cwd);
        await withClient(cwd, async run => {
            const shortWave = await run('sandbox.emitAudio("signal.wav", {start:0.25,end:2.25})');
            checkAudio(cwd, shortWave, 2, "audio/wav");
            const threshold = await run('sandbox.emitAudio("signal.wav", {start:0.25,end:6.25})');
            checkAudio(cwd, threshold, 6, "audio/wav");
            const over = await run('sandbox.emitAudio("signal.wav", {start:0.25,end:6.26})');
            checkAudio(cwd, over, 6.01, "audio/mpeg");
            const tone = await run('sandbox.emitAudio("signal.wav", {start:0.25})');
            checkAudio(cwd, tone, 10, "audio/mpeg", true);
            const short = await run('import sandbox\nsandbox.emit_audio("signal.wav", 0.25, 0.45, audio_format="mp3")', "python");
            checkAudio(cwd, short, 0.2, "audio/mpeg");
            const long = await run('sandbox.emitAudio("signal.wav", {start:0.25, end:25.25})');
            checkAudio(cwd, long, 25, "audio/mpeg");
            const limit = await run('sandbox.emitAudio("signal.wav", {start:0.25, end:40})');
            checkAudio(cwd, limit, 30, "audio/mpeg", true);
            const forced = await run('sandbox.emitAudio("signal.wav", {start:0.25, end:24, audioFormat:"wav"})');
            checkAudio(cwd, forced, 10, "audio/wav", true);

            const segments = [
                'sandbox.emitAudio("signal.wav", {start:0.25, end:10.25});',
                'sandbox.emitAudio("signal.wav", {start:10.25, end:20.25});',
            ];
            const pair = await run(segments.join("") + 'console.log("second-finished")');
            assert.match(pair.structuredContent.text, /second-finished/u);
            const batch = await run(segments);
            for (const response of [pair, batch]) {
                const entries = response.structuredContent.media;
                assert.deepEqual(entries.map(item => [item.start, item.end]), [[0.25, 10.25], [10.25, 20.25]]);
                for (const item of entries) {
                    const measured = signalResult(cwd, response.content[item.contentIndex], 10, item.start === 0.25);
                    assert.ok(measured.high > 0.1);
                }
            }
            assert.deepEqual(batch.structuredContent.media.map(item => item.taskIndex), [0, 1]);

            const starts = [0.25, 6.25, 12.25];
            const sliced = await run(starts.map(start =>
                'sandbox.emitAudio("signal.wav", {start:' + start + ', end:' + (start + 6) + '})'));
            assert.deepEqual(sliced.structuredContent.media.map(item => [item.taskIndex, item.start, item.end]),
                starts.map((start, index) => [index, start, start + 6]));
            for (const block of sliced.content.slice(1)) {
                assert.ok(signalResult(cwd, block, 6).high > 0.10);
            }

            const overfull = await run('sandbox.emitAudio("signal.wav", {start:0.25, end:30.25});'.repeat(3)
                + 'console.log("all-three-finished")', "node", false);
            assert.match(overfull.structuredContent.text, /all-three-finished/u);
            assert.match(overfull.content[0].text, /未返回|省略|超过.*上限/u);
            assert.ok(overfull.structuredContent.media.length > 0 && overfull.structuredContent.media.length < 3);
            for (const block of overfull.content.slice(1)) {
                assert.ok(signalResult(cwd, block, 30).high > 0.10);
            }
            const video = await run('console.log("test-marker");sandbox.emitVideo("scene.mov", {start:0.25,end:10.25,frames:4})');
            assert.match(video.content[0].text, /test-marker/);
            const sound = checkAudio(cwd, video, 10, "audio/mpeg");
            const frames = video.structuredContent.media.filter(item => item.type === "image");
            assert.equal(frames.length, 4);
            for (const [index, entry] of frames.entries()) {
                assert.equal(entry.mimeType, "image/webp");
                assert.ok(Math.abs(entry.start - 0.25 - 2.5 * index) <= 0.001);
                const actual = frameResult(cwd, video.content[entry.contentIndex]);
                assert.equal(entry.width, actual.width);
                assert.equal(entry.height, actual.height);
                assert.equal(entry.resized, true);
                assert.ok(actual.width >= 1280 && actual.height >= 720 && actual.contrast > 55, JSON.stringify(actual));
            }
            const upright = await run('sandbox.emitVideo("portrait.mov", {start:0.25,end:1.25,frames:1})');
            const [rotated] = upright.structuredContent.media;
            assert.equal(rotated.type, "image");
            const portrait = frameResult(cwd, upright.content[rotated.contentIndex]);
            assert.deepEqual([portrait.width, portrait.height], [1080, 1920]);
            assert.deepEqual([rotated.width, rotated.height], [portrait.width, portrait.height]);

            const single = await run('sandbox.emitVideo("scene.mov", {start:0.25,end:0.75,frames:1})');
            const picture = single.structuredContent.media.find(item => item.type === "image");
            assert.equal(frameResult(cwd, single.content[picture.contentIndex]).width, 1920);

            const still = await run('sandbox.emitImage("large.png")');
            const [entry] = still.structuredContent.media;
            assert.equal(entry.mimeType, "image/webp");
            const actual = frameResult(cwd, still.content[entry.contentIndex]);
            assert.deepEqual([actual.width, actual.height], [1920, 1080]);
            assert.ok(Math.abs(128 - actual.alpha) <= 1 && actual.contrast > 120, JSON.stringify(actual));
            console.log({ sound, videoBytes: Buffer.byteLength(JSON.stringify(video)), still: actual });
        });
        assert.deepEqual(fs.readdirSync(cwd, { recursive: true }).filter(name => /render-[^/\\]+\.tmp$/u.test(name)), []);
    } finally {
        fs.rmSync(cwd, { recursive: true, maxRetries: 4, retryDelay: 100 });
    }
});
