"use strict";

const { spawnSync } = require("node:child_process");

function emit(kind, path, { start = 0, end, frames = 3, audioFormat = "auto" } = {}) {
    if (typeof path !== "string" || !path) throw new TypeError("Expected a local path");
    const args = [
        "--emit-media", kind, path, String(start), end == null ? "" : String(end), String(frames),
    ];
    if (audioFormat != null && audioFormat !== "auto") {
        args.push(String(audioFormat));
    }
    const result = spawnSync(process.env.SANDBOX_MEDIA_EXE, args, {
        stdio: ["ignore", "ignore", "pipe"], windowsHide: true, encoding: "utf8", maxBuffer: 65536,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || "Media preview failed");
}

const sandbox = Object.freeze({
    emitImage: path => emit("image", path),
    emitAudio: (path, options) => emit("audio", path, options),
    emitVideo: (path, options) => emit("video", path, options),
});
globalThis.sandbox = sandbox;
module.exports = sandbox;
