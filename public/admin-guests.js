// Admin: edit the guests of one list in a table. Double-click a cell (or tap it on a phone) to edit it;
// edited cells turn light green; the Delete button marks a guest for removal. Nothing reaches the server
// until "Save changes" (PUT /api/admin/guests, which applies every edit or none). Names must stay unique
// in a list, and the server checks that.
// Uses $, auth, Admin from admin.html; Lists (admin-lists.js); Schedule (admin-functions.js); Signin.
"use strict";

const GuestEditor = (() => {
  const body = $("ed-body"), listSel = $("ed-list"), status = $("ed-status"), find = $("ed-find");
  const saveBtn = $("ed-save"), discardBtn = $("ed-discard");
  const FIELDS = ["name", "table", "seat", "party"];
  const LABEL = { name: "Guest", table: "Table", seat: "Seat", party: "Party" };
  let rows = [];            // [{id, orig:{name,table,seat,party}, cur:{...}, deleted, tr}]
  let listId = 0;
  let lastPointer = "mouse";  // a tap (touch or pen) opens a cell at once; a mouse needs a double-click
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  const changedFields = (r) => FIELDS.filter((f) => r.cur[f] !== r.orig[f]);
  const dirtyRows = () => rows.filter((r) => r.deleted || changedFields(r).length);
  const dirty = () => dirtyRows().length > 0;

  async function api(method, payload) {
    const res = await fetch(`/api/admin/guests?${new URLSearchParams({ e: Admin.event, list: listId })}`, {
      method, headers: { ...auth(), ...(payload ? { "content-type": "application/json" } : {}) }, body: payload ? JSON.stringify(payload) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (res.status === 401) { Signin.expired(); return { ok: false, j: {} }; }
    return { ok: res.ok, j };
  }

  function refreshButtons() {
    const n = dirtyRows().length;
    saveBtn.disabled = n === 0;
    saveBtn.textContent = n ? `Save changes (${n})` : "Save changes";
    discardBtn.hidden = n === 0;
  }

  /** Show a cell's text, its green "changed" mark, and its place in the keyboard order. */
  function paintCell(r, td, f) {
    td.textContent = r.cur[f];
    td.classList.toggle("changed", r.cur[f] !== r.orig[f]);
    td.title = r.cur[f] !== r.orig[f] ? `Changed from "${r.orig[f]}"` : "Double-click to edit";
  }

  function edit(r, td, f) {
    if (r.deleted || td.querySelector("input")) return;
    const input = document.createElement("input");
    input.value = r.cur[f];
    input.setAttribute("aria-label", `${LABEL[f]} of ${r.cur.name}`);
    input.maxLength = f === "name" || f === "party" ? 100 : f === "table" ? 60 : 20;
    td.replaceChildren(input);
    td.classList.add("editing");
    input.focus(); input.select();
    let done = false;
    const finish = (keep) => {
      if (done) return; done = true;
      td.classList.remove("editing");
      const v = input.value.replace(/\s+/g, " ").trim();
      if (keep) {
        if ((f === "name" || f === "table") && !v) status.textContent = `${LABEL[f]} can't be empty, so it was left as it was.`;
        else r.cur[f] = v;
      }
      paintCell(r, td, f);
      refreshButtons();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); finish(true); td.focus(); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); td.focus(); }
    });
    input.addEventListener("blur", () => finish(true));
  }

  function markDeleted(r, on) {
    r.deleted = on;
    r.tr.classList.toggle("deleting", on);
    r.delBtn.textContent = on ? "Undo" : "Delete";
    r.delBtn.setAttribute("aria-label", `${on ? "Undo deleting" : "Delete"} ${r.cur.name}`);
    refreshButtons();
  }

  function render() {
    body.replaceChildren(...rows.map((r) => {
      const tr = document.createElement("tr");
      r.tr = tr;
      for (const f of FIELDS) {
        const td = document.createElement("td");
        td.tabIndex = 0;
        td.dataset.f = f;
        paintCell(r, td, f);
        td.addEventListener("dblclick", () => edit(r, td, f));
        td.addEventListener("click", () => { if (lastPointer !== "mouse") edit(r, td, f); });
        td.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === "F2") && e.target === td) { e.preventDefault(); edit(r, td, f); } });
        tr.append(td);
      }
      const act = document.createElement("td");
      r.delBtn = document.createElement("button");
      r.delBtn.type = "button"; r.delBtn.className = "ghost del";
      r.delBtn.addEventListener("click", () => markDeleted(r, !r.deleted));
      act.append(r.delBtn); tr.append(act);
      markDeleted(r, r.deleted);
      return tr;
    }));
    sortRows();
    applyFilter();
    refreshButtons();
  }
  document.addEventListener("pointerdown", (e) => { lastPointer = e.pointerType || "mouse"; }, true);

  // Sorting: click Guest or Table in the header (again to reverse). Numbers sort as numbers (2 before 10).
  // Rows keep their edits; an edit never moves a row until you sort again.
  let sort = { f: "name", dir: 1 };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  function sortRows() {
    const { f, dir } = sort;
    rows.sort((a, b) => dir * collator.compare(a.cur[f], b.cur[f]) || collator.compare(a.cur.name, b.cur.name) || a.id - b.id);
    body.append(...rows.map((r) => r.tr));
    for (const b of document.querySelectorAll("#ed-table button.sort")) {
      const on = b.dataset.sort === f;
      b.closest("th").setAttribute("aria-sort", on ? (dir > 0 ? "ascending" : "descending") : "none");
      b.lastElementChild.textContent = on ? (dir > 0 ? " ▲" : " ▼") : "";
    }
  }
  for (const b of document.querySelectorAll("#ed-table button.sort")) {
    b.addEventListener("click", () => {
      sort = { f: b.dataset.sort, dir: sort.f === b.dataset.sort ? -sort.dir : 1 };
      sortRows();
      status.textContent = `Sorted by ${LABEL[sort.f].toLowerCase()}, ${sort.dir > 0 ? "A to Z" : "Z to A"}.`;
    });
  }

  function applyFilter() {
    const q = find.value.trim().toLowerCase();
    for (const r of rows) r.tr.hidden = !!q && !FIELDS.some((f) => r.cur[f].toLowerCase().includes(q));
  }
  find.addEventListener("input", applyFilter);

  function setRows(guests) {
    rows = guests.map((g) => {
      const v = { name: g.name, table: g.table, seat: g.seat, party: g.party };
      return { id: g.id, orig: { ...v }, cur: { ...v }, deleted: false };
    });
    render();
  }

  async function load() {
    body.replaceChildren(); rows = []; refreshButtons();
    if (!listId) { status.textContent = Lists.lists.length ? "Choose a list." : "No guest lists yet. Upload one above."; return; }
    status.textContent = "Loading…";
    const { ok, j } = await api("GET");
    if (!ok) { status.textContent = j.error || "Couldn't load the list."; return; }
    setRows(j.guests);
    status.textContent = plural(rows.length, "guest");
  }

  function fillLists() {
    const lists = Lists.lists;
    const keep = lists.some((l) => l.id === listId) ? listId : (lists.find((l) => l.isMain) ?? lists[0])?.id ?? 0;
    listSel.replaceChildren(...lists.map((l) => new Option(l.name, String(l.id))));
    const changedList = keep !== listId;
    listId = keep;
    if (keep) listSel.value = String(keep);
    if (changedList || !rows.length) load();
  }
  document.addEventListener("lists:change", fillLists);

  listSel.addEventListener("change", () => {
    if (dirty() && !confirm("You have unsaved changes. Switch lists and lose them?")) { listSel.value = String(listId); return; }
    listId = Number(listSel.value);
    load();
  });

  $("ed-export").addEventListener("click", async () => {
    if (!listId) return;
    const res = await fetch(`/api/admin/export?${new URLSearchParams({ e: Admin.event, list: listId })}`, { headers: auth() });
    if (res.status === 401) return Signin.expired();
    if (!res.ok) { status.textContent = "The export didn't work. Try again."; return; }
    const name = listSel.selectedOptions[0]?.textContent.trim() || "guest-list";
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    a.download = `${name.replace(/[^\p{L}\p{N} ._-]/gu, "") || "guest-list"}.csv`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    status.textContent = dirty() ? "Exported the saved list. Your unsaved changes are not in it yet." : "Exported.";
  });

  discardBtn.addEventListener("click", () => {
    for (const r of rows) { r.cur = { ...r.orig }; r.deleted = false; }
    render();
    status.textContent = "Changes discarded.";
  });

  saveBtn.addEventListener("click", async () => {
    const changes = rows.filter((r) => !r.deleted && changedFields(r).length).map((r) => ({ id: r.id, ...r.cur }));
    const deletes = rows.filter((r) => r.deleted).map((r) => r.id);
    if (deletes.length && !confirm(`Delete ${plural(deletes.length, "guest")} for good? This can't be undone.`)) return;
    saveBtn.disabled = true; status.textContent = "Saving…";
    const { ok, j } = await api("PUT", { changes, deletes });
    if (!ok) { status.textContent = j.error || "Couldn't save. Nothing was changed."; refreshButtons(); return; }
    setRows(j.guests);
    Lists.set(j.lists);          // the table above shows the new guest counts
    Schedule.set(j.functions);
    status.textContent = `Saved: ${plural(j.saved, "guest")} updated, ${j.deleted} deleted.`;
  });

  // leaving the page with edits not saved
  window.addEventListener("beforeunload", (e) => { if (dirty()) { e.preventDefault(); e.returnValue = ""; } });
  document.addEventListener("admin:event", () => { listId = 0; rows = []; body.replaceChildren(); refreshButtons(); });

  return { get dirty() { return dirty(); } };
})();
