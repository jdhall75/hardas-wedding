// Admin photos: the shared gallery (gallery.js) wired to R2.
// Tap a photo to see it full size; tap the circle to select. Download the selection
// as one zip, or delete it (two taps). Uses $, call, ev, auth and show from admin.html.
"use strict";

(() => {
  const { plural } = Gallery;
  const grid = $("grid"), bar = $("bar"), selCount = $("sel-count");
  const dlBtn = $("a-download"), delBtn = $("a-delete"), allBtn = $("sel-all"), clearBtn = $("a-clear");
  let cursor = null;

  const timeOf = (p) => new Date(p.takenAt || p.uploaded);
  const hhmm = (p) => timeOf(p).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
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
  const forget = (p) => { if (p?.thumbUrl) URL.revokeObjectURL(p.thumbUrl); blobs.delete(p?.key); };

  const g = Gallery.create({
    sr: $("sr"),
    tileStatus: (p) => ({ text: [p.uploader, hhmm(p)].filter(Boolean).join(" · "), state: "info" }),
    loadThumb: async (p) => URL.createObjectURL(await photoBlob(p.key)),
    loadFull: async (p) => p.thumbUrl || URL.createObjectURL(await photoBlob(p.key)),
    viewerStatus: (p) => SOURCE[p.source] || "",
    actions: [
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

  // ---- paging ------------------------------------------------------------------------------
  const setStatus = (extra = "") => ($("photo-status").textContent =
    `${plural(g.items.size, "photo")}${cursor ? " shown (more to load)" : ""}${extra}`);

  async function page(reset) {
    if (reset) { cursor = null; for (const p of g.items.values()) forget(p); g.clear(); }
    const j = await call("GET", "photos", undefined, cursor);
    if (!j) return;
    for (const p of j.photos) g.add(p.key, { ...p, label: `Photo${p.uploader ? ` by ${p.uploader}` : ""}, taken at ${hhmm(p)}` });
    g.render(grid, j.photos.map((p) => p.key));
    cursor = j.cursor;
    $("more").hidden = !cursor;
    $("photo-tools").hidden = g.items.size === 0;
    setStatus();
    updateBar();
  }
  $("load-photos").addEventListener("click", () => page(true));
  $("more").addEventListener("click", () => page(false));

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
    dlBtn.disabled = delBtn.disabled = clearBtn.disabled = n === 0;
    dlBtn.textContent = n > 1 ? `Download ${n} (zip)` : "Download";
    allBtn.textContent = all && [...g.items.keys()].every((k) => g.selected.has(k)) ? "Select none" : `Select all ${all}`;
    delTap.disarm();
    labelDelete();
  }

  async function deleteKeys(keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      const r = await fetch(`/api/admin/photos/delete?e=${encodeURIComponent(ev())}`, {
        method: "POST", headers: { ...auth(), "content-type": "application/json" },
        body: JSON.stringify({ keys: keys.slice(i, i + 1000) }),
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
        files[i] = { name: fileName(p, used), date: timeOf(p), data: new Uint8Array(await (await photoBlob(p.key, false)).arrayBuffer()) };
        selCount.textContent = `Preparing zip: ${++done} of ${keys.length}`;
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    selCount.textContent = "Building zip…";
    await new Promise(requestAnimationFrame);
    save(Zip.build(files), `deanna-rohan-photos-${keys.length}.zip`);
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
})();
