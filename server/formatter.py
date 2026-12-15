"""Transcript header formatting and semantic paragraph structuring."""

from __future__ import annotations

import json
import logging
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime

logger = logging.getLogger("voice-transcriber")

DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
DEFAULT_OLLAMA_MODEL = "llama3.2:latest"

# Common German/English abbreviations (including single-letter stems like "z." in "z. B.")
_ABBREV_RE = re.compile(
    r"(?:^|\s)(?:[a-zäöü]|z\.\s?B|u\.\s?a|d\.\s?h|o\.\s?Ä|s\.\s?o|bzw|ca|Dr|Prof|Mr|Mrs|Ms|Nr|Tel|Str|usw|etc|vgl|ggf|inkl|exkl|evtl|Mio|Mrd|Std|Min|Sek|Jan|Feb|Mär|Apr|Jun|Jul|Aug|Sep|Okt|Nov|Dez)\.$",
    re.IGNORECASE,
)

# Ordinal numbers like "1." or dates like "15.12."
_ORDINAL_OR_DATE_RE = re.compile(r"(?:^|\s)\d{1,2}\.$")

# Discourse markers that frequently signal a new topic/thought in spoken German/English
_TOPIC_SHIFT_RE = re.compile(
    r"^(?:ach\s+ja|übrigens|außerdem|ansonsten|auf\s+jeden\s+fall|was\s+ich\s+noch|"
    r"noch\s+was|noch\s+etwas|andere\s+sache|anderes\s+thema|zum\s+anderen|"
    r"zweitens|drittens|viertens|abgesehen\s+davon|darüber\s+hinaus|"
    r"davon\s+abgesehen|achso|ach\s+so|by\s+the\s+way|anyway|also,\s+was|"
    r"on\s+another\s+note|one\s+more\s+thing)\b",
    re.IGNORECASE,
)

_SOURCE_LABELS = {
    "whatsapp": "WhatsApp",
    "telegram": "Telegram",
}


@dataclass(frozen=True)
class MessageMetadata:
    source: str | None = None
    sender: str | None = None
    chat_title: str | None = None
    message_datetime: str | None = None
    is_outgoing: bool = False


@dataclass(frozen=True)
class FormattedTranscript:
    text: str
    header: str | None
    body: str
    paragraph_mode: str  # "ollama" | "heuristic" | "single" | "raw"


def build_header(meta: MessageMetadata) -> str:
    """Build a clean one-line header with sender, date/time, and platform."""
    source_label = _SOURCE_LABELS.get((meta.source or "").lower(), meta.source or "")
    sender = (meta.sender or "").strip()
    chat_title = (meta.chat_title or "").strip()

    if meta.is_outgoing:
        if chat_title and chat_title.lower() != "ich":
            who = f"Ich → {chat_title}"
        else:
            who = "Ich"
    elif sender and chat_title and sender.lower() != chat_title.lower():
        who = f"{sender} ({chat_title})"
    else:
        who = sender or chat_title

    dt_str = (meta.message_datetime or "").strip()
    if not dt_str:
        dt_str = datetime.now().strftime("%d.%m.%Y, %H:%M")

    parts = [p for p in (who, dt_str) if p]
    header = " · ".join(parts)
    if source_label:
        header = f"{header} ({source_label})" if header else source_label
    return header


def split_sentences(text: str) -> list[str]:
    """Split transcript text into sentences without breaking common abbreviations."""
    normalized = re.sub(r"\s+", " ", text).strip()
    if not normalized:
        return []

    sentences: list[str] = []
    start = 0
    length = len(normalized)

    for match in re.finditer(r"([.!?]+)(?=\s+|$)", normalized):
        end = match.end()
        punct = match.group(1)
        candidate = normalized[start:end].strip()

        # Avoid splitting on abbreviations or ordinal numbers when only a single dot
        if punct == "." and end < length:
            if _ABBREV_RE.search(candidate) or _ORDINAL_OR_DATE_RE.search(candidate):
                continue

        # Look ahead: next non-space token should usually start a sentence
        rest = normalized[end:].lstrip()
        if not rest:
            sentences.append(candidate)
            start = length
            break

        next_char = rest[0]
        if next_char.isupper() or next_char.isdigit() or next_char in ('"', "„", "'", "(", "–", "-"):
            sentences.append(candidate)
            start = length - len(rest)

    if start < length:
        tail = normalized[start:].strip()
        if tail:
            if sentences and len(tail) < 3:
                sentences[-1] = f"{sentences[-1]} {tail}"
            else:
                sentences.append(tail)

    return sentences


def apply_breaks(sentences: list[str], breaks_1based: list[int]) -> str:
    """Join sentences into paragraphs given 1-based sentence indices where new paragraphs start."""
    if not sentences:
        return ""
    valid_breaks = sorted(
        {idx for idx in breaks_1based if isinstance(idx, int) and 2 <= idx <= len(sentences)}
    )
    break_set = set(valid_breaks)

    paragraphs: list[list[str]] = [[]]
    for idx, sentence in enumerate(sentences, start=1):
        if idx in break_set and paragraphs[-1]:
            paragraphs.append([])
        paragraphs[-1].append(sentence)

    return "\n\n".join(" ".join(p) for p in paragraphs if p)


def heuristic_breaks(sentences: list[str]) -> list[int]:
    """Deterministic fallback paragraph breaks based on topic markers and paragraph length."""
    if len(sentences) < 4:
        return []

    breaks: list[int] = []
    cur_sentences = 0
    cur_chars = 0

    for idx, sentence in enumerate(sentences, start=1):
        if idx > 1:
            is_topic_shift = bool(_TOPIC_SHIFT_RE.match(sentence))
            too_long = cur_sentences >= 4 or (cur_sentences >= 2 and cur_chars >= 360)
            if (is_topic_shift and cur_sentences >= 2) or too_long:
                breaks.append(idx)
                cur_sentences = 0
                cur_chars = 0

        cur_sentences += 1
        cur_chars += len(sentence) + 1

    # Avoid an orphan 1-sentence final paragraph unless it's long on its own
    if breaks and breaks[-1] == len(sentences) and len(sentences[-1]) < 140:
        breaks.pop()

    return breaks


def ollama_semantic_breaks(
    sentences: list[str],
    *,
    ollama_url: str | None = None,
    model: str | None = None,
    timeout_sec: float = 15.0,
) -> list[int] | None:
    """Ask a local Ollama model for 1-based sentence indices where new paragraphs should start.

    Returns a list of break indices on success, or None if Ollama is unreachable/invalid.
    """
    base_url = (
        ollama_url or os.environ.get("VOICE_TRANSCRIBER_OLLAMA_URL") or DEFAULT_OLLAMA_URL
    ).rstrip("/")
    chosen_model = (
        model or os.environ.get("VOICE_TRANSCRIBER_OLLAMA_MODEL") or DEFAULT_OLLAMA_MODEL
    )

    numbered = "\n".join(f"[{i}] {s}" for i, s in enumerate(sentences, start=1))
    prompt = (
        "Du strukturierst das Transkript einer Sprachnachricht in gut lesbare Absätze.\n"
        "Regeln:\n"
        "- Setze Absatzumbrüche bei Themenwechseln, neuen Gedanken oder deutlichen Übergängen.\n"
        "- Fasse zusammengehörige Sätze zu Absätzen von typischerweise 2 bis 5 Sätzen zusammen.\n"
        "- Setze keinen Umbruch nach nur einem einzelnen kurzen Satz, außer es folgt ein klarer Themenwechsel.\n"
        "- Antworte AUSSCHLIESSLICH mit einem JSON-Objekt der Form {\"breaks\": [n1, n2, ...]} "
        "mit den Satznummern (Ganzzahlen ab 2), vor denen ein neuer Absatz beginnen soll. "
        "Wenn kein Umbruch nötig ist, antworte {\"breaks\": []}.\n\n"
        f"{numbered}"
    )

    payload = json.dumps(
        {
            "model": chosen_model,
            "stream": False,
            "format": "json",
            "options": {"temperature": 0, "num_predict": 96},
            "prompt": prompt,
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        f"{base_url}/api/generate",
        data=payload,
        method="POST",
        headers={"Content-Type": "application/json"},
    )

    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as res:
            if res.status != 200:
                return None
            outer = json.loads(res.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        logger.debug("Ollama paragraphing unavailable (%s); falling back to heuristic", exc)
        return None

    raw_response = outer.get("response", "")
    try:
        parsed = json.loads(raw_response)
    except json.JSONDecodeError:
        return None

    raw_breaks: object
    if isinstance(parsed, dict):
        raw_breaks = parsed.get("breaks")
    elif isinstance(parsed, list):
        raw_breaks = parsed
    else:
        return None

    if not isinstance(raw_breaks, list):
        return None

    indices: list[int] = []
    for item in raw_breaks:
        if isinstance(item, int) and 2 <= item <= len(sentences):
            indices.append(item)
        elif isinstance(item, str) and item.isdigit():
            val = int(item)
            if 2 <= val <= len(sentences):
                indices.append(val)

    return sorted(set(indices))


def format_paragraphs(
    text: str,
    *,
    use_ollama: bool = True,
    ollama_url: str | None = None,
    ollama_model: str | None = None,
) -> tuple[str, str]:
    """Structure transcript into paragraphs without altering any words.

    Returns (formatted_body, mode) where mode is 'ollama', 'heuristic', or 'single'.
    """
    cleaned = re.sub(r"\s+", " ", text).strip()
    if not cleaned:
        return "", "single"

    sentences = split_sentences(cleaned)
    if len(sentences) < 3 or len(cleaned) < 220:
        return cleaned, "single"

    if use_ollama:
        breaks = ollama_semantic_breaks(
            sentences,
            ollama_url=ollama_url,
            model=ollama_model,
        )
        if breaks is not None:
            return apply_breaks(sentences, breaks), "ollama"

    return apply_breaks(sentences, heuristic_breaks(sentences)), "heuristic"


def format_transcript(
    raw_text: str,
    meta: MessageMetadata,
    *,
    include_header: bool = True,
    structure_paragraphs: bool = True,
    use_ollama: bool = True,
) -> FormattedTranscript:
    """Format raw transcription with optional header and paragraph structure."""
    if structure_paragraphs:
        body, mode = format_paragraphs(raw_text, use_ollama=use_ollama)
    else:
        body = raw_text.strip()
        mode = "raw"

    header = build_header(meta) if include_header else None
    if header and body:
        full_text = f"{header}\n\n{body}"
    elif header:
        full_text = header
    else:
        full_text = body

    return FormattedTranscript(
        text=full_text,
        header=header,
        body=body,
        paragraph_mode=mode,
    )
