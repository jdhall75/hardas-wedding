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
  const links = { camera: `/camera?${q}`, share: `/share?${q}`, seat: `/?${q}`, gallery: `/gallery?${q}` };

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

  // iPhone Safari can fail to store Blobs in IndexedDB ("Error preparing Blob/File data
  // to be stored in object store"). Plain bytes (ArrayBuffer) store reliably, so photos
  // are saved as bytes and turned back into Blobs when read. Older rows with Blobs still work.
  const JPEG = { type: "image/jpeg" };
  async function toBytes(row) {
    const out = { ...row };
    if (row.blob instanceof Blob) { out.bytes = await row.blob.arrayBuffer(); delete out.blob; }
    if (row.thumb instanceof Blob) { out.thumbBytes = await row.thumb.arrayBuffer(); delete out.thumb; }
    return out;
  }
  function fromBytes(row) {
    if (!row) return row;
    const out = { ...row };
    if (row.bytes) { out.blob = new Blob([row.bytes], JPEG); delete out.bytes; }
    if (row.thumbBytes) { out.thumb = new Blob([row.thumbBytes], JPEG); delete out.thumbBytes; }
    return out;
  }

  // ---- gallery (event-camera photos on this phone) -------------------------------
  /** Save a photo taken with the event camera. Returns its id. */
  async function galleryAdd({ blob, thumb, takenAt, camera, filter }) {
    askPersistentStorage();
    const row = await toBytes({ event: EVENT, blob, thumb, takenAt, camera, filter: filter || "none", sentAt: null });
    const id = await done((await os("gallery", "readwrite")).add(row));
    emit("change");
    return id;
  }
  /** This event's photos, newest first (without the full-size blob, for a fast grid). */
  async function galleryList() {
    const rows = await done((await os("gallery")).index("event").getAll(EVENT));
    return rows.map((r) => {
      const size = r.bytes?.byteLength ?? r.blob?.size ?? 0;
      const { blob, bytes, ...rest } = fromBytes({ ...r, blob: undefined, bytes: undefined });
      return { ...rest, bytes: size };
    }).sort((a, b) => b.takenAt - a.takenAt);
  }
  async function galleryGet(id) { return fromBytes(await done((await os("gallery")).get(id))); }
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
  /** Queue event-camera photos (by gallery id) and/or library photos ({blob, hash, takenAt}).
   *  justCouple: kept out of the guest gallery. album: a function id the guest picked (0 = by time). */
  async function send({ galleryIds = [], library = [], justCouple = false, album = 0 }) {
    const priv = justCouple ? 1 : 0;
    const queued = await queuedGalleryIds();
    for (const id of galleryIds) {
      if (queued.has(id)) continue;
      const row = await galleryGet(id);
      if (!row || row.sentAt) continue;
      await done((await os("queue", "readwrite")).add({ event: EVENT, galleryId: id, takenAt: row.takenAt, camera: row.camera, priv, album }));
    }
    for (const item of library) {
      // bytes first: an await between opening the store and add() would close the transaction
      const row = await toBytes({ event: EVENT, blob: item.blob, hash: item.hash, takenAt: item.takenAt, camera: "library", ref: item.ref, priv, album });
      await done((await os("queue", "readwrite")).add(row));
    }
    emit("change");
    pump();
  }
  async function queueAll() { return (await done((await os("queue")).getAll())).map(fromBytes); }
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

        let photo = item.blob, thumb = null;
        if (item.galleryId) {
          const row = await galleryGet(item.galleryId);
          if (!row || row.sentAt) { await queueDelete(item.id); continue; }   // deleted or already sent
          photo = row.blob; thumb = row.thumb || null;
        } else {
          thumb = await makeThumb(photo);
        }
        // The photo plus its small preview (the guest gallery grid loads the preview)
        const body = new FormData();
        body.append("photo", photo, "photo.jpg");
        if (thumb) body.append("thumb", thumb, "thumb.jpg");
        emit("status", { item, state: "sending" });
        let res;
        try {
          res = await fetch(`/api/photos?e=${encodeURIComponent(item.event || EVENT)}`, {
            method: "POST",
            headers: {
              "x-guest-token": TOKEN,
              "x-uploader": uploader(),
              "x-taken-at": String(item.takenAt || Date.now()),
              "x-camera": item.camera || "environment",
              "x-private": item.priv ? "1" : "0",
              ...(item.album ? { "x-function": String(item.album) } : {}),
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

  /** 400px JPEG preview of a photo from the phone's library (null if the browser can't). */
  async function makeThumb(blob) {
    let bmp, c;
    try {
      bmp = await createImageBitmap(blob);
      const s = Math.min(1, 400 / Math.max(bmp.width, bmp.height));
      c = document.createElement("canvas");
      c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      return await new Promise((res) => c.toBlob(res, "image/jpeg", 0.75));
    } catch { return null; }
    finally { bmp?.close?.(); if (c) c.width = c.height = 0; }      // iOS: free canvas memory now
  }

  return {
    EVENT, TOKEN, links, uploader, setUploader, on: (t, fn) => bus.addEventListener(t, fn),
    galleryAdd, galleryList, galleryGet, galleryDelete, unsentCount,
    sentHashes, fileHash, send, queueAll, pump,
  };
})();
