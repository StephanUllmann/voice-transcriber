(() => {
  "use strict";

  const CHANNEL = "voice-transcriber-v1";
  const MAX_BLOBS = 40;
  const MAX_CLIPS = 8;
  const MAX_BLOB_BYTES = 50 * 1024 * 1024;
  const MIN_AUDIO_BYTES = 512;
  const MIN_NON_BLOB_DURATION_SEC = 1.0;
  const MIN_WEBAUDIO_DURATION_SEC = 0.8;

  if (window.__voiceTranscriberHooked) {
    return;
  }
  Object.defineProperty(window, "__voiceTranscriberHooked", {
    value: true,
    enumerable: false,
    configurable: false,
  });

  /** @type {Map<string, { blob: Blob, createdAt: number }>} */
  const blobRegistry = new Map();

  /** @type {WeakMap<AudioBuffer, { bytes: ArrayBuffer, mimeType: string }>} */
  const decodedBuffers = new WeakMap();

  /** @type {Array<{ id: string, key: string, source: string, chatTitle: string | null, mimeType: string, sizeBytes: number, durationSec: number | null, capturedAt: number, method: string, blob: Blob }>} */
  const clips = [];

  let clipCounter = 0;

  function detectSite() {
    const host = location.hostname.toLowerCase();
    if (host.includes("whatsapp.com")) return "whatsapp";
    if (host.includes("telegram.org")) return "telegram";
    return host;
  }

  function detectChatTitle() {
    try {
      const site = detectSite();
      if (site === "whatsapp") {
        const selectors = [
          "#main header span[dir='auto'][title]",
          "#main header [data-testid='conversation-info-header-chat-title']",
          "#main header span[dir='auto']",
        ];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          const text = el?.textContent?.trim();
          if (text) return text.slice(0, 60);
        }
      } else if (site === "telegram") {
        const selectors = [
          ".chat-info .peer-title",
          ".ChatInfo .fullName",
          ".MiddleHeader .fullName",
          ".top .peer-title",
        ];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          const text = el?.textContent?.trim();
          if (text) return text.slice(0, 60);
        }
      }
    } catch {
      // Best-effort metadata only
    }
    return null;
  }

  function detectMimeFromBytes(bytes, fallback) {
    if (bytes.length >= 4) {
      if (
        bytes[0] === 0x4f &&
        bytes[1] === 0x67 &&
        bytes[2] === 0x67 &&
        bytes[3] === 0x53
      ) {
        return "audio/ogg";
      }
      if (
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46
      ) {
        return "audio/wav";
      }
      if (
        bytes[0] === 0x1a &&
        bytes[1] === 0x45 &&
        bytes[2] === 0xdf &&
        bytes[3] === 0xa3
      ) {
        return "audio/webm";
      }
      if (
        (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
        (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
      ) {
        return "audio/mpeg";
      }
    }
    if (
      bytes.length >= 8 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    ) {
      return "audio/mp4";
    }
    return fallback || "audio/ogg";
  }

  function isLikelyAudioBlob(blob) {
    if (!(blob instanceof Blob)) return false;
    if (blob.size < MIN_AUDIO_BYTES || blob.size > MAX_BLOB_BYTES) return false;
    const type = (blob.type || "").toLowerCase();
    if (!type || type === "application/octet-stream") return true;
    if (type.startsWith("audio/")) return true;
    if (type === "application/ogg" || type === "video/webm") return true;
    return false;
  }

  function isLikelyUiSoundUrl(url) {
    if (!url || url.startsWith("blob:")) return false;
    return /(notification|ding|ringtone|incoming|outgoing|message_sent|sound|beep|click)/i.test(
      url
    );
  }

  function serializeClipMeta(clip) {
    return {
      id: clip.id,
      source: clip.source,
      chatTitle: clip.chatTitle,
      mimeType: clip.mimeType,
      sizeBytes: clip.sizeBytes,
      durationSec: clip.durationSec,
      capturedAt: clip.capturedAt,
      method: clip.method,
    };
  }

  function emitClipCaptured(clip) {
    window.postMessage(
      {
        __vt_channel: CHANNEL,
        direction: "from-page",
        type: "VT_CLIP_CAPTURED",
        clip: serializeClipMeta(clip),
        count: clips.length,
      },
      "*"
    );
  }

  function registerClip({ key, blob, mimeType, durationSec, method }) {
    if (!blob || blob.size < MIN_AUDIO_BYTES || blob.size > MAX_BLOB_BYTES) {
      return null;
    }

    const now = Date.now();
    const cleanDuration =
      typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
        ? Math.round(durationSec * 10) / 10
        : null;

    const existingIdx = clips.findIndex((c) => c.key === key);
    if (existingIdx !== -1) {
      const existing = clips[existingIdx];
      existing.capturedAt = now;
      if (cleanDuration !== null) {
        existing.durationSec = cleanDuration;
      }
      if (!existing.chatTitle) {
        existing.chatTitle = detectChatTitle();
      }
      clips.splice(existingIdx, 1);
      clips.unshift(existing);
      emitClipCaptured(existing);
      return existing;
    }

    const clip = {
      id: `clip-${now}-${++clipCounter}`,
      key,
      source: detectSite(),
      chatTitle: detectChatTitle(),
      mimeType: mimeType || blob.type || "audio/ogg",
      sizeBytes: blob.size,
      durationSec: cleanDuration,
      capturedAt: now,
      method,
      blob,
    };

    clips.unshift(clip);
    while (clips.length > MAX_CLIPS) {
      clips.pop();
    }

    emitClipCaptured(clip);
    return clip;
  }

  function audioBufferToWavBlob(audioBuffer) {
    const numSamples = audioBuffer.length;
    const sampleRate = audioBuffer.sampleRate;
    const numChannels = audioBuffer.numberOfChannels;

    // Downmix to mono 16-bit PCM to keep transfer small and clean for transcription
    const mono = new Float32Array(numSamples);
    for (let ch = 0; ch < numChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < numSamples; i++) {
        mono[i] += data[i] / numChannels;
      }
    }

    const dataSize = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    function writeStr(offset, str) {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    }

    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, dataSize, true);

    let offset = 44;
    for (let i = 0; i < numSamples; i++) {
      const sample = Math.max(-1, Math.min(1, mono[i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }

    return new Blob([buffer], { type: "audio/wav" });
  }

  async function blobToBase64(blob) {
    const arrayBuffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    const chunkSize = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, i + chunkSize);
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(""));
  }

  // 1) Hook URL.createObjectURL to preserve audio blobs even if later revoked
  const origCreateObjectURL = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function patchedCreateObjectURL(obj) {
    const url = origCreateObjectURL(obj);
    try {
      if (isLikelyAudioBlob(obj)) {
        blobRegistry.set(url, { blob: obj, createdAt: Date.now() });
        while (blobRegistry.size > MAX_BLOBS) {
          const oldestKey = blobRegistry.keys().next().value;
          blobRegistry.delete(oldestKey);
        }
      }
    } catch {
      // Never break page behavior
    }
    return url;
  };

  // 2) Hook HTMLMediaElement.prototype.play (covers Telegram Web K/A and standard WhatsApp Web)
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function patchedPlay(...args) {
    try {
      if (this.tagName === "AUDIO") {
        captureFromAudioElement(this);
      }
    } catch {
      // Never interfere with playback
    }
    return origPlay.apply(this, args);
  };

  async function captureFromAudioElement(audioEl) {
    const sourceChild = audioEl.querySelector?.("source");
    const src = audioEl.currentSrc || audioEl.src || sourceChild?.src || "";
    if (!src || isLikelyUiSoundUrl(src)) {
      return;
    }

    const isBlob = src.startsWith("blob:");
    const initialDuration = audioEl.duration;

    if (
      !isBlob &&
      Number.isFinite(initialDuration) &&
      initialDuration > 0 &&
      initialDuration < MIN_NON_BLOB_DURATION_SEC
    ) {
      return;
    }

    let blob = blobRegistry.get(src)?.blob || null;
    if (!blob) {
      try {
        const res = await fetch(src);
        if (!res.ok) return;
        blob = await res.blob();
      } catch {
        return;
      }
    }

    if (!blob || blob.size < MIN_AUDIO_BYTES) {
      return;
    }

    const headerSlice = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    const mimeType = detectMimeFromBytes(headerSlice, blob.type);

    const clip = registerClip({
      key: `media:${src}`,
      blob,
      mimeType,
      durationSec: Number.isFinite(audioEl.duration) ? audioEl.duration : null,
      method: "audio-element",
    });

    if (clip && (!Number.isFinite(audioEl.duration) || audioEl.duration <= 0)) {
      const updateDuration = () => {
        if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
          clip.durationSec = Math.round(audioEl.duration * 10) / 10;
          emitClipCaptured(clip);
        }
      };
      audioEl.addEventListener("loadedmetadata", updateDuration, { once: true });
      audioEl.addEventListener("durationchange", updateDuration, { once: true });
    }
  }

  // 3) Hook BaseAudioContext.prototype.decodeAudioData (Web Audio API path)
  const AudioCtxBase =
    typeof BaseAudioContext !== "undefined"
      ? BaseAudioContext
      : typeof AudioContext !== "undefined"
        ? AudioContext
        : null;

  if (AudioCtxBase?.prototype?.decodeAudioData) {
    const origDecode = AudioCtxBase.prototype.decodeAudioData;
    AudioCtxBase.prototype.decodeAudioData = function patchedDecodeAudioData(
      audioData,
      successCallback,
      errorCallback
    ) {
      let clonedBytes = null;
      let mimeType = "audio/ogg";
      try {
        if (audioData instanceof ArrayBuffer && audioData.byteLength >= MIN_AUDIO_BYTES) {
          clonedBytes = audioData.slice(0);
          mimeType = detectMimeFromBytes(
            new Uint8Array(clonedBytes.slice(0, 16)),
            "audio/ogg"
          );
        }
      } catch {
        clonedBytes = null;
      }

      const remember = (decodedBuffer) => {
        if (decodedBuffer && clonedBytes) {
          decodedBuffers.set(decodedBuffer, { bytes: clonedBytes, mimeType });
        }
      };

      const wrappedSuccess =
        typeof successCallback === "function"
          ? (buf) => {
              remember(buf);
              return successCallback(buf);
            }
          : undefined;

      const result = origDecode.call(this, audioData, wrappedSuccess, errorCallback);
      if (result && typeof result.then === "function") {
        result.then(remember, () => {});
      }
      return result;
    };
  }

  // 4) Hook AudioBufferSourceNode.prototype.start (captures live WebAudio & WASM Opus playback)
  if (typeof AudioBufferSourceNode !== "undefined" && AudioBufferSourceNode.prototype?.start) {
    const origStart = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function patchedStart(...args) {
      try {
        const isOffline =
          typeof OfflineAudioContext !== "undefined" &&
          this.context instanceof OfflineAudioContext;
        const buf = this.buffer;
        if (!isOffline && buf && buf.duration >= MIN_WEBAUDIO_DURATION_SEC) {
          const cached = decodedBuffers.get(buf);
          if (cached) {
            const blob = new Blob([cached.bytes], { type: cached.mimeType });
            registerClip({
              key: `webaudio:${buf.length}:${buf.sampleRate}:${cached.bytes.byteLength}`,
              blob,
              mimeType: cached.mimeType,
              durationSec: buf.duration,
              method: "webaudio-decoded",
            });
          } else {
            const wavBlob = audioBufferToWavBlob(buf);
            registerClip({
              key: `webaudio-pcm:${buf.length}:${buf.sampleRate}`,
              blob: wavBlob,
              mimeType: "audio/wav",
              durationSec: buf.duration,
              method: "webaudio-pcm",
            });
          }
        }
      } catch {
        // Never break playback
      }
      return origStart.apply(this, args);
    };
  }

  // 5) Respond to requests from isolated bridge.js
  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.__vt_channel !== CHANNEL || msg.direction !== "to-page") {
      return;
    }

    const reply = (payload) => {
      window.postMessage(
        {
          __vt_channel: CHANNEL,
          direction: "from-page",
          requestId: msg.requestId,
          ...payload,
        },
        "*"
      );
    };

    if (msg.type === "VT_GET_CLIPS") {
      reply({
        ok: true,
        site: detectSite(),
        clips: clips.map(serializeClipMeta),
      });
      return;
    }

    if (msg.type === "VT_GET_CLIP_DATA") {
      const clip = msg.clipId
        ? clips.find((c) => c.id === msg.clipId)
        : clips[0];
      if (!clip) {
        reply({
          ok: false,
          error: "Keine gestartete Sprachnachricht gefunden. Tippe zuerst kurz auf Play.",
        });
        return;
      }

      try {
        const base64 = await blobToBase64(clip.blob);
        reply({
          ok: true,
          clip: serializeClipMeta(clip),
          base64,
        });
      } catch (err) {
        reply({
          ok: false,
          error: `Audio konnte nicht gelesen werden: ${err?.message || err}`,
        });
      }
    }
  });
})();
