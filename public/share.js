// Share page: the guest picks which photos go to the couple.
//  - event-camera photos (stored on this phone by camera.js)
//  - photos from the phone's own library (file picker), converted to JPEG here,
//    which also strips location data and other camera metadata
"use strict";

const $ = (id) => document.getElementById(id);
const MAX_EDGE = 4032, JPEG_QUALITY = 0.9, THUMB = 400;

const evGrid = $("ev-grid"), phGrid = $("ph-grid");
const sendBtn = $("send"), saveBtn = $("save"), delBtn = $("delete");
const selCount = $("sel-count");
const { plural } = Gallery;
const timeLabel = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
let libSeq = 0;

// ---- status text shown on each tile --------------------------------------------
const STATUS = {
  ready: "", sent: "Sent", queued: "Waiting to send", sending: "Sending…", retry: "Waiting for signal",
  offline: "Waiting for signal", preparing: "Preparing…", "sent-before": "Already sent",
  unreadable: "Can't open this photo", rejected: "Couldn't send", expired: "Link expired",
};

/** Keys: "g<id>" event-camera photo, "l<n>" library photo picked this visit. */
const g = Gallery.create({
  sr: $("sr"),
  // A sent photo says when ("Sent 3:45 PM"); the record is kept on this phone with the photo.
  tileStatus: (it) => ({ text: it.status === "sent" && it.sentAt ? `Sent ${timeLabel(it.sentAt)}` : STATUS[it.status] || "", state: it.status }),
  canSelect: (it) => it.status !== "unreadable",
  isDone: (it) => it.status === "sent" || it.status === "sent-before",
  // In the preview there is no "select": the guest sends or deletes this photo right there.
  viewerSelect: false,
  viewerStatus: (it) =>
    it.status === "sent" && it.sentAt ? `Sent to Deanna & Rohan at ${timeLabel(it.sentAt)}`
    : it.status === "ready" && $("just-couple").checked ? "Will go only to Deanna & Rohan, not the guest gallery"
    : STATUS[it.status] || "",
  async loadFull(it) {
    if (it.kind === "gallery") return (await Photos.galleryGet(it.id))?.blob;
    return it.status !== "unreadable" ? it.file : null;
  },
  actions: [{
    id: "v-delete", advance: true,
    text: (it) => (it.kind === "library" ? "Remove" : "Delete"),
    aria: (it) => (it.kind === "library" ? "Remove this photo from the list" : "Delete this photo from your phone"),
    confirm: (it) => it.kind === "gallery" && {
      text: "Tap again to delete", aria: "Tap again to delete this photo from your phone",
      prompt: it.status === "sent"
        ? "Tap again to delete this photo from your phone. The copy you sent stays with Deanna and Rohan."
        : "Tap again to delete this photo from your phone.",
    },
    async run(it, key) {
      if (it.kind === "library") dropLibrary(key);
      else { await Photos.galleryDelete([it.id]); await loadGallery(); }
      g.announce(it.kind === "library" ? "Removed from the list." : "Photo deleted.");
      updateBar();
    },
  }, {
    // Send this photo now: one tap, no selecting. Hidden once it is sent, queued or can't be sent.
    id: "v-send", cls: "primary", text: "Send",
    aria: "Send this photo to Deanna and Rohan",
    hidden: (it) => it.status !== "ready",
    run: async (it, key) => { await sendKeys([key]); },
  }],
  onSelect: () => updateBar(),
  onViewerClose: () => {
    if (location.hash === "#latest") history.replaceState(null, "", location.pathname + location.search);
  },
});
const { items, selected, announce } = g;

function dropLibrary(key) {
  const it = g.remove(key);
  if (it?.thumbUrl) URL.revokeObjectURL(it.thumbUrl);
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
    g.add(key, {
      kind: "gallery", id: r.id, takenAt: r.takenAt, sentAt: r.sentAt || null, thumbUrl: thumbUrls.get(key), status,
      label: `Event camera photo ${rows.length - i}, taken at ${timeLabel(r.takenAt)}`,
    });
    if (r.sentAt) selected.delete(key);
  });
  // drop deleted ones
  for (const key of [...items.keys()]) {
    if (key.startsWith("g") && !seen.has(key)) {
      g.remove(key);
      URL.revokeObjectURL(thumbUrls.get(key) || ""); thumbUrls.delete(key);
    }
  }
  const keys = rows.map((r) => `g${r.id}`);
  g.render(evGrid, keys);
  $("ev-empty").hidden = keys.length > 0;
  $("ev-all").hidden = !rows.some((r) => !r.sentAt);
  updateBar();
}

$("ev-all").addEventListener("click", () => {
  const unsent = [...items].filter(([k, it]) => it.kind === "gallery" && it.status === "ready").map(([k]) => k);
  const allOn = unsent.every((k) => selected.has(k));
  g.setSelected(unsent, !allOn);
  $("ev-all").textContent = allOn ? "Select all" : "Select none";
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
    g.add(key, it);
    g.render(phGrid, [key]);
    try {
      it.hash = await Photos.fileHash(file);
      it.takenAt = (await Exif.fromFile(file)) ?? it.takenAt;   // when it was taken, for its album
      const bmp = await createImageBitmap(file);
      g.setThumb(key, URL.createObjectURL(await toJpeg(bmp, THUMB, 0.75)));
      bmp.close?.();
      if (sent.has(it.hash)) it.status = "sent-before";
      else { it.status = "ready"; selected.add(key); }
    } catch {
      it.status = "unreadable";
    }
    g.paint(key);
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
  delTap.disarm();
  labelDelete();
}

/**
 * Queue photos for sending (the viewer's Send button and the action bar's Send both come here).
 * Camera photos go as stored; phone-library photos are converted to JPEG first (which also drops
 * location data). Only photos that are "ready" are sent. Uploads then run in the background, one
 * at a time, and each photo's "Sent <time>" is recorded on this phone when its upload succeeds.
 */
async function sendKeys(keys) {
  const todo = keys.map((k) => [k, items.get(k)]).filter(([, it]) => it && it.status === "ready");
  if (!todo.length) return;
  const galleryIds = [], library = [];
  for (const [key, it] of todo) {
    selected.delete(key);
    if (it.kind === "gallery") { galleryIds.push(it.id); it.status = "queued"; g.paint(key); continue; }
    it.status = "preparing"; g.paint(key);
    try {
      const blob = await toJpeg(await createImageBitmap(it.file));
      library.push({ blob, hash: it.hash, takenAt: it.takenAt, ref: key });
      it.status = "queued";
    } catch { it.status = "unreadable"; }
    g.paint(key);
  }
  announce(`Sending ${plural(galleryIds.length + library.length, "photo")} to Deanna and Rohan.`);
  await Photos.send({ galleryIds, library, justCouple: $("just-couple").checked, album: Number($("album").value) || 0 });
  updateBar();
}

sendBtn.addEventListener("click", async () => {
  const { sendable } = counts();
  if (!sendable.length) return;
  sendBtn.disabled = true;
  await sendKeys(sendable.map(([key]) => key));
});

// Delete: event-camera photos are removed from this phone; picked phone photos just leave the list.
function labelDelete() {
  const { sel } = counts();
  delBtn.textContent = "Delete";
  delBtn.setAttribute("aria-label", sel.length ? `Delete ${plural(sel.length, "selected photo")}` : "Delete");
}
const delTap = Gallery.twoTap(delBtn, {
  announce,
  when: () => counts().gallery.length > 0,          // only photos stored on the phone need confirming
  armed: () => {
    const n = counts().gallery.length;
    return { text: "Tap again", aria: `Tap again to delete ${plural(n, "photo")} from this phone`,
             prompt: `Tap Delete again to remove ${plural(n, "photo")} from this phone.` };
  },
  reset: labelDelete,
  async run() {
    const { sel, gallery } = counts();
    if (!sel.length) return;
    for (const [key, it] of sel) { selected.delete(key); if (it.kind === "library") dropLibrary(key); }
    if (gallery.length) await Photos.galleryDelete(gallery.map(([, it]) => it.id));
    announce(`${plural(sel.length, "photo")} removed.`);
    await loadGallery();
  },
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

// ---- upload progress ------------------------------------------------------------------------
Photos.on("status", (e) => {
  const { item, state } = e.detail;
  const key = item.galleryId ? `g${item.galleryId}` : item.ref;
  const it = items.get(key);
  if (it) { it.status = state === "retry" ? "retry" : state; g.paint(key); }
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

// ---- album picker: for photos sent after the fact (or without a capture date) -----------
/**
 * "Find your seat" only matters around a seated function: show it when the function
 * going on now (the last to start) or the next one has seating. No schedule = show.
 */
function seatingNearby(fns, now = Date.now()) {
  if (!fns.length) return true;
  const cur = fns.filter((f) => f.startsAt <= now).pop();
  const next = fns.find((f) => f.startsAt > now);
  return !!(cur?.seating || next?.seating);
}

let schedule = null;
const applySchedule = () => { $("seat-nav").hidden = !!schedule && !seatingNearby(schedule.functions); };

async function loadSchedule() {
  try {
    const r = await fetch(`/api/event?e=${encodeURIComponent(Photos.EVENT)}`, { headers: { "x-guest-token": Photos.TOKEN } });
    if (!r.ok) throw new Error(r.status);
    schedule = await r.json();
  } catch { /* offline: keep the link, and photos go by when they were taken */ }
  applySchedule();
  if (!schedule || $("album").options.length > 1) return;
  const started = schedule.functions.filter((f) => f.startsAt <= Date.now() + 3600e3);
  if (!started.length) return;
  $("album").append(...started.map((f) => new Option(f.name, String(f.id))));
  $("album-field").hidden = false;
}

// A page left open moves on with the schedule
setInterval(applySchedule, 60e3);

// ---- boot ----------------------------------------------------------------------------------------
(function boot() {
  if (!Photos.EVENT || !Photos.TOKEN) { $("locked").hidden = false; return; }
  for (const a of document.querySelectorAll("[data-link]")) a.href = Photos.links[a.dataset.link];
  const name = $("uploader");
  name.value = Photos.uploader();
  name.addEventListener("input", () => Photos.setUploader(name.value));
  NameCombo.attach(name, { event: Photos.EVENT, token: Photos.TOKEN, onPick: (v) => Photos.setUploader(v) });
  $("app").hidden = false;
  loadSchedule();
  loadGallery().then(() => {
    const first = evGrid.querySelector(".tile");
    if (location.hash === "#latest" && first) g.open(first.dataset.key);
  });
  refreshPending();
  Photos.pump();
  // sw-update.js: no reload into a new version while photos are picked or one is open
  window.appBusy = () => g.selected.size > 0 || g.viewerOpen;
})();
