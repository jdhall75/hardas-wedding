// Admin photos: the shared gallery (gallery.js) wired to R2.
// Tap a photo to see it full size; tap the circle to select. Download the selection
// as one zip (a folder per album), move it to another function's album, hide it from the
// guest gallery, or delete it (two taps).
// Uses $, call, ev, auth and show from admin.html, and Schedule from admin-functions.js.
"use strict";

(() => {
  const { plural } = Gallery;
  const grid = $("grid"), bar = $("bar"), selCount = $("sel-count");
  const dlBtn = $("a-download"), delBtn = $("a-delete"), allBtn = $("sel-all"), clearBtn = $("a-clear"), hideBtn = $("a-hide");
  const fnSel = $("photo-fn"), albumSel = $("a-album");
  let cursor = null, loaded = false;                  // loaded: "Show photos" has been pressed
  const fnName = (id) => Schedule.fns.find((f) => f.id === id)?.name || "";
  const albumOf = (p) => fnName(p.function) || "Unsorted";
  const folderOf = (p) => (Schedule.fns.length ? albumOf(p).replace(/[\\/:*?"<>|]+/g, "-") : "");

  const timeOf = (p) => new Date(p.takenAt || p.uploaded);
  const hhmm = (p) => EventTime.format(timeOf(p), Schedule.tz, { hour: "numeric", minute: "2-digit" });   // event's zone
  const SOURCE = { library: "From the guest's own camera roll", front: "Taken with the event camera", back: "Taken with the event camera" };

  // ---- photos need the admin header, so they're fetched as blobs -------------------------
  const blobs = new Map();           // key -> Blob, for photos already on screen
  async function photoBlob(key, keep = true) {        // keep=false for bulk saves: don't hold them all
    if (blobs.has(key)) return blobs.get(key);
    const r = await fetch(`/api/admin/photo?e=${encodeURIComponent(ev())}&key=${encodeURIComponent(key)}`, { headers: auth() });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const b = await r.blob();
    if (keep) blobs.set(key, b);
    return b;
  }
  async function thumbBlob(p) {                       // the small preview the phone sent, if any
    if (!p.thumb) return photoBlob(p.key);
    const r = await fetch(`/api/admin/photo?e=${encodeURIComponent(ev())}&size=t&key=${encodeURIComponent(p.key)}`, { headers: auth() });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.blob();
  }
  const forget = (p) => { if (p?.thumbUrl) URL.revokeObjectURL(p.thumbUrl); blobs.delete(p?.key); };

  const g = Gallery.create({
    sr: $("sr"),
    tileStatus: (p) => ({ text: [flags(p), p.uploader, hhmm(p)].filter(Boolean).join(" · "), state: "info" }),
    isDone: (p) => p.hidden,                        // dimmed: guests don't see it
    loadThumb: async (p) => URL.createObjectURL(await thumbBlob(p)),
    loadFull: (p) => photoBlob(p.key),
    viewerStatus: (p) => [Schedule.fns.length && `Album: ${albumOf(p)}`, flagsLong(p), SOURCE[p.source]].filter(Boolean).join(". "),
    actions: [
      { id: "v-hide", text: (p) => (p.hidden ? "Show to guests" : "Hide"),
        aria: (p) => (p.hidden ? "Show this photo in the guest gallery" : "Hide this photo from the guest gallery"),
        hidden: (p) => p.private,
        async run(p, key) {
          try { await setHidden([key], !p.hidden); } catch (err) { show(false, `Couldn't change that: ${err.message}`); throw err; }
        } },
      { id: "v-delete", text: "Delete", advance: true,
        confirm: () => ({ text: "Tap again to delete", prompt: "Tap again to delete this photo for good." }),
        async run(p, key) {
          try { await deleteKeys([key]); } catch (err) { show(false, `Delete failed: ${err.message}`); throw err; }
          g.announce("Photo deleted.");
        } },
      { id: "v-download", text: "Download",
        run: (p, key) => download([key]).catch((err) => show(false, `Download failed: ${err.message}`)) },
    ],
    onSelect: () => updateBar(),
  });

  function flags(p) { return p.private ? "Hosts only" : p.hidden ? "Hidden" : ""; }
  function flagsLong(p) {
    if (p.private) return "Sent just for the hosts: not in the guest gallery";
    return p.hidden ? "Hidden from the guest gallery" : "";
  }
  const labelOf = (p) => `${flags(p) ? flags(p) + " photo" : "Photo"}${p.uploader ? ` by ${p.uploader}` : ""}, taken at ${hhmm(p)}` +
    (Schedule.fns.length ? (fnName(p.function) ? `, in the ${fnName(p.function)} album` : ", unsorted") : "");

  // ---- paging ------------------------------------------------------------------------------
  const setStatus = (extra = "") => ($("photo-status").textContent =
    `${plural(g.items.size, "photo")}${cursor ? " shown (more to load)" : ""}${extra}`);

  async function page(reset) {
    if (reset) { cursor = null; for (const p of g.items.values()) forget(p); g.clear(); }
    const f = fnSel.value;                              // "0" all, an id, or "none" for Unsorted
    const j = await call("GET", "photos", undefined, cursor, f !== "0" ? { f } : {});
    if (!j) return;
    loaded = true;
    for (const p of j.photos) g.add(p.key, { ...p, label: labelOf(p) });
    g.render(grid, j.photos.map((p) => p.key));
    cursor = j.cursor;
    $("more").hidden = !cursor;
    $("photo-tools").hidden = g.items.size === 0;
    setStatus();
    updateBar();
  }
  $("load-photos").addEventListener("click", () => page(true));
  $("more").addEventListener("click", () => page(false));
  document.addEventListener("admin:event", () => {
    cursor = null; loaded = false;
    for (const p of g.items.values()) forget(p);
    g.clear();
    $("more").hidden = true; $("photo-tools").hidden = true; $("photo-status").textContent = "";
    updateBar();
  });
  fnSel.addEventListener("change", () => { if (loaded) page(true); });
  Schedule.onChange((fns) => {
    const keep = fnSel.value;
    fnSel.replaceChildren(new Option("All albums", "0"), ...fns.map((f) => new Option(f.name, String(f.id))),
      ...(fns.length ? [new Option("Unsorted (between functions)", "none")] : []));
    fnSel.value = [...fnSel.options].some((o) => o.value === keep) ? keep : "0";
    albumSel.replaceChildren(new Option("Choose…", ""), ...fns.map((f) => new Option(f.name, String(f.id))),
      new Option("By time taken (automatic)", "0"));
    $("bar-album").hidden = fns.length === 0;
  });

  allBtn.addEventListener("click", () => {
    const all = [...g.items.keys()];
    const allOn = all.length && all.every((k) => g.selected.has(k));
    g.setSelected(all, !allOn);
    g.announce(allOn ? "Selection cleared." : `${plural(all.length, "photo")} selected.`);
  });
  clearBtn.addEventListener("click", () => {
    g.setSelected([...g.selected], false);
    g.announce("Selection cleared.");
  });

  // ---- action bar ----------------------------------------------------------------------------
  const selectedKeys = () => g.order().filter((k) => g.selected.has(k));   // on-screen order
  const labelDelete = () => { const n = g.selected.size; delBtn.textContent = `Delete${n ? ` ${n}` : ""}`; };

  function updateBar() {
    const n = g.selected.size, all = g.items.size;
    bar.hidden = all === 0;
    document.body.classList.toggle("has-bar", all > 0);
    selCount.textContent = n ? `${plural(n, "photo")} selected` : "Nothing selected";
    dlBtn.disabled = delBtn.disabled = clearBtn.disabled = albumSel.disabled = n === 0;
    const sel = [...g.selected].map((k) => g.get(k)).filter((p) => p && !p.private);
    hideBtn.disabled = sel.length === 0;
    hideBtn.textContent = sel.length && sel.every((p) => p.hidden) ? "Show to guests" : "Hide";
    dlBtn.textContent = n > 1 ? `Download ${n} (zip)` : "Download";
    allBtn.textContent = all && [...g.items.keys()].every((k) => g.selected.has(k)) ? "Select none" : `Select all ${all}`;
    delTap.disarm();
    labelDelete();
  }

  async function setHidden(keys, hidden) {
    for (let i = 0; i < keys.length; i += 500) {
      const r = await fetch(`/api/admin/photos/hide?e=${encodeURIComponent(ev())}`, {
        method: "POST", headers: { ...auth(), "content-type": "application/json" },
        body: JSON.stringify({ keys: keys.slice(i, i + 500), hidden }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    }
    for (const k of keys) { const p = g.get(k); if (p) { p.hidden = hidden; p.label = labelOf(p); g.paint(k); } }
    updateBar();
    g.announce(`${plural(keys.length, "photo")} ${hidden ? "hidden from" : "shown in"} the guest gallery.`);
  }

  // ---- albums: file photos under a function, or back to "by time taken" ----------------------
  async function moveTo(keys, f) {
    const moved = new Map();
    for (let i = 0; i < keys.length; i += 500) {
      const r = await fetch(`/api/admin/photos/album?e=${encodeURIComponent(ev())}`, {
        method: "POST", headers: { ...auth(), "content-type": "application/json" },
        body: JSON.stringify({ keys: keys.slice(i, i + 500), f }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      for (const p of j.photos) moved.set(p.key, p);
    }
    const viewing = fnSel.value === "none" ? null : Number(fnSel.value);   // 0 = all albums
    let gone = 0;
    for (const k of keys) {
      const p = g.get(k), m = moved.get(k);
      if (!p || !m) continue;
      p.function = m.function; p.filed = m.filed; p.label = labelOf(p);
      if (viewing !== 0 && p.function !== viewing) { forget(g.remove(k)); gone++; } else g.paint(k);
    }
    setStatus();
    updateBar();
    const where = f ? `the ${fnName(f)} album` : "the album for the time each was taken (or Unsorted)";
    g.announce(`${plural(keys.length, "photo")} moved to ${where}.${gone ? " They're no longer in this view." : ""}`);
  }
  albumSel.addEventListener("change", async () => {
    const v = albumSel.value;
    albumSel.value = "";
    const keys = selectedKeys();
    if (v === "" || !keys.length) return;
    albumSel.disabled = true;
    try { await moveTo(keys, Number(v)); }
    catch (err) { show(false, `Couldn't move those: ${err.message}`); updateBar(); }
  });

  hideBtn.addEventListener("click", async () => {
    const sel = selectedKeys().filter((k) => !g.get(k)?.private);
    if (!sel.length) return;
    const hide = !sel.every((k) => g.get(k).hidden);
    hideBtn.disabled = true;
    try { await setHidden(sel, hide); }
    catch (err) { show(false, `Couldn't change that: ${err.message}`); updateBar(); }
  });

  async function deleteKeys(keys) {
    for (let i = 0; i < keys.length; i += 500) {
      const r = await fetch(`/api/admin/photos/delete?e=${encodeURIComponent(ev())}`, {
        method: "POST", headers: { ...auth(), "content-type": "application/json" },
        body: JSON.stringify({ keys: keys.slice(i, i + 500) }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    }
    for (const k of keys) forget(g.remove(k));
    setStatus();
    updateBar();
  }

  const delTap = Gallery.twoTap(delBtn, {
    announce: g.announce,
    armed: () => ({ text: "Tap again to delete",
                    prompt: `Tap Delete again to remove ${plural(g.selected.size, "photo")} for good.` }),
    reset: labelDelete,
    async run() {
      const keys = selectedKeys();
      if (!keys.length) return;
      delBtn.disabled = true;
      try { await deleteKeys(keys); g.announce(`${plural(keys.length, "photo")} deleted.`); }
      catch (err) { show(false, `Delete failed: ${err.message}`); updateBar(); }
    },
  });

  // ---- download: one photo as a JPEG, several as one zip --------------------------------------
  function fileName(p, used) {
    const stamp = (p.takenAt || p.uploaded || "").replace(/[:.]/g, "-").replace(/Z$/, "");
    const base = `${stamp}${p.uploader ? "_" + p.uploader.replace(/[^\w-]+/g, "-") : ""}` || "photo";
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
      const p = g.get(keys[0]);
      save(await photoBlob(p.key), fileName(p, used));
      return;
    }
    const files = new Array(keys.length);
    let done = 0, next = 0;
    async function worker() {                          // 4 downloads at a time
      while (next < keys.length) {
        const i = next++, p = g.get(keys[i]);
        files[i] = { name: [folderOf(p), fileName(p, used)].filter(Boolean).join("/"), date: timeOf(p), data: new Uint8Array(await (await photoBlob(p.key, false)).arrayBuffer()) };
        selCount.textContent = `Preparing zip: ${++done} of ${keys.length}`;
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    selCount.textContent = "Building zip…";
    await new Promise(requestAnimationFrame);
    save(Zip.build(files), `${Admin.event || "event"}-photos-${keys.length}.zip`);
    g.announce(`Downloaded ${plural(keys.length, "photo")} as a zip file.`);
  }

  dlBtn.addEventListener("click", async () => {
    const keys = selectedKeys();
    if (!keys.length) return;
    dlBtn.disabled = delBtn.disabled = true;
    try { await download(keys); }
    catch (err) { show(false, `Download failed: ${err.message}`); }
    finally { updateBar(); }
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
          const sub = folderOf(p) ? await dir.getDirectoryHandle(folderOf(p), { create: true }) : dir;
          await sub.getFileHandle(name).catch(async () => {
            const fh = await sub.getFileHandle(name, { create: true });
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
})();
