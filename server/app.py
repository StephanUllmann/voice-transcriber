"""Localhost HTTP API for browser-extension voice note transcription."""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .formatter import MessageMetadata, format_transcript
from .outputs import detect_clipboard_tool, dispatch_outputs
from .transcriber import TranscriptionError, VoxtypeTranscriber

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
MAX_AUDIO_BYTES = 50 * 1024 * 1024  # 50 MiB

_ALLOWED_ORIGIN_RE = re.compile(
    r"^(chrome-extension://[a-z]{32}|moz-extension://[0-9a-f-]+|http://(127\.0\.0\.1|localhost)(:\d+)?)$",
    re.IGNORECASE,
)

logger = logging.getLogger("voice-transcriber")


def is_allowed_origin(origin: str | None) -> bool:
    if not origin:
        return True
    return bool(_ALLOWED_ORIGIN_RE.match(origin.strip()))


def _parse_bool_header(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() not in ("0", "false", "no", "off")


def _decode_header(value: str | None) -> str | None:
    if not value:
        return None
    decoded = urllib.parse.unquote(value).strip()
    return decoded or None


def create_server(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    transcriber: VoxtypeTranscriber | None = None,
) -> ThreadingHTTPServer:
    engine = transcriber or VoxtypeTranscriber()

    class RequestHandler(BaseHTTPRequestHandler):
        server_version = "VoiceTranscriber/0.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            logger.info("%s - %s", self.address_string(), format % args)

        def _send_cors_headers(self) -> None:
            origin = self.headers.get("Origin")
            if origin and is_allowed_origin(origin):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header(
                "Access-Control-Allow-Headers",
                (
                    "Content-Type, X-Source-Site, X-Sender, X-Chat-Title, "
                    "X-Message-Datetime, X-Is-Outgoing, X-Include-Header, "
                    "X-Format-Paragraphs, X-Use-Ollama, X-Copy-To-Clipboard, X-Notify"
                ),
            )

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _check_origin(self) -> bool:
            origin = self.headers.get("Origin")
            if origin and not is_allowed_origin(origin):
                self._send_json(
                    HTTPStatus.FORBIDDEN,
                    {"ok": False, "error": f"Origin not allowed: {origin}"},
                )
                return False
            return True

        def do_OPTIONS(self) -> None:  # noqa: N802
            if not self._check_origin():
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self._send_cors_headers()
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            if not self._check_origin():
                return
            if self.path == "/health":
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "status": "ready",
                        "engine": engine.engine or "parakeet",
                        "binary": engine.voxtype_bin,
                        "clipboard": detect_clipboard_tool(),
                    },
                )
                return

            self._send_json(
                HTTPStatus.NOT_FOUND,
                {"ok": False, "error": "Not found"},
            )

        def do_POST(self) -> None:  # noqa: N802
            if not self._check_origin():
                return
            if self.path != "/transcribe":
                self._send_json(
                    HTTPStatus.NOT_FOUND,
                    {"ok": False, "error": "Not found"},
                )
                return

            raw_length = self.headers.get("Content-Length")
            if raw_length is None:
                self._send_json(
                    HTTPStatus.LENGTH_REQUIRED,
                    {"ok": False, "error": "Content-Length header required"},
                )
                return

            try:
                content_length = int(raw_length)
            except ValueError:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "error": "Invalid Content-Length"},
                )
                return

            if content_length <= 0:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "error": "Empty audio body"},
                )
                return

            if content_length > MAX_AUDIO_BYTES:
                self._send_json(
                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                    {
                        "ok": False,
                        "error": f"Audio exceeds limit ({MAX_AUDIO_BYTES // (1024 * 1024)} MiB)",
                    },
                )
                return

            audio_bytes = self.rfile.read(content_length)
            mime_type = self.headers.get("Content-Type")
            source = _decode_header(self.headers.get("X-Source-Site"))
            meta = MessageMetadata(
                source=source,
                sender=_decode_header(self.headers.get("X-Sender")),
                chat_title=_decode_header(self.headers.get("X-Chat-Title")),
                message_datetime=_decode_header(self.headers.get("X-Message-Datetime")),
                is_outgoing=_parse_bool_header(
                    self.headers.get("X-Is-Outgoing"), default=False
                ),
            )
            include_header = _parse_bool_header(
                self.headers.get("X-Include-Header"), default=True
            )
            format_paragraphs_flag = _parse_bool_header(
                self.headers.get("X-Format-Paragraphs"), default=True
            )
            use_ollama_flag = _parse_bool_header(
                self.headers.get("X-Use-Ollama"), default=True
            )
            copy_flag = _parse_bool_header(
                self.headers.get("X-Copy-To-Clipboard"), default=True
            )
            notify_flag = _parse_bool_header(
                self.headers.get("X-Notify"), default=True
            )

            try:
                result = engine.transcribe_bytes(audio_bytes, mime_type=mime_type)
            except TranscriptionError as exc:
                logger.warning("Transcription failed: %s", exc)
                self._send_json(
                    HTTPStatus.UNPROCESSABLE_ENTITY,
                    {"ok": False, "error": str(exc)},
                )
                return
            except Exception as exc:  # pragma: no cover - defensive catch
                logger.exception("Unexpected transcription error")
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    {"ok": False, "error": f"Internal error: {exc}"},
                )
                return

            formatted = format_transcript(
                result.text,
                meta,
                include_header=include_header,
                structure_paragraphs=format_paragraphs_flag,
                use_ollama=use_ollama_flag,
            )

            output = dispatch_outputs(
                formatted.text,
                copy=copy_flag,
                notify=notify_flag,
                source=source,
            )

            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "text": formatted.text,
                    "raw_text": result.text,
                    "header": formatted.header,
                    "paragraph_mode": formatted.paragraph_mode,
                    "copied": output.copied,
                    "clipboard_tool": output.clipboard_tool,
                    "clipboard_error": output.clipboard_error,
                    "notified": output.notified,
                    "duration_sec": result.duration_sec,
                    "elapsed_sec": result.elapsed_sec,
                    "source": source,
                },
            )

    return ThreadingHTTPServer((host, port), RequestHandler)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Local speech transcription server for Voice Transcriber extension"
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("VOICE_TRANSCRIBER_HOST", DEFAULT_HOST),
        help=f"Bind address (default: {DEFAULT_HOST})",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("VOICE_TRANSCRIBER_PORT", str(DEFAULT_PORT))),
        help=f"Bind port (default: {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--voxtype-bin",
        default=None,
        help="Override path to voxtype binary",
    )
    parser.add_argument(
        "--engine",
        default=None,
        help="Override voxtype engine (e.g. parakeet, whisper)",
    )
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
    )

    transcriber = VoxtypeTranscriber(
        voxtype_bin=args.voxtype_bin,
        engine=args.engine,
    )
    httpd = create_server(host=args.host, port=args.port, transcriber=transcriber)
    logger.info(
        "Voice Transcriber listening on http://%s:%d (binary=%s, clipboard=%s)",
        args.host,
        args.port,
        transcriber.voxtype_bin,
        detect_clipboard_tool(),
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        logger.info("Shutting down...")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
