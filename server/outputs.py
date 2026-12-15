"""Output sinks for transcribed text (clipboard, desktop notifications, extensible)."""

from __future__ import annotations

import os
import shutil
import subprocess
from dataclasses import dataclass


@dataclass(frozen=True)
class OutputStatus:
    clipboard_tool: str | None
    copied: bool
    notified: bool
    clipboard_error: str | None = None


def detect_clipboard_tool() -> str | None:
    """Return the preferred clipboard command for the current desktop session."""
    session_type = os.environ.get("XDG_SESSION_TYPE", "").lower()
    has_wayland = bool(os.environ.get("WAYLAND_DISPLAY")) or session_type == "wayland"

    if has_wayland and shutil.which("wl-copy"):
        return "wl-copy"
    if shutil.which("xclip"):
        return "xclip"
    if shutil.which("xsel"):
        return "xsel"
    if shutil.which("wl-copy"):
        return "wl-copy"
    return None


def copy_to_clipboard(text: str) -> tuple[bool, str | None, str | None]:
    """Copy text to the system clipboard without hanging on wl-copy background forks.

    Returns (success, tool_used, error_message).
    """
    tool = detect_clipboard_tool()
    if not tool:
        return False, None, "No clipboard utility found (wl-copy, xclip, or xsel)."

    if tool == "wl-copy":
        cmd = ["wl-copy", "--type", "text/plain;charset=utf-8"]
    elif tool == "xclip":
        cmd = ["xclip", "-selection", "clipboard"]
    else:
        cmd = ["xsel", "--clipboard", "--input"]

    try:
        # IMPORTANT: Do NOT pipe stdout/stderr for wl-copy or xclip!
        # Both fork a background helper to serve clipboard requests, and capturing
        # stdout/stderr causes subprocess.run() to block indefinitely.
        proc = subprocess.run(
            cmd,
            input=text.encode("utf-8"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, tool, str(exc)

    if proc.returncode != 0:
        return False, tool, f"{tool} exited with code {proc.returncode}"
    return True, tool, None


def send_notification(text: str, source: str | None = None) -> bool:
    """Send a brief desktop notification if notify-send is available."""
    notify_send = shutil.which("notify-send")
    if not notify_send:
        return False

    title = "Sprachnachricht transkribiert"
    if source:
        title = f"{title} ({source})"

    preview = text if len(text) <= 140 else f"{text[:137]}..."
    if not preview:
        preview = "(Kein Text erkannt)"

    try:
        proc = subprocess.run(
            [
                notify_send,
                "--app-name=Voice Transcriber",
                "--expire-time=4500",
                title,
                preview,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
            timeout=3,
        )
        return proc.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def dispatch_outputs(
    text: str,
    *,
    copy: bool = True,
    notify: bool = True,
    source: str | None = None,
) -> OutputStatus:
    """Send transcription to enabled sinks (starting with clipboard + notification)."""
    copied = False
    tool = detect_clipboard_tool()
    clipboard_error: str | None = None

    if copy and text:
        copied, tool, clipboard_error = copy_to_clipboard(text)

    notified = False
    if notify:
        notified = send_notification(text, source=source)

    return OutputStatus(
        clipboard_tool=tool,
        copied=copied,
        notified=notified,
        clipboard_error=clipboard_error,
    )
