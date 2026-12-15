"use strict";

const SUPPORTED_PREFIXES = [
  "https://web.whatsapp.com/",
  "https://web.telegram.org/",
  "https://webk.telegram.org/",
  "https://webz.telegram.org/",
];

const serverPill = document.getElementById("server-pill");
const serverLabel = document.getElementById("server-label");
const engineLabel = document.getElementById("engine-label");
const tabNotice = document.getElementById("tab-notice");
const transcribeBtn = document.getElementById("transcribe-btn");
const latestMeta = document.getElementById("latest-meta");
const optHeader = document.getElementById("opt-header");
const optParagraphs = document.getElementById("opt-paragraphs");
const recentSection = document.getElementById("recent-section");
const recentList = document.getElementById("recent-list");
const busyCard = document.getElementById("busy-card");
const resultCard = document.getElementById("result-card");
const resultStatus = document.getElementById("result-status");
const resultMeta = document.getElementById("result-meta");
const resultText = document.getElementById("result-text");
const copyBtn = document.getElementById("copy-btn");
const copyFeedback = document.getElementById("copy-feedback");
const errorCard = document.getElementById("error-card");
const errorText = document.getElementById("error-text");

let currentTabId = null;
let currentClips = [];
let serverOnline = false;
let isBusy = false;

function formatDuration(sec) {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) {
    return null;
  }
  const total = Math.round(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatAge(timestamp) {
  if (!timestamp) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (diffSec < 5) return "gerade eben";
  if (diffSec < 60) return `vor ${diffSec} s`;
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `vor ${mins} min`;
  const hours = Math.round(mins / 60);
  return `vor ${hours} h`;
}

function formatSource(source) {
  if (source === "whatsapp") return "WhatsApp";
  if (source === "telegram") return "Telegram";
  return source || "Browser";
}

function formatClipSummary(clip) {
  const who = clip.isOutgoing
    ? clip.chatTitle
      ? `Ich → ${clip.chatTitle}`
      : "Ich"
    : clip.sender || clip.chatTitle || formatSource(clip.source);
  const parts = [who];
  if (clip.messageDatetime) {
    parts.push(clip.messageDatetime);
  } else {
    const age = formatAge(clip.capturedAt);
    if (age) parts.push(age);
  }
  const dur = formatDuration(clip.durationSec);
  if (dur) parts.push(dur);
  return parts.join(" · ");
}

function updateButtonsState() {
  const canTranscribe = Boolean(currentTabId && currentClips.length > 0 && serverOnline && !isBusy);
  transcribeBtn.disabled = !canTranscribe;
  for (const btn of recentList.querySelectorAll("button")) {
    btn.disabled = !serverOnline || isBusy;
  }
}

function renderClips() {
  if (currentClips.length === 0) {
    latestMeta.textContent = "Tippe eine Sprachnachricht kurz an und pausiere sie wieder";
    recentSection.classList.add("hidden");
    recentList.innerHTML = "";
    updateButtonsState();
    return;
  }

  const latest = currentClips[0];
  latestMeta.textContent = formatClipSummary(latest);

  const others = currentClips.slice(1, 5);
  recentList.innerHTML = "";
  if (others.length === 0) {
    recentSection.classList.add("hidden");
  } else {
    recentSection.classList.remove("hidden");
    for (const clip of others) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.className = "recent-item";
      const label = document.createElement("span");
      const who = clip.isOutgoing
        ? clip.chatTitle
          ? `Ich → ${clip.chatTitle}`
          : "Ich"
        : clip.sender || clip.chatTitle || formatSource(clip.source);
      label.textContent = who;
      const meta = document.createElement("span");
      meta.className = "recent-meta";
      meta.textContent = [
        clip.messageDatetime || formatAge(clip.capturedAt),
        formatDuration(clip.durationSec),
      ]
        .filter(Boolean)
        .join(" · ");
      btn.append(label, meta);
      btn.addEventListener("click", () => startTranscription(clip.id));
      li.appendChild(btn);
      recentList.appendChild(li);
    }
  }

  updateButtonsState();
}

function renderState({ busy, lastResult }) {
  isBusy = Boolean(busy);
  busyCard.classList.toggle("hidden", !isBusy);

  if (!lastResult) {
    resultCard.classList.add("hidden");
    errorCard.classList.add("hidden");
    updateButtonsState();
    return;
  }

  if (lastResult.ok) {
    errorCard.classList.add("hidden");
    resultCard.classList.remove("hidden");
    resultStatus.textContent = lastResult.copied
      ? "In Zwischenablage kopiert ✓"
      : "Transkribiert";
    const metaParts = [];
    if (lastResult.source) metaParts.push(formatSource(lastResult.source));
    if (lastResult.paragraphMode === "ollama") {
      metaParts.push("Absätze: Ollama");
    } else if (lastResult.paragraphMode === "heuristic") {
      metaParts.push("Absätze: lokal");
    }
    if (lastResult.elapsedSec != null) {
      metaParts.push(`${String(lastResult.elapsedSec).replace(".", ",")} s`);
    }
    resultMeta.textContent = metaParts.join(" · ");
    resultText.value = lastResult.text || "(Kein gesprochener Text erkannt)";
  } else {
    resultCard.classList.add("hidden");
    errorCard.classList.remove("hidden");
    errorText.textContent = lastResult.error || "Unbekannter Fehler";
  }

  updateButtonsState();
}

async function startTranscription(clipId = null) {
  if (!currentTabId || !serverOnline || isBusy) return;
  copyFeedback.textContent = "";
  renderState({ busy: true, lastResult: null });
  const result = await chrome.runtime.sendMessage({
    type: "TRANSCRIBE_CLIP",
    tabId: currentTabId,
    clipId,
  });
  renderState({ busy: false, lastResult: result });
}

async function init() {
  const stored = await chrome.storage.local.get({
    busy: false,
    lastResult: null,
    includeHeader: true,
    formatParagraphs: true,
  });
  optHeader.checked = Boolean(stored.includeHeader);
  optParagraphs.checked = Boolean(stored.formatParagraphs);
  renderState(stored);

  const healthPromise = chrome.runtime.sendMessage({ type: "CHECK_HEALTH" });
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });

  const health = await healthPromise;
  serverOnline = Boolean(health?.ok);
  serverPill.classList.remove("pill-muted", "pill-ok", "pill-err");
  if (serverOnline) {
    serverPill.classList.add("pill-ok");
    serverLabel.textContent = "Server bereit";
    engineLabel.textContent = health.engine ? `voxtype (${health.engine})` : "voxtype";
  } else {
    serverPill.classList.add("pill-err");
    serverLabel.textContent = "Server offline";
    engineLabel.textContent = "127.0.0.1:8765";
  }

  const supported =
    activeTab?.url &&
    SUPPORTED_PREFIXES.some((prefix) => activeTab.url.startsWith(prefix));

  if (!supported || !activeTab?.id) {
    tabNotice.textContent =
      "Öffne Telegram Web oder WhatsApp Web, tippe eine Sprachnachricht kurz an und pausiere sie wieder.";
    tabNotice.classList.remove("hidden");
    currentTabId = null;
    currentClips = [];
    renderClips();
    return;
  }

  currentTabId = activeTab.id;

  try {
    const res = await chrome.tabs.sendMessage(currentTabId, { type: "GET_CLIPS" });
    if (res?.ok && Array.isArray(res.clips)) {
      currentClips = res.clips;
      if (currentClips.length === 0 && res.lastCaptureError) {
        tabNotice.textContent = `Hinweis: ${res.lastCaptureError}`;
        tabNotice.classList.remove("hidden");
      } else {
        tabNotice.classList.add("hidden");
      }
    } else {
      currentClips = [];
      tabNotice.textContent =
        "Die Seite wurde vor dem Laden der Extension geöffnet. Lade den Tab einmal neu (F5).";
      tabNotice.classList.remove("hidden");
    }
  } catch {
    currentClips = [];
    tabNotice.textContent =
      "Die Seite wurde vor dem Laden der Extension geöffnet. Lade den Tab einmal neu (F5).";
    tabNotice.classList.remove("hidden");
  }

  renderClips();
}

transcribeBtn.addEventListener("click", () => startTranscription(null));

optHeader.addEventListener("change", () => {
  chrome.storage.local.set({ includeHeader: optHeader.checked });
});

optParagraphs.addEventListener("change", () => {
  chrome.storage.local.set({ formatParagraphs: optParagraphs.checked });
});

copyBtn.addEventListener("click", async () => {
  const text = resultText.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copyFeedback.textContent = "Kopiert ✓";
    setTimeout(() => {
      copyFeedback.textContent = "";
    }, 2000);
  } catch {
    resultText.select();
    document.execCommand("copy");
    copyFeedback.textContent = "Kopiert ✓";
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "STATE_UPDATED" && message.state) {
    renderState(message.state);
  }
});

init();
