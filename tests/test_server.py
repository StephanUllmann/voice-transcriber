"""Unit and integration tests for the local Voice Transcriber server."""

from __future__ import annotations

import json
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

from server.app import create_server, is_allowed_origin
from server.outputs import copy_to_clipboard
from server.transcriber import (
    TranscriptionResult,
    VoxtypeTranscriber,
    parse_voxtype_output,
)


class ParseVoxtypeOutputTests(unittest.TestCase):
    def test_strips_standard_headers(self) -> None:
        raw = (
            'Loading audio file: "/tmp/test.wav"\n'
            "Audio format: 16000 Hz, 1 channel(s), Int\n"
            "Processing 32000 samples (2.00s)...\n"
            "\n"
            "Hallo Welt, das ist ein Test.\n"
        )
        self.assertEqual(parse_voxtype_output(raw), "Hallo Welt, das ist ein Test.")

    def test_strips_tracing_and_migraphx_error_continuations(self) -> None:
        raw = (
            'Loading audio file: "/tmp/test.wav"\n'
            "Audio format: 16000 Hz, 1 channel(s), Int\n"
            "Processing 16000 samples (1.00s)...\n"
            "2026-12-15T15:26:24.281129Z  WARN Could not auto-detect model type\n"
            "2026-12-15T15:26:24.294123Z ERROR Failed to load MIGraphX\n"
            " source=session options\n"
            "\n"
            "Erste Zeile.\n"
            "Zweite Zeile.\n"
        )
        self.assertEqual(parse_voxtype_output(raw), "Erste Zeile.\nZweite Zeile.")

    def test_empty_transcription_returns_empty_string(self) -> None:
        raw = (
            'Loading audio file: "/tmp/silence.wav"\n'
            "Audio format: 16000 Hz, 1 channel(s), Int\n"
            "Processing 16000 samples (1.00s)...\n"
            "\n\n"
        )
        self.assertEqual(parse_voxtype_output(raw), "")


class OriginValidationTests(unittest.TestCase):
    def test_allows_extension_and_localhost_origins(self) -> None:
        self.assertTrue(is_allowed_origin(None))
        self.assertTrue(is_allowed_origin("chrome-extension://" + "a" * 32))
        self.assertTrue(is_allowed_origin("http://127.0.0.1:8765"))
        self.assertTrue(is_allowed_origin("http://localhost:3000"))

    def test_rejects_arbitrary_web_origins(self) -> None:
        self.assertFalse(is_allowed_origin("https://evil.example.com"))
        self.assertFalse(is_allowed_origin("https://web.whatsapp.com"))
        self.assertFalse(is_allowed_origin("http://127.0.0.1.evil.com"))


class ClipboardOutputTests(unittest.TestCase):
    def test_wl_copy_redirects_stdio_to_devnull(self) -> None:
        fake_proc = mock.Mock(returncode=0)
        with (
            mock.patch("server.outputs.detect_clipboard_tool", return_value="wl-copy"),
            mock.patch("server.outputs.subprocess.run", return_value=fake_proc) as run_mock,
        ):
            ok, tool, err = copy_to_clipboard("Hallo Clipboard")

        self.assertTrue(ok)
        self.assertEqual(tool, "wl-copy")
        self.assertIsNone(err)
        _, kwargs = run_mock.call_args
        self.assertEqual(kwargs["stdout"], subprocess.DEVNULL)
        self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
        self.assertEqual(kwargs["input"], b"Hallo Clipboard")


class FakeTranscriber(VoxtypeTranscriber):
    def __init__(self) -> None:
        self.voxtype_bin = "/fake/voxtype"
        self.engine = "parakeet"
        self.timeout_sec = 10

    def transcribe_bytes(
        self,
        audio_bytes: bytes,
        mime_type: str | None = None,
    ) -> TranscriptionResult:
        return TranscriptionResult(
            text=f"Transkribiert ({len(audio_bytes)} Bytes, {mime_type})",
            duration_sec=3.5,
            elapsed_sec=0.42,
            binary=self.voxtype_bin,
        )


class HttpServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.httpd = create_server(
            host="127.0.0.1",
            port=0,
            transcriber=FakeTranscriber(),
        )
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def test_health_endpoint(self) -> None:
        url = f"http://127.0.0.1:{self.port}/health"
        with urllib.request.urlopen(url, timeout=5) as res:
            self.assertEqual(res.status, 200)
            payload = json.loads(res.read().decode("utf-8"))
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["status"], "ready")

    def test_transcribe_endpoint_with_extension_origin(self) -> None:
        url = f"http://127.0.0.1:{self.port}/transcribe"
        ext_origin = "chrome-extension://" + "b" * 32
        req = urllib.request.Request(
            url,
            data=b"OggS-fake-opus-payload",
            method="POST",
            headers={
                "Origin": ext_origin,
                "Content-Type": "audio/ogg",
                "X-Source-Site": "whatsapp",
                "X-Copy-To-Clipboard": "false",
                "X-Notify": "false",
            },
        )
        with urllib.request.urlopen(req, timeout=5) as res:
            self.assertEqual(res.status, 200)
            self.assertEqual(res.headers.get("Access-Control-Allow-Origin"), ext_origin)
            payload = json.loads(res.read().decode("utf-8"))

        self.assertTrue(payload["ok"])
        self.assertIn("22 Bytes", payload["text"])
        self.assertEqual(payload["source"], "whatsapp")
        self.assertFalse(payload["copied"])

    def test_rejects_disallowed_origin(self) -> None:
        url = f"http://127.0.0.1:{self.port}/health"
        req = urllib.request.Request(url, headers={"Origin": "https://evil.example"})
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 403)


class RealVoxtypeIntegrationTests(unittest.TestCase):
    def test_real_ffmpeg_and_voxtype_pipeline_on_ogg(self) -> None:
        transcriber = VoxtypeTranscriber()
        with tempfile.TemporaryDirectory() as tmpdir:
            ogg_path = Path(tmpdir) / "sample.ogg"
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-f",
                    "lavfi",
                    "-i",
                    "anullsrc=r=48000:cl=mono",
                    "-t",
                    "1.0",
                    "-c:a",
                    "libopus",
                    str(ogg_path),
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            audio_bytes = ogg_path.read_bytes()

        result = transcriber.transcribe_bytes(audio_bytes, mime_type="audio/ogg")
        self.assertEqual(result.text, "")
        self.assertIsNotNone(result.duration_sec)
        self.assertGreaterEqual(result.duration_sec or 0, 0.9)


if __name__ == "__main__":
    unittest.main()
