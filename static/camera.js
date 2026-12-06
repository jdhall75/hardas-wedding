// Event camera: full-screen viewfinder, phone-style shutter, flash / ring light,
// and an offline-safe upload queue (IndexedDB) so weak venue signal never loses a photo.
"use strict";

// ---- event + token (same storage keys as the seat finder) -------------------
const { EVENT, TOKEN } = Photos;   // read from the URL / storage in photos.js
// NOTE: the token stays in this page's URL on purpose: iOS home-screen apps get
// their own storage, so the installed app must be able to read it from start_url.

const MAX_EDGE = 4032;          // long edge of saved photos (12 MP class)
const JPEG_QUALITY = 0.9;

const $ = (id) => document.getElementById(id);
const video = $("viewfinder"), blinkEl = $("blink"), frameEl = $("frame"), overlayEl = $("overlay");
const shutter = $("shutter"), flipBtn = $("flip"), flashBtn = $("flash"), ringBtn = $("ring");
const thumbImg = $("thumb-img"), badge = $("queue"), toastEl = $("toast"), srEl = $("sr");
const sheet = $("sheet"), sheetText = $("sheet-text"), startBtn = $("start"), nameInput = $("uploader");

let stream = null, track = null, imageCapture = null, photoCaps = null, trackCaps = {};
let facing = "user";                       // always opens in selfie mode
let filter = FILTERS.some((f) => f.id === safeGet("camera.filter")) ? safeGet("camera.filter") : "none";
let flashOn = safeGet("camera.flash") === "1";
let ringOn = safeGet("camera.ring") !== "0";

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- PWA wiring ---------------------------------------------------------------
(function addManifest() {
  const link = document.createElement("link");
  link.rel = "manifest";
  link.href = `/api/manifest?e=${encodeURIComponent(EVENT)}&token=${encodeURIComponent(TOKEN)}`;
  document.head.append(link);
})();
// sw-update.js registers the service worker and reloads into a new deploy when it's safe

const isStandalone = matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches
  || navigator.standalone === true;
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

let deferredInstall = null;
addEventListener("beforeinstallprompt", (e) => {   // Android / desktop Chrome
  e.preventDefault();
  deferredInstall = e;
  $("install").hidden = false;
});
$("install").addEventListener("click", async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice.catch(() => {});
  deferredInstall = null;
  $("install").hidden = true;
});

// ---- toast --------------------------------------------------------------------
let toastTimer;
/** Tell screen-reader users (re-set so repeats are announced too). */
function announce(msg) {
  srEl.textContent = "";
  setTimeout(() => (srEl.textContent = msg), 50);
}
function toast(msg, ms = 2200) {
  announce(msg);
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), ms);
}

// ---- camera -------------------------------------------------------------------
function stopCamera() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = track = imageCapture = photoCaps = null;
}

/** Resolves once the viewfinder has real frames (after start or a camera switch). */
function waitForFrames(timeout = 4000) {
  if (video.readyState >= 2 && video.videoWidth > 0) return Promise.resolve();
  return new Promise((res, rej) => {
    const t = setTimeout(() => { cleanup(); rej(new Error("camera not ready")); }, timeout);
    const ok = () => { if (video.videoWidth > 0) { cleanup(); res(); } };
    const cleanup = () => { clearTimeout(t); video.removeEventListener("loadeddata", ok); video.removeEventListener("playing", ok); };
    video.addEventListener("loadeddata", ok);
    video.addEventListener("playing", ok);
  });
}

async function startCamera() {
  stopCamera();
  video.srcObject = null;
  const want = { facingMode: { ideal: facing }, width: { ideal: MAX_EDGE }, height: { ideal: 3024 } };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: want });
  } catch (err) {
    if (err.name === "OverconstrainedError") {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: facing } });
    } else throw err;
  }
  video.srcObject = stream;
  await video.play().catch(() => {});
  track = stream.getVideoTracks()[0];
  trackCaps = track.getCapabilities?.() ?? {};

  imageCapture = "ImageCapture" in window ? new ImageCapture(track) : null;
  photoCaps = null;
  if (imageCapture) {
    try { photoCaps = await imageCapture.getPhotoCapabilities(); } catch { photoCaps = null; }
  }
  applyModeUi();
}

/** Real flash: ImageCapture fill-light (Android Chrome) or the torch. iOS Safari exposes neither. */
const canFlash = () =>
  facing === "environment" && (!!trackCaps.torch || !!photoCaps?.fillLightMode?.includes("flash"));

function applyModeUi() {
  const front = facing === "user";
  video.classList.toggle("mirror", front);
  document.body.classList.toggle("ringlight", front && ringOn);
  ringBtn.hidden = !front;
  ringBtn.setAttribute("aria-pressed", String(ringOn));
  flashBtn.hidden = !canFlash();
  flashBtn.setAttribute("aria-pressed", String(flashOn));
  flashBtn.setAttribute("aria-label", flashOn ? "Flash on" : "Flash off");
}

async function hideFlipIfSingleCamera() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    flipBtn.hidden = cams.length < 2;
  } catch {}
}

// ---- capture pipeline: snap fast, encode in the background -------------------
// Snapping a frame (createImageBitmap) takes a few ms; JPEG-encoding 8 MP takes
// hundreds. Only the snap blocks the shutter; encoding runs in a Worker.

const canBitmap = typeof createImageBitmap === "function";
let encoder = null;
try {
  if (typeof OffscreenCanvas === "function" && "convertToBlob" in OffscreenCanvas.prototype) {
    encoder = new Worker("/encoder.js");
  }
} catch { encoder = null; }
let encId = 0;
const encWaiters = new Map();
encoder?.addEventListener("message", (e) => {
  const w = encWaiters.get(e.data.id); encWaiters.delete(e.data.id);
  if (!e.data.error) return w?.res({ blob: e.data.blob, thumb: e.data.thumb });
  const err = new Error(`encoder: ${e.data.error}`);
  err.frame = e.data.bitmap;                 // handed back so we can still save it another way
  w?.rej(err);
});

/** Send a phone-side error to the server logs (best effort, never throws). */
function reportError(where, err) {
  try {
    fetch(`/api/log?e=${encodeURIComponent(EVENT)}`, {
      method: "POST", keepalive: true,
      headers: { "x-guest-token": TOKEN, "content-type": "text/plain" },
      body: `${where}: ${err?.name || ""} ${err?.message || err}`.slice(0, 1500),
    }).catch(() => {});
  } catch {}
}

/** iPhone Safari caps total canvas memory: free a canvas's pixels as soon as we're done. */
const release = (c) => { if (c instanceof HTMLCanvasElement) { c.width = 0; c.height = 0; } };

/** Grab the current frame as fast as possible (ImageBitmap, or a canvas fallback). */
async function snapFrame() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) throw new Error("camera not ready");
  if (canBitmap) return createImageBitmap(video);
  const c = document.createElement("canvas");
  c.width = vw; c.height = vh;
  c.getContext("2d").drawImage(video, 0, 0);
  return c;
}

/** Center crop of a fw×fh picture to `aspect` (w/h): the part the viewfinder shows. */
function centerCrop(fw, fh, aspect) {
  let sw = fw, sh = fw / aspect;
  if (sh > fh) { sh = fh; sw = fh * aspect; }
  return { sx: (fw - sw) / 2, sy: (fh - sh) / 2, sw, sh };
}

/** Filter overlay at photo resolution, as an ImageBitmap (cached: same size every shot). */
let overlayCache = { key: "", bmp: null };
async function overlayBitmap(id, w, h) {
  if (id === "none") return null;
  const key = `${id}:${w}x${h}`;
  if (overlayCache.key === key) return overlayCache.bmp;
  await overlayFontsReady;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  drawOverlay(c.getContext("2d"), id, w, h);
  let bmp = c;
  if (canBitmap) { bmp = await createImageBitmap(c); release(c); }
  if (overlayCache.bmp && overlayCache.bmp !== bmp) { overlayCache.bmp.close?.(); release(overlayCache.bmp); }
  overlayCache = { key, bmp };
  return bmp;
}

/**
 * Frame -> JPEG blob: cropped to what the viewfinder showed, mirrored for selfies,
 * filter baked in. Encodes off-thread when possible.
 */
async function encodeFrame(frame, { mirror, aspect, filterId, rotate = 0 }) {
  const crop = centerCrop(frame.width, frame.height, aspect);
  const scale = Math.min(1, MAX_EDGE / Math.max(crop.sw, crop.sh));
  const width = Math.round(crop.sw * scale), height = Math.round(crop.sh * scale);
  const turned = Math.abs(rotate) === 90;
  const W = turned ? height : width, H = turned ? width : height;   // saved photo size
  const overlay = await overlayBitmap(filterId, W, H);
  if (encoder && frame instanceof ImageBitmap && (!overlay || overlay instanceof ImageBitmap)) {
    try {
      // The worker gets its own copy of the overlay, handed over (not cloned): Safari
      // refuses to clone an ImageBitmap into a worker, and the cached one stays here.
      const ov = overlay ? await createImageBitmap(overlay) : null;
      const id = ++encId;
      return await new Promise((res, rej) => {
        encWaiters.set(id, { res, rej });
        try {
          encoder.postMessage({ id, bitmap: frame, mirror, crop, width, height, rotate, overlay: ov, quality: JPEG_QUALITY },
                              ov ? [frame, ov] : [frame]);
        } catch (err) { encWaiters.delete(id); rej(err); }   // nothing was handed over: frame still ours
      });
    } catch (err) {
      reportError("encode-worker", err);
      if (err.frame) frame = err.frame;
      if (!frame || !frame.width) throw err;                 // frame is gone: nothing to fall back with
    }
  }
  // Main thread (older Safari, or the worker failed). If the phone is short on canvas
  // memory, try once more at a smaller size rather than lose the photo.
  try {
    return await encodeOnMain(frame, { mirror, crop, width, height, rotate, overlay });
  } catch (err) {
    reportError("encode-main", err);
    const s2 = Math.min(1, 2048 / Math.max(width, height));
    return encodeOnMain(frame, { mirror, crop, width: Math.round(width * s2), height: Math.round(height * s2), rotate, overlay });
  } finally {
    frame.close?.(); release(frame);
  }
}

async function encodeOnMain(frame, { mirror, crop, width, height, rotate, overlay }) {
  const turned = Math.abs(rotate) === 90;
  const W = turned ? height : width, H = turned ? width : height;
  const canvas = document.createElement("canvas");
  const small = document.createElement("canvas");
  try {
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(`no canvas context at ${W}x${H}`);
    ctx.save();
    ctx.translate(W / 2, H / 2);
    ctx.rotate((rotate * Math.PI) / 180);
    if (mirror) ctx.scale(-1, 1);
    ctx.drawImage(frame, crop.sx, crop.sy, crop.sw, crop.sh, -width / 2, -height / 2, width, height);
    ctx.restore();
    if (overlay) ctx.drawImage(overlay, 0, 0, W, H);
    const t = Math.min(1, 400 / Math.max(W, H));
    small.width = Math.round(W * t); small.height = Math.round(H * t);
    small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
    return { blob: await toJpeg(canvas), thumb: await toJpeg(small) };
  } finally {
    release(canvas); release(small);
  }
}

/** Tiny thumbnail straight from the frame: no full-size JPEG decode. */
function thumbFromFrame(frame, mirror) {
  const size = 104;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  const s = Math.max(size / frame.width, size / frame.height);
  const w = frame.width * s, h = frame.height * s;
  if (mirror) { ctx.translate(size, 0); ctx.scale(-1, 1); }
  ctx.drawImage(frame, (size - w) / 2, (size - h) / 2, w, h);
  thumbImg.src = c.toDataURL("image/jpeg", 0.7);
  thumbImg.hidden = false;
  release(c);
}

function toJpeg(canvas) {
  return new Promise((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error("encode failed"))), "image/jpeg", JPEG_QUALITY));
}

/** A finished photo from ImageCapture -> something encodeFrame can draw. */
async function decodeBlob(blob) {
  if (canBitmap) return createImageBitmap(blob);
  const img = new Image();
  img.src = URL.createObjectURL(blob);
  await img.decode();
  return img;
}

async function setTorch(on) {
  try { await track.applyConstraints({ advanced: [{ torch: on }] }); return true; } catch { return false; }
}

/** Returns { frame } to encode, or { blob } when the camera hands back a finished photo. */
async function captureWithFlash() {
  // Best: the camera's own flash, full sensor resolution (Android Chrome)
  if (photoCaps?.fillLightMode?.includes("flash")) {
    try { return { blob: await imageCapture.takePhoto({ fillLightMode: "flash" }) }; } catch {}
  }
  // Fallback: fire the torch, let exposure settle, snap the frame
  if (trackCaps.torch && (await setTorch(true))) {
    await sleep(300);
    try { return { frame: await snapFrame() }; } finally { setTorch(false); }
  }
  return { frame: await snapFrame() };
}

async function captureWithScreenLight() {
  // Front camera "flash": blast the whole screen white long enough for exposure, then snap
  blinkEl.classList.add("white");
  await new Promise(requestAnimationFrame);     // make sure white is actually on screen
  await sleep(150);
  try { return { frame: await snapFrame() }; } finally { blinkEl.classList.remove("white"); }
}

function shutterFeedback() {
  blinkEl.classList.remove("go"); void blinkEl.offsetWidth; blinkEl.classList.add("go");
  navigator.vibrate?.(15);
}

let processing = 0;   // shots snapped but not yet encoded + queued

let busy = false;
// Don't reload into a new version mid-shot or while a photo is still being saved (sw-update.js)
window.appBusy = () => busy || processing > 0;
async function takePhoto() {
  if (busy) return;
  busy = true;
  shutter.classList.add("pressed");
  const mirror = facing === "user";
  const cameraUsed = facing;
  const filterId = filter;
  const rotate = tilt;                       // phone held sideways -> save the photo upright
  const aspect = frameEl.clientWidth / frameEl.clientHeight || 3 / 4;   // what the viewfinder shows
  let shot;
  const plain = !(facing === "environment" && flashOn && canFlash()) && !(facing === "user" && ringOn);
  if (plain && track) shutterFeedback();    // before any await: feedback on the very next frame
  try {
    if (!track) await sleep(300);           // mid camera switch: give it a beat
    await waitForFrames();
    shot =
      facing === "environment" && flashOn && canFlash() ? await captureWithFlash()
      : facing === "user" && ringOn ? await captureWithScreenLight()
      : { frame: await snapFrame() };
    if (!plain || !track) shutterFeedback();
    announce("Photo taken");
  } catch (err) {
    console.warn(err);
    toast("Couldn't take that one. Try again.");
    return;
  } finally {
    shutter.classList.remove("pressed");
    busy = false;                           // ready for the next shot right away
  }

  // Background: encode + queue + upload (doesn't hold up the shutter)
  const takenAt = Date.now();
  processing++; refreshBadge();
  await new Promise(requestAnimationFrame);   // let the released shutter paint first
  try {
    const frame = shot.frame ?? (await decodeBlob(shot.blob));
    thumbFromFrame(frame, mirror);
    const { blob, thumb } = await encodeFrame(frame, { mirror, aspect, filterId, rotate });
    try {
      await Photos.galleryAdd({ blob, thumb, takenAt, camera: cameraUsed, filter: filterId });
    } catch (err) {
      err.message = `store: ${err.message}`;
      throw err;
    }
    firstSaveHint();
  } catch (err) {
    console.warn(err);
    reportError("save", err);
    toast("Couldn't save that one. Try again.");
  } finally {
    processing--; refreshBadge();
  }
}

// ---- photo count on the thumbnail (photos on this phone not yet sent) -------
async function refreshBadge() {
  const n = (await Photos.unsentCount().catch(() => 0)) + processing;
  badge.hidden = n === 0;
  badge.textContent = String(n);
  $("thumb").setAttribute("aria-label", n
    ? `Your photos: ${n} not sent yet. View, delete, or choose which to send.`
    : "Your photos. View, delete, or choose which to send.");
}
Photos.on("change", refreshBadge);

// ---- filters: picker, swipe, live preview ------------------------------------
const filtersEl = $("filters");
for (const f of FILTERS) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "chip";
  b.dataset.id = f.id;
  b.setAttribute("role", "radio");
  b.setAttribute("aria-label", f.label);
  b.innerHTML = `<span class="long">${f.label}</span><span class="short" aria-hidden="true">${f.short ?? f.label}</span>`;
  b.addEventListener("click", () => setFilter(f.id));
  filtersEl.append(b);
}
// Radio-group keyboard: arrow keys move between filters (one Tab stop for the group)
filtersEl.addEventListener("keydown", (e) => {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const i = FILTERS.findIndex((f) => f.id === filter);
  const next = FILTERS[(i + step + FILTERS.length) % FILTERS.length].id;
  setFilter(next);
  filtersEl.querySelector(`[data-id="${next}"]`).focus();
});

function setFilter(id) {
  filter = id;
  safeSet("camera.filter", id);
  for (const b of filtersEl.children) {
    b.setAttribute("aria-checked", String(b.dataset.id === id));
    b.tabIndex = b.dataset.id === id ? 0 : -1;
  }
  const label = FILTERS.find((f) => f.id === id)?.label;
  frameEl.setAttribute("aria-label", `Camera viewfinder, ${id === "none" ? "no filter" : `${label} filter`}. Swipe left or right to change the filter.`);
  filtersEl.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  drawPreview();
}

let previewQueued = false;
function drawPreview() {
  if (previewQueued) return;
  previewQueued = true;
  requestAnimationFrame(() => {
    previewQueued = false;
    const dpr = Math.min(devicePixelRatio || 1, 3);
    const w = Math.round(frameEl.clientWidth * dpr), h = Math.round(frameEl.clientHeight * dpr);
    if (!w || !h) return;
    if (overlayEl.width !== w || overlayEl.height !== h) { overlayEl.width = w; overlayEl.height = h; }
    const ctx = overlayEl.getContext("2d");
    if (!tilt) { drawOverlay(ctx, filter, w, h); return; }
    // Sideways: lay the filter out for the upright (landscape) photo, then turn it onto the screen
    const turned = Math.abs(tilt) === 90;
    const PW = turned ? h : w, PH = turned ? w : h;
    const tmp = document.createElement("canvas");
    tmp.width = PW; tmp.height = PH;
    drawOverlay(tmp.getContext("2d"), filter, PW, PH);
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate((-tilt * Math.PI) / 180);
    ctx.drawImage(tmp, -PW / 2, -PH / 2);
    ctx.restore();
  });
}

// ---- tilt: the layout stays put like the stock camera; icons and labels turn ----
// `tilt` is how far the phone is turned relative to the screen's own orientation:
// 0 upright, -90 turned left (shutter on the right), 90 turned right, 180 upside down.
// When the browser rotates the page itself (iOS, or no orientation lock), it cancels out
// to 0 and the landscape CSS layout takes over instead.
let tilt = 0, physical = 0;
const screenAngle = () => Number(screen.orientation?.angle ?? window.orientation ?? 0) || 0;
const norm = (a) => { a = ((a % 360) + 540) % 360 - 180; return a === -180 ? 180 : a; };

function applyTilt() {
  const next = norm(physical + screenAngle());
  if (next === tilt) return;
  tilt = next;
  document.documentElement.style.setProperty("--ui-rot", `${-tilt}deg`);
  document.body.classList.toggle("sideways", Math.abs(tilt) === 90);
  document.body.classList.toggle("upside-down", tilt === 180);
  drawPreview();
}

addEventListener("devicemotion", (e) => {
  const g = e.accelerationIncludingGravity;
  if (!g || g.x == null || g.y == null) return;
  const sign = isIOS ? -1 : 1;                       // iOS reports gravity with the opposite sign
  const x = g.x * sign, y = g.y * sign;
  if (Math.hypot(x, y) < 5) return;                  // lying flat: keep the last orientation
  const a = (Math.atan2(x, y) * 180) / Math.PI;      // 0 upright, 90 turned left, -90 turned right
  const snapped = Math.round(a / 90) * 90;
  if (Math.abs(a - snapped) > 30) return;            // in between: wait (hysteresis)
  physical = norm(-snapped);
  applyTilt();
});
screen.orientation?.addEventListener?.("change", applyTilt);
addEventListener("orientationchange", applyTilt);
new ResizeObserver(drawPreview).observe(frameEl);
overlayFontsReady.then(drawPreview);

// The hosts' names and the date on the filters (event-info.js)
const overlayFromEvent = (info) => { setOverlayEvent({ hosts: info?.hosts || info?.title || "", date: info?.date || "" }); drawPreview(); };
overlayFromEvent(EventInfo.info);
document.addEventListener("eventinfo", (e) => overlayFromEvent(e.detail));
EventInfo.load();

// Swipe left / right on the viewfinder to change filter, like the phone camera apps
let swipe = null;
frameEl.addEventListener("pointerdown", (e) => { swipe = { x: e.clientX, y: e.clientY }; });
frameEl.addEventListener("pointerup", (e) => {
  if (!swipe) return;
  // Swipe direction as the guest sees it (turn the screen vector by the phone's tilt)
  const sx = e.clientX - swipe.x, sy = e.clientY - swipe.y, r = (tilt * Math.PI) / 180;
  const dx = Math.round(sx * Math.cos(r) - sy * Math.sin(r)), dy = Math.round(sx * Math.sin(r) + sy * Math.cos(r));
  swipe = null;
  if (Math.abs(dx) < 50 || Math.abs(dy) > Math.abs(dx)) return;
  const i = FILTERS.findIndex((f) => f.id === filter);
  const next = FILTERS[(i + (dx < 0 ? 1 : -1) + FILTERS.length) % FILTERS.length];
  setFilter(next.id);
  toast(`${next.label}${next.id === "none" ? "" : " filter"}`, 900);
});
setFilter(filter);

// ---- controls -----------------------------------------------------------------
shutter.addEventListener("click", takePhoto);
addEventListener("keydown", (e) => {                     // volume keys aren't exposed; Space/Enter are
  if ((e.key === " " || e.key === "Enter") && sheet.hidden) { e.preventDefault(); takePhoto(); }
});

flipBtn.addEventListener("click", async () => {
  facing = facing === "user" ? "environment" : "user";
  try { await startCamera(); } catch (err) { showError(err); }
});

flashBtn.addEventListener("click", () => {
  flashOn = !flashOn;
  safeSet("camera.flash", flashOn ? "1" : "0");
  applyModeUi();
  toast(flashOn ? "Flash on" : "Flash off", 1000);
});

ringBtn.addEventListener("click", () => {
  ringOn = !ringOn;
  safeSet("camera.ring", ringOn ? "1" : "0");
  applyModeUi();
  toast(ringOn ? "Ring light on" : "Ring light off", 1000);
});

$("thumb").href = `${Photos.links.share}#latest`;
for (const a of document.querySelectorAll(".app-nav [data-link]")) a.href = Photos.links[a.dataset.link];   // opens on the newest photo

/** First photo ever: explain where it went. */
function firstSaveHint() {
  if (safeGet("camera.savedHint")) return;
  safeSet("camera.savedHint", "1");
  toast("Saved on your phone. Tap the photo to choose which ones to send.", 4500);
}

// Pause the camera in the background (battery; iOS also requires a restart)
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopCamera();
  else if (sheet.hidden) startCamera().catch(showError);
});

function showError(err) {
  console.warn(err);
  const denied = err?.name === "NotAllowedError" || err?.name === "SecurityError";
  sheetText.textContent = denied
    ? (isIOS
        ? "Camera access is off. Open Settings › Safari › Camera, choose Allow, then come back and tap below."
        : "Camera access is blocked. Tap the lock icon in the address bar, allow the camera, then tap below.")
    : "We couldn't open the camera. Tap below to try again.";
  nameInput.hidden = true;
  $("credit").hidden = true;
  document.querySelector('label[for="uploader"]').hidden = true;
  startBtn.textContent = "Try again";
  showSheet();
}

function showSheet() {
  sheet.hidden = false;
  document.body.classList.add("sheet-open");     // camera controls are unusable behind the dialog
  // Move focus into the dialog so screen readers read it and keyboards land on it
  requestAnimationFrame(() => (startBtn.hidden ? sheet.querySelector(".sheet-card") : startBtn).focus());
}

/** Name already saved on this phone: show it instead of asking again (with a way to change it). */
function showCredit(saved) {
  $("credit").hidden = !saved;
  $("credit-name").textContent = nameInput.value;
  nameInput.closest(".name-combo").hidden = saved;
  document.querySelector('label[for="uploader"]').hidden = saved;
}
$("credit-change").addEventListener("click", () => { showCredit(false); nameInput.focus(); nameInput.select(); });

async function begin() {
  safeSet("camera.uploader", nameInput.value.trim());
  safeSet("camera.started", "1");
  sheet.hidden = true;
  document.body.classList.remove("sheet-open");
  if (!isStandalone && document.documentElement.requestFullscreen && !isIOS) {
    document.documentElement.requestFullscreen({ navigationUI: "hide" })
      .then(() => screen.orientation?.lock?.("portrait"))
      .catch(() => {});
  }
  try {
    await startCamera();
    hideFlipIfSingleCamera();
  } catch (err) { showError(err); }
}
startBtn.addEventListener("click", begin);

// ---- boot ---------------------------------------------------------------------
(function boot() {
  refreshBadge();
  Photos.pump();                       // finish any sends started earlier
  if (!EVENT || !TOKEN) {
    sheetText.textContent = "Please scan the QR code at the venue to open the camera.";
    nameInput.hidden = true;
    document.querySelector('label[for="uploader"]').hidden = true;
    startBtn.hidden = true;
    showSheet();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    sheetText.textContent = "This browser can't open the camera. Try Safari on iPhone or Chrome on Android.";
    startBtn.hidden = true;
    showSheet();
    return;
  }
  nameInput.value = safeGet("camera.uploader") || "";
  NameCombo.attach(nameInput, { event: EVENT, token: TOKEN });
  showCredit(!!nameInput.value);
  $("ios-hint").hidden = !(isIOS && !isStandalone);
  if (safeGet("camera.started") && isStandalone) {
    // Installed app on a repeat launch: straight into the viewfinder
    begin();
  } else {
    showSheet();
  }
})();
