// Idea capture page: record or type, post to a Discord webhook, retry later if it fails.
// The webhook URL is the secret. It lives only in this browser's localStorage and is never logged.
(() => {
  "use strict";
  const MAX_SECONDS = 300;            // the bot rejects longer clips
  const MAX_BYTES = 24 * 1024 * 1024; // stay under the bot's 25 MB limit
  const HOOK_KEY = "idea.hook";
  const DB_NAME = "idea-queue", STORE = "q";
  const $ = (id) => document.getElementById(id);

  let recorder = null, chunks = [], stream = null, tick = null, started = 0, sending = false;

  function setStatus(msg, cls) { const s = $("status"); s.textContent = msg; s.className = cls || ""; }
  function hook() { return localStorage.getItem(HOOK_KEY) || ""; }
  function validHook(u) { return /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(u); }

  // ── offline queue (IndexedDB) ────────────────────────────────────
  function db() {
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(STORE, mode), out = fn(t.objectStore(STORE));
      t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error);
    });
  }
  const qAdd = (item) => tx("readwrite", (s) => s.add(item));
  const qAll = () => tx("readonly", (s) => s.getAll());
  const qDel = (id) => tx("readwrite", (s) => s.delete(id));   // queue entry after a confirmed send

  async function showQueue() {
    const n = (await qAll()).length;
    $("queue").textContent = n ? `${n} waiting to send` : "";
  }

  // ── sending ──────────────────────────────────────────────────────
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (ms) => ms + Math.random() * ms * 0.5;

  async function post(item) {
    const fd = new FormData();
    if (item.blob) fd.append("file", item.blob, item.name);
    if (item.text) fd.append("content", item.text);
    const resp = await fetch(hook(), { method: "POST", body: fd });
    if (resp.status === 429) {
      let wait = 5;
      try { wait = (await resp.json()).retry_after || 5; } catch (_) { /* keep default */ }
      return { ok: false, retry: true, wait: Math.min(wait, 60) * 1000 };
    }
    if (resp.ok || resp.status === 204) return { ok: true };
    // 4xx other than 429 will not get better by retrying (bad URL, deleted webhook, too large)
    return { ok: false, retry: resp.status >= 500, wait: 15000, status: resp.status };
  }

  async function flush() {
    if (sending) return;
    if (!validHook(hook())) { setStatus("Open Setup and save your webhook URL", "err"); return; }
    sending = true;
    try {
      for (const item of await qAll()) {
        let attempt = 0;
        for (;;) {
          let r;
          try { r = await post(item); } catch (_) { r = { ok: false, retry: true, wait: 10000 }; }
          if (r.ok) { await qDel(item.id); setStatus("Sent ✓", "ok"); break; }
          if (!r.retry) {
            setStatus(`Failed (HTTP ${r.status}). Check the webhook URL in Setup.`, "err");
            return;                                   // keep the item, stop; user fixes the URL
          }
          if (++attempt >= 5 || !navigator.onLine) {
            setStatus("Offline or busy: will retry", "err");
            return;
          }
          await sleep(jitter(r.wait * attempt));
        }
      }
    } finally {
      sending = false;
      showQueue();
    }
  }

  // ── recording ────────────────────────────────────────────────────
  function pickMime() {
    for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
  }
  const extFor = (mime) => (mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm");

  async function start() {
    if (!validHook(hook())) { $("setup").open = true; setStatus("Save your webhook URL first", "err"); return; }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (_) { setStatus("Microphone blocked. Allow it in the browser.", "err"); return; }
    const mime = pickMime();
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = onStop;
    recorder.start(1000);
    started = Date.now();
    $("rec").textContent = "Stop"; $("rec").setAttribute("aria-pressed", "true");
    setStatus("Recording...");
    tick = setInterval(() => {
      const s = Math.floor((Date.now() - started) / 1000);
      $("timer").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      if (s >= MAX_SECONDS) stop();
    }, 250);
  }

  function stop() {
    if (recorder && recorder.state !== "inactive") recorder.stop();
    clearInterval(tick);
    $("rec").textContent = "Record"; $("rec").setAttribute("aria-pressed", "false");
    $("timer").textContent = "";
  }

  async function onStop() {
    stream.getTracks().forEach((t) => t.stop());
    const mime = recorder.mimeType || "audio/webm";
    const blob = new Blob(chunks, { type: mime });
    if (blob.size < 500) { setStatus("Nothing recorded", "err"); return; }
    if (blob.size > MAX_BYTES) { setStatus("Clip too large. Record a shorter one.", "err"); return; }
    await qAdd({ blob, name: `idea.${extFor(mime)}`, at: Date.now() });   // saved before sending: nothing is lost
    setStatus("Sending...");
    showQueue();
    flush();
  }

  // ── wiring ───────────────────────────────────────────────────────
  $("rec").addEventListener("click", () => (recorder && recorder.state === "recording" ? stop() : start()));
  $("send-text").addEventListener("click", async () => {
    const t = $("text").value.trim();
    if (!t) return;
    if (!validHook(hook())) { $("setup").open = true; setStatus("Save your webhook URL first", "err"); return; }
    await qAdd({ text: t.slice(0, 1900), at: Date.now() });
    $("text").value = "";
    setStatus("Sending...");
    showQueue();
    flush();
  });
  $("save-hook").addEventListener("click", () => {
    const u = $("hook").value.trim();
    if (!validHook(u)) { setStatus("That is not a Discord webhook URL", "err"); return; }
    localStorage.setItem(HOOK_KEY, u);
    $("hook").value = ""; $("setup").open = false;
    setStatus("Saved. Ready", "ok");
    flush();
  });
  $("clear-hook").addEventListener("click", () => {
    localStorage.removeItem(HOOK_KEY); setStatus("URL removed from this browser");
  });
  window.addEventListener("online", flush);
  if (!validHook(hook())) $("setup").open = true;
  showQueue();
  flush();
})();
