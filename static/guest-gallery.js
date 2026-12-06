// Guest gallery: everyone's photos from the wedding, newest first, grouped by function.
// No names or times. Tap to view, Save to keep a copy. New photos appear as they're sent.
"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const { EVENT, TOKEN, links } = Photos;
  const enc = encodeURIComponent;
  const grid = $("grid"), tabs = $("fn-tabs"), pill = $("new-pill");
  const POLL_MS = 20000;

  for (const a of document.querySelectorAll("[data-link]")) a.href = links[a.dataset.link];
  if (!EVENT || !TOKEN) { $("locked").hidden = false; return; }

  const img = (id, size) => `/api/img?e=${enc(EVENT)}&id=${enc(id)}&size=${size}&token=${enc(TOKEN)}`;
  let fns = [], fnId = 0, cursor = null, loading = false, newest = 0, pending = [];
  const fnName = (id) => fns.find((f) => f.id === id)?.name;

  // Full-size photos are fetched as blobs so Save can hand the file straight to the share sheet
  // (Safari drops the tap's permission if Save has to wait for a download first).
  const full = new Map();
  async function fullBlob(p) {
    if (full.has(p.id)) return full.get(p.id);
    const r = await fetch(img(p.id, "f"));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const b = await r.blob();
    full.set(p.id, b);
    if (full.size > 6) full.delete(full.keys().next().value);       // keep memory small on phones
    return b;
  }

  async function save(p) {
    const blob = full.get(p.id) || (await fullBlob(p));
    const file = new File([blob], `${EventInfo.slug()}-${p.id}.jpg`, { type: "image/jpeg" });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; }
      catch (err) { if (err.name === "AbortError") return; }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = file.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    g.announce("Photo saved.");
  }

  const g = Gallery.create({
    sr: $("sr"),
    selectable: false,
    loadThumb: async (p) => img(p.id, "t"),
    loadFull: (p) => fullBlob(p),
    actions: [
      { id: "v-save", text: "Save to my phone",
        run: (p) => save(p).catch(() => g.announce("Couldn't save that photo. Try again.")) },
    ],
  });

  window.appBusy = () => g.viewerOpen;           // sw-update.js: not while a photo is open

  const labelFor = (p) => (fnName(p.f) ? `Photo from the ${fnName(p.f)}` : "Event photo");
  function add(photos) {
    for (const p of photos) g.add(p.id, { ...p, label: labelFor(p) });
    newest = Math.max(newest, ...photos.map((p) => p.at));
  }

  async function api(path) {
    const r = await fetch(path, { headers: { "x-guest-token": TOKEN } });
    if (r.status === 403) { $("app").hidden = true; $("locked").hidden = false; throw new Error("locked"); }
    if (r.status === 410) { $("app").hidden = true; $("closed").hidden = false; throw new Error("closed"); }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  const galleryUrl = (extra = "") => `/api/gallery?e=${enc(EVENT)}${fnId ? `&f=${fnId}` : ""}${extra}`;

  async function page(reset) {
    if (loading) return;
    loading = true;
    try {
      if (reset) { g.clear(); cursor = null; newest = 0; pending = []; pill.hidden = true; }
      const j = await api(galleryUrl(cursor ? `&cursor=${enc(cursor)}` : ""));
      add(j.photos);
      g.render(grid, j.photos.map((p) => p.id));
      cursor = j.cursor;
      newest ||= 1;                      // empty so far: anything sent from now on is new
      $("empty").hidden = g.items.size > 0;
    } catch {} finally { loading = false; }
  }

  // ---- new photos: shown straight away at the top of the page, otherwise behind a pill ----
  async function poll() {
    if (document.hidden || loading || !newest) return;
    try {
      const j = await api(galleryUrl(`&since=${newest}`));
      const fresh = j.photos.filter((p) => !g.has(p.id) && !pending.some((q) => q.id === p.id));
      if (!fresh.length) return;
      pending = [...fresh, ...pending];
      newest = Math.max(newest, ...fresh.map((p) => p.at));
      if (scrollY < 200 && !g.viewerOpen) showPending();
      else {
        pill.textContent = pending.length === 1 ? "1 new photo ↑" : `${pending.length} new photos ↑`;
        pill.hidden = false;
      }
    } catch {}
  }
  function showPending() {
    if (!pending.length) return;
    add(pending);
    const ids = pending.map((p) => p.id);
    g.render(grid, ids);
    for (const id of [...ids].reverse()) grid.prepend(grid.querySelector(`li[data-key="${id}"]`));
    g.announce(ids.length === 1 ? "1 new photo." : `${ids.length} new photos.`);
    pending = [];
    pill.hidden = true;
    $("empty").hidden = true;
  }
  pill.addEventListener("click", () => { showPending(); scrollTo({ top: 0, behavior: "smooth" }); });
  setInterval(poll, POLL_MS);
  document.addEventListener("visibilitychange", poll);

  // ---- endless scroll (the sentinel sits under the grid) ----
  new IntersectionObserver((en) => { if (en[0].isIntersecting && cursor) page(false); }, { rootMargin: "600px" })
    .observe($("more-sentinel"));

  // ---- function tabs ----
  function renderTabs() {
    const started = fns.filter((f) => f.startsAt <= Date.now() + 3600e3);
    tabs.hidden = started.length < 2;
    tabs.replaceChildren(...[{ id: 0, name: "All" }, ...started].map((f) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = f.name;
      b.setAttribute("aria-pressed", String(f.id === fnId));
      b.addEventListener("click", () => {
        if (f.id === fnId) return;
        fnId = f.id;
        for (const x of tabs.children) x.setAttribute("aria-pressed", String(x === b));
        page(true);
      });
      return b;
    }));
  }

  (async () => {
    try {
      const ev = await api(`/api/event?e=${enc(EVENT)}`);
      EventInfo.use(ev);
      if (!ev.galleryOpen) { $("closed").hidden = false; return; }
      fns = ev.functions;
    } catch { return; }
    $("app").hidden = false;
    renderTabs();
    page(true);
  })();
})();
