# Voice Transcriber

Lokale Sprachnachrichten-Transkription für **Telegram Web** (`web.telegram.org`) und **WhatsApp Web** (`web.whatsapp.com`) mit deinem lokal installierten `voxtype`-Modell (`parakeet-tdt-0.6b-v3-int8`) direkt ins Clipboard.

## Funktionsweise

1. Eine schlanke **Chromium/Vivaldi-Extension** (Manifest V3) fängt lokal im Browser entschlüsselte Sprachnachrichten ab, sobald du kurz auf **Play** tippst (über `<audio>` / `blob:`-Registry sowie Web-Audio-API-Fallback).
2. Nach dem Antippen & Pausieren klickst du oben auf das **Voice-Transcriber-Icon** neben deinen anderen Extensions und wählst **„Gerade gestartete Sprachnachricht transkribieren“** (oder drückst `Alt+Shift+T`).
3. Die Extension schickt die Audio-Bytes an den lokalen HTTP-Dienst auf `127.0.0.1:8765`.
4. Der Dienst wandelt das Audio mit `ffmpeg` in 16 kHz Mono WAV um, transkribiert lokal mit `voxtype transcribe`, kopiert den Text per `wl-copy` ins Clipboard und zeigt eine kurze Desktop-Benachrichtigung.

## Einrichtung

### 1. Lokalen Server starten

Zum direkten Testen im Terminal:

```bash
./scripts/run-server.sh
```

Oder dauerhaft als `systemd --user`-Dienst (startet automatisch mit deiner Desktop-Session):

```bash
./scripts/install-service.sh
```

Gesundheitscheck:

```bash
curl http://127.0.0.1:8765/health
```

### 2. Browser-Extension in Vivaldi / Chrome laden

1. Öffne `vivaldi://extensions` (oder `chrome://extensions`).
2. Aktiviere oben rechts den **Entwicklermodus** (*Developer mode*).
3. Klicke auf **Entpackte Erweiterung laden** (*Load unpacked*) und wähle den Ordner `extension/` aus diesem Projekt.
4. Pinne das **Voice Transcriber**-Icon in der Toolbar (z. B. neben den React DevTools).
5. Falls Telegram Web oder WhatsApp Web bereits offen waren, lade den Tab einmal neu (`F5`).

## Bedienung

1. Tippe in Telegram Web oder WhatsApp Web eine Sprachnachricht kurz an und pausiere sie wieder.
2. Das Extension-Icon zeigt eine kleine Zahl im Badge (Audio erkannt).
3. Klicke auf das Extension-Icon → **„Gerade gestartete Sprachnachricht transkribieren“** (oder drücke `Alt+Shift+T`).
4. Nach ~2–4 Sekunden liegt der transkribierte Text im Clipboard und erscheint zusätzlich im Popup (inkl. **„Erneut kopieren“**).

## Konfiguration (optional)

Umgebungsvariablen für den Server:

- `VOICE_TRANSCRIBER_HOST` (Standard: `127.0.0.1`)
- `VOICE_TRANSCRIBER_PORT` (Standard: `8765`)
- `VOXTYPE_BIN` (Standard: bevorzugt `/usr/lib/voxtype/voxtype-onnx-avx512`, sonst `voxtype` aus `PATH`)
- `VOXTYPE_ENGINE` (optional, z. B. `parakeet` oder `whisper`)
- `VOICE_TRANSCRIBER_OLLAMA_URL` (Standard: `http://127.0.0.1:11434` für semantische Absätze)
- `VOICE_TRANSCRIBER_OLLAMA_MODEL` (Standard: `llama3.2:latest`)

## Tests ausführen

```bash
python3 -m unittest discover -s tests -v
```

## Lizenz

Der Code steht unter der [MIT-Lizenz](LICENSE).

Diese Programme und Modelle ruft er nur auf. Sie sind nicht enthalten, werden getrennt installiert und haben eigene Lizenzen:

- [voxtype](https://github.com/peteonrails/voxtype): MIT
- [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) von NVIDIA: CC BY 4.0
- [FFmpeg](https://ffmpeg.org/legal.html): LGPL oder GPL, je nach Build
- Optional [Ollama](https://github.com/ollama/ollama): MIT, mit [Llama 3.2](https://www.llama.com/llama3_2/license/): Llama 3.2 Community License
