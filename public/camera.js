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

/** Current frame -> JPEG, mirrored for the front camera (matches what they saw). */
async function grabFrame() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) throw new Error("camera not ready");
  const scale = Math.min(1, MAX_EDGE / Math.max(vw, vh));
  const w = Math.round(vw * scale), h = Math.round(vh * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (facing === "user") { ctx.translate(w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(video, 0, 0, w, h);
  return toJpeg(canvas);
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

async function captureWithFlash() {
  // Best: the camera's own flash, full sensor resolution (Android Chrome)
  if (photoCaps?.fillLightMode?.includes("flash")) {
    try { return await ensureJpeg(await imageCapture.takePhoto({ fillLightMode: "flash" })); } catch {}
  }
  // Fallback: fire the torch, let exposure settle, grab the frame
  if (trackCaps.torch && (await setTorch(true))) {
    await sleep(450);
    try { return await grabFrame(); } finally { await setTorch(false); }
  }
  return grabFrame();
}

async function captureWithScreenLight() {
  // Front camera "flash": blast the whole screen white, then grab
  blinkEl.classList.add("white");
  await sleep(220);
  try { return await grabFrame(); } finally { blinkEl.classList.remove("white"); }
}

let busy = false;
async function takePhoto() {
  if (busy) return;
  busy = true;
  shutter.classList.add("pressed");
  try {
    if (!track) await sleep(300);           // mid camera switch: give it a beat
    await waitForFrames();
    const takenAt = Date.now();
    const blob =
      facing === "environment" && flashOn && canFlash() ? await captureWithFlash()
      : facing === "user" && ringOn ? await captureWithScreenLight()
      : await grabFrame();
    blinkEl.classList.remove("go"); void blinkEl.offsetWidth; blinkEl.classList.add("go");
    navigator.vibrate?.(15);
    showThumb(blob);
    await queueAdd({ blob, takenAt, camera: facing });
    refreshBadge();
    pump();
  } catch (err) {
    console.warn(err);
    toast("Couldn't take that one. Try again.");
  } finally {
    shutter.classList.remove("pressed");
    busy = false;
  }
}

let lastThumbUrl;
function showThumb(blob) {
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
  const n = await queueCount().catch(() => 0);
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
