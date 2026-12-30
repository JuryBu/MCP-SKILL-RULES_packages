import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const prefix = "sandbox-media-stdio-";
const sampleRate = 16_000;
const timingTolerance = 0.001;
const videoFrameRate = 20;
const videoColorChange = 0.4;
const lowReplyLimit = 64 * 1024;
const files = { image: "画面 样本.png", audio: "音频 A.wav", other: "音频 B.wav", video: "有声 视频.mp4" };
const longSeconds = 40;
const python = (...lines) => ["import sandbox", ...lines].join("\n");
const quote = JSON.stringify;
const audioCode = (file, start, end) => python(`sandbox.emit_audio(${quote(file)}, start=${start}, end=${end})`);

function isolatedEnv(root) {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(SANDBOX_|CODEX_TOOLKIT_|(?:NODE_OPTIONS|PYTHONPATH|PYTHONHOME|PYTHONPYCACHEPREFIX|FFREPORT|TMP|TEMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$)/iu.test(key)));
    const scratch = path.join(root, "scratch");
    return {
        ...inherited, TMP: scratch, TEMP: scratch, TMPDIR: scratch,
        ...Object.fromEntries(["SANDBOX_FFMPEG_PATH", "SANDBOX_FFPROBE_PATH"]
            .filter(name => process.env[name]).map(name => [name, process.env[name]])),
        HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
        PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1",
    };
}

function ffmpeg(cwd, env, args, input) {
    const run = spawnSync(env.SANDBOX_FFMPEG_PATH || "ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-filter_threads", "1", ...args], {
        cwd, env, input, windowsHide: true, timeout: 12_000, maxBuffer: 2 * 1024 * 1024,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, `ffmpeg ${args.join(" ")}: ${run.stderr?.toString("utf8").trim()}`);
    return run.stdout;
}

function tone(seconds, frequency, rate = sampleRate, channels = 1) {
    const frames = Math.round(seconds * rate);
    const wave = Buffer.alloc(44 + frames * channels * 2);
    wave.write("RIFF", 0);
    wave.writeUInt32LE(wave.length - 8, 4);
    wave.write("WAVEfmt ", 8);
    wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20);
    wave.writeUInt16LE(channels, 22);
    wave.writeUInt32LE(rate, 24);
    wave.writeUInt32LE(rate * channels * 2, 28);
    wave.writeUInt16LE(channels * 2, 32);
    wave.writeUInt16LE(16, 34);
    wave.write("data", 36);
    wave.writeUInt32LE(wave.length - 44, 40);
    for (let frame = 0; frame < frames; frame++) {
        const time = frame / rate;
        const value = Math.round(11_000 * Math.sin(2 * Math.PI * frequency(time) * time));
        for (let channel = 0; channel < channels; channel++) {
            wave.writeInt16LE(value, 44 + (frame * channels + channel) * 2);
        }
    }
    return wave;
}

function waveSamples(bytes, rate = sampleRate) {
    assert.ok(bytes.length >= 44 && bytes.toString("ascii", 0, 4) === "RIFF"
        && bytes.toString("ascii", 8, 12) === "WAVE", "Expected a RIFF/WAVE payload");
    const riffSize = bytes.readUInt32LE(4);
    assert.ok(riffSize === bytes.length - 8 || riffSize === 0xffffffff, "Bad RIFF size");
    let fmt;
    let pcm;
    for (let offset = 12; offset + 8 <= bytes.length;) {
        const tag = bytes.toString("ascii", offset, offset + 4);
        const begin = offset + 8;
        const declared = bytes.readUInt32LE(offset + 4);
        const size = tag === "data" && declared === 0xffffffff ? bytes.length - begin : declared;
        assert.ok(size <= bytes.length - begin, `Incomplete WAV ${tag} chunk`);
        if (tag === "fmt ") fmt = bytes.subarray(begin, begin + size);
        if (tag === "data") pcm = bytes.subarray(begin, begin + size);
        offset = begin + size + (size % 2);
    }
    assert.ok(fmt?.length >= 16 && pcm?.length > 0 && pcm.length % 2 === 0, "WAV has no complete samples");
    const format = fmt.readUInt16LE(0);
    assert.ok(format === 1 || (format === 0xfffe && fmt.length >= 40 && fmt.readUInt16LE(18) === 16
        && fmt.subarray(24, 40).toString("hex") === "0100000000001000800000aa00389b71"), "Expected PCM WAV");
    assert.deepEqual([fmt.readUInt16LE(2), fmt.readUInt32LE(4), fmt.readUInt32LE(8),
        fmt.readUInt16LE(12), fmt.readUInt16LE(14)], [1, rate, rate * 2, 2, 16]);
    return pcm;
}

function near(actual, expected, margin, label) {
    assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= margin, `${label}: ${actual}, expected ${expected} ± ${margin}`);
}

function toneHz(pcm, label, start = 0.15, end = 0.85) {
    const frames = pcm.length / 2;
    const begin = Math.floor(start * frames);
    const stop = Math.floor(end * frames);
    assert.ok(stop > begin + 16, `${label}: signal is too short`);
    let peak = 0;
    let crossings = 0;
    let previous = pcm.readInt16LE(begin * 2);
    for (let frame = begin + 1; frame < stop; frame++) {
        const value = pcm.readInt16LE(frame * 2);
        peak = Math.max(peak, Math.abs(value));
        if (previous <= 0 && value > 0) crossings++;
        previous = value;
    }
    assert.ok(peak > 300, `${label}: signal is silent`);
    return crossings * sampleRate / (stop - begin - 1);
}

function checkTone(pcm, expected, label, start, end) {
    near(toneHz(pcm, label, start, end), expected, 35, `${label} frequency (Hz)`);
}

const rgbOutput = ["-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-threads", "1", "-f", "rawvideo", "pipe:1"];
const wavOutput = ["-ac", "1", "-ar", String(sampleRate), "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"];

function checkColor(rgb, channel, label) {
    assert.equal(rgb.length, 3, `${label}: decoded RGB pixel missing`);
    assert.ok(rgb[channel] > 120 && rgb.every((level, index) => index === channel || rgb[channel] > level + 60),
        `${label}: unexpected decoded RGB (${[...rgb].join(", ")})`);
}

async function createFixtures(cwd, env) {
    await Promise.all([
        fs.writeFile(path.join(cwd, files.audio), tone(1.4, time => time >= 0.1 && time < 0.7 ? 880 : 220, 44_100, 2)),
        fs.writeFile(path.join(cwd, files.other), tone(1.4, () => 1175)),
        fs.writeFile(path.join(cwd, "long.wav"), tone(longSeconds, () => 570)),
        fs.writeFile(path.join(cwd, "video-track.wav"), tone(1.4, time => time < 0.1 || time >= 0.9 ? 230 : time < 0.5 ? 650 : 1150)),
        fs.writeFile(path.join(cwd, "not-media.txt"), "ordinary non-media fixture\n"),
    ]);
    ffmpeg(cwd, env, ["-f", "lavfi", "-i", "color=c=0xE02020:s=64x48", "-frames:v", "1",
        "-threads", "1", "-update", "1", files.image]);
    ffmpeg(cwd, env, ["-f", "lavfi", "-i",
        `color=c=0x20C040:s=64x48:r=${videoFrameRate}:d=1.4,drawbox=x=0:y=0:w=iw:h=ih:t=fill:color=0xE02020:enable='gte(t,0.05)*lt(t,${videoColorChange})',drawbox=x=0:y=0:w=iw:h=ih:t=fill:color=0x2020E0:enable='gte(t,${videoColorChange})*lte(t,0.95)'`,
        "-i", "video-track.wav", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "mpeg4", "-q:v", "3",
        "-c:a", "aac", "-threads", "1", "-shortest", files.video]);
    checkColor(ffmpeg(cwd, env, ["-i", files.image, ...rgbOutput]), 0, "PNG fixture");
    for (const [file, frequency] of [[files.audio, 880], [files.other, 1175]]) {
        const samples = waveSamples(ffmpeg(cwd, env, ["-ss", "0.1", "-i", file, "-t", "0.6", ...wavOutput]));
        near(samples.length / (2 * sampleRate), 0.6, 0.02, `WAV fixture duration: ${file}`);
        checkTone(samples, frequency, `WAV fixture: ${file}`);
    }
    const longPcm = waveSamples(await fs.readFile(path.join(cwd, "long.wav")));
    near(longPcm.length / (2 * sampleRate), longSeconds, 0, "Long WAV fixture duration");
    checkColor(ffmpeg(cwd, env, ["-ss", "0.2", "-i", files.video, ...rgbOutput]), 0, "MP4 early frame");
    checkColor(ffmpeg(cwd, env, ["-ss", "0.6", "-i", files.video, ...rgbOutput]), 2, "MP4 late frame");
    const pcm = waveSamples(ffmpeg(cwd, env, ["-ss", "0.1", "-i", files.video, "-t", "0.8", ...wavOutput]));
    const reference = { start: 0.1, end: 0.9, truncated: false };
    checkAudioTiming(reference, pcm, 0.1, 0.9, "MP4 fixture");
    const late = pcm.subarray(Math.round(0.028 * sampleRate) * 2);
    assert.throws(() => checkAudioTiming({ ...reference, start: 0.128 }, late, 0.1, 0.9, "Late fixture"), /metadata start/u);
    assert.throws(() => checkAudioTiming(reference, late, 0.1, 0.9, "Short fixture"), /decoded duration/u);
    checkTone(pcm, 650, "MP4 fixture early audio", 0.035, 0.15);
    checkTone(pcm, 1150, "MP4 fixture late audio", 0.85, 0.965);
    console.log("Fixtures: red PNG, two distinct WAVs, 40 s WAV, and red/blue MP4 with a two-tone 0.8 s window.");
}

async function withEndpoint(exe, cwd, dataRoot, env, replyLimit, probe) {
    await fs.mkdir(dataRoot);
    const child = spawn(exe, [], {
        cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
        env: {
            ...env, CODEX_TOOLKIT_DATA_ROOT: dataRoot, SANDBOX_DATA_ROOT: dataRoot,
            SANDBOX_MCP_ROOT: cwd, SANDBOX_LAUNCH_DIR: path.join(dataRoot, "launches"),
            SANDBOX_BG_TASKS_DIR: path.join(dataRoot, "bg-tasks"),
            SANDBOX_COUNCIL_TASK_ROOT: path.join(dataRoot, "council-tasks"),
            SANDBOX_ENABLE_DUPLICATE_RETIREMENT: "0", SANDBOX_COUNCIL_AUTO_GC: "0",
            SANDBOX_COLD_WORKER_MODE: "0", SANDBOX_OUTPUT_HARD_RESPONSE_BYTES: String(replyLimit),
        },
    });
    const pending = new Map();
    let stderr = "";
    let nextId = 0;
    let failure;
    const rejectPending = error => {
        failure ??= error;
        for (const request of pending.values()) request.reject(error);
        pending.clear();
    };
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString("utf8")).slice(-3000); });
    child.on("error", rejectPending);
    child.stdin.on("error", rejectPending);
    const exited = new Promise(resolve => child.once("close", (code, signal) => {
        rejectPending(new Error(`Sandbox child closed (${code ?? signal}): ${stderr}`));
        resolve();
    }));
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", line => {
        try {
            const message = JSON.parse(line);
            const request = pending.get(message.id);
            if (request) {
                if (message.error) request.reject(new Error(JSON.stringify(message.error).slice(0, 1500)));
                else request.resolve({ result: message.result, wireBytes: Buffer.byteLength(line) + 1 });
            } else if (message.method && message.id !== undefined) {
                rejectPending(new Error(`Unexpected server request: ${message.method}`));
            }
        } catch {
            rejectPending(new Error("Sandbox stdout contained a non-JSON MCP line"));
        }
    });
    const send = payload => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    const request = (method, params = {}) => new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        const id = ++nextId;
        const finish = (callback, value) => {
            clearTimeout(timer);
            pending.delete(id);
            callback(value);
        };
        const timer = setTimeout(() => {
            finish(reject, new Error(`${method} did not respond within 35 s: ${stderr}`));
        }, 35_000);
        pending.set(id, { resolve: value => finish(resolve, value), reject: error => finish(reject, error) });
        try { send({ id, method, params }); } catch (error) { finish(reject, error); }
    });
    const call = (name, args) => {
        assert.ok(name === "sandbox_exec" || name === "sandbox_batch", `Unexpected tool: ${name}`);
        return request("tools/call", { name, arguments: { ownerId: "sandbox-media-stdio-test", ...args } });
    };
    try {
        const { result } = await request("initialize", {
            protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "sandbox-media-stdio", version: "1" },
        });
        assert.ok(result?.serverInfo?.name, "Missing MCP initialize result");
        send({ method: "notifications/initialized" });
        await probe(call);
    } finally {
        child.stdin.end();
        if (!await Promise.race([exited.then(() => true), delay(6_000, false, { ref: false })])) {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            if (!await Promise.race([exited.then(() => true), delay(3_000, false, { ref: false })])) {
                child.stdout.destroy();
                child.stderr.destroy();
                child.unref();
                const error = new Error(`Could not confirm isolated child ${child.pid} closed; retain its temporary directory`);
                error.keepScratch = true;
                throw error;
            }
            throw new Error(`Isolated Sandbox required forced shutdown: ${stderr}`);
        }
    }
}

function visible(result) {
    return (result?.content ?? []).filter(block => block.type === "text").map(block => block.text).join("\n");
}

function okay(result) {
    assert.equal(result?.structuredContent?.ok, true, visible(result).slice(-1800));
    assert.notEqual(result.isError, true, visible(result).slice(-1800));
    assert.ok(visible(result), "Text content must remain visible");
}

function binaryBlocks(result) {
    assert.ok(Array.isArray(result?.content), "Missing MCP content array");
    const blocks = result.content.filter(block => block.type === "image" || block.type === "audio");
    const structured = JSON.stringify(result.structuredContent ?? {});
    assert.ok(blocks.every(block => !block.data || !structured.includes(block.data.replace(/=+$/u, ""))),
        "Binary data must not be duplicated in structuredContent");
    return blocks;
}

function bytes(block) {
    assert.ok(typeof block?.data === "string" && block.data.length > 0, "Missing native MCP data");
    const decoded = Buffer.from(block.data, "base64");
    const expected = decoded.toString("base64");
    assert.ok(decoded.length > 0 && (block.data === expected || block.data === expected.replace(/=+$/u, "")), "Invalid MCP base64");
    return decoded;
}

function imagePixel(block, cwd, env) {
    assert.equal(block?.type, "image");
    const decoded = bytes(block);
    if (block.mimeType === "image/png") assert.equal(decoded.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    else if (block.mimeType === "image/webp") {
        assert.equal(decoded.toString("ascii", 0, 4), "RIFF");
        assert.equal(decoded.toString("ascii", 8, 12), "WEBP");
    } else {
        assert.equal(block.mimeType, "image/jpeg");
        assert.equal(decoded.subarray(0, 3).toString("hex"), "ffd8ff");
    }
    return ffmpeg(cwd, env, ["-f", "image2pipe", "-i", "pipe:0", ...rgbOutput], decoded);
}

function image(block, cwd, env, channel) {
    checkColor(imagePixel(block, cwd, env), channel, "MCP image");
}

function audio(block, cwd, env) {
    assert.equal(block?.type, "audio");
    const data = bytes(block);
    if (block.mimeType === "audio/wav") {
        const rate = data.readUInt32LE(24);
        assert.ok(rate === sampleRate || rate === 24_000, "Unexpected WAV sample rate");
        const pcm = waveSamples(data, rate);
        if (rate === sampleRate) return pcm;
        return waveSamples(ffmpeg(cwd, env, ["-f", "wav", "-i", "pipe:0", ...wavOutput], data));
    }
    assert.equal(block.mimeType, "audio/mpeg");
    const header = data.subarray(0, 512);
    assert.ok(header.includes("Xing") || header.includes("Info"), "Missing MP3 duration index");
    const encoded = path.join(cwd, "check-window.mp3");
    writeFileSync(encoded, data, { flag: "wx" });
    try {
        return waveSamples(ffmpeg(cwd, env, ["-i", encoded, ...wavOutput]));
    } finally {
        unlinkSync(encoded);
    }
}

function metadata(result) {
    const entries = result.structuredContent?.media;
    assert.ok(Array.isArray(entries) && entries.length > 0, "Expected nonempty structuredContent.media");
    for (const entry of entries) {
        assert.equal(typeof entry.type, "string");
        assert.equal(typeof entry.mimeType, "string");
        assert.equal(typeof entry.truncated, "boolean");
        assert.ok(!Object.hasOwn(entry, "data"), "Media metadata must not carry a binary data field");
        assert.ok(Number.isFinite(entry.start) && Number.isFinite(entry.end) && entry.end >= entry.start,
            "Invalid structured media interval");
    }
    return entries;
}

function checkAudioTiming(entry, pcm, start, end, label) {
    near(entry.start, start, timingTolerance, `${label} metadata start`);
    near(entry.end, end, timingTolerance, `${label} metadata end`);
    near(pcm.length / (2 * sampleRate), end - start, timingTolerance, `${label} decoded duration`);
    near(pcm.length / (2 * sampleRate), entry.end - entry.start, timingTolerance, `${label} reported duration`);
    assert.equal(entry.truncated, false, `${label}: the whole requested window should fit`);
}

function audioWindow(result, start, end, frequency, cwd, env) {
    const blocks = binaryBlocks(result);
    assert.equal(blocks.length, 1);
    const [block] = blocks;
    const pcm = audio(block, cwd, env);
    const entry = metadata(result).find(item => item.type === "audio");
    assert.ok(entry, "Audio timing metadata missing");
    assert.equal(entry.mimeType, block.mimeType);
    checkAudioTiming(entry, pcm, start, end, "Audio");
    checkTone(pcm, frequency, "Decoded audio");
}

function rejected(result, reason) {
    assert.equal(binaryBlocks(result).length, 0, "Rejected input must not yield media");
    const status = result.structuredContent;
    assert.ok(result.isError === true || status?.ok === false || status?.error
        || (Number.isInteger(status?.exitCode) && status.exitCode !== 0), "Expected an explicit failure status");
    assert.match(visible(result), reason);
}

function options(cwd) {
    return { cwd, timeout: 18_000, maxMemoryMB: 256 };
}

function checkVideo(video, cwd, env) {
    okay(video);
    const videoBlocks = binaryBlocks(video);
    const frames = videoBlocks.filter(block => block.type === "image");
    const track = videoBlocks.filter(block => block.type === "audio");
    assert.equal(frames.length, 2, "Expected exactly two sparse video frames");
    assert.equal(track.length, 1, "Expected the real MP4 sound track");
    const videoPcm = audio(track[0], cwd, env);
    const descriptions = metadata(video);
    const timed = descriptions.find(entry => entry.type === "audio");
    assert.ok(timed, "Video sound track timing metadata missing");
    assert.equal(timed.mimeType, track[0].mimeType);
    checkAudioTiming(timed, videoPcm, 0.1, 0.9, "MP4 audio");
    checkTone(videoPcm, 650, "Early MP4 audio", 0.035, 0.15);
    checkTone(videoPcm, 1150, "Late MP4 audio", 0.85, 0.965);
    const frameTimes = descriptions.filter(entry => entry.type === "image");
    assert.equal(frameTimes.length, frames.length, "Each frame needs its own timestamp");
    assert.equal(new Set(frameTimes.map(entry => entry.start)).size, frames.length, "Sparse frames need distinct timestamps");
    const paired = new Set();
    for (const [index, entry] of frameTimes.entries()) {
        assert.ok(entry.start >= 0.1 - timingTolerance && entry.end <= 0.9 + timingTolerance,
            "Frame must be inside the requested audio window");
        const block = Number.isInteger(entry.contentIndex) ? video.content[entry.contentIndex] : frames[index];
        assert.ok(frames.includes(block) && !paired.has(block) && entry.mimeType === block.mimeType, "Frame metadata is mismatched");
        paired.add(block);
        const rgb = imagePixel(block, cwd, env);
        const aroundTransition = Math.abs(entry.start - videoColorChange) <= 1 / videoFrameRate;
        const channel = aroundTransition ? (rgb[0] >= rgb[2] ? 0 : 2) : (entry.start < videoColorChange ? 0 : 2);
        checkColor(rgb, channel, `MCP video frame at ${entry.start} s`);
    }
}

async function probeNormal(call, cwd, env) {
    const args = options(cwd);
    const run = async (language, code, media = true) => (await call("sandbox_exec", { ...args, language, code, media })).result;
    const ordinary = (await call("sandbox_exec", { ...args, command: "echo ordinary-media-stdio" })).result;
    okay(ordinary);
    assert.equal(ordinary.structuredContent.exitCode, 0);
    assert.match(visible(ordinary), /ordinary-media-stdio/u);
    assert.equal(binaryBlocks(ordinary).length, 0);
    assert.ok(!ordinary.structuredContent.media?.length, "Ordinary output should not gain media metadata");

    const still = await run("python", python('print("python-media-text")', `sandbox.emit_image(${quote(files.image)})`));
    okay(still);
    assert.match(visible(still), /python-media-text/u);
    assert.equal(binaryBlocks(still).length, 1);
    const [stillBlock] = binaryBlocks(still);
    image(stillBlock, cwd, env, 0);
    assert.ok(metadata(still).some(entry => entry.type === "image" && entry.mimeType === stillBlock.mimeType));

    const sound = await run("python", audioCode(files.audio, 0.1, 0.7));
    okay(sound);
    audioWindow(sound, 0.1, 0.7, 880, cwd, env);
    const multi = await run("node", [
        'console.log("node-media-text");',
        `sandbox.emitAudio(${quote(files.audio)}, { start: 0.1, end: 0.7 });`,
        `sandbox.emitImage(${quote(files.image)});`,
        `sandbox.emitAudio(${quote(files.other)}, { start: 0.1, end: 0.7 });`,
    ].join("\n"));
    okay(multi);
    assert.match(visible(multi), /node-media-text/u);
    const multiBlocks = binaryBlocks(multi);
    assert.deepEqual(multiBlocks.map(block => block.type).sort(), ["audio", "audio", "image"], "Repeated media lost");
    image(multiBlocks.find(block => block.type === "image"), cwd, env, 0);
    const pitches = multiBlocks.filter(block => block.type === "audio").map(block => {
        const pcm = audio(block, cwd, env);
        near(pcm.length / (2 * sampleRate), 0.6, timingTolerance, "Repeated audio duration");
        return toneHz(pcm, "Distinct repeated audio");
    }).sort((left, right) => left - right);
    near(pitches[0], 880, 35, "First source frequency");
    near(pitches[1], 1175, 35, "Second source frequency");
    assert.equal(metadata(multi).length, 3);
    console.log("Exec: Unicode paths, text, Python image/audio, and Node image/two distinct audio payloads.");

    checkVideo(await run("node", `sandbox.emitVideo(${quote(files.video)}, { start: 0.1, end: 0.9, frames: 2 });`), cwd, env);
    checkVideo(await run("python", python(`sandbox.emit_video(${quote(files.video)}, start=0.1, end=0.9, frames=2)`)), cwd, env);
    console.log("Video (Node and Python): two decoded frames, timestamps and matching 0.8 s sound window verified.");

    const long = await run("python", audioCode("long.wav", 0, longSeconds));
    okay(long);
    assert.equal(binaryBlocks(long).length, 1);
    const longAudio = audio(binaryBlocks(long)[0], cwd, env);
    const duration = longAudio.length / (2 * sampleRate);
    const clipped = metadata(long).find(entry => entry.type === "audio");
    assert.ok(duration > 0 && duration < longSeconds && clipped?.truncated === true, "40 s audio must be clipped and labeled");
    near(clipped.start, 0, timingTolerance, "Clipped audio start");
    near(clipped.end - clipped.start, duration, timingTolerance, "Clipped audio duration agrees with decoded samples");
    checkTone(longAudio, 570, "Clipped audio");
    assert.match(visible(long), /截短|截断|裁剪|缩短|truncat|clipp|shorten/iu, "Clipping must also be visible in text");
    console.log(`Truncation: decoded ${duration.toFixed(3)} of ${longSeconds} s; metadata agrees.`);

    const fake = JSON.stringify({ type: "image", mimeType: "image/png", path: files.image });
    for (const enabled of [false, true]) {
        const stdoutOnly = await run("node", `console.log(${quote(fake)}); console.log(${quote(`SANDBOX_MEDIA: ${fake}`)});`, enabled);
        okay(stdoutOnly);
        assert.match(visible(stdoutOnly), /SANDBOX_MEDIA:/u);
        assert.equal(binaryBlocks(stdoutOnly).length, 0, "Printed text must not trigger media loading");
        assert.ok(!stdoutOnly.structuredContent.media?.length, "Printed text must not create media metadata");
    }
    rejected(await run("python", audioCode(files.audio, 0.7, 0.1)),
        /时间|时段|区间|起点|终点|\b(?:time|range|duration|interval|timestamp)\b|end.{0,30}(?:after|greater|later).{0,15}start/iu);
    rejected(await run("node", 'sandbox.emitImage("not-media.txt");'),
        /unsupported|invalid (?:file|format|media)|not supported|cannot (?:read|decode)|不支持|格式|解码/iu);
    console.log("Opt-in/error paths: plain command unchanged, fake stdout remains text, invalid range and non-media file fail.");

    const batch = (await call("sandbox_batch", { parallel: false, tasks: [
        { ...args, language: "python", media: true, code: audioCode(files.other, 0.1, 0.7) },
        { ...args, language: "node", media: true, code: `sandbox.emitImage(${quote(files.image)});` },
        { ...args, command: "echo ordinary-batch-media-stdio" },
    ] })).result;
    okay(batch);
    assert.deepEqual(batch.structuredContent.tasks?.map(task => task.exitCode), [0, 0, 0], "Batch item results are missing or failed");
    assert.match(visible(batch), /ordinary-batch-media-stdio/u);
    const batchMedia = binaryBlocks(batch);
    assert.deepEqual(batchMedia.map(block => block.type).sort(), ["audio", "image"]);
    const batchPcm = audio(batchMedia.find(block => block.type === "audio"), cwd, env);
    near(batchPcm.length / (2 * sampleRate), 0.6, timingTolerance, "Batch audio duration");
    checkTone(batchPcm, 1175, "Batch audio");
    image(batchMedia.find(block => block.type === "image"), cwd, env, 0);
    assert.equal(metadata(batch).length, 2);
    console.log("Batch: both media items decode, ordinary sibling remains visible, and individual exit codes are zero.");
}

async function probeLowLimit(call, cwd, env) {
    const tasks = Array.from({ length: 5 }, () => ({
        ...options(cwd), language: "python", media: true, code: audioCode(files.other, 0.1, 0.95),
    }));
    const single = await call("sandbox_exec", tasks[0]);
    okay(single.result);
    audioWindow(single.result, 0.1, 0.95, 1175, cwd, env);
    assert.ok(single.wireBytes <= lowReplyLimit, "Single MCP reply exceeded low limit");
    assert.ok(binaryBlocks(single.result)[0].data.length * tasks.length > lowReplyLimit,
        "Audio payloads alone must pressure the aggregate reply limit");
    const longer = await call("sandbox_exec", { ...tasks[0], code: audioCode(files.other, 0.1, 1.35) });
    okay(longer.result);
    audioWindow(longer.result, 0.1, 1.35, 1175, cwd, env);
    assert.ok(longer.wireBytes <= lowReplyLimit);
    const batch = await call("sandbox_batch", { parallel: false, tasks });
    assert.ok(batch.wireBytes <= lowReplyLimit, `Full JSON-RPC batch reply is ${batch.wireBytes} > ${lowReplyLimit} bytes`);
    assert.deepEqual(batch.result.structuredContent?.tasks?.map(task => task.exitCode), tasks.map(() => 0),
        "The low response budget must not prevent the commands from running");
    const retained = binaryBlocks(batch.result);
    const shortened = batch.result.structuredContent?.media?.some(entry => entry.truncated === true);
    assert.ok(retained.length <= tasks.length && (retained.length < tasks.length || shortened),
        "Oversized batch should omit or shorten media");
    assert.ok(retained.length > 0, "At least one full audio block fits the limited batch");
    assert.equal(batch.result.structuredContent.mediaComplete, false);
    for (const block of retained) checkTone(audio(block, cwd, env), 1175, "Retained bounded audio");
    assert.match(visible(batch.result),
        /(?:媒体|音频|media|audio).{0,80}(?:超限|限制|未返回|省略|截短|过大|limit|omitt|dropp|clipp|truncat)|(?:超限|限制|未返回|省略|截短|过大|limit|omitt|dropp|clipp|truncat).{0,80}(?:媒体|音频|media|audio)/iu,
        "A budget-limited response should explain why some media was not delivered");
    console.log(`Low limit: full MCP reply ${batch.wireBytes}/${lowReplyLimit} bytes, ${retained.length} audio blocks retained.`);
}

async function main() {
    const [target, ...extra] = process.argv.slice(2);
    assert.ok(target && extra.length === 0, "Usage: node design-tests/sandbox-media-stdio.mjs <exe|--fixtures-only>");
    const exe = target === "--fixtures-only" ? undefined : path.resolve(target);
    if (exe) assert.ok((await fs.stat(exe)).isFile(), "Pass the isolated candidate executable");
    const temp = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(temp, prefix));
    const cwd = path.join(root, "workspace");
    const env = isolatedEnv(root);
    let preserve = false;
    try {
        await Promise.all([fs.mkdir(cwd), fs.mkdir(env.TMP)]);
        await createFixtures(cwd, env);
        if (exe) {
            await withEndpoint(exe, cwd, path.join(root, "normal-data"), env, 1024 * 1024, call => probeNormal(call, cwd, env));
            await withEndpoint(exe, cwd, path.join(root, "low-limit-data"), env, lowReplyLimit, call => probeLowLimit(call, cwd, env));
        }
    } catch (error) {
        preserve = error.keepScratch === true;
        if (preserve) console.error(`Isolated scratch retained: ${root}`);
        throw error;
    } finally {
        if (!preserve) {
            assert.ok(path.dirname(root) === temp && path.basename(root).startsWith(prefix) && await fs.realpath(root) === root,
                `Refusing to clean an unexpected directory: ${root}`);
            await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
    }
}

await main();
