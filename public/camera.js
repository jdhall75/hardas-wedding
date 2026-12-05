// Event camera: full-screen viewfinder, phone-style shutter, flash / ring light,
// and an offline-safe upload queue (IndexedDB) so weak venue signal never loses a photo.
"use strict";

// ---- event + token (same storage keys as the seat finder) -------------------
const params = new URLSearchParams(location.search);
const EVENT = params.get("e") || safeGet("seating.lastEvent") || "";
const TOKEN_KEY = `seating.token.${EVENT || "_default"}`;
const TOKEN = params.get("token") || safeGet(TOKEN_KEY) || "";
if (EVENT) safeSet("seating.lastEvent", EVENT);
if (params.get("token")) safeSet(TOKEN_KEY, params.get("token"));
// NOTE: the token stays in this page's URL on purpose: iOS home-screen apps get
// their own storage, so the installed app must be able to read it from start_url.

const MAX_EDGE = 4032;          // long edge of saved photos (12 MP class)
const JPEG_QUALITY = 0.9;

const $ = (id) => document.getElementById(id);
const video = $("viewfinder"), blinkEl = $("blink");
const shutter = $("shutter"), flipBtn = $("flip"), flashBtn = $("flash"), ringBtn = $("ring");
const thumbImg = $("thumb-img"), badge = $("queue"), toastEl = $("toast");
const sheet = $("sheet"), sheetText = $("sheet-text"), startBtn = $("start"), nameInput = $("uploader");

let stream = null, track = null, imageCapture = null, photoCaps = null, trackCaps = {};
let facing = safeGet("camera.facing") || "environment";
let flashOn = safeGet("camera.flash") === "1";
let ringOn = safeGet("camera.ring") !== "0";
let uploadedCount = Number(safeGet(`camera.uploaded.${EVENT}`) || 0);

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
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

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
function toast(msg, ms = 2200) {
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
  e.data.error ? w?.rej(new Error(e.data.error)) : w?.res(e.data.blob);
});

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

/** Frame -> JPEG blob (scaled, mirrored for selfies). Off-thread when possible. */
function encodeFrame(frame, mirror) {
  if (encoder && frame instanceof ImageBitmap) {
    const id = ++encId;
    return new Promise((res, rej) => {
      encWaiters.set(id, { res, rej });
      encoder.postMessage({ id, bitmap: frame, mirror, maxEdge: MAX_EDGE, quality: JPEG_QUALITY }, [frame]);
    });
  }
  // Main-thread fallback (older Safari): still runs after the shutter has been released
  const fw = frame.width, fh = frame.height;
  const scale = Math.min(1, MAX_EDGE / Math.max(fw, fh));
  const w = Math.round(fw * scale), h = Math.round(fh * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (mirror) { ctx.translate(w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(frame, 0, 0, w, h);
  frame.close?.();
  return toJpeg(canvas);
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
}

function toJpeg(canvas) {
  return new Promise((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error("encode failed"))), "image/jpeg", JPEG_QUALITY));
}

async function ensureJpeg(blob) {
  if (blob.type === "image/jpeg") return blob;
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return toJpeg(c);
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
async function takePhoto() {
  if (busy) return;
  busy = true;
  shutter.classList.add("pressed");
  const mirror = facing === "user";
  const cameraUsed = facing;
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
    if (shot.frame) thumbFromFrame(shot.frame, mirror);
    const blob = shot.blob ? await ensureJpeg(shot.blob) : await encodeFrame(shot.frame, mirror);
    if (shot.blob) showThumbBlob(blob);
    await queueAdd({ blob, takenAt, camera: cameraUsed });
  } catch (err) {
    console.warn(err);
    toast("Couldn't save that one. Try again.");
  } finally {
    processing--; refreshBadge(); pump();
  }
}

let lastThumbUrl;
function showThumbBlob(blob) {
  if (lastThumbUrl) URL.revokeObjectURL(lastThumbUrl);
  lastThumbUrl = URL.createObjectURL(blob);
  thumbImg.src = lastThumbUrl;
  thumbImg.hidden = false;
}

// ---- upload queue (IndexedDB) -------------------------------------------------
let dbp;
function db() {
  return (dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open("event-camera", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("queue", { keyPath: "id", autoIncrement: true });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function store(mode) { return (await db()).transaction("queue", mode).objectStore("queue"); }
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

async function queueAdd(item) { return req((await store("readwrite")).add({ ...item, event: EVENT })); }
async function queueCount() { return req((await store("readonly")).count()); }
async function queueDelete(id) { return req((await store("readwrite")).delete(id)); }
async function queueFirst() {
  const s = await store("readonly");
  return new Promise((res, rej) => {
    const c = s.openCursor();
    c.onsuccess = () => res(c.result ? c.result.value : null);
    c.onerror = () => rej(c.error);
  });
}

async function refreshBadge() {
  const n = (await queueCount().catch(() => 0)) + processing;
  badge.hidden = n === 0 && uploadedCount === 0;
  badge.classList.toggle("done", n === 0);
  badge.textContent = n === 0 ? "✓" : String(n);
  badge.setAttribute("aria-label", n === 0 ? "All photos uploaded" : `${n} waiting to upload`);
}

let pumping = false, retryDelay = 2000, tokenRejected = false;
async function pump() {
  if (pumping || tokenRejected) return;
  pumping = true;
  try {
    for (;;) {
      const item = await queueFirst();
      if (!item) break;
      if (!navigator.onLine) { scheduleRetry(); break; }
      let res;
      try {
        res = await fetch(`/api/photos?e=${encodeURIComponent(item.event || EVENT)}`, {
          method: "POST",
          headers: {
            "content-type": "image/jpeg",
            "x-guest-token": TOKEN,
            "x-uploader": safeGet("camera.uploader") || "",
            "x-taken-at": String(item.takenAt),
            "x-camera": item.camera,
          },
          body: item.blob,
        });
      } catch { scheduleRetry(); break; }               // network blip: keep it queued

      if (res.status === 201) {
        await queueDelete(item.id);
        uploadedCount++; safeSet(`camera.uploaded.${EVENT}`, String(uploadedCount));
        retryDelay = 2000;
        refreshBadge();
      } else if (res.status === 403) {
        tokenRejected = true;
        toast("This camera link has expired. Please rescan the QR code.", 5000);
        break;
      } else if (res.status === 413 || res.status === 415) {
        await queueDelete(item.id);                      // can never succeed: drop it
        refreshBadge();
      } else { scheduleRetry(); break; }                 // 5xx etc.
    }
  } finally { pumping = false; }
}
let retryTimer;
function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(pump, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 60000);
}
addEventListener("online", () => { retryDelay = 2000; pump(); });

// ---- controls -----------------------------------------------------------------
shutter.addEventListener("click", takePhoto);
addEventListener("keydown", (e) => {                     // volume keys aren't exposed; Space/Enter are
  if ((e.key === " " || e.key === "Enter") && sheet.hidden) { e.preventDefault(); takePhoto(); }
});

flipBtn.addEventListener("click", async () => {
  facing = facing === "user" ? "environment" : "user";
  safeSet("camera.facing", facing);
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

$("thumb").addEventListener("click", async () => {
  const n = await queueCount().catch(() => 0);
  toast(n ? `${n} waiting to upload. They'll send when you have signal.`
          : `${uploadedCount} photo${uploadedCount === 1 ? "" : "s"} shared with Deanna & Rohan`, 3000);
});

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
  nameInput.parentElement && (nameInput.hidden = true);
  document.querySelector('label[for="uploader"]').hidden = true;
  startBtn.textContent = "Try again";
  sheet.hidden = false;
}

async function begin() {
  safeSet("camera.uploader", nameInput.value.trim());
  safeSet("camera.started", "1");
  sheet.hidden = true;
  if (!isStandalone && document.documentElement.requestFullscreen && !isIOS) {
    document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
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
  pump();
  if (!EVENT || !TOKEN) {
    sheetText.textContent = "Please scan the QR code at the venue to open the camera.";
    nameInput.hidden = true;
    document.querySelector('label[for="uploader"]').hidden = true;
    startBtn.hidden = true;
    sheet.hidden = false;
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    sheetText.textContent = "This browser can't open the camera. Try Safari on iPhone or Chrome on Android.";
    startBtn.hidden = true;
    sheet.hidden = false;
    return;
  }
  nameInput.value = safeGet("camera.uploader") || "";
  $("ios-hint").hidden = !(isIOS && !isStandalone);
  if (safeGet("camera.started") && isStandalone) {
    // Installed app on a repeat launch: straight into the viewfinder
    begin();
  } else {
    sheet.hidden = false;
  }
})();
