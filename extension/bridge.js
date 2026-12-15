(() => {
  "use strict";

  const CHANNEL = "voice-transcriber-v1";
  const pendingRequests = new Map();
  let reqSeq = 0;

  function requestPage(type, payload = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const requestId = `req-${Date.now()}-${++reqSeq}`;
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        reject(new Error("Zeitüberschreitung beim Zugriff auf die Seite. Seite ggf. neu laden."));
      }, timeoutMs);

      pendingRequests.set(requestId, { resolve, reject, timer });

      window.postMessage(
        {
          __vt_channel: CHANNEL,
          direction: "to-page",
          requestId,
          type,
          ...payload,
        },
        "*"
      );
    });
  }

  function handleWindowMessage(event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.__vt_channel !== CHANNEL || msg.direction !== "from-page") {
      return;
    }

    if (msg.requestId && pendingRequests.has(msg.requestId)) {
      const { resolve, timer } = pendingRequests.get(msg.requestId);
      clearTimeout(timer);
      pendingRequests.delete(msg.requestId);
      resolve(msg);
      return;
    }

    if (msg.type === "VT_CLIP_CAPTURED") {
      if (!chrome.runtime?.id) {
        window.removeEventListener("message", handleWindowMessage);
        return;
      }
      try {
        chrome.runtime
          .sendMessage({
            type: "CLIP_CAPTURED",
            clip: msg.clip,
            count: msg.count,
          })
          .catch(() => {});
      } catch {
        window.removeEventListener("message", handleWindowMessage);
      }
    }
  }

  window.addEventListener("message", handleWindowMessage);

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string") {
      return false;
    }

    if (message.type === "GET_CLIPS") {
      requestPage("VT_GET_CLIPS")
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (message.type === "FETCH_CLIP_DATA") {
      requestPage("VT_GET_CLIP_DATA", { clipId: message.clipId || null }, 30000)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    return false;
  });
})();
