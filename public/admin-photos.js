// Admin photos: the same select / preview / act pattern as the guests' share page.
// Tap a photo to see it full size; tap the circle to select. Download the selection
// as one zip, or delete it (two taps). Uses $, call, ev, auth and show from admin.html.
"use strict";

const P = (() => {
  const grid = $("grid"), bar = $("bar"), selCount = $("sel-count");
  const dlBtn = $("a-download"), delBtn = $("a-delete"), allBtn = $("sel-all"), srEl = $("sr");
  const photos = new Map();          // key -> {key, uploader, takenAt, source, url?}
  const selected = new Set();
  let cursor = null;

  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const timeOf = (p) => new Date(p.takenAt || p.uploaded);
  const caption = (p) => [p.uploader, timeOf(p).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })].filter(Boolean).join(" · ");
  const label = (p) => `Photo${p.uploader ? ` by ${p.uploader}` : ""}, taken at ${timeOf(p).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  function announce(msg) { srEl.textContent = ""; setTimeout(() => (srEl.textContent = msg), 50); }

  // ---- loading images (they need the admin header, so fetch as blobs when visible) ----
  const blobs = new Map();           // key -> Blob, for tiles already loaded
  async function photoBlob(key, keep = true) {        // keep=false for bulk saves: don't hold them all in memory
    if (blobs.has(key)) return blobs.get(key);
    const r = await fetch(`/api/admin/photo?e=${encodeURIComponent(ev())}&key=${encodeURIComponent(key)}`, { headers: auth() });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const b = await r.blob();
    if (keep) blobs.set(key, b);
    return b;
  }
  async function urlFor(key) {
    const p = photos.get(key);
    if (!p.url) p.url = URL.createObjectURL(await photoBlob(key));
    return p.url;
  }
  const seen = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      seen.unobserve(en.target);
      const img = en.target;
      urlFor(img.dataset.key).then((u) => (img.src = u)).catch(() => (img.alt = "Couldn't load this photo"));
    }
  }, { rootMargin: "400px" });

  // ---- tiles -------------------------------------------------------------------------------
  function tile(p) {
    const li = document.createElement("li");
    li.className = "tile";
    li.dataset.key = p.key;
    const id = `pick-${p.key.replace(/[^a-z0-9]/gi, "")}`;
    li.innerHTML = `
      <button class="view" type="button"><img alt="" decoding="async"></button>
      <input type="checkbox" class="pick" id="${id}">
      <label for="${id}" class="tick-hit"><span class="tick" aria-hidden="true"></span></label>
      <span class="status info"></span>`;
    const img = li.querySelector("img");
    img.dataset.key = p.key;
    li.querySelector(".view").setAttribute("aria-label", `View ${label(p)}`);
    li.querySelector(".view").addEventListener("click", () => openViewer(p.key));
    const box = li.querySelector(".pick");
    box.setAttribute("aria-label", `Select ${label(p)}`);
    box.addEventListener("change", () => { box.checked ? selected.add(p.key) : selected.delete(p.key); paint(p.key); updateBar(); });
    li.querySelector(".status").textContent = caption(p) || "Guest";
    seen.observe(img);
    return li;
  }
  function paint(key) {
    const li = grid.querySelector(`.tile[data-key="${CSS.escape(key)}"]`);
    if (!li) return;
    const on = selected.has(key);
    li.querySelector(".pick").checked = on;
    li.classList.toggle("on", on);
  }

  // ---- paging ------------------------------------------------------------------------------
  const setStatus = (extra = "") => ($("photo-status").textContent =
    `${plural(photos.size, "photo")}${cursor ? " shown (more to load)" : ""}${extra}`);

  async function page(reset) {
    if (reset) {
      cursor = null; selected.clear(); grid.replaceChildren();
      for (const p of photos.values()) if (p.url) URL.revokeObjectURL(p.url);
      photos.clear(); blobs.clear();
    }
    const j = await call("GET", "photos", undefined, cursor);
    if (!j) return;
    for (const p of j.photos) { photos.set(p.key, p); grid.append(tile(p)); }
    cursor = j.cursor;
    $("more").hidden = !cursor;
    $("photo-tools").hidden = photos.size === 0;
    setStatus();
    updateBar();
  }
  $("load-photos").addEventListener("click", () => page(true));
  $("more").addEventListener("click", () => page(false));

  allBtn.addEventListener("click", () => {
    const all = [...photos.keys()];
    const allOn = all.length && all.every((k) => selected.has(k));
    all.forEach((k) => (allOn ? selected.delete(k) : selected.add(k)));
    all.forEach(paint);
    updateBar();
    announce(allOn ? "Selection cleared." : `${plural(all.length, "photo")} selected.`);
  });

  $("a-clear").addEventListener("click", () => {
    const keys = [...selected];
    selected.clear(); keys.forEach(paint); updateBar();
    announce("Selection cleared.");
  });

  // ---- action bar -------------------------------------------------------------------------------
  function updateBar() {
    const n = selected.size, all = photos.size;
    bar.hidden = all === 0;
    document.body.classList.toggle("has-bar", all > 0);
    $("a-clear").disabled = n === 0;
    selCount.textContent = n ? `${plural(n, "photo")} selected` : "Nothing selected";
    dlBtn.disabled = delBtn.disabled = n === 0;
    dlBtn.textContent = n > 1 ? `Download ${n} (zip)` : "Download";
    allBtn.textContent = all && [...photos.keys()].every((k) => selected.has(k)) ? "Select none" : `Select all ${all}`;
    disarm(delBtn, `Delete${n ? ` ${n}` : ""}`);
  }

  // Two taps to delete, everywhere (no browser dialogs)
  const armed = new WeakMap();
  function disarm(btn, text) {
    clearTimeout(armed.get(btn)); armed.delete(btn);
    btn.classList.remove("armed");
    if (text) btn.textContent = text;
  }
  function arm(btn, prompt, resetText) {
    if (armed.has(btn)) { disarm(btn, resetText); return true; }   // second tap: go
    btn.classList.add("armed");
    btn.textContent = "Tap again to delete";
    announce(prompt);
    armed.set(btn, setTimeout(() => disarm(btn, resetText), 4000));
    return false;
  }

  async function deleteKeys(keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      const r = await fetch(`/api/admin/photos/delete?e=${encodeURIComponent(ev())}`, {
        method: "POST", headers: { ...auth(), "content-type": "application/json" },
        body: JSON.stringify({ keys: keys.slice(i, i + 1000) }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    }
    for (const k of keys) {
      const p = photos.get(k);
      if (p?.url) URL.revokeObjectURL(p.url);
      photos.delete(k); blobs.delete(k); selected.delete(k);
      grid.querySelector(`.tile[data-key="${CSS.escape(k)}"]`)?.remove();
    }
    setStatus();
    updateBar();
  }

  delBtn.addEventListener("click", async () => {
    const keys = [...selected];
    if (!keys.length) return;
    if (!arm(delBtn, `Tap Delete again to remove ${plural(keys.length, "photo")} for good.`, `Delete ${keys.length}`)) return;
    delBtn.disabled = true;
    try { await deleteKeys(keys); announce(`${plural(keys.length, "photo")} deleted.`); }
    catch (err) { show(false, `Delete failed: ${err.message}`); updateBar(); }
  });

  // ---- download: one photo as a JPEG, several as one zip --------------------------------------
  function fileName(p, used) {
    const stamp = (p.takenAt || p.uploaded || "").replace(/[:.]/g, "-").replace(/Z$/, "");
    let base = `${stamp}${p.uploader ? "_" + p.uploader.replace(/[^\w-]+/g, "-") : ""}` || "photo";
    let name = `${base}.jpg`, n = 2;
    while (used.has(name)) name = `${base}-${n++}.jpg`;
    used.add(name);
    return name;
  }
  function save(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  async function download(keys) {
    const used = new Set();
    if (keys.length === 1) {
      const p = photos.get(keys[0]);
      save(await photoBlob(p.key), fileName(p, used));
      return;
    }
    const files = new Array(keys.length);
    let done = 0, next = 0;
    async function worker() {                          // 4 downloads at a time
      while (next < keys.length) {
        const i = next++, p = photos.get(keys[i]);
        files[i] = { name: fileName(p, used), date: timeOf(p), data: new Uint8Array(await (await photoBlob(p.key, false)).arrayBuffer()) };
        selCount.textContent = `Preparing zip: ${++done} of ${keys.length}`;
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    selCount.textContent = "Building zip…";
    await new Promise(requestAnimationFrame);
    const zip = Zip.build(files);
    save(zip, `deanna-rohan-photos-${keys.length}.zip`);
    announce(`Downloaded ${plural(keys.length, "photo")} as a zip file.`);
  }

  dlBtn.addEventListener("click", async () => {
    const keys = [...photos.keys()].filter((k) => selected.has(k));   // in on-screen order
    if (!keys.length) return;
    dlBtn.disabled = delBtn.disabled = true;
    try { await download(keys); }
    catch (err) { show(false, `Download failed: ${err.message}`); }
    finally { updateBar(); }
  });

  // ---- full-size viewer (same as the share page) -----------------------------------------------
  const viewer = $("viewer"), vImg = $("v-img");
  let vKey = null;
  const order = () => [...grid.querySelectorAll(".tile")].map((li) => li.dataset.key);

  async function openViewer(key) {
    const p = photos.get(key);
    if (!p) return;
    vKey = key;
    const keys = order(), i = keys.indexOf(key);
    vImg.removeAttribute("src");
    vImg.alt = label(p);
    $("v-caption").textContent = `${label(p)} · ${i + 1} of ${keys.length}`;
    $("v-prev").disabled = i <= 0;
    $("v-next").disabled = i >= keys.length - 1;
    paintViewer();
    if (!viewer.open) viewer.showModal();
    try { const u = await urlFor(key); if (vKey === key) vImg.src = u; }
    catch { $("v-status").textContent = "Couldn't load this photo"; }
  }
  function paintViewer() {
    const p = photos.get(vKey);
    if (!p) return;
    const on = selected.has(vKey);
    $("v-select").setAttribute("aria-pressed", String(on));
    $("v-select").textContent = on ? "Selected ✓" : "Select";
    $("v-status").textContent = p.source === "library" ? "From the guest's own camera roll" : p.source ? "Taken with the event camera" : "";
    disarm($("v-delete"), "Delete");
  }
  const step = (d) => { const k = order(), i = k.indexOf(vKey) + d; if (i >= 0 && i < k.length) openViewer(k[i]); };

  $("v-close").addEventListener("click", () => viewer.close());
  $("v-prev").addEventListener("click", () => step(-1));
  $("v-next").addEventListener("click", () => step(1));
  viewer.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
    if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
  });
  viewer.addEventListener("close", () => grid.querySelector(`.tile[data-key="${CSS.escape(vKey || "")}"] .view`)?.focus());
  let sw = null;
  vImg.addEventListener("pointerdown", (e) => (sw = { x: e.clientX, y: e.clientY }));
  vImg.addEventListener("pointerup", (e) => {
    if (!sw) return;
    const dx = e.clientX - sw.x, dy = e.clientY - sw.y; sw = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
  });
  $("v-select").addEventListener("click", () => {
    selected.has(vKey) ? selected.delete(vKey) : selected.add(vKey);
    paint(vKey); paintViewer(); updateBar();
    announce(selected.has(vKey) ? "Selected" : "Not selected");
  });
  $("v-download").addEventListener("click", () => download([vKey]).catch((err) => show(false, `Download failed: ${err.message}`)));
  $("v-delete").addEventListener("click", async () => {
    if (!arm($("v-delete"), "Tap again to delete this photo for good.", "Delete")) return;
    const k = order(), i = k.indexOf(vKey), nextKey = k[i + 1] ?? k[i - 1] ?? null;
    try {
      await deleteKeys([vKey]);
      announce("Photo deleted.");
      nextKey ? openViewer(nextKey) : viewer.close();
    } catch (err) { show(false, `Delete failed: ${err.message}`); }
  });

  // ---- desktop Chrome/Edge: stream every photo straight into a folder --------------------------
  $("save-all").addEventListener("click", async () => {
    if (!window.showDirectoryPicker) {
      return show(false, "Saving to a folder needs Chrome or Edge on a computer. " +
                         "Otherwise select photos and use Download, or sync the R2 bucket with rclone (see README).");
    }
    let dir;
    try { dir = await showDirectoryPicker({ mode: "readwrite" }); } catch { return; }
    let c = null, n = 0;
    const used = new Set();
    do {
      const j = await call("GET", "photos", undefined, c);
      if (!j) return;
      for (const p of j.photos) {
        const name = fileName(p, used);
        try {
          await dir.getFileHandle(name).catch(async () => {
            const fh = await dir.getFileHandle(name, { create: true });
            const w = await fh.createWritable();
            await w.write(await photoBlob(p.key, false)); await w.close();
          });
        } catch (err) { console.warn(err); }
        setStatus(` · saved ${++n}`);
      }
      c = j.cursor;
    } while (c);
    setStatus(` · saved ${n}, done`);
  });

  return { page };
})();
