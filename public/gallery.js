// Shared photo grid + full-size viewer, used by the guests' share page and the admin page.
// The gallery owns the tiles, selection, viewer and two-tap buttons. Each page supplies
// its data and what its buttons do. Styles live in share.css.
//
//   const g = Gallery.create({ sr, tileStatus, selectable, viewerSelect, canSelect, isDone, loadThumb, loadFull,
//                              viewerStatus, selectLabel, actions, onSelect, onViewerClose });
//   g.add(key, item)  g.render(listEl, keys)  g.paint(key)  g.remove(key)  g.open(key)
//
// An item is any object with at least { label }, plus optionally { thumbUrl }.
"use strict";

const Gallery = (() => {
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const ARM_MS = 4000;
  let uid = 0;

  const VIEWER = `
    <dialog id="viewer" class="viewer" aria-labelledby="v-caption">
      <div class="v-top">
        <p id="v-caption" class="v-caption"></p>
        <button id="v-close" class="v-btn" type="button" aria-label="Close preview">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
        </button>
      </div>
      <div class="v-stage">
        <img id="v-img" alt="">
        <button id="v-prev" class="v-btn v-nav prev" type="button" aria-label="Previous photo">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <button id="v-next" class="v-btn v-nav next" type="button" aria-label="Next photo">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
        </button>
      </div>
      <div class="v-bottom">
        <p id="v-status" class="v-status"></p>
        <div class="v-actions"></div>
      </div>
    </dialog>`;

  function announcer(el) {
    return (msg) => { if (!el) return; el.textContent = ""; setTimeout(() => (el.textContent = msg), 50); };
  }

  /**
   * Two taps to confirm, with no browser dialog. The first tap arms the button (red, new text);
   * a second tap within 4 s runs it; otherwise it resets.
   *   when():  does this click need confirming? (false runs straight away)
   *   armed(): { text, aria?, prompt? } shown while armed
   *   reset(): restore the button's normal text
   *   run():   the action
   */
  function twoTap(btn, { when = () => true, armed, reset = () => {}, run, announce = () => {} }) {
    let timer = null;
    const disarm = () => {
      if (timer === null && !btn.classList.contains("armed")) return;
      clearTimeout(timer); timer = null;
      btn.classList.remove("armed");
      reset();
    };
    btn.addEventListener("click", () => {
      if (timer === null && when()) {
        const a = armed();
        btn.classList.add("armed");
        btn.textContent = a.text;
        if (a.aria) btn.setAttribute("aria-label", a.aria); else btn.removeAttribute("aria-label");
        if (a.prompt) announce(a.prompt);
        timer = setTimeout(disarm, ARM_MS);
        return;
      }
      clearTimeout(timer); timer = null;
      btn.classList.remove("armed");
      run();
    });
    return { disarm, get armed() { return timer !== null; } };
  }

  function create(opts = {}) {
    const {
      tileStatus = () => null,           // it -> {text, state} | string | null  (pill on the tile)
      selectable = true,                 // false: view-only (no tick boxes, no Select button)
      viewerSelect = selectable,         // false: tick boxes on the tiles, but no Select button in the viewer (it has its own buttons)
      canSelect = () => true,            // it -> bool
      isDone = () => false,              // it -> bool  (dimmed tile)
      loadThumb = null,                  // async it -> url   (lazy, when the tile scrolls into view)
      loadFull = null,                   // async it -> Blob | url  (viewer full size)
      viewerStatus = () => "",           // it -> text under the photo
      selectLabel = (it, on) => (on ? "Selected ✓" : "Select"),
      actions = [],                      // viewer buttons: {id, text, aria, cls?, hidden?, confirm?, run, advance?}
      onSelect = () => {},               // selection changed
      onViewerClose = () => {},
    } = opts;
    const announce = announcer(opts.sr);
    const items = new Map(), selected = new Set(), tiles = new Map();

    // ---- tiles ---------------------------------------------------------------------------
    const lazy = loadThumb && new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        lazy.unobserve(en.target);
        const key = en.target.dataset.key, it = items.get(key);
        if (it && !it.thumbUrl) loadThumb(it).then((u) => setThumb(key, u)).catch(() => {});
      }
    }, { rootMargin: "400px" });

    function make(key) {
      const it = items.get(key), n = ++uid;
      const li = document.createElement("li");
      li.className = "tile";
      li.dataset.key = key;
      li.innerHTML = `
        <button class="view" type="button" aria-describedby="gst-${n}"><img alt="" decoding="async"></button>
        ${selectable ? `<input type="checkbox" class="pick" id="gpk-${n}" aria-describedby="gst-${n}">
        <label for="gpk-${n}" class="tick-hit"><span class="tick" aria-hidden="true"></span></label>` : ""}
        <span class="status" id="gst-${n}"></span>`;
      const img = li.querySelector("img");
      if (it.thumbUrl) img.src = it.thumbUrl; else img.hidden = true;
      li.querySelector(".view").addEventListener("click", () => open(key));
      const box = li.querySelector(".pick");
      box?.addEventListener("change", () => {
        box.checked ? selected.add(key) : selected.delete(key);
        paint(key);
        onSelect();
      });
      tiles.set(key, li);
      if (lazy && !it.thumbUrl) lazy.observe(li);
      paint(key);
      return li;
    }

    function paint(key) {
      const it = items.get(key), li = tiles.get(key);
      if (!it || !li) return;
      li.querySelector(".view").setAttribute("aria-label", `View ${it.label}`);
      const box = li.querySelector(".pick");
      if (box) {
        box.setAttribute("aria-label", `Select ${it.label}`);
        box.disabled = !canSelect(it);
        if (box.disabled) selected.delete(key);
        box.checked = selected.has(key);
      }
      li.classList.toggle("on", !!box?.checked);
      li.classList.toggle("done", !!isDone(it));
      let st = tileStatus(it);
      if (typeof st === "string") st = { text: st };
      const pill = li.querySelector(".status");
      pill.textContent = st?.text || "";
      pill.hidden = !pill.textContent;
      if (st?.state) pill.dataset.state = st.state; else delete pill.dataset.state;
      if (viewer?.open && key === vKey) paintViewer();
    }

    function setThumb(key, url) {
      const it = items.get(key);
      if (!it) return;
      it.thumbUrl = url;
      const img = tiles.get(key)?.querySelector("img");
      if (img) { img.src = url; img.hidden = false; }
    }

    /** Put these keys into a list element in this order (existing tiles are moved, not rebuilt). */
    function render(listEl, keys) {
      for (const key of keys) if (items.has(key)) listEl.append(tiles.get(key) || make(key));
    }

    function remove(key) {
      const it = items.get(key);
      items.delete(key); selected.delete(key);
      tiles.get(key)?.remove(); tiles.delete(key);
      return it;
    }

    function clear() {
      for (const key of [...items.keys()]) remove(key);
      onSelect();
    }

    function setSelected(keys, on) {
      for (const k of keys) {
        const it = items.get(k);
        if (on && it && selectable && canSelect(it)) selected.add(k); else selected.delete(k);
        paint(k);
      }
      onSelect();
    }

    /** Keys in on-screen order. */
    const order = () => [...document.querySelectorAll(".tile")].map((li) => li.dataset.key).filter((k) => items.has(k));

    // ---- viewer ----------------------------------------------------------------------------
    if (!document.getElementById("viewer")) document.body.insertAdjacentHTML("beforeend", VIEWER);
    const viewer = document.getElementById("viewer"), vImg = document.getElementById("v-img");
    const $v = (id) => document.getElementById(id);
    let vKey = null, vUrl = null;

    // Page actions, then (if wanted) the built-in Select button. Buttons share the row equally;
    // a hidden one leaves no gap.
    const row = viewer.querySelector(".v-actions");
    row.style.gridAutoFlow = "column";
    row.style.gridAutoColumns = "1fr";
    const actionBtns = actions.map((a) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = `v-action ${a.cls || ""}`.trim(); b.id = a.id;
      row.append(b);
      const reset = () => { const it = items.get(vKey); if (it) labelAction(a, b, it); };
      const tap = twoTap(b, {
        when: () => !!(a.confirm && a.confirm(items.get(vKey))),
        armed: () => a.confirm(items.get(vKey)),
        reset, announce,
        run: async () => {
          const key = vKey, it = items.get(key);
          if (!it) return;
          const keys = order(), i = keys.indexOf(key);
          const nextKey = keys[i + 1] ?? keys[i - 1] ?? null;
          try { await a.run(it, key); } catch (err) { announce(err.message || "Something went wrong"); return; }
          if (a.advance && !items.has(key)) nextKey && items.has(nextKey) ? open(nextKey) : close();
          else reset();
        },
      });
      return { a, b, tap };
    });
    const selBtn = document.createElement("button");
    selBtn.type = "button"; selBtn.className = "v-action select"; selBtn.id = "v-select";
    if (viewerSelect) row.append(selBtn);

    function labelAction(a, b, it) {
      b.textContent = typeof a.text === "function" ? a.text(it) : a.text;
      const aria = typeof a.aria === "function" ? a.aria(it) : a.aria;
      if (aria) b.setAttribute("aria-label", aria); else b.removeAttribute("aria-label");
      b.hidden = !!a.hidden?.(it);
    }

    function paintViewer() {
      const it = items.get(vKey);
      if (!it) return;
      const on = selected.has(vKey);
      selBtn.hidden = !viewerSelect || !canSelect(it);
      selBtn.setAttribute("aria-pressed", String(on));
      selBtn.textContent = selectLabel(it, on);
      $v("v-status").textContent = viewerStatus(it) || "";
      for (const { a, b, tap } of actionBtns) { if (!tap.armed) labelAction(a, b, it); }
    }

    async function open(key) {
      const it = items.get(key);
      if (!it) return;
      vKey = key;
      for (const { tap } of actionBtns) tap.disarm();
      if (vUrl) URL.revokeObjectURL(vUrl);
      vUrl = null;
      if (it.thumbUrl) vImg.src = it.thumbUrl; else vImg.removeAttribute("src");   // instant, then full size
      vImg.alt = it.label;
      const keys = order(), i = keys.indexOf(key);
      $v("v-caption").textContent = `${it.label} · ${i + 1} of ${keys.length}`;
      $v("v-prev").disabled = i <= 0;
      $v("v-next").disabled = i >= keys.length - 1;
      paintViewer();
      if (!viewer.open) viewer.showModal();
      if (!loadFull) return;
      try {
        const full = await loadFull(it);
        if (vKey !== key || !full) return;
        if (full instanceof Blob) vImg.src = vUrl = URL.createObjectURL(full); else vImg.src = full;
      } catch {
        if (vKey === key) $v("v-status").textContent = "Couldn't load this photo";
      }
    }
    function close() { if (viewer.open) viewer.close(); }
    const step = (d) => { const k = order(), i = k.indexOf(vKey) + d; if (i >= 0 && i < k.length) open(k[i]); };

    viewer.addEventListener("close", () => {
      if (vUrl) URL.revokeObjectURL(vUrl);
      vUrl = null;
      tiles.get(vKey)?.querySelector(".view")?.focus();
      onViewerClose();
    });
    $v("v-close").addEventListener("click", close);
    $v("v-prev").addEventListener("click", () => step(-1));
    $v("v-next").addEventListener("click", () => step(1));
    viewer.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
      if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
    });
    let swipe = null;
    vImg.addEventListener("pointerdown", (e) => (swipe = { x: e.clientX, y: e.clientY }));
    vImg.addEventListener("pointerup", (e) => {
      if (!swipe) return;
      const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
      swipe = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
    });
    selBtn.addEventListener("click", () => {
      selected.has(vKey) ? selected.delete(vKey) : selected.add(vKey);
      paint(vKey); paintViewer(); onSelect();
      announce(selected.has(vKey) ? "Selected" : "Not selected");
    });

    return {
      items, selected, announce, order, open, close,
      add: (key, item) => { items.set(key, item); if (tiles.has(key)) paint(key); return item; },
      get: (key) => items.get(key),
      has: (key) => items.has(key),
      paint, setThumb, render, remove, clear, setSelected,
      get viewerOpen() { return viewer.open; },
      get viewerKey() { return vKey; },
    };
  }

  return { create, twoTap, plural };
})();
