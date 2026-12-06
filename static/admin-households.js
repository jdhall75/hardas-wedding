// Admin: "Invite list". Households (one invitation each) with the people in them, an
// email and a mailing address. Import from CSV, edit one at a time, download for printing.
// Uses $, call, auth, Admin from admin.html; Gallery.twoTap; AdminForm; Schedule (for RSVP wording).
// Each card also shows the household's RSVP and their personal link (/r/<token>).
// The checks (an email that looks like one, unique names, length caps) are on the server,
// in cleanHousehold() in src/lib/server/invites.js, shared by the CSV import and these forms.
"use strict";

const Households = (() => {
  const list = $("hh-list"), status = $("hh-status"), find = $("hh-find"), show = $("hh-show");
  const msg = $("hh-msg"), addForm = $("hh-add-form");
  const { errorLine, button } = AdminForm;

  const SHOW_MAX = 150;
  let households = [];   // [{id, name, people:[{id,name}], email, phone, address1, …, plusOnes}] sorted by name
  let editing = 0;       // id of the household open as a form

  // Accent-insensitive matching, shared with the guest seat search (see admin-guests.js)
  let fold = (s) => s.toLowerCase();
  import("/shared/seat-match.js").then((m) => { fold = m.fold; render(); }).catch(() => {});
  // How an answer reads ("Coming to Sangeet and Wedding"): shared with the guests' RSVP page
  let Rsvp = null;
  import("/shared/rsvp-text.js").then((m) => { Rsvp = m; render(); }).catch(() => {});

  /** What this household's RSVP asks about: Rsvp.askedFor, the same rule the server uses. */
  const asked = (h) => (Rsvp ? Rsvp.askedFor(Schedule.fns ?? [], h.invitedTo) : []);
  /** The family-only functions, which households are invited to one by one. */
  const inviteOnly = () => (Schedule.fns ?? []).filter((f) => f.inviteOnly);
  const rsvpUrl = (h) => `${location.origin}/r/${h.rsvpToken}`;
  const dateText = (ms) => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });

  /** Every change to the list is announced, so the RSVP counts (admin-rsvp.js) stay current. */
  function changed() {
    document.dispatchEvent(new CustomEvent("admin:households", { detail: households }));
  }

  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  /** "12 Elm St, Apt 2, Marshall, VA 20115, USA": the address on one line for the card. */
  const addressLine = (h) =>
    [h.address1, h.address2, [h.city, [h.region, h.postal].filter(Boolean).join(" ")].filter(Boolean).join(", "), h.country]
      .filter(Boolean).join(", ");
  const hasAddress = (h) => !!(h.address1 && (h.city || h.postal));   // enough for a printer to post it

  // Field layout for the edit card and the add form (two columns; `wide` spans both)
  const HOUSEHOLD_FIELDS = [
    ["name", "Household name", { maxLength: 120, wide: true, autocapitalize: "words",
      placeholder: "The Rao Family (blank: their names)" }],
    ["people", "Guests, one per line", { lines: 3, required: true, wide: true, autocapitalize: "words" }],
    ["email", "Email", { type: "email", inputmode: "email", maxLength: 254, wide: true, autocapitalize: "off" }],
    ["phone", "Phone", { type: "tel", inputmode: "tel", maxLength: 30 }],
    ["plusOnes", "Plus-ones", { type: "number", inputmode: "numeric", min: 0, max: 10 }],
    ["address1", "Address", { maxLength: 100, wide: true, autocapitalize: "words" }],
    ["address2", "Apt / suite", { maxLength: 100, wide: true, placeholder: "Optional" }],
    ["city", "City", { maxLength: 60, autocapitalize: "words" }],
    ["region", "State", { maxLength: 60, autocapitalize: "characters" }],
    ["postal", "ZIP", { maxLength: 20, inputmode: "text" }],
    ["country", "Country", { maxLength: 60 }],
  ];
  /** The form's starting values: people as a list of names, plus-ones as a number. */
  const formValues = (h) => ({ ...h, people: h.people.map((p) => p.name), plusOnes: h.plusOnes ? String(h.plusOnes) : "" });
  const fields = (h, prefix) => AdminForm.fields(HOUSEHOLD_FIELDS, formValues(h), prefix);

  function card(h) {
    const li = document.createElement("li");
    li.dataset.id = h.id;
    const who = document.createElement("span");
    who.className = "who";
    who.id = `hh-h-${h.id}`;
    who.textContent = h.name;
    const line = (text) => { const s = document.createElement("span"); s.className = "role"; s.textContent = text; who.append(s); };
    line(h.people.map((p) => (p.kind === "plus_one" ? `${p.name} (their guest)` : p.name)).join(", ") +
         (h.plusOnes ? ` · may bring ${plural(h.plusOnes, "guest")}` : ""));
    if (h.email || h.phone) line([h.email, h.phone].filter(Boolean).join(" · "));
    if (addressLine(h)) line(addressLine(h));
    if (inviteOnly().length) who.append(invites(h));
    who.append(rsvpBlock(h));
    for (const [gap, text] of [[!h.email, "No email"], [!hasAddress(h), "No mailing address"]]) {
      if (!gap) continue;
      const tag = document.createElement("span");
      tag.className = "missing";
      tag.textContent = text;
      who.append(tag);
    }

    const actions = document.createElement("span");
    actions.className = "actions";
    const edit = button("Edit", "ghost edit");
    edit.setAttribute("aria-describedby", who.id);
    edit.addEventListener("click", () => { editing = h.id; render(); });
    const del = button("Remove", "ghost");
    del.setAttribute("aria-describedby", who.id);
    Gallery.twoTap(del, {
      armed: () => ({ text: "Tap again to remove", prompt: `Tap again to remove ${h.name} (${plural(h.people.length, "guest")}) from the invite list.` }),
      reset: () => (del.textContent = "Remove"),
      announce: (t) => (status.textContent = t),
      async run() {
        const j = await call("DELETE", "household", undefined, null, { id: h.id }, { onError: (t) => (status.textContent = t) });
        if (!j) return;
        households = j.households;
        render(); changed();
        status.textContent = `Removed ${h.name}. ${summary()}`;
      },
    });
    actions.append(edit, del);
    li.append(who, actions);
    return li;
  }

  /**
   * A checkbox per invite-only function: ticked = this household is invited (asked about it
   * on their RSVP). Saved as soon as it changes; unticking drops any answers they gave for it.
   */
  function invites(h) {
    const box = document.createElement("fieldset");
    box.className = "invites";
    const legend = document.createElement("legend");
    legend.className = "role";
    legend.textContent = "Invited to";
    box.append(legend);
    for (const f of inviteOnly()) {
      const label = document.createElement("label");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = h.invitedTo.includes(f.id);
      cb.setAttribute("aria-describedby", `hh-h-${h.id}`);   // "Mehndi" for which household
      cb.addEventListener("change", async () => {
        const invited = cb.checked;
        const answered = !invited && h.people.some((p) => f.id in p.answers);
        const j = await call("PUT", "household-invite", { invited }, null, { id: h.id, f: f.id },
          { onError: (t) => { cb.checked = !invited; status.textContent = t; } });
        if (!j) return;
        await load();             // their RSVP and the counts change too
        await Schedule.load();    // "Invited households only (N households)" on the schedule
        status.textContent = invited ? `${h.name} invited to ${f.name}.`
          : `${h.name} no longer invited to ${f.name}.` + (answered ? " Their answers for it were removed." : "");
        list.querySelector(`li[data-id="${h.id}"] .invites input[value="${f.id}"]`)?.focus();
      });
      cb.value = String(f.id);
      label.append(cb, document.createTextNode(f.name));
      box.append(label);
    }
    return box;
  }

  /** The household's reply: who's coming to what, their note, and their RSVP link. */
  function rsvpBlock(h) {
    const box = document.createElement("span");
    box.className = "rsvp";
    const add = (text) => { const s = document.createElement("span"); s.className = "role rsvp-line"; s.textContent = text; box.append(s); };
    // Emails: when the invitation and the last reminder went, or why the last one failed
    const em = h.emails ?? {};
    const sentLine = [em.invite && `Invitation emailed ${dateText(em.invite)}`, em.reminder && `reminder ${dateText(em.reminder)}`].filter(Boolean).join(" · ");
    if (sentLine) add(sentLine);
    if (em.failed) {
      add(`${em.failed.kind === "reminder" ? "Reminder" : "Invitation"} email failed ${dateText(em.failed.at)}: ${em.failed.reason}`);
      box.lastChild.classList.add("email-failed");
    }
    if (!h.rsvpAt) add("RSVP: no reply yet");
    else {
      const fns = asked(h);
      const coming = Rsvp ? h.people.filter((p) => Rsvp.isComing(p.answers)).length : 0;
      add(`RSVP ${dateText(h.rsvpAt)}: ${coming} of ${h.people.length} coming`);
      if (Rsvp) {
        for (const p of h.people) {
          add(`${p.name}: ${Rsvp.answerText(p.answers, fns)}` + (Rsvp.isComing(p.answers) && p.meal ? ` · ${p.meal}` : "") +
              (p.dietary ? ` · ${p.dietary}` : ""));
        }
      }
      if (h.rsvpNote) add(`“${h.rsvpNote}”`);
    }
    // Their personal link, until invitations go out by email: open it, or copy it to send
    const links = document.createElement("span");
    links.className = "rsvp-links";
    const open = document.createElement("a");
    open.href = rsvpUrl(h); open.target = "_blank"; open.rel = "noopener noreferrer";
    open.textContent = "Open RSVP";
    const copy = button("Copy RSVP link", "");
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(rsvpUrl(h)); status.textContent = `Copied ${h.name}'s RSVP link.`; }
      catch { status.textContent = rsvpUrl(h); }    // no clipboard access: show it to copy by hand
    });
    links.append(open, copy);
    box.append(links);
    return box;
  }

  function editCard(h) {
    const li = document.createElement("li");
    li.dataset.id = h.id;
    const form = document.createElement("form");
    form.className = "stack";
    form.setAttribute("aria-label", `Edit ${h.name}`);
    const f = fields(h, "hh-edit");
    const err = errorLine();
    const row = document.createElement("div");
    row.className = "row";
    const cancel = button("Cancel", "ghost");
    row.append(button("Save", "", "submit"), cancel);
    form.append(f.box, err, row);
    li.append(form);
    cancel.addEventListener("click", () => closeEdit(h.id));
    form.addEventListener("keydown", (e) => { if (e.key === "Escape") closeEdit(h.id); });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      const j = await call("PUT", "household", f.read(), null, { id: h.id }, { onError: (t) => (err.textContent = t) });
      if (!j) return;
      households = j.households;
      changed();
      closeEdit(h.id);
      status.textContent = `Saved ${households.find((x) => x.id === h.id)?.name ?? ""}.`;
    });
    requestAnimationFrame(() => f.inputs.people.focus());
    return li;
  }

  function closeEdit(id) {
    editing = 0;
    render();
    list.querySelector(`li[data-id="${id}"] .edit`)?.focus();
  }

  /** "38 households, 92 guests. 4 without an email, 2 without an address." */
  function summary() {
    if (!households.length) return "No one on the invite list yet. Import a CSV or add a household below.";
    const people = households.reduce((n, h) => n + h.people.length, 0);
    const noEmail = households.filter((h) => !h.email).length, noAddr = households.filter((h) => !hasAddress(h)).length;
    return `${plural(households.length, "household")}, ${plural(people, "guest")}.` +
      (noEmail ? ` ${noEmail} without an email.` : "") + (noAddr ? ` ${noAddr} without a mailing address.` : "");
  }

  function render() {
    const words = fold(find.value.trim()).split(/\s+/).filter(Boolean);
    const want = show.value;
    const hits = households.filter((h) => {
      if (want === "no-email" && h.email) return false;
      if (want === "no-address" && hasAddress(h)) return false;
      if (want === "replied" && !h.rsvpAt) return false;
      if (want === "no-reply" && h.rsvpAt) return false;
      if (want === "not-emailed" && (h.emails?.invite || !h.email)) return false;
      if (want === "email-failed" && !h.emails?.failed) return false;
      if (want.startsWith("fn-") && !h.invitedTo.includes(Number(want.slice(3)))) return false;
      if (!words.length) return true;
      const hay = fold([h.name, ...h.people.map((p) => p.name), h.email, h.phone, h.city, h.region, h.postal].join(" "));
      return words.every((w) => hay.includes(w));
    });
    const shown = hits.slice(0, SHOW_MAX);
    const open = editing && households.find((h) => h.id === editing);
    if (open && !shown.includes(open)) shown.unshift(open);
    // keep an open form as is, so filtering doesn't wipe half-typed changes
    const openForm = editing ? list.querySelector(`li[data-id="${editing}"]:has(form)`) : null;
    list.replaceChildren(...shown.map((h) => (h.id === editing ? openForm ?? editCard(h) : card(h))));

    if (!Admin.event) status.textContent = "";
    else if (!words.length && want === "all") status.textContent = summary() + (hits.length > SHOW_MAX ? ` Showing the first ${SHOW_MAX}.` : "");
    else status.textContent = hits.length ? `Showing ${hits.length} of ${plural(households.length, "household")}.` : "Nobody matches.";
  }

  async function load() {
    editing = 0;
    if (!Admin.event) { households = []; render(); changed(); return; }
    const j = await call("GET", "households", undefined, null, {}, { onError: (t) => (status.textContent = t) });
    if (!j) return;
    households = j.households;
    render(); changed();
  }

  function report(ok, text) {
    msg.hidden = false;
    msg.className = ok ? "ok" : "err";
    msg.textContent = text;
  }

  // ---- Import a CSV (merges: adds and updates, never removes) ----
  $("hh-import").addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = $("hh-file").files[0];
    if (!file) return report(false, "Choose a CSV file first.");
    const j = await call("POST", "households/import", await file.text(), null, {}, { onError: (t) => report(false, t) });
    if (!j) return;
    $("hh-file").value = "";
    households = j.households;
    find.value = ""; show.value = "all";
    render(); changed();
    report(true, `Imported ${plural(j.people, "guest")}: ${plural(j.added, "new household")}, ${plural(j.updated, "household")} updated.`);
  });

  // ---- Download the list as a CSV (fetch, not a link, so the admin token header goes with it) ----
  $("hh-export").addEventListener("click", async () => {
    if (!Admin.event) return;
    try {
      const res = await fetch(`/api/admin/households.csv?e=${encodeURIComponent(Admin.event)}`, { headers: auth() });
      if (!res.ok) return report(false, `Download failed (HTTP ${res.status}).`);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = `${Admin.event}-invite-list.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (err) { report(false, String(err)); }
  });

  // ---- Add a household ----
  const add = fields({ people: [] }, "hh-add");
  const addErr = errorLine();
  addForm.append(add.box, addErr, button("Add household", "", "submit"));
  addForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    addErr.textContent = "";
    const j = await call("POST", "households", add.read(), null, {}, { onError: (t) => (addErr.textContent = t) });
    if (!j) return;
    households = j.households;
    changed();
    for (const input of Object.values(add.inputs)) input.value = "";
    add.inputs.name.focus();
    render();
    status.textContent = `Added ${households.find((h) => h.id === j.id)?.name ?? "the household"}. ${summary()}`;
  });

  find.addEventListener("input", render);
  show.addEventListener("change", render);
  /** "Invited to Mehndi" filters, one per invite-only function, kept in step with the schedule. */
  function syncFilters() {
    for (const o of [...show.options]) if (o.value.startsWith("fn-")) o.remove();
    for (const f of inviteOnly()) show.add(new Option(`Invited to ${f.name}`, `fn-${f.id}`));
    if (![...show.options].some((o) => o.value === show.value)) show.value = "all";
  }
  Schedule.onChange(() => { syncFilters(); render(); });   // function names, invite checkboxes
  document.addEventListener("admin:event", () => { find.value = ""; show.value = "all"; msg.hidden = true; load(); });

  return { load };
})();
