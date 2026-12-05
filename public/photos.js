// Shared by the event camera and the share page.
//
//  - gallery: photos taken with the event camera, kept on this phone (IndexedDB).
//             Nothing leaves the phone until the guest picks it on the share page.
//  - queue:   photos the guest chose to send; uploaded with retry, survives
//             closing the app or losing signal.
//
// Exposes a single global, `Photos`.
"use strict";

const Photos = (() => {
  const safeGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const safeSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

  // ---- event + guest token (same keys as the seat finder) ----------------------
  const params = new URLSearchParams(location.search);
  const EVENT = params.get("e") || safeGet("seating.lastEvent") || "";
  const TOKEN_KEY = `seating.token.${EVENT || "_default"}`;
  const TOKEN = params.get("token") || safeGet(TOKEN_KEY) || "";
  if (EVENT) safeSet("seating.lastEvent", EVENT);
  if (params.get("token")) safeSet(TOKEN_KEY, params.get("token"));
  const q = `e=${encodeURIComponent(EVENT)}&token=${encodeURIComponent(TOKEN)}`;
  const links = { camera: `/camera?${q}`, share: `/share?${q}`, seat: `/?${q}` };

  const UPLOADER_KEY = "camera.uploader";
  const uploader = () => safeGet(UPLOADER_KEY) || "";
  const setUploader = (name) => safeSet(UPLOADER_KEY, String(name).trim().slice(0, 40));

  // ---- IndexedDB -----------------------------------------------------------------
  let dbp;
  function db() {
    return (dbp ??= new Promise((res, rej) => {
      const r = indexedDB.open("event-camera", 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains("queue")) d.createObjectStore("queue", { keyPath: "id", autoIncrement: true });
        if (!d.objectStoreNames.contains("gallery")) {
          d.createObjectStore("gallery", { keyPath: "id", autoIncrement: true }).createIndex("event", "event");
        }
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  }
  const done = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  async function os(name, mode = "readonly") { return (await db()).transaction(name, mode).objectStore(name); }

  const bus = new EventTarget();
  const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));

  // ---- gallery (event-camera photos on this phone) -------------------------------
  /** Save a photo taken with the event camera. Returns its id. */
  async function galleryAdd({ blob, thumb, takenAt, camera, filter }) {
    askPersistentStorage();
    const id = await done((await os("gallery", "readwrite")).add({
      event: EVENT, blob, thumb, takenAt, camera, filter: filter || "none", sentAt: null,
    }));
    emit("change");
    return id;
  }
  /** This event's photos, newest first (without the full-size blob, for a fast grid). */
  async function galleryList() {
    const rows = await done((await os("gallery")).index("event").getAll(EVENT));
    return rows.map(({ blob, ...rest }) => ({ ...rest, bytes: blob?.size ?? 0 })).sort((a, b) => b.takenAt - a.takenAt);
  }
  async function galleryGet(id) { return done((await os("gallery")).get(id)); }
  async function galleryDelete(ids) {
    const s = await os("gallery", "readwrite");
    await Promise.all(ids.map((id) => done(s.delete(id))));
    emit("change");
  }
  async function galleryMarkSent(id) {
    const s = await os("gallery", "readwrite");
    const row = await done(s.get(id));
    if (row) { row.sentAt = Date.now(); await done(s.put(row)); }
  }
  async function unsentCount() {
    const rows = await done((await os("gallery")).index("event").getAll(EVENT));
    return rows.filter((r) => !r.sentAt).length;
  }

  /** Ask the browser not to clear these photos when space runs low. */
  let persistAsked = false;
  function askPersistentStorage() {
    if (persistAsked) return;
    persistAsked = true;
    navigator.storage?.persist?.().catch(() => {});
  }

  // ---- photos from the phone's own library: remember what was sent -------------
  const SENT_KEY = `photos.sentHashes.${EVENT}`;
  const sentHashes = () => new Set(JSON.parse(safeGet(SENT_KEY) || "[]"));
  function rememberSent(hash) {
    const all = [...sentHashes(), hash].slice(-2000);
    safeSet(SENT_KEY, JSON.stringify(all));
  }
  async function fileHash(file) {
    const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  // ---- send queue ------------------------------------------------------------------
  /** Queue event-camera photos (by gallery id) and/or library photos ({blob, hash, takenAt}). */
  async function send({ galleryIds = [], library = [] }) {
    const queued = await queuedGalleryIds();
    for (const id of galleryIds) {
      if (queued.has(id)) continue;
      const row = await galleryGet(id);
      if (!row || row.sentAt) continue;
      await done((await os("queue", "readwrite")).add({ event: EVENT, galleryId: id, takenAt: row.takenAt, camera: row.camera }));
    }
    for (const item of library) {
      await done((await os("queue", "readwrite")).add({ event: EVENT, blob: item.blob, hash: item.hash, takenAt: item.takenAt, camera: "library", ref: item.ref }));
    }
    emit("change");
    pump();
  }
  async function queueAll() { return done((await os("queue")).getAll()); }
  async function queuedGalleryIds() { return new Set((await queueAll()).map((i) => i.galleryId).filter(Boolean)); }
  async function queueDelete(id) { await done((await os("queue", "readwrite")).delete(id)); }

  let pumping = false, retryDelay = 2000, tokenRejected = false, retryTimer;
  function scheduleRetry() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(pump, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 60000);
  }

  /** Upload queued photos one at a time. Emits "status" {item, state} and "change". */
  async function pump() {
    if (pumping || tokenRejected || !TOKEN) return;
    pumping = true;
    try {
      for (;;) {
        const items = await queueAll();
        const item = items[0];
        if (!item) { emit("idle"); break; }
        if (!navigator.onLine) { emit("status", { item, state: "offline" }); scheduleRetry(); break; }

        let body = item.blob;
        if (item.galleryId) {
          const row = await galleryGet(item.galleryId);
          if (!row || row.sentAt) { await queueDelete(item.id); continue; }   // deleted or already sent
          body = row.blob;
        }
        emit("status", { item, state: "sending" });
        let res;
        try {
          res = await fetch(`/api/photos?e=${encodeURIComponent(item.event || EVENT)}`, {
            method: "POST",
            headers: {
              "content-type": "image/jpeg",
              "x-guest-token": TOKEN,
              "x-uploader": uploader(),
              "x-taken-at": String(item.takenAt || Date.now()),
              "x-camera": item.camera || "environment",
            },
            body,
          });
        } catch { emit("status", { item, state: "retry" }); scheduleRetry(); break; }

        if (res.status === 201) {
          if (item.galleryId) await galleryMarkSent(item.galleryId);
          if (item.hash) rememberSent(item.hash);
          await queueDelete(item.id);
          retryDelay = 2000;
          emit("status", { item, state: "sent" });
          emit("change");
        } else if (res.status === 403) {
          tokenRejected = true;
          emit("status", { item, state: "expired" });
          break;
        } else if (res.status === 413 || res.status === 415) {
          await queueDelete(item.id);                       // can never succeed
          emit("status", { item, state: "rejected" });
          emit("change");
        } else { emit("status", { item, state: "retry" }); scheduleRetry(); break; }
      }
    } finally { pumping = false; }
  }
  addEventListener("online", () => { retryDelay = 2000; pump(); });

  return {
    EVENT, TOKEN, links, uploader, setUploader, on: (t, fn) => bus.addEventListener(t, fn),
    galleryAdd, galleryList, galleryGet, galleryDelete, unsentCount,
    sentHashes, fileHash, send, queueAll, pump,
  };
})();
