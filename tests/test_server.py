"""Unit and integration tests for the local Voice Transcriber server."""

from __future__ import annotations

import json
import re
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest import mock

from server.app import create_server, is_allowed_origin
from server.formatter import (
    MessageMetadata,
    apply_breaks,
    build_header,
    format_paragraphs,
    format_transcript,
    heuristic_breaks,
    split_sentences,
)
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
                "X-Sender": urllib.parse.quote("Jörg Müller"),
                "X-Chat-Title": urllib.parse.quote("Projektgruppe"),
                "X-Message-Datetime": urllib.parse.quote("15.12.2026, 14:23"),
                "X-Include-Header": "true",
                "X-Format-Paragraphs": "false",
                "X-Copy-To-Clipboard": "false",
                "X-Notify": "false",
            },
        )
        with urllib.request.urlopen(req, timeout=5) as res:
            self.assertEqual(res.status, 200)
            self.assertEqual(res.headers.get("Access-Control-Allow-Origin"), ext_origin)
            payload = json.loads(res.read().decode("utf-8"))

        self.assertTrue(payload["ok"])
        self.assertEqual(
            payload["header"],
            "Jörg Müller (Projektgruppe) · 15.12.2026, 14:23 (WhatsApp)",
        )
        self.assertTrue(payload["text"].startswith(payload["header"] + "\n\n"))
        self.assertIn("22 Bytes", payload["text"])
        self.assertEqual(payload["source"], "whatsapp")
        self.assertFalse(payload["copied"])

    def test_rejects_disallowed_origin(self) -> None:
        url = f"http://127.0.0.1:{self.port}/health"
        req = urllib.request.Request(url, headers={"Origin": "https://evil.example"})
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 403)


class FormatterTests(unittest.TestCase):
    def test_build_header_variants(self) -> None:
        direct = build_header(
            MessageMetadata(
                source="telegram",
                sender="Anna",
                chat_title="Anna",
                message_datetime="15.12.2026, 09:45",
            )
        )
        self.assertEqual(direct, "Anna · 15.12.2026, 09:45 (Telegram)")

        group = build_header(
            MessageMetadata(
                source="whatsapp",
                sender="Max",
                chat_title="Familie",
                message_datetime="15.12.2026, 10:15",
            )
        )
        self.assertEqual(group, "Max (Familie) · 15.12.2026, 10:15 (WhatsApp)")

        outgoing = build_header(
            MessageMetadata(
                source="telegram",
                sender="Ich",
                chat_title="Anna",
                message_datetime="15.12.2026, 11:00",
                is_outgoing=True,
            )
        )
        self.assertEqual(outgoing, "Ich → Anna · 15.12.2026, 11:00 (Telegram)")

    def test_split_sentences_keeps_german_abbreviations(self) -> None:
        text = (
            "Wir treffen uns z. B. am 15.12.2026 bei Dr. Weber. "
            "Bring bitte die Unterlagen mit! Kommst du pünktlich?"
        )
        sentences = split_sentences(text)
        self.assertEqual(len(sentences), 3)
        self.assertIn("z. B.", sentences[0])
        self.assertIn("Dr. Weber.", sentences[0])

    def test_heuristic_breaks_on_topic_shift_and_preserves_every_word(self) -> None:
        text = (
            "Hey, ich wollte dir kurz wegen morgen schreiben. "
            "Wir schaffen es wahrscheinlich erst gegen sechzehn Uhr. "
            "Ach ja, und wegen dem Urlaub nächste Woche müssen wir noch das Hotel buchen. "
            "Ich fand die kleine Pension am See richtig gut. "
            "Sag mir einfach heute Abend kurz Bescheid, wie es dir passt."
        )
        sentences = split_sentences(text)
        breaks = heuristic_breaks(sentences)
        self.assertIn(3, breaks)
        formatted = apply_breaks(sentences, breaks)
        self.assertIn("\n\nAch ja,", formatted)
        self.assertEqual(re.sub(r"\s+", " ", formatted), re.sub(r"\s+", " ", text))

    def test_format_paragraphs_uses_ollama_and_falls_back_cleanly(self) -> None:
        long_text = (
            "Erster Satz über das Meeting morgen Nachmittag im Büro. "
            "Zweiter Satz mit weiteren Details zur Agenda und den Teilnehmern. "
            "Dritter Satz über ein komplett anderes Thema nämlich die Urlaubsplanung im Sommer. "
            "Vierter Satz zu den Flügen und dem möglichen Abreisedatum im Juli."
        )
        with mock.patch("server.formatter.ollama_semantic_breaks", return_value=[3]):
            body, mode = format_paragraphs(long_text, use_ollama=True)
        self.assertEqual(mode, "ollama")
        self.assertEqual(len(body.split("\n\n")), 2)
        self.assertEqual(re.sub(r"\s+", " ", body), re.sub(r"\s+", " ", long_text))

        with mock.patch("server.formatter.ollama_semantic_breaks", return_value=None):
            body_fb, mode_fb = format_paragraphs(long_text, use_ollama=True)
        self.assertEqual(mode_fb, "heuristic")
        self.assertEqual(re.sub(r"\s+", " ", body_fb), re.sub(r"\s+", " ", long_text))

    def test_format_transcript_combines_header_and_body(self) -> None:
        meta = MessageMetadata(
            source="whatsapp",
            sender="Lisa",
            chat_title="Lisa",
            message_datetime="15.12.2026, 16:05",
        )
        res = format_transcript(
            "Kurze Nachricht.",
            meta,
            include_header=True,
            structure_paragraphs=True,
            use_ollama=False,
        )
        self.assertEqual(res.text, "Lisa · 15.12.2026, 16:05 (WhatsApp)\n\nKurze Nachricht.")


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
