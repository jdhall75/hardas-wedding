// Slideshow of the guest gallery: full screen, crossfading, newest photos shown first
// as they arrive. Used by kiosk tablets (inside the home page) and by /slideshow.
//   const s = Slideshow.create({ event, token }); document.body.append(s.el); s.start(); s.stop();
"use strict";

const Slideshow = (() => {
  const HOLD_MS = 7000, POLL_MS = 20000, MAX_PHOTOS = 300;

  function create({ event, token, caption }) {
    const enc = encodeURIComponent;
    const el = document.createElement("div");
    el.className = "slideshow";
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", "Slideshow of the guests' photos");
    el.innerHTML = `
      <img class="ss-a" alt="" decoding="async"><img class="ss-b" alt="" decoding="async">
      <div class="ss-cap"><span class="ss-names"></span><span class="ss-fn"></span></div>
      <p class="ss-empty" hidden>Photos from the event camera will appear here.</p>`;
    // the hosts' names (event-info.js), kept up to date
    const names = el.querySelector(".ss-names");
    const setCaption = () => { names.textContent = caption ?? (typeof EventInfo !== "undefined" ? EventInfo.hosts() : ""); };
    setCaption();
    document.addEventListener("eventinfo", setCaption);
    const [a, b] = el.querySelectorAll("img");
    const fnEl = el.querySelector(".ss-fn"), emptyEl = el.querySelector(".ss-empty");

    let ids = [], fresh = [], shown = new Set(), idx = 0, front = a, timer = null, pollTimer = null, newest = 0;
    let fns = [], running = false;
    const fnOf = new Map();
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

    async function api(path) {
      const r = await fetch(path, { headers: { "x-guest-token": token } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }

    async function loadAll() {
      try {
        const ev = await api(`/api/event?e=${enc(event)}`);
        fns = ev.functions;
        if (typeof EventInfo !== "undefined") EventInfo.use(ev);
      } catch {}
      let cursor = null, all = [];
      do {
        const j = await api(`/api/gallery?e=${enc(event)}${cursor ? `&cursor=${enc(cursor)}` : ""}`);
        all.push(...j.photos);
        cursor = j.cursor;
      } while (cursor && all.length < MAX_PHOTOS);
      for (const p of all) fnOf.set(p.id, p.f);
      ids = shuffle(all.map((p) => p.id));       // older photos in random order
      newest = Math.max(1, ...all.map((p) => p.at));
    }

    async function poll() {
      try {
        const j = await api(`/api/gallery?e=${enc(event)}&since=${newest}`);
        for (const p of j.photos.reverse()) {        // oldest of the new ones first
          if (fnOf.has(p.id)) continue;
          fnOf.set(p.id, p.f);
          fresh.push(p.id);
          newest = Math.max(newest, p.at);
        }
        if (fresh.length && !timer) next();          // was showing the empty message
      } catch {}
    }

    function shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
      return arr;
    }

    function pick() {
      if (fresh.length) {                            // brand-new photos jump the queue
        const id = fresh.shift();
        ids.splice(idx, 0, id);
        return id;
      }
      if (!ids.length) return null;
      if (idx >= ids.length) { idx = 0; shuffle(ids); }
      return ids[idx++];
    }

    async function next() {
      clearTimeout(timer); timer = null;
      if (!running) return;
      const id = pick();
      emptyEl.hidden = !!id;
      if (!id) return;
      const back = front === a ? b : a;
      back.src = `/api/img?e=${enc(event)}&id=${enc(id)}&size=f&token=${enc(token)}`;
      try { await back.decode(); } catch { timer = setTimeout(next, 1000); return; }   // hidden or deleted: skip
      if (!running) return;
      back.classList.add("on"); front.classList.remove("on");
      front = back;
      const name = fns.find((f) => f.id === fnOf.get(id))?.name || "";
      fnEl.textContent = name;
      shown.add(id);
      timer = setTimeout(next, HOLD_MS);
    }

    async function start() {
      if (running) return;
      running = true;
      el.hidden = false;
      el.classList.toggle("still", reduced);
      try { if (!ids.length) await loadAll(); } catch {}
      if (!running) return;
      next();
      pollTimer = setInterval(poll, POLL_MS);
    }
    function stop() {
      running = false;
      clearTimeout(timer); timer = null;
      clearInterval(pollTimer);
      el.hidden = true;
    }

    el.hidden = true;
    return { el, start, stop, get running() { return running; } };
  }

  return { create };
})();
