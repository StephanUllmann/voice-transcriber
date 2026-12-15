(() => {
  "use strict";

  const CHANNEL = "voice-transcriber-v1";
  const MAX_BLOBS = 50;
  const MAX_CLIPS = 8;
  const MAX_BLOB_BYTES = 50 * 1024 * 1024;
  const MAX_RANGE_CHUNKS = 64;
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

  /** @type {Map<string, MediaSource>} */
  const mediaSourceByUrl = new Map();

  /** @type {WeakMap<MediaSource, { mimeType: string, chunks: Uint8Array[], totalBytes: number }>} */
  const mseBuffers = new WeakMap();

  /** @type {WeakMap<AudioBuffer, { bytes: ArrayBuffer, mimeType: string }>} */
  const decodedBuffers = new WeakMap();

  /** @type {WeakSet<HTMLMediaElement>} */
  const watchedMedia = new WeakSet();

  /** @type {Set<HTMLMediaElement>} */
  const recentMediaElements = new Set();

  /** @type {Map<string, Promise<void>>} */
  const inflightCaptures = new Map();

  /** @type {Array<{ id: string, key: string, source: string, chatTitle: string | null, mimeType: string, sizeBytes: number, durationSec: number | null, capturedAt: number, method: string, blob: Blob }>} */
  const clips = [];

  let clipCounter = 0;
  let lastCaptureError = null;

  function debugLog(...args) {
    try {
      console.debug("[VoiceTranscriber]", ...args);
    } catch {
      // Ignore console errors
    }
  }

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

  function isTelegramStreamUrl(url) {
    return /\/(stream|progressive)\//i.test(url);
  }

  function isLikelyUiSoundUrl(url) {
    if (!url || url.startsWith("blob:") || isTelegramStreamUrl(url)) {
      return false;
    }
    try {
      const parsed = new URL(url, location.href);
      const path = parsed.pathname.toLowerCase();
      return /(notification|ding|ringtone|message_sent|sound_effect|beep|click|call_ring|group_call)[^/]*\.(mp3|wav|ogg|m4a)$/i.test(
        path
      );
    } catch {
      return false;
    }
  }

  function isCapturableMediaElement(el) {
    if (!(el instanceof HTMLMediaElement)) return false;
    if (el.tagName === "AUDIO") return true;
    // Allow unmuted, non-looping videos (e.g. Telegram round video notes) while ignoring GIFs/stickers
    if (el.tagName === "VIDEO") {
      return !el.muted && !el.loop;
    }
    return false;
  }

  function getMediaSrc(el) {
    const sourceChild = el.querySelector?.("source");
    return el.currentSrc || el.src || sourceChild?.src || "";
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

    lastCaptureError = null;
    const now = Date.now();
    const cleanDuration =
      typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
        ? Math.round(durationSec * 10) / 10
        : null;

    const existingIdx = clips.findIndex((c) => c.key === key);
    if (existingIdx !== -1) {
      const existing = clips[existingIdx];
      existing.capturedAt = now;
      if (blob.size > existing.sizeBytes) {
        existing.blob = blob;
        existing.sizeBytes = blob.size;
      }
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

    debugLog("Captured clip", clip.method, clip.mimeType, clip.sizeBytes, "bytes");
    emitClipCaptured(clip);
    return clip;
  }

  function parseContentRange(header) {
    if (!header) return null;
    const match = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(header);
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = match[3] === "*" ? null : Number(match[3]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return { start, end, total };
  }

  async function fetchFullAudioBlob(src) {
    // 1) Check preserved blob registry (immune to URL.revokeObjectURL)
    const fromRegistry = blobRegistry.get(src)?.blob;
    if (fromRegistry && fromRegistry.size >= MIN_AUDIO_BYTES) {
      return fromRegistry;
    }

    // 2) Check captured MediaSource buffers (MSE playback)
    const ms = mediaSourceByUrl.get(src);
    if (ms) {
      const rec = mseBuffers.get(ms);
      if (rec && rec.chunks.length > 0 && rec.totalBytes >= MIN_AUDIO_BYTES) {
        return new Blob(rec.chunks, { type: rec.mimeType || "audio/ogg" });
      }
    }

    // 3) Fetch URL (supports blob:, Telegram SW /stream/ and /progressive/ with 206 Range chunks)
    const isStream = isTelegramStreamUrl(src);
    let res;
    try {
      res = await fetch(src, {
        credentials: "include",
        headers: isStream ? { Range: "bytes=0-" } : undefined,
      });
    } catch (err) {
      lastCaptureError = `Audio-Quelle konnte nicht geladen werden (${err?.message || err})`;
      debugLog("fetch failed for", src, err);
      return null;
    }

    if (!res.ok && !isStream) {
      // Retry with Range header in case a Service Worker requires it
      try {
        res = await fetch(src, {
          credentials: "include",
          headers: { Range: "bytes=0-" },
        });
      } catch (err) {
        lastCaptureError = `Audio-Quelle konnte nicht geladen werden (${err?.message || err})`;
        return null;
      }
    }

    if (!res.ok) {
      lastCaptureError = `Audio-Quelle antwortete mit HTTP ${res.status}`;
      debugLog("fetch HTTP error", res.status, src);
      return null;
    }

    const contentType = res.headers.get("Content-Type") || "";
    const firstBuf = await res.arrayBuffer();
    if (firstBuf.byteLength === 0) {
      return null;
    }

    // If Service Worker returned only a partial chunk (206), fetch remaining ranges
    if (res.status === 206) {
      const rangeInfo = parseContentRange(res.headers.get("Content-Range"));
      if (
        rangeInfo &&
        rangeInfo.total !== null &&
        rangeInfo.total <= MAX_BLOB_BYTES &&
        rangeInfo.end + 1 < rangeInfo.total
      ) {
        const chunks = [new Uint8Array(firstBuf)];
        let nextOffset = rangeInfo.start + firstBuf.byteLength;
        let iterations = 0;

        while (nextOffset < rangeInfo.total && iterations < MAX_RANGE_CHUNKS) {
          iterations++;
          const nextRes = await fetch(src, {
            credentials: "include",
            headers: { Range: `bytes=${nextOffset}-${rangeInfo.total - 1}` },
          });
          if (!nextRes.ok) break;
          const part = await nextRes.arrayBuffer();
          if (part.byteLength === 0) break;
          chunks.push(new Uint8Array(part));
          nextOffset += part.byteLength;
        }
        return new Blob(chunks, { type: contentType || "audio/ogg" });
      }
    }

    return new Blob([firstBuf], { type: contentType || "audio/ogg" });
  }

  function audioBufferToWavBlob(audioBuffer) {
    const numSamples = audioBuffer.length;
    const sampleRate = audioBuffer.sampleRate;
    const numChannels = audioBuffer.numberOfChannels;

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
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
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

  function trackMediaElement(el) {
    if (!(el instanceof HTMLMediaElement)) return;
    if (watchedMedia.has(el)) return;
    watchedMedia.add(el);

    recentMediaElements.add(el);
    if (recentMediaElements.size > 24) {
      const oldest = recentMediaElements.values().next().value;
      recentMediaElements.delete(oldest);
    }

    const onActive = () => {
      if (isCapturableMediaElement(el)) {
        captureFromAudioElement(el);
      }
    };
    el.addEventListener("play", onActive);
    el.addEventListener("playing", onActive);
    el.addEventListener("loadeddata", () => {
      if (isCapturableMediaElement(el) && (!el.paused || el.autoplay)) {
        captureFromAudioElement(el);
      }
    });
  }

  async function captureFromAudioElement(audioEl) {
    trackMediaElement(audioEl);
    const src = getMediaSrc(audioEl);
    if (!src || isLikelyUiSoundUrl(src)) {
      return;
    }

    const isBlobOrStream = src.startsWith("blob:") || isTelegramStreamUrl(src);
    const initialDuration = audioEl.duration;

    if (
      !isBlobOrStream &&
      Number.isFinite(initialDuration) &&
      initialDuration > 0 &&
      initialDuration < MIN_NON_BLOB_DURATION_SEC
    ) {
      return;
    }

    if (inflightCaptures.has(src)) {
      return inflightCaptures.get(src);
    }

    const task = (async () => {
      const blob = await fetchFullAudioBlob(src);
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
        method: isTelegramStreamUrl(src) ? "telegram-stream" : "audio-element",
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
    })();

    inflightCaptures.set(src, task);
    try {
      await task;
    } finally {
      inflightCaptures.delete(src);
    }
  }

  // 1) Hook URL.createObjectURL for Blobs and MediaSources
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
      } else if (typeof MediaSource !== "undefined" && obj instanceof MediaSource) {
        mediaSourceByUrl.set(url, obj);
        while (mediaSourceByUrl.size > 12) {
          const oldestKey = mediaSourceByUrl.keys().next().value;
          mediaSourceByUrl.delete(oldestKey);
        }
      }
    } catch {
      // Never break page behavior
    }
    return url;
  };

  // 2) Hook MediaSource / SourceBuffer for MSE-based audio streams
  if (typeof MediaSource !== "undefined" && MediaSource.prototype?.addSourceBuffer) {
    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function patchedAddSourceBuffer(mimeType) {
      const sb = origAddSourceBuffer.call(this, mimeType);
      try {
        const lower = String(mimeType || "").toLowerCase();
        if (lower.startsWith("audio/") || lower.includes("opus") || lower.includes("mp4a")) {
          const rec = { mimeType: lower.split(";")[0] || "audio/ogg", chunks: [], totalBytes: 0 };
          mseBuffers.set(this, rec);
          const origAppend = sb.appendBuffer.bind(sb);
          sb.appendBuffer = function patchedAppendBuffer(data) {
            try {
              if (rec.totalBytes < MAX_BLOB_BYTES) {
                const view =
                  data instanceof ArrayBuffer
                    ? new Uint8Array(data.slice(0))
                    : ArrayBuffer.isView(data)
                      ? new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
                      : null;
                if (view && view.byteLength > 0) {
                  rec.chunks.push(view);
                  rec.totalBytes += view.byteLength;
                }
              }
            } catch {
              // Ignore
            }
            return origAppend(data);
          };
        }
      } catch {
        // Ignore
      }
      return sb;
    };
  }

  // 3) Hook HTMLMediaElement.prototype.play (explicit JS playback)
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function patchedPlay(...args) {
    try {
      trackMediaElement(this);
      if (isCapturableMediaElement(this)) {
        captureFromAudioElement(this);
      }
    } catch {
      // Never interfere with playback
    }
    return origPlay.apply(this, args);
  };

  // 4) Hook HTMLMediaElement.prototype.src setter (catches detached <audio> with autoplay=true)
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
  if (srcDesc?.set && srcDesc?.get) {
    Object.defineProperty(HTMLMediaElement.prototype, "src", {
      configurable: true,
      enumerable: srcDesc.enumerable,
      get() {
        return srcDesc.get.call(this);
      },
      set(value) {
        trackMediaElement(this);
        srcDesc.set.call(this, value);
        if (value && isCapturableMediaElement(this) && (this.autoplay || !this.paused)) {
          captureFromAudioElement(this);
        }
      },
    });
  }

  // 5) Hook Element.prototype.setAttribute for src on <audio>/<video>
  const origSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function patchedSetAttribute(name, value) {
    origSetAttribute.call(this, name, value);
    try {
      if (
        typeof name === "string" &&
        name.toLowerCase() === "src" &&
        this instanceof HTMLMediaElement
      ) {
        trackMediaElement(this);
      }
    } catch {
      // Ignore
    }
  };

  // 6) Capture-phase document listeners for DOM-attached media elements (autoplay, native controls)
  for (const evt of ["play", "playing"]) {
    document.addEventListener(
      evt,
      (event) => {
        const target = event.target;
        if (target instanceof HTMLMediaElement && isCapturableMediaElement(target)) {
          captureFromAudioElement(target);
        }
      },
      true
    );
  }

  // 7) Hook BaseAudioContext.prototype.decodeAudioData (Web Audio API path)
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

  // 8) Hook AudioBufferSourceNode.prototype.start (captures live WebAudio & WASM Opus playback)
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

  async function scanExistingMediaElements() {
    const candidates = new Set(recentMediaElements);
    for (const el of document.querySelectorAll("audio, video")) {
      candidates.add(el);
    }
    const jobs = [];
    for (const el of candidates) {
      if (!isCapturableMediaElement(el)) continue;
      const src = getMediaSrc(el);
      if (!src) continue;
      const hasPlayed =
        !el.paused || el.currentTime > 0 || (el.played && el.played.length > 0);
      if (hasPlayed || el.tagName === "AUDIO") {
        jobs.push(captureFromAudioElement(el));
      }
    }
    if (jobs.length > 0) {
      await Promise.allSettled(jobs);
    }
  }

  // 9) Respond to requests from isolated bridge.js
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
      if (inflightCaptures.size > 0) {
        await Promise.allSettled(inflightCaptures.values());
      }
      if (clips.length === 0) {
        await scanExistingMediaElements();
      }
      reply({
        ok: true,
        site: detectSite(),
        clips: clips.map(serializeClipMeta),
        lastCaptureError,
      });
      return;
    }

    if (msg.type === "VT_GET_CLIP_DATA") {
      if (inflightCaptures.size > 0) {
        await Promise.allSettled(inflightCaptures.values());
      }
      if (clips.length === 0) {
        await scanExistingMediaElements();
      }
      const clip = msg.clipId
        ? clips.find((c) => c.id === msg.clipId)
        : clips[0];
      if (!clip) {
        reply({
          ok: false,
          error:
            lastCaptureError ||
            "Keine gestartete Sprachnachricht gefunden. Tippe zuerst kurz auf Play.",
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
