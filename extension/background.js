"use strict";

const DEFAULT_SERVER_URL = "http://127.0.0.1:8765";
const SUPPORTED_URL_PREFIXES = [
  "https://web.whatsapp.com/",
  "https://web.telegram.org/",
  "https://webk.telegram.org/",
  "https://webz.telegram.org/",
];

const tabClipCounts = new Map();

function isSupportedUrl(url) {
  return typeof url === "string" && SUPPORTED_URL_PREFIXES.some((p) => url.startsWith(p));
}

function encodeHeaderValue(value) {
  if (!value) return "";
  return encodeURIComponent(String(value));
}

async function getSettings() {
  return chrome.storage.local.get({
    serverUrl: DEFAULT_SERVER_URL,
    includeHeader: true,
    formatParagraphs: true,
    useOllama: true,
  });
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function setBadge(tabId, text, color) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (color) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color });
    }
  } catch {
    // Tab may have closed
  }
}

async function restoreCountBadge(tabId) {
  const count = tabClipCounts.get(tabId) || 0;
  if (count > 0) {
    await setBadge(tabId, String(count), "#0f766e");
  } else {
    await setBadge(tabId, "", "#0f766e");
  }
}

async function setState(patch) {
  const current = await chrome.storage.local.get({
    busy: false,
    lastResult: null,
  });
  const next = { ...current, ...patch };
  await chrome.storage.local.set(next);
  chrome.runtime.sendMessage({ type: "STATE_UPDATED", state: next }).catch(() => {});
  return next;
}

async function checkHealth() {
  const settings = await getSettings();
  const serverUrl = (settings.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(`${serverUrl}/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) {
      return { ok: false, serverUrl, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    return { ok: Boolean(data.ok), serverUrl, ...data };
  } catch {
    return {
      ok: false,
      serverUrl,
      error: "Lokaler Server nicht erreichbar",
    };
  }
}

async function transcribeFromTab(tabId, clipId = null) {
  await setState({ busy: true });
  await setBadge(tabId, "...", "#2563eb");

  try {
    const clipRes = await chrome.tabs.sendMessage(tabId, {
      type: "FETCH_CLIP_DATA",
      clipId,
    });

    if (!clipRes || !clipRes.ok || !clipRes.base64) {
      throw new Error(
        clipRes?.error ||
          "Keine Sprachnachricht im Tab gefunden. Tippe kurz auf Play und pausiere sie wieder."
      );
    }

    const audioBytes = base64ToBytes(clipRes.base64);
    const settings = await getSettings();
    const serverUrl = (settings.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
    const clipMeta = clipRes.clip || {};

    const headers = {
      "Content-Type": clipMeta.mimeType || "audio/ogg",
      "X-Source-Site": encodeHeaderValue(clipMeta.source || "browser"),
      "X-Is-Outgoing": clipMeta.isOutgoing ? "true" : "false",
      "X-Include-Header": settings.includeHeader ? "true" : "false",
      "X-Format-Paragraphs": settings.formatParagraphs ? "true" : "false",
      "X-Use-Ollama": settings.useOllama ? "true" : "false",
      "X-Copy-To-Clipboard": "true",
      "X-Notify": "true",
    };
    if (clipMeta.sender) {
      headers["X-Sender"] = encodeHeaderValue(clipMeta.sender);
    }
    if (clipMeta.chatTitle) {
      headers["X-Chat-Title"] = encodeHeaderValue(clipMeta.chatTitle);
    }
    if (clipMeta.messageDatetime) {
      headers["X-Message-Datetime"] = encodeHeaderValue(clipMeta.messageDatetime);
    }

    const response = await fetch(`${serverUrl}/transcribe`, {
      method: "POST",
      headers,
      body: audioBytes,
    });

    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.ok) {
      throw new Error(data?.error || `Server-Fehler (HTTP ${response.status})`);
    }

    const result = {
      ok: true,
      text: data.text || "",
      header: data.header || null,
      paragraphMode: data.paragraph_mode || null,
      copied: Boolean(data.copied),
      clipboardError: data.clipboard_error || null,
      durationSec: data.duration_sec ?? clipMeta.durationSec ?? null,
      elapsedSec: data.elapsed_sec ?? null,
      source: clipMeta.source || data.source || null,
      sender: clipMeta.sender || null,
      chatTitle: clipMeta.chatTitle || null,
      messageDatetime: clipMeta.messageDatetime || null,
      timestamp: Date.now(),
    };

    await setState({ busy: false, lastResult: result });
    await setBadge(tabId, "✓", "#16a34a");
    setTimeout(() => restoreCountBadge(tabId), 4500);
    return result;
  } catch (err) {
    const message =
      err?.name === "TypeError"
        ? "Lokaler Transkriptions-Server läuft nicht (127.0.0.1:8765)."
        : err?.message || String(err);

    const result = {
      ok: false,
      error: message,
      timestamp: Date.now(),
    };

    await setState({ busy: false, lastResult: result });
    await setBadge(tabId, "!", "#dc2626");
    setTimeout(() => restoreCountBadge(tabId), 5000);
    return result;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  if (message.type === "CLIP_CAPTURED" && sender.tab?.id != null) {
    const count = Number(message.count) || 1;
    tabClipCounts.set(sender.tab.id, count);
    setBadge(sender.tab.id, String(count), "#0f766e");
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "CHECK_HEALTH") {
    checkHealth().then(sendResponse);
    return true;
  }

  if (message.type === "TRANSCRIBE_CLIP") {
    transcribeFromTab(message.tabId, message.clipId || null).then(sendResponse);
    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabClipCounts.delete(tabId);
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "transcribe-latest") return;
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (!activeTab?.id) return;
  if (activeTab.url && !isSupportedUrl(activeTab.url)) return;
  try {
    await chrome.tabs.sendMessage(activeTab.id, { type: "GET_CLIPS" });
  } catch {
    return;
  }
  await transcribeFromTab(activeTab.id, null);
});
