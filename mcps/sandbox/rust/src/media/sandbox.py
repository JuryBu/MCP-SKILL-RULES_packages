"""Bounded high-fidelity previews for a media-enabled Sandbox execution."""

import os
import subprocess


def _emit(kind, path, start=0, end=None, frames=3, audio_format="auto"):
    command = [
        os.environ["SANDBOX_MEDIA_EXE"], "--emit-media", kind, os.fsdecode(path),
        str(start), "" if end is None else str(end), str(frames),
    ]
    if audio_format is not None and audio_format != "auto":
        command.append(str(audio_format))
    result = subprocess.run(
        command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", "replace").strip() or "Media preview failed")


def emit_image(path):
    _emit("image", path)


def emit_audio(path, start=0, end=None, audio_format="auto"):
    _emit("audio", path, start, end, audio_format=audio_format)


def emit_video(path, start=0, end=None, frames=3, audio_format="auto"):
    _emit("video", path, start, end, frames, audio_format=audio_format)
