"""Audio conversion and local voxtype transcription."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path

PREFERRED_VOXTYPE_BINARIES = (
    "/usr/lib/voxtype/voxtype-onnx-avx512",
    "/usr/lib/voxtype/voxtype-onnx-avx2",
)

# Log lines printed to stdout by voxtype transcribe
_HEADER_PREFIXES = (
    "Loading audio file:",
    "Audio format:",
    "Processing ",
)

_TRACING_LINE_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+"
)

_EXTENSION_BY_MIME = {
    "audio/ogg": ".ogg",
    "audio/opus": ".opus",
    "audio/webm": ".webm",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/mp4": ".m4a",
    "audio/aac": ".aac",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
}


class TranscriptionError(RuntimeError):
    """Raised when audio conversion or transcription fails."""


@dataclass(frozen=True)
class TranscriptionResult:
    text: str
    duration_sec: float | None
    elapsed_sec: float
    binary: str


def resolve_voxtype_binary(override: str | None = None) -> str:
    """Resolve the best available voxtype binary for offline transcription."""
    candidates: list[str] = []
    if override:
        candidates.append(override)
    env_bin = os.environ.get("VOXTYPE_BIN")
    if env_bin:
        candidates.append(env_bin)
    candidates.extend(PREFERRED_VOXTYPE_BINARIES)
    found_in_path = shutil.which("voxtype")
    if found_in_path:
        candidates.append(found_in_path)

    for candidate in candidates:
        path = Path(candidate)
        if path.is_file() and os.access(path, os.X_OK):
            return str(path)
        resolved = shutil.which(candidate)
        if resolved:
            return resolved

    raise TranscriptionError(
        "voxtype binary not found. Set VOXTYPE_BIN or install voxtype."
    )


def parse_voxtype_output(stdout: str) -> str:
    """Extract only the transcribed text from `voxtype transcribe` stdout."""
    lines = stdout.splitlines()
    kept: list[str] = []
    skip_continuation = False

    for line in lines:
        stripped = line.strip()
        if any(line.startswith(prefix) for prefix in _HEADER_PREFIXES):
            skip_continuation = False
            continue
        if _TRACING_LINE_RE.match(line):
            skip_continuation = True
            continue
        if skip_continuation and (line.startswith(" ") or line.startswith("\t")):
            continue
        skip_continuation = False
        if not stripped and not kept:
            continue
        kept.append(line)

    # Trim trailing blank lines
    while kept and not kept[-1].strip():
        kept.pop()

    return "\n".join(kept).strip()


def _suffix_for_mime(mime_type: str | None) -> str:
    if not mime_type:
        return ".audio"
    base_mime = mime_type.split(";", 1)[0].strip().lower()
    return _EXTENSION_BY_MIME.get(base_mime, ".audio")


def _probe_duration(path: Path) -> float | None:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    proc = subprocess.run(
        [
            ffprobe,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    if proc.returncode != 0:
        return None
    try:
        value = float(proc.stdout.strip())
    except ValueError:
        return None
    return round(value, 2) if value >= 0 else None


class VoxtypeTranscriber:
    """Thread-safe wrapper around ffmpeg + voxtype transcribe."""

    def __init__(
        self,
        voxtype_bin: str | None = None,
        engine: str | None = None,
        timeout_sec: int = 300,
    ) -> None:
        self.voxtype_bin = resolve_voxtype_binary(voxtype_bin)
        self.engine = engine or os.environ.get("VOXTYPE_ENGINE")
        self.timeout_sec = timeout_sec
        self._lock = threading.Lock()

    def transcribe_bytes(
        self,
        audio_bytes: bytes,
        mime_type: str | None = None,
    ) -> TranscriptionResult:
        if not audio_bytes:
            raise TranscriptionError("Audio payload is empty.")

        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise TranscriptionError("ffmpeg not found in PATH.")

        started = time.monotonic()

        with tempfile.TemporaryDirectory(prefix="voice-transcriber-") as tmpdir:
            tmp_path = Path(tmpdir)
            raw_file = tmp_path / f"input{_suffix_for_mime(mime_type)}"
            wav_file = tmp_path / "normalized.wav"
            raw_file.write_bytes(audio_bytes)

            conv = subprocess.run(
                [
                    ffmpeg,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    str(raw_file),
                    "-vn",
                    "-ar",
                    "16000",
                    "-ac",
                    "1",
                    "-c:a",
                    "pcm_s16le",
                    str(wav_file),
                ],
                capture_output=True,
                text=True,
                check=False,
                timeout=60,
            )
            if conv.returncode != 0 or not wav_file.is_file():
                err = conv.stderr.strip() or f"ffmpeg exited with code {conv.returncode}"
                raise TranscriptionError(f"Audio conversion failed: {err}")

            duration_sec = _probe_duration(wav_file)

            cmd = [self.voxtype_bin, "-q", "transcribe"]
            if self.engine:
                cmd.extend(["--engine", self.engine])
            cmd.append(str(wav_file))

            with self._lock:
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=self.timeout_sec,
                )

            if proc.returncode != 0:
                err = (proc.stderr or proc.stdout).strip()
                raise TranscriptionError(
                    f"voxtype failed (exit {proc.returncode}): {err}"
                )

            text = parse_voxtype_output(proc.stdout)
            elapsed = round(time.monotonic() - started, 2)
            return TranscriptionResult(
                text=text,
                duration_sec=duration_sec,
                elapsed_sec=elapsed,
                binary=self.voxtype_bin,
            )
