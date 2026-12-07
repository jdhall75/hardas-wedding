// Admin schedule: the functions of a multi-day wedding (name, start, a seating switch and,
// for a seated function, which uploaded guest list it uses), in the event's time zone (event-time.js).
// Guest lists are uploaded once in the "Guest lists" section (admin-lists.js), not per function.
// Uses $, call, show from admin.html; Gallery.twoTap; EventTime; Lists.
"use strict";

const Schedule = (() => {
  const list = $("fn-list"), form = $("fn-form"), status = $("fn-status");
  let fns = [], editing = 0, tz = null;   // tz: the event's zone; null = this device's
  const listeners = [];

  const when = (ms) => EventTime.format(ms, tz, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  function seatingText(f) {
    if (!f.seating) return "No seating: guests see photos";
    if (!f.listName) return "Seating: no guest list yet. Upload one, then choose it here.";
    return `Seating: ${f.usesMain ? "main list " : "list "}"${f.listName}" (${plural(f.guests, "guest")} at ${plural(f.tables, "table")})`;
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
          <button type="button" class="ghost del" aria-describedby="${id}-name">Delete</button>
        </div>`;
      li.querySelector("h2").textContent = f.name;
      li.querySelector(".when").textContent = f.endsAt
        ? `${when(f.startsAt)} until ${EventTime.format(f.endsAt, tz, sameDay(f) ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
        : when(f.startsAt);
      li.querySelector(".seat").textContent = seatingText(f);
      li.querySelector(".edit").addEventListener("click", () => edit(f));
      const del = li.querySelector(".del");
      Gallery.twoTap(del, {
        armed: () => ({ text: "Tap again to delete", prompt: `Tap again to delete ${f.name}. Its guest list stays.` }),
        reset: () => (del.textContent = "Delete"),
        announce: (t) => (status.textContent = t),
        async run() {
          const j = await call("DELETE", "function", undefined, null, { id: f.id });
          if (j) { set(j.functions); Lists.load(); status.textContent = `${f.name} deleted.`; }
        },
      });
      return li;
    }));
    status.textContent = fns.length ? plural(fns.length, "function") : "No functions yet. Without any, the guest page always shows seat search.";
  }

  /** Fill the "Guest list" choice of the form from the uploaded lists. "" = the main list. */
  function fillLists(keep = $("fn-guest-list").value) {
    const lists = Lists.lists;
    $("fn-guest-list").replaceChildren(
      new Option(lists.length ? "Main list" : "Main list (upload a list first)", ""),
      ...lists.map((l) => new Option(l.name, String(l.id))));
    if ([...$("fn-guest-list").options].some((o) => o.value === keep)) $("fn-guest-list").value = keep;
  }
  document.addEventListener("lists:change", () => fillLists());   // sent by admin-lists.js
  $("fn-seating").addEventListener("change", () => ($("fn-list-wrap").hidden = !$("fn-seating").checked));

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
    const zones = [...new Set([...EventTime.ZONES, EventTime.device(), ...(tz ? [tz] : [])])];
    tzSel.replaceChildren(...zones.map((z) => new Option(`${EventTime.zoneName(z)} (${z.split("/").pop().replace(/_/g, " ")})`, z)));
    tzSel.value = tz || EventTime.device();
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
    fillLists(f?.listId ? String(f.listId) : "");
    $("fn-list-wrap").hidden = !f?.seating;
    if (f) { form.scrollIntoView({ block: "center" }); $("fn-name").focus(); }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const startsAt = EventTime.fromInput($("fn-start").value, tz);
    if (!Number.isFinite(startsAt)) return $("fn-start").reportValidity();
    const endsAt = $("fn-end").value ? EventTime.fromInput($("fn-end").value, tz) : null;
    if (endsAt !== null && endsAt <= startsAt) {
      $("fn-end").setCustomValidity("The end must be after the start.");
      $("fn-end").reportValidity();
      return;
    }
    const body = { name: $("fn-name").value.trim(), startsAt, endsAt, seating: $("fn-seating").checked,
                   listId: $("fn-seating").checked && $("fn-guest-list").value ? Number($("fn-guest-list").value) : null };
    const j = editing
      ? await call("PUT", "function", body, null, { id: editing })
      : await call("POST", "functions", body);
    if (!j) return;
    status.textContent = editing ? `${body.name} saved.` : `${body.name} added.`;
    edit(null);
    set(j.functions);
    Lists.load();                 // which functions use each list may have changed
  });
  $("fn-end").addEventListener("input", () => $("fn-end").setCustomValidity(""));
  $("fn-cancel").addEventListener("click", () => edit(null));
  $("fn-load").addEventListener("click", load);
  document.addEventListener("admin:event", () => { edit(null); tz = null; $("fn-tz-wrap").hidden = true; set([]); load(); });

  return { load, set, get fns() { return fns; }, get tz() { return tz; }, onChange: (fn) => listeners.push(fn) };
})();
