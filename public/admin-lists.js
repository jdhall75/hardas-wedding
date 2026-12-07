// Admin: the guest lists that have been uploaded, one table row each: name, the day it was created,
// guests, tables, which functions use it (or "Main list"), and a Delete button.
// List names are unique within an event (the server refuses a repeat). A function with seating
// picks one of these lists in its own form (admin-functions.js); the "Main list" is the one
// guests search when the event has no schedule.
// Uses $, call from admin.html; Gallery.twoTap, EventTime, Schedule (admin-functions.js loads first).
// Tells the schedule form when the lists change with a "lists:change" event.
"use strict";

const Lists = (() => {
  const ul = $("list-list")  /* the table body */, status = $("lists-status"), mainSel = $("main-list");
  let lists = [];
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const created = (ms) => EventTime.format(ms, Schedule.tz, { year: "numeric", month: "short", day: "numeric" });

  /** One table row per list: name, created date, guests, tables, who uses it, and Delete. */
  function render() {
    ul.replaceChildren(...lists.map((l) => {
      const tr = document.createElement("tr");
      const cell = (text, cls) => { const td = document.createElement("td"); td.textContent = text; if (cls) td.className = cls; tr.append(td); return td; };
      const name = cell(l.name, "lname");
      name.id = `list-${l.id}-name`;
      cell(created(l.createdAt));
      cell(String(l.guests), "num");
      cell(String(l.tables), "num");
      const uses = [...(l.isMain ? ["Main list"] : []), ...l.usedBy];
      cell(uses.length ? uses.join(", ") : "Not used yet");
      const del = document.createElement("button");
      del.type = "button"; del.className = "ghost del"; del.textContent = "Delete";
      del.setAttribute("aria-describedby", name.id);
      const act = document.createElement("td"); act.append(del); tr.append(act);
      Gallery.twoTap(del, {
        armed: () => ({
          text: "Tap again to delete",
          prompt: `Tap again to delete ${l.name} and its ${plural(l.guests, "guest")}.` +
                  (uses.length ? ` ${uses.join(" and ")} will have no list.` : ""),
        }),
        reset: () => (del.textContent = "Delete"),
        announce: (t) => (status.textContent = t),
        async run() {
          const j = await call("DELETE", "list", undefined, null, { id: l.id });
          if (!j) return;
          set(j.lists);
          Schedule.set(j.functions);
          status.textContent = `${l.name} deleted.`;
        },
      });
      return tr;
    }));
    $("list-table").hidden = !lists.length;
    status.textContent = lists.length ? plural(lists.length, "list") : "No guest lists yet. Upload one above.";
    $("main-wrap").hidden = !lists.length;
    mainSel.replaceChildren(...lists.map((l) => new Option(l.name, String(l.id))));
    mainSel.value = String((lists.find((l) => l.isMain) ?? {}).id ?? "");
    if (!lists.some((l) => l.isMain)) mainSel.prepend(Object.assign(new Option("None chosen", ""), { selected: true }));
  }

  function set(next) {
    lists = next;
    render();
    document.dispatchEvent(new CustomEvent("lists:change"));
  }

  async function load() {
    const j = await call("GET", "lists");
    if (j) set(j.lists);
  }

  mainSel.addEventListener("change", async () => {
    if (!mainSel.value) return;
    const j = await call("PUT", "main-list", { id: Number(mainSel.value) });
    if (!j) return render();
    set(j.lists);
    Schedule.set(j.functions);
    status.textContent = "Main list changed.";
  });

  Schedule.onChange(render);        // the event's time zone shows in the dates
  document.addEventListener("admin:event", () => { set([]); load(); });

  return { load, set, get lists() { return lists; } };
})();
