// Seating finder frontend: autocomplete combobox + result card.
// Event slug comes from the QR URL:  https://seats.example.com/?e=smith-jones-2027
"use strict";

const params = new URLSearchParams(location.search);
const EVENT = params.get("e") ?? "";
// Hostlane: the bare site (no event in the link) is for hosts, not guests. Until there's a
// home page, send them to sign in or create an account.
if (!EVENT && !params.has("token")) location.replace("/admin");
const TOKEN_KEY = `seating.token.${EVENT || "_default"}`;

/** Token from the QR link; remembered so a refresh (or a stripped URL) still works. */
const TOKEN = (() => {
  const fromUrl = params.get("token");
  if (fromUrl) {
    try { localStorage.setItem(TOKEN_KEY, fromUrl); } catch {}
    // Drop it from the address bar so it isn't shared by a casual copy/screenshot
    params.delete("token");
    const qs = params.toString();
    history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : ""));
    return fromUrl;
  }
  try { return localStorage.getItem(TOKEN_KEY) ?? ""; } catch { return ""; }
})();

const API_HEADERS = { "x-guest-token": TOKEN };
let FUNCTION_ID = 0;   // which function's seating chart to search (0 = the main list)
const MIN_CHARS = 2;
const DEBOUNCE_MS = 150;

const $ = (id) => document.getElementById(id);
const input = $("name-input");
const list = $("suggestions");
const combo = document.querySelector(".combo");
const result = $("result");
const help = $("help");
result.prepend(SeatView.card());   // seat-view.js: the same card the admin preview shows

let items = [];
let activeIndex = -1;
let inflight = null;
let lastQuery = "";

const enc = encodeURIComponent;

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

async function fetchSuggestions(q) {
  inflight?.abort();
  inflight = new AbortController();
  try {
    const res = await fetch(`/api/search?e=${enc(EVENT)}&q=${enc(q)}&f=${FUNCTION_ID}`, {
      signal: inflight.signal,
      headers: API_HEADERS,
    });
    if (res.status === 403) { lockOut(); return []; }
    if (!res.ok) return [];
    return (await res.json()).results ?? [];
  } catch (err) {
    if (err.name !== "AbortError") console.warn("search failed", err);
    return null; // null = aborted/failed; leave current list alone
  }
}

function renderSuggestions(results, q) {
  items = results;
  activeIndex = -1;
  list.replaceChildren();
  input.removeAttribute("aria-activedescendant");

  list.append(...results.map((g, i) => SeatView.option(g, q, i)));

  const open = results.length > 0;
  list.hidden = !open;
  input.setAttribute("aria-expanded", String(open));
  help.hidden = !(q.replace(/\s/g, "").length >= MIN_CHARS && !open);
}

function closeList() {
  list.hidden = true;
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
  activeIndex = -1;
}

function setActive(i) {
  const opts = list.querySelectorAll('[role="option"]');
  if (!opts.length) return;
  activeIndex = (i + opts.length) % opts.length;
  opts.forEach((o, j) => o.setAttribute("aria-selected", String(j === activeIndex)));
  const el = opts[activeIndex];
  input.setAttribute("aria-activedescendant", el.id);
  el.scrollIntoView({ block: "nearest" });
}

function onKeyDown(e) {
  switch (e.key) {
    case "ArrowDown":
      e.preventDefault();
      if (list.hidden && items.length) { list.hidden = false; input.setAttribute("aria-expanded", "true"); }
      setActive(activeIndex + 1);
      break;
    case "ArrowUp":
      e.preventDefault();
      setActive(activeIndex - 1);
      break;
    case "Enter": {
      e.preventDefault();
      // Enter with one match (or a highlighted one) selects it
      const idx = activeIndex >= 0 ? activeIndex : items.length === 1 ? 0 : -1;
      if (idx >= 0) selectGuest(items[idx].id);
      break;
    }
    case "Escape":
      closeList();
      break;
  }
}

async function selectGuest(id) {
  closeList();
  input.blur(); // drop the on-screen keyboard
  try {
    const res = await fetch(`/api/guest/${id}?e=${enc(EVENT)}`, { headers: API_HEADERS });
    if (res.status === 403) return lockOut();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showResult(await res.json());
  } catch (err) {
    console.warn("lookup failed", err);
    help.hidden = false;
  }
}

function showResult(g) {
  SeatView.fill(result, g);

  combo.hidden = true;
  help.hidden = true;
  result.hidden = false;
  result.focus();
  try {
    if (!(typeof Kiosk !== "undefined" && Kiosk.on) && !localStorage.getItem("camera.uploader")) localStorage.setItem("camera.uploader", g.name);
  } catch {}
  document.dispatchEvent(new CustomEvent("seat:shown"));
}

function reset() {
  if (document.body.dataset.mode === "photos") return;
  input.value = "";
  lastQuery = "";
  renderSuggestions([], "");
  closeList();
  result.hidden = true;
  combo.hidden = false;
  input.focus();
}

// --- wiring ---------------------------------------------------------------

const onInput = debounce(async () => {
  const q = input.value.trim();
  if (q === lastQuery) return;
  lastQuery = q;
  if (q.replace(/\s/g, "").length < MIN_CHARS) {
    renderSuggestions([], q);
    return;
  }
  const results = await fetchSuggestions(q);
  if (results !== null && input.value.trim() === q) renderSuggestions(results, q);
}, DEBOUNCE_MS);

input.addEventListener("input", onInput);
input.addEventListener("keydown", onKeyDown);
input.addEventListener("blur", () => setTimeout(closeList, 150));
input.addEventListener("focus", () => {
  if (items.length && result.hidden) { list.hidden = false; input.setAttribute("aria-expanded", "true"); }
});

// pointerdown (not click) so the tap registers before the input's blur closes the list
list.addEventListener("pointerdown", (e) => {
  const li = e.target.closest('[role="option"]');
  if (!li) return;
  e.preventDefault();
  selectGuest(items[Number(li.dataset.index)].id);
});

$("reset").addEventListener("click", reset);

/** No/invalid token: hide search and ask them to scan the venue QR code. */
function lockOut() {
  try { localStorage.removeItem(TOKEN_KEY); } catch {}
  $("photo-links").hidden = true;
  closeList();
  combo.hidden = true;
  result.hidden = true;
  help.textContent = "Please scan the QR code at the venue to find your seat.";
  help.hidden = false;
}

// With no ?e= the server falls back to DEFAULT_EVENT (if configured).
if (!TOKEN) lockOut();
else {
  const q = `e=${enc(EVENT)}&token=${enc(TOKEN)}`;
  $("camera-link").href = `/camera?${q}`;
  $("share-link").href = `/share?${q}`;
  $("gallery-link").href = `/gallery?${q}`;
  $("photo-links").hidden = false;
  try { localStorage.setItem("seating.lastEvent", EVENT); } catch {}
  loadSchedule();
}

// sw-update.js: never reload into a new version mid-search, on a result, or on a kiosk tablet
// (a reload would drop its full screen until someone taps)
window.appBusy = () => !!input.value.trim() || !result.hidden || document.body.classList.contains("kiosk");

// --- multi-day schedule ------------------------------------------------------
// The page follows the schedule: seat search while the current function has
// seating, photos otherwise. "Current" = the last one to start (or the first,
// before anything has started). No schedule = always seat search.

let schedule = null, scheduleFetched = 0;

function currentFunction(fns, now = Date.now()) {
  if (!fns.length) return null;
  let cur = fns[0];
  for (const f of fns) if (f.startsAt <= now) cur = f;
  return cur;
}

function applySchedule() {
  if (!schedule) return;
  const cur = currentFunction(schedule.functions);
  const seating = !cur || cur.seating;
  const mode = seating ? "seating" : "photos";
  const changed = document.body.dataset.mode !== mode || FUNCTION_ID !== (seating && cur ? cur.id : 0);
  FUNCTION_ID = seating && cur ? cur.id : 0;
  document.body.dataset.mode = mode;
  const now = $("fn-now");
  now.textContent = cur ? cur.name : "";
  now.hidden = !cur;
  $("gallery-link").hidden = !schedule.galleryOpen;
  if (changed) {
    if (!seating) { closeList(); result.hidden = true; help.hidden = true; combo.hidden = true; }
    else if (result.hidden) combo.hidden = false;
    input.value = ""; lastQuery = ""; renderSuggestions([], "");
  }
  document.dispatchEvent(new CustomEvent("schedule:change", { detail: { fn: cur, seating, galleryOpen: schedule.galleryOpen } }));
}

async function loadSchedule() {
  try {
    const res = await fetch(`/api/event?e=${enc(EVENT)}`, { headers: API_HEADERS });
    if (res.status === 403) return lockOut();
    if (!res.ok) return;
    schedule = await res.json();
    EventInfo.use(schedule);
    scheduleFetched = Date.now();
    applySchedule();
  } catch (err) { console.warn("schedule failed", err); }
}

// Pages left open (and kiosk tablets) move on to the next function by themselves
setInterval(() => {
  if (!TOKEN) return;
  if (Date.now() - scheduleFetched > 10 * 60e3) loadSchedule(); else applySchedule();
}, 30e3);
document.addEventListener("visibilitychange", () => { if (!document.hidden && TOKEN) loadSchedule(); });
