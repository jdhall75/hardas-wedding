// Admin: "Manage guests". Edit, remove or add one guest at a time on any seating list,
// without uploading the whole CSV again.
// Uses $, call, Admin from admin.html; Schedule from admin-functions.js; Gallery.twoTap.
// The checks (name required, no duplicate on a list, length caps) live on the server,
// in guestRow() in src/lib/server/util.js: the same rules as a CSV upload.
"use strict";

const Guests = (() => {
  const sel = $("gl-fn"), find = $("gl-find"), list = $("gl-list"), status = $("gl-status");
  const tables = $("gl-tables"), addForm = $("gl-add-form");

  const SHOW_MAX = 150;       // a long list is narrowed by typing in "Find a guest" rather than drawn whole
  let guests = [];            // [{id, name, table, seat, party}] for the list in `fn`, as the server sorted it
  let fn = 0;                 // which list: 0 = main list, otherwise a function id
  let editing = 0;            // id of the guest whose card is open as a form (0 = none)

  // Accent-insensitive matching, shared with the guest seat search. It is an ES module and
  // this is a classic script, so it is loaded with import(); until then plain lower-case works.
  let fold = (s) => s.toLowerCase();
  import("/shared/seat-match.js").then((m) => { fold = m.fold; render(); }).catch(() => {});

  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  /** "Table 3 · Seat 2 · Smith family": the second line of a guest's card. */
  const placeText = (g) => [g.table, g.seat && `Seat ${g.seat}`, g.party].filter(Boolean).join(" · ");

  /**
   * The four inputs for a guest (used by the edit card and the add form).
   * Returns the box to insert, read() for the typed values, and the name input for focusing.
   */
  function fields(g, prefix) {
    const box = document.createElement("div");
    box.className = "guest-fields";
    const inputs = {};
    const spec = [
      ["name", "Name", { required: true, maxLength: 120, autocapitalize: "words", wide: true }],
      ["table", "Table", { required: true, maxLength: 80, list: "gl-tables" }],
      ["seat", "Seat", { maxLength: 20 }],
      ["party", "Party", { maxLength: 80, wide: true }],
    ];
    for (const [key, label, opt] of spec) {
      const wrap = document.createElement("div");
      if (opt.wide) wrap.className = "wide";
      const lab = document.createElement("label");
      lab.className = "caps";
      lab.htmlFor = `${prefix}-${key}`;
      lab.textContent = label;
      const input = document.createElement("input");
      input.id = `${prefix}-${key}`;
      input.value = g[key] ?? "";
      input.required = !!opt.required;
      input.maxLength = opt.maxLength;
      if (!opt.required && opt.wide) input.placeholder = "Optional";   // in the box, so the labels stay on one line (Seat is too narrow for it)
      input.autocomplete = "off";
      input.spellcheck = false;
      if (opt.autocapitalize) input.setAttribute("autocapitalize", opt.autocapitalize);
      if (opt.list) input.setAttribute("list", opt.list);  // suggests table names already on the list
      inputs[key] = input;
      wrap.append(lab, input);
      box.append(wrap);
    }
    const read = () => Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value.trim()]));
    return { box, read, inputs };
  }

  /** A paragraph under a form for the server's reason when a save is refused. */
  function errorLine() {
    const p = document.createElement("p");
    p.className = "guest-err";
    p.setAttribute("role", "alert");
    return p;
  }

  function button(text, cls, type = "button") {
    const b = document.createElement("button");
    b.type = type; b.textContent = text;
    if (cls) b.className = cls;
    return b;
  }

  /** Take a fresh list from the server (every change returns the whole list, already sorted). */
  function use(next) {
    guests = next;
    // Table names for the datalist: each once, in the list's own (natural) order
    tables.replaceChildren(...[...new Set(guests.map((g) => g.table))].map((t) => new Option(t)));
  }

  /** One guest's card: name, where they sit, and Edit / Remove. */
  function card(g) {
    const li = document.createElement("li");
    li.dataset.id = g.id;
    const who = document.createElement("span");
    who.className = "who";
    who.id = `gl-g-${g.id}`;
    who.textContent = g.name;
    const where = document.createElement("span");
    where.className = "role";
    where.textContent = placeText(g);
    who.append(where);

    const actions = document.createElement("span");
    actions.className = "actions";
    const edit = button("Edit", "ghost edit");
    edit.setAttribute("aria-describedby", who.id);   // screen readers hear "Edit, Mary O'Brien"
    edit.addEventListener("click", () => { editing = g.id; render(); });
    const del = button("Remove", "ghost");
    del.setAttribute("aria-describedby", who.id);
    // Same two-tap confirm as removing a person or a function: no pop-up dialog
    Gallery.twoTap(del, {
      armed: () => ({ text: "Tap again to remove", prompt: `Tap again to remove ${g.name} from this list.` }),
      reset: () => (del.textContent = "Remove"),
      announce: (t) => (status.textContent = t),
      async run() {
        const j = await call("DELETE", "guest", undefined, null, { id: g.id },
                             { onError: (t) => (status.textContent = t) });
        if (!j) return;
        use(j.guests);
        render();
        status.textContent = `Removed ${g.name}. ${summary()}`;
      },
    });
    actions.append(edit, del);
    li.append(who, actions);
    return li;
  }

  /** The same card opened as a form; Save sends PUT /api/admin/guest. */
  function editCard(g) {
    const li = document.createElement("li");
    li.dataset.id = g.id;
    const form = document.createElement("form");
    form.className = "stack";
    form.setAttribute("aria-label", `Edit ${g.name}`);
    const f = fields(g, "gl-edit");
    const err = errorLine();
    const row = document.createElement("div");
    row.className = "row";
    const cancel = button("Cancel", "ghost");
    row.append(button("Save", "", "submit"), cancel);
    form.append(f.box, err, row);
    li.append(form);

    cancel.addEventListener("click", () => closeEdit(g.id));
    form.addEventListener("keydown", (e) => { if (e.key === "Escape") closeEdit(g.id); });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      const body = f.read();
      const j = await call("PUT", "guest", body, null, { id: g.id }, { onError: (t) => (err.textContent = t) });
      if (!j) return;
      use(j.guests);
      closeEdit(g.id);
      status.textContent = `Saved ${body.name}.`;
    });
    // Focus the name once the card is on the page
    requestAnimationFrame(() => f.inputs.name.focus());
    return li;
  }

  /** Close the open form and put focus back on that guest's Edit button. */
  function closeEdit(id) {
    editing = 0;
    render();
    list.querySelector(`li[data-id="${id}"] .edit`)?.focus();
  }

  /** "42 guests at 6 tables" */
  function summary() {
    const t = new Set(guests.map((g) => g.table)).size;
    return guests.length ? `${plural(guests.length, "guest")} at ${plural(t, "table")}.` : "No guests on this list yet.";
  }

  /** Draw the cards that match "Find a guest" (every typed word must appear in name, table, seat or party). */
  function render() {
    const words = fold(find.value.trim()).split(/\s+/).filter(Boolean);
    const hits = words.length
      ? guests.filter((g) => { const hay = fold(`${g.name} ${g.table} ${g.seat} ${g.party}`); return words.every((w) => hay.includes(w)); })
      : guests;
    // Keep the guest being edited on screen even if the search no longer matches them
    const shown = hits.slice(0, SHOW_MAX);
    const open = editing && guests.find((g) => g.id === editing);
    if (open && !shown.includes(open)) shown.unshift(open);
    // An edit form already on the page is kept as is, so typing in "Find a guest" doesn't wipe half-made changes
    const openForm = editing ? list.querySelector(`li[data-id="${editing}"]:has(form)`) : null;
    list.replaceChildren(...shown.map((g) => (g.id === editing ? openForm ?? editCard(g) : card(g))));

    if (!Admin.event) status.textContent = "";
    else if (!words.length) status.textContent = summary() + (hits.length > SHOW_MAX ? ` Showing the first ${SHOW_MAX}: type a name to find others.` : "");
    else status.textContent = hits.length ? `${plural(hits.length, "match")} of ${guests.length}.` + (hits.length > SHOW_MAX ? ` Showing ${SHOW_MAX}.` : "")
                                          : "Nobody matches. Check the spelling, or add them below.";
  }

  async function load() {
    editing = 0;
    if (!Admin.event) { use([]); render(); return; }
    const j = await call("GET", "guests", undefined, null, { f: fn }, { onError: (t) => (status.textContent = t) });
    if (!j) return;
    use(j.guests);
    render();
  }

  /** The list picker: the main list plus each function with its own seating (same choices as the preview). */
  function setFunctions(fns) {
    const seated = fns.filter((f) => f.seating);
    sel.replaceChildren(new Option("Main list", "0"), ...seated.map((f) => new Option(f.name, String(f.id))));
    if ([...sel.options].some((o) => o.value === String(fn))) sel.value = String(fn);
    else if (fn) { fn = 0; sel.value = "0"; load(); }      // that function was deleted or lost its seating
    $("gl-fn-wrap").hidden = !seated.length;
  }

  // ---- The "Add a guest" form, built once with the same fields as the edit card ----
  const add = fields({}, "gl-add");
  const addErr = errorLine();
  addForm.append(add.box, addErr, button("Add guest", "", "submit"));
  addForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    addErr.textContent = "";
    const body = add.read();
    const j = await call("POST", "guests", body, null, { f: fn }, { onError: (t) => (addErr.textContent = t) });
    if (!j) return;
    use(j.guests);
    // Clear the name, seat and party but keep the table: late guests often come in groups
    add.inputs.name.value = add.inputs.seat.value = add.inputs.party.value = "";
    add.inputs.name.focus();
    render();
    status.textContent = `Added ${body.name} to ${body.table}. ${summary()}`;
  });

  sel.addEventListener("change", () => { fn = Number(sel.value); load(); });
  find.addEventListener("input", render);
  Schedule.onChange(setFunctions);
  document.addEventListener("admin:event", () => { fn = 0; sel.value = "0"; find.value = ""; load(); });

  /** Called after a CSV upload replaces list `f`, so the editor isn't showing the old one. */
  function reload(f) { if (f === fn) load(); }

  return { reload };
})();
