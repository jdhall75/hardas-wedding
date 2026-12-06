// Admin schedule: the functions of a multi-day wedding (name, start, seating switch,
// and a seating CSV per seated function), in the event's time zone (event-time.js).
// Uses $, call, show from admin.html; Gallery.twoTap; EventTime.
"use strict";

const Schedule = (() => {
  const list = $("fn-list"), form = $("fn-form"), status = $("fn-status");
  let fns = [], editing = 0, tz = null;   // tz: the event's zone; null = this device's
  const listeners = [];

  const when = (ms) => EventTime.format(ms, tz, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  function seatingText(f) {
    if (!f.seating) return "No seating: guests see photos";
    return f.guests ? `Seating: ${plural(f.guests, "guest")} at ${plural(f.tables, "table")}` : "Seating: uses the main list";
  }

  const sameDay = (f) => EventTime.sameDay(f.startsAt, f.endsAt, tz);

  function render() {
    list.replaceChildren(...fns.map((f) => {
      const li = document.createElement("li");
      li.className = "fn";
      const id = `fn-${f.id}`;
      li.innerHTML = `
        <h2 id="${id}-name"></h2>
        <p class="when"></p>
        <p class="seat"></p>
        <div class="row">
          <button type="button" class="ghost edit" aria-describedby="${id}-name">Edit</button>
          ${f.seating ? `<label class="file-btn">Upload seating CSV
            <input type="file" accept=".csv,text/csv" class="sr-only" aria-describedby="${id}-name"></label>` : ""}
          <button type="button" class="ghost del" aria-describedby="${id}-name">Delete</button>
        </div>`;
      li.querySelector("h2").textContent = f.name;
      li.querySelector(".when").textContent = f.endsAt
        ? `${when(f.startsAt)} until ${EventTime.format(f.endsAt, tz, sameDay(f) ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
        : when(f.startsAt);
      li.querySelector(".seat").textContent = seatingText(f) +
        (f.inviteOnly ? ` · Invited households only (${plural(f.invitedHouseholds ?? 0, "household")})` : "");
      li.querySelector(".edit").addEventListener("click", () => edit(f));
      li.querySelector("input[type=file]")?.addEventListener("change", async (e) => {
        const file = e.target.files[0];
        e.target.value = "";
        if (!file) return;
        const j = await call("POST", "upload", await file.text(), null, uploadQuery({ f: f.id }));
        if (j) { show(true, `${f.name}: loaded ${plural(j.count, "guest")} across ${plural(j.tables, "table")}.`); load(); Guests.reload(f.id); }
      });
      const del = li.querySelector(".del");
      Gallery.twoTap(del, {
        armed: () => ({ text: "Tap again to delete", prompt: `Tap again to delete ${f.name}${f.guests ? " and its seating list" : ""}.` }),
        reset: () => (del.textContent = "Delete"),
        announce: (t) => (status.textContent = t),
        async run() {
          const j = await call("DELETE", "function", undefined, null, { id: f.id });
          if (j) { set(j.functions); status.textContent = `${f.name} deleted.`; }
        },
      });
      return li;
    }));
    status.textContent = fns.length ? plural(fns.length, "function") : "No functions yet. Without any, the guest page always shows seat search.";
  }

  function set(next) {
    fns = next;
    render();
    for (const fn of listeners) fn(fns);
  }

  async function load() {
    const j = await call("GET", "functions");
    if (!j) return;
    form.hidden = false;
    setZone(j.tz ?? null);
    set(j.functions);
  }

  // ---- time zone
  const tzSel = $("fn-tz");
  function setZone(next) {
    tz = next;
    EventTime.fillZoneSelect(tzSel, tz);
    $("fn-tz-wrap").hidden = false;
    $("fn-tz-note").textContent = tz
      ? `Every time here is ${EventTime.zoneName(tz)}, on any device.`
      : `Not set yet, so times follow this device (${EventTime.zoneName(null)}). Pick the venue's time zone.`;
  }
  tzSel.addEventListener("change", async () => {
    const j = await call("PUT", "timezone", { tz: tzSel.value });
    if (!j) return setZone(tz);
    setZone(j.tz);
    render();
    for (const fn of listeners) fn(fns);
    if (editing) edit(fns.find((f) => f.id === editing));
    status.textContent = `Times now shown in ${EventTime.zoneName(tz)}.`;
  });

  function edit(f) {
    editing = f ? f.id : 0;
    $("fn-legend").textContent = f ? `Edit ${f.name}` : "Add a function";
    $("fn-save").textContent = f ? "Save changes" : "Add function";
    $("fn-cancel").hidden = !f;
    $("fn-name").value = f?.name ?? "";
    $("fn-start").value = f ? EventTime.toInput(f.startsAt, tz) : "";
    $("fn-end").value = f?.endsAt ? EventTime.toInput(f.endsAt, tz) : "";
    $("fn-seating").checked = !!f?.seating;
    $("fn-invite-only").checked = !!f?.inviteOnly;
    syncEnd();
    if (f) { form.scrollIntoView({ block: "center" }); $("fn-name").focus(); }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const startsAt = EventTime.fromInput($("fn-start").value, tz);
    if (!Number.isFinite(startsAt)) return $("fn-start").reportValidity();
    const endsAt = $("fn-end").value ? EventTime.fromInput($("fn-end").value, tz) : null;
    if (checkEnd()) { $("fn-end").reportValidity(); return; }
    const body = { name: $("fn-name").value.trim(), startsAt, endsAt, seating: $("fn-seating").checked,
                   inviteOnly: $("fn-invite-only").checked };   // family only: just the households ticked for it
    const j = editing
      ? await call("PUT", "function", body, null, { id: editing })
      : await call("POST", "functions", body);
    if (!j) return;
    status.textContent = editing ? `${body.name} saved.` : `${body.name} added.`;
    edit(null);
    set(j.functions);
  });
  // ---- the end time follows the start ----
  // The end picker can't go before the start (min) or past the 48-hour limit the
  // server enforces (max), opens on the start's day, and says so at once if the
  // end would be before the start (e.g. the start was moved later afterwards).
  const startIn = $("fn-start"), endIn = $("fn-end");
  const MAX_MS = 48 * 3600e3;
  let prefilled = "";      // the start we put in an empty end box, so the picker opens there

  function checkEnd() {
    const s = EventTime.fromInput(startIn.value, tz), e = EventTime.fromInput(endIn.value, tz);
    const bad = !endIn.value || !Number.isFinite(s) || !Number.isFinite(e) ? ""
      : e <= s ? "The end must be after the start."
      : e - s > MAX_MS ? "A function can run at most 48 hours."
      : "";
    endIn.setCustomValidity(bad);
    return bad;
  }

  function syncEnd() {
    endIn.min = startIn.value || "";
    const s = EventTime.fromInput(startIn.value, tz);
    endIn.max = Number.isFinite(s) ? EventTime.toInput(s + MAX_MS, tz) : "";
    if (checkEnd()) endIn.reportValidity();     // the start moved past the end: say so now
  }

  startIn.addEventListener("input", syncEnd);
  startIn.addEventListener("change", syncEnd);
  // Opening an empty end box: start it at the start time
  const prefill = () => {
    if (!endIn.value && startIn.value) { endIn.value = prefilled = startIn.value; }
  };
  endIn.addEventListener("focus", prefill);
  endIn.addEventListener("pointerdown", prefill);
  endIn.addEventListener("input", () => { prefilled = ""; if (checkEnd()) endIn.reportValidity(); });
  endIn.addEventListener("change", () => { prefilled = ""; if (checkEnd()) endIn.reportValidity(); });
  // Left untouched: it's still optional, so empty it again
  endIn.addEventListener("blur", () => { if (prefilled && endIn.value === prefilled) { endIn.value = ""; endIn.setCustomValidity(""); } prefilled = ""; });
  $("fn-cancel").addEventListener("click", () => edit(null));
  $("fn-load").addEventListener("click", load);
  document.addEventListener("admin:event", () => { edit(null); tz = null; $("fn-tz-wrap").hidden = true; set([]); load(); });

  return { load, get fns() { return fns; }, get tz() { return tz; }, onChange: (fn) => listeners.push(fn) };
})();
