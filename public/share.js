// Share page: the guest picks which photos go to the couple.
//  - event-camera photos (stored on this phone by camera.js)
//  - photos from the phone's own library (file picker), converted to JPEG here,
//    which also strips location data and other camera metadata
"use strict";

const $ = (id) => document.getElementById(id);
const MAX_EDGE = 4032, JPEG_QUALITY = 0.9, THUMB = 400;

const evGrid = $("ev-grid"), phGrid = $("ph-grid");
const sendBtn = $("send"), saveBtn = $("save"), delBtn = $("delete");
const selCount = $("sel-count"), srEl = $("sr");

/** key -> item. Keys: "g<id>" event-camera photo, "l<n>" library photo picked this visit. */
const items = new Map();
const selected = new Set();
let libSeq = 0;

function announce(msg) { srEl.textContent = ""; setTimeout(() => (srEl.textContent = msg), 50); }
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const timeLabel = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// ---- status text shown on each tile --------------------------------------------
const STATUS = {
  ready: "", sent: "Sent", queued: "Waiting to send", sending: "Sending…", retry: "Waiting for signal",
  offline: "Waiting for signal", preparing: "Preparing…", "sent-before": "Already sent",
  unreadable: "Can't open this photo", rejected: "Couldn't send", expired: "Link expired",
};

// ---- tiles -----------------------------------------------------------------------
function tile(key) {
  const it = items.get(key);
  const li = document.createElement("li");
  li.className = "tile";
  li.dataset.key = key;
  const id = `pick-${key}`;
  li.innerHTML = `
    <button class="view" type="button" aria-describedby="st-${key}"><img alt="" decoding="async"></button>
    <input type="checkbox" class="pick" id="${id}" aria-describedby="st-${key}">
    <label for="${id}" class="tick-hit"><span class="tick" aria-hidden="true"></span></label>
    <span class="status" id="st-${key}"></span>`;
  const img = li.querySelector("img");
  if (it.thumbUrl) img.src = it.thumbUrl; else img.hidden = true;
  li.querySelector(".view").setAttribute("aria-label", `View ${it.label}`);
  li.querySelector(".view").addEventListener("click", () => openViewer(key));
  const box = li.querySelector("input");
  box.setAttribute("aria-label", `Select ${it.label}`);
  box.addEventListener("change", () => {
    box.checked ? selected.add(key) : selected.delete(key);
    li.classList.toggle("on", box.checked);
    updateBar();
  });
  return li;
}

function paintTile(key) {
  const it = items.get(key);
  const li = document.querySelector(`.tile[data-key="${key}"]`);
  if (!it || !li) return;
  const box = li.querySelector("input");
  box.checked = selected.has(key);
  box.disabled = it.status === "unreadable";
  li.classList.toggle("on", box.checked);
  li.classList.toggle("done", it.status === "sent" || it.status === "sent-before");
  const st = li.querySelector(".status");
  st.textContent = STATUS[it.status] || "";
  st.hidden = !st.textContent;
  st.dataset.state = it.status;
}

// ---- event-camera photos ---------------------------------------------------------
const thumbUrls = new Map();
async function loadGallery() {
  const rows = await Photos.galleryList();
  const queue = await Photos.queueAll();
  const queued = new Set(queue.map((q) => q.galleryId).filter(Boolean));
  const seen = new Set();
  rows.forEach((r, i) => {
    const key = `g${r.id}`;
    seen.add(key);
    if (!thumbUrls.has(key) && r.thumb) thumbUrls.set(key, URL.createObjectURL(r.thumb));
    const prev = items.get(key);
    const status = r.sentAt ? "sent" : queued.has(r.id) ? (prev?.status === "sending" ? "sending" : "queued") : "ready";
    items.set(key, {
      kind: "gallery", id: r.id, takenAt: r.takenAt, thumbUrl: thumbUrls.get(key), status,
      label: `Event camera photo ${rows.length - i}, taken at ${timeLabel(r.takenAt)}`,
    });
    if (r.sentAt) selected.delete(key);
  });
  // drop deleted ones
  for (const key of [...items.keys()]) {
    if (key.startsWith("g") && !seen.has(key)) {
      items.delete(key); selected.delete(key);
      URL.revokeObjectURL(thumbUrls.get(key) || ""); thumbUrls.delete(key);
    }
  }
  // render in order, reusing existing tiles
  const keys = rows.map((r) => `g${r.id}`);
  const existing = new Map([...evGrid.children].map((li) => [li.dataset.key, li]));
  keys.forEach((key) => evGrid.append(existing.get(key) || tile(key)));
  for (const [key, li] of existing) if (!seen.has(key)) li.remove();
  keys.forEach(paintTile);
  $("ev-empty").hidden = keys.length > 0;
  $("ev-all").hidden = !rows.some((r) => !r.sentAt);
  updateBar();
}

$("ev-all").addEventListener("click", () => {
  const unsent = [...items].filter(([k, it]) => it.kind === "gallery" && it.status === "ready").map(([k]) => k);
  const allOn = unsent.every((k) => selected.has(k));
  unsent.forEach((k) => (allOn ? selected.delete(k) : selected.add(k)));
  unsent.forEach(paintTile);
  $("ev-all").textContent = allOn ? "Select all" : "Select none";
  updateBar();
});

// ---- photos from the phone's library -------------------------------------------------
$("files").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";                         // let the same photo be picked again later
  if (!files.length) return;
  announce(`Adding ${plural(files.length, "photo")}…`);
  const sent = Photos.sentHashes();
  for (const file of files) {
    const key = `l${++libSeq}`;
    const it = { kind: "library", file, takenAt: file.lastModified || Date.now(), status: "preparing",
                 label: `Photo from your phone: ${file.name || "photo"}` };
    items.set(key, it);
    phGrid.append(tile(key));
    paintTile(key);
    try {
      it.hash = await Photos.fileHash(file);
      const bmp = await createImageBitmap(file);
      it.thumbUrl = URL.createObjectURL(await toJpeg(bmp, THUMB, 0.75));
      bmp.close?.();
      const im = document.querySelector(`.tile[data-key="${key}"] img`);
      im.src = it.thumbUrl; im.hidden = false;
      if (sent.has(it.hash)) it.status = "sent-before";
      else { it.status = "ready"; selected.add(key); }
    } catch {
      it.status = "unreadable";
    }
    paintTile(key);
  }
  const ok = [...items.values()].filter((i) => i.kind === "library" && i.status === "ready").length;
  announce(`${plural(ok, "photo")} from your phone ready to send.`);
  updateBar();
});

/** Decode/scale/encode to JPEG. Uses the background encoder when available. */
let encoder = null, encId = 0;
const waiters = new Map();
try {
  if (typeof OffscreenCanvas === "function" && "convertToBlob" in OffscreenCanvas.prototype) {
    encoder = new Worker("/encoder.js");
    encoder.onmessage = (e) => {
      const w = waiters.get(e.data.id); waiters.delete(e.data.id);
      e.data.error ? w.rej(new Error(e.data.error)) : w.res(e.data.blob);
    };
  }
} catch { encoder = null; }

async function toJpeg(bitmap, maxEdge = MAX_EDGE, quality = JPEG_QUALITY) {
  const s = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const width = Math.round(bitmap.width * s), height = Math.round(bitmap.height * s);
  const crop = { sx: 0, sy: 0, sw: bitmap.width, sh: bitmap.height };
  if (encoder && maxEdge === MAX_EDGE) {
    const id = ++encId;
    return new Promise((res, rej) => {
      waiters.set(id, { res, rej });
      encoder.postMessage({ id, bitmap, mirror: false, crop, width, height, rotate: 0, overlay: null, quality }, [bitmap]);
    });
  }
  const c = document.createElement("canvas");
  c.width = width; c.height = height;
  c.getContext("2d").drawImage(bitmap, 0, 0, width, height);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("encode failed"))), "image/jpeg", quality));
}

// ---- action bar -------------------------------------------------------------------------
function counts() {
  const sel = [...selected].map((k) => [k, items.get(k)]).filter(([, it]) => it);
  const sendable = sel.filter(([, it]) => it.status === "ready");
  const gallery = sel.filter(([, it]) => it.kind === "gallery");
  return { sel, sendable, gallery };
}

function updateBar() {
  const { sel, sendable, gallery } = counts();
  $("bar").hidden = items.size === 0;
  selCount.textContent = sel.length ? `${plural(sel.length, "photo")} selected` : "Nothing selected";
  sendBtn.textContent = sendable.length ? `Send ${sendable.length}` : "Send";
  sendBtn.setAttribute("aria-label", sendable.length
    ? `Send ${plural(sendable.length, "photo")} to Deanna and Rohan` : "Send to Deanna and Rohan");
  sendBtn.disabled = sendable.length === 0;
  saveBtn.disabled = gallery.length === 0;
  delBtn.disabled = sel.length === 0;
  disarmDelete();
}

sendBtn.addEventListener("click", async () => {
  const { sendable } = counts();
  if (!sendable.length) return;
  sendBtn.disabled = true;
  const galleryIds = [], library = [];
  for (const [key, it] of sendable) {
    selected.delete(key);
    if (it.kind === "gallery") { galleryIds.push(it.id); it.status = "queued"; paintTile(key); continue; }
    it.status = "preparing"; paintTile(key);
    try {
      const blob = await toJpeg(await createImageBitmap(it.file));
      library.push({ blob, hash: it.hash, takenAt: it.takenAt, ref: key });
      it.status = "queued";
    } catch { it.status = "unreadable"; }
    paintTile(key);
  }
  announce(`Sending ${plural(galleryIds.length + library.length, "photo")} to Deanna and Rohan.`);
  await Photos.send({ galleryIds, library });
  updateBar();
});

// Delete: event-camera photos are removed from this phone; picked phone photos just leave the list.
let deleteArmed = false, deleteTimer;
function disarmDelete() {
  deleteArmed = false; clearTimeout(deleteTimer);
  const { sel } = counts();
  delBtn.textContent = "Delete";
  delBtn.setAttribute("aria-label", sel.length ? `Delete ${plural(sel.length, "selected photo")}` : "Delete");
  delBtn.classList.remove("armed");
}
delBtn.addEventListener("click", async () => {
  const { sel, gallery } = counts();
  if (!sel.length) return;
  if (!deleteArmed && gallery.length) {
    // two taps: no browser dialog, and nothing is lost to a stray tap
    deleteArmed = true;
    delBtn.textContent = "Tap again";
    delBtn.setAttribute("aria-label", `Tap again to delete ${plural(gallery.length, "photo")} from this phone`);
    delBtn.classList.add("armed");
    announce(`Tap Delete again to remove ${plural(gallery.length, "photo")} from this phone.`);
    deleteTimer = setTimeout(disarmDelete, 4000);
    return;
  }
  for (const [key, it] of sel) {
    selected.delete(key);
    if (it.kind === "library") {
      items.delete(key);
      document.querySelector(`.tile[data-key="${key}"]`)?.remove();
      if (it.thumbUrl) URL.revokeObjectURL(it.thumbUrl);
    }
  }
  if (gallery.length) await Photos.galleryDelete(gallery.map(([, it]) => it.id));
  announce(`${plural(sel.length, "photo")} removed.`);
  await loadGallery();
});

// Save to phone: the share sheet ("Save image") where supported, otherwise downloads.
saveBtn.addEventListener("click", async () => {
  const { gallery } = counts();
  if (!gallery.length) return;
  const files = [];
  for (const [, it] of gallery) {
    const row = await Photos.galleryGet(it.id);
    if (row) files.push(new File([row.blob], `deanna-rohan-${row.takenAt}.jpg`, { type: "image/jpeg" }));
  }
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); return; }
    catch (err) { if (err?.name === "AbortError") return; }
  }
  for (const f of files) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(f);
    a.download = f.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
  announce(`${plural(files.length, "photo")} saved to your downloads.`);
});

// ---- full-size preview ---------------------------------------------------------------
const viewer = $("viewer"), vImg = $("v-img");
let vKey = null, vUrl = null, vDeleteArmed = false, vDeleteTimer;

/** Tiles in on-screen order (event camera first, then phone photos). */
const order = () => [...document.querySelectorAll(".tile")].map((li) => li.dataset.key).filter((k) => items.has(k));

async function openViewer(key) {
  if (!items.has(key)) return;
  vKey = key;
  const it = items.get(key);
  if (vUrl) URL.revokeObjectURL(vUrl);
  vUrl = null;
  vImg.src = it.thumbUrl || "";                      // instant, then swap in the full size
  vImg.alt = it.label;
  const keys = order(), i = keys.indexOf(key);
  $("v-caption").textContent = `${it.label} · ${i + 1} of ${keys.length}`;
  $("v-prev").disabled = i <= 0;
  $("v-next").disabled = i >= keys.length - 1;
  paintViewer();
  if (!viewer.open) viewer.showModal();
  if (it.kind === "gallery") {
    const row = await Photos.galleryGet(it.id);
    if (row && vKey === key) vImg.src = vUrl = URL.createObjectURL(row.blob);
  } else if (it.file && it.status !== "unreadable") {
    vImg.src = vUrl = URL.createObjectURL(it.file);
  }
}

function paintViewer() {
  const it = items.get(vKey);
  if (!it) return;
  const on = selected.has(vKey);
  const sel = $("v-select");
  const canSelect = it.status !== "unreadable";
  sel.hidden = !canSelect;
  sel.setAttribute("aria-pressed", String(on));
  sel.textContent = on ? "Selected ✓" : it.status === "ready" ? "Select to send" : "Select";
  $("v-status").textContent = STATUS[it.status] || "";
  disarmViewerDelete();
}

function step(dir) {
  const keys = order(), i = keys.indexOf(vKey) + dir;
  if (i >= 0 && i < keys.length) openViewer(keys[i]);
}

function closeViewer() {
  if (viewer.open) viewer.close();
}
viewer.addEventListener("close", () => {
  if (vUrl) URL.revokeObjectURL(vUrl);
  vUrl = null;
  document.querySelector(`.tile[data-key="${vKey}"] .view`)?.focus();
  if (location.hash === "#latest") history.replaceState(null, "", location.pathname + location.search);
});

$("v-close").addEventListener("click", closeViewer);
$("v-prev").addEventListener("click", () => step(-1));
$("v-next").addEventListener("click", () => step(1));
viewer.addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
  if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
});
// swipe between photos
let vSwipe = null;
vImg.addEventListener("pointerdown", (e) => { vSwipe = { x: e.clientX, y: e.clientY }; });
vImg.addEventListener("pointerup", (e) => {
  if (!vSwipe) return;
  const dx = e.clientX - vSwipe.x, dy = e.clientY - vSwipe.y;
  vSwipe = null;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
});

$("v-select").addEventListener("click", () => {
  selected.has(vKey) ? selected.delete(vKey) : selected.add(vKey);
  paintTile(vKey);
  paintViewer();
  updateBar();
  announce(selected.has(vKey) ? "Selected" : "Not selected");
});

function disarmViewerDelete() {
  vDeleteArmed = false; clearTimeout(vDeleteTimer);
  const it = items.get(vKey);
  const d = $("v-delete");
  d.textContent = it?.kind === "library" ? "Remove" : "Delete";
  d.setAttribute("aria-label", it?.kind === "library" ? "Remove this photo from the list" : "Delete this photo from your phone");
  d.classList.remove("armed");
}
$("v-delete").addEventListener("click", async () => {
  const it = items.get(vKey);
  if (!it) return;
  if (it.kind === "gallery" && !vDeleteArmed) {
    vDeleteArmed = true;
    const d = $("v-delete");
    d.textContent = "Tap again to delete";
    d.setAttribute("aria-label", "Tap again to delete this photo from your phone");
    d.classList.add("armed");
    announce("Tap again to delete this photo from your phone.");
    vDeleteTimer = setTimeout(disarmViewerDelete, 4000);
    return;
  }
  const keys = order(), i = keys.indexOf(vKey);
  const nextKey = keys[i + 1] ?? keys[i - 1] ?? null;
  const gone = vKey;
  selected.delete(gone);
  if (it.kind === "library") {
    items.delete(gone);
    document.querySelector(`.tile[data-key="${gone}"]`)?.remove();
    if (it.thumbUrl) URL.revokeObjectURL(it.thumbUrl);
  } else {
    await Photos.galleryDelete([it.id]);
    await loadGallery();
  }
  announce(it.kind === "library" ? "Removed from the list." : "Photo deleted.");
  updateBar();
  if (nextKey && items.has(nextKey)) openViewer(nextKey); else closeViewer();
});

// ---- upload progress ------------------------------------------------------------------------
Photos.on("status", (e) => {
  const { item, state } = e.detail;
  const key = item.galleryId ? `g${item.galleryId}` : item.ref;
  const it = items.get(key);
  if (it) { it.status = state === "retry" ? "retry" : state; paintTile(key); if (viewer.open && key === vKey) paintViewer(); }
  if (state === "expired") {
    announce("This link has expired. Please rescan the QR code at the venue.");
    $("pending").textContent = "This link has expired. Please rescan the QR code at the venue.";
    $("pending").hidden = false;
  }
  if (state === "sent") refreshPending();
});
Photos.on("change", () => { loadGallery(); refreshPending(); });
Photos.on("idle", () => { refreshPending(); });

let lastPending = 0;
async function refreshPending() {
  const n = (await Photos.queueAll()).length;
  const p = $("pending");
  if (n) { p.textContent = `${plural(n, "photo")} still sending. They'll finish when you have signal, even if you close this page.`; p.hidden = false; }
  else if (!p.textContent.includes("expired")) p.hidden = true;
  if (lastPending && !n) announce("All photos sent to Deanna and Rohan. Thank you!");
  lastPending = n;
}

// ---- boot ----------------------------------------------------------------------------------------
(function boot() {
  if (!Photos.EVENT || !Photos.TOKEN) { $("locked").hidden = false; return; }
  for (const a of document.querySelectorAll("[data-link]")) a.href = Photos.links[a.dataset.link];
  const name = $("uploader");
  name.value = Photos.uploader();
  name.addEventListener("input", () => Photos.setUploader(name.value));
  $("app").hidden = false;
  loadGallery().then(() => {
    const first = evGrid.querySelector(".tile");
    if (location.hash === "#latest" && first) openViewer(first.dataset.key);
  });
  refreshPending();
  Photos.pump();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
})();
