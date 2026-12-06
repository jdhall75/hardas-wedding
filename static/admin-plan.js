// Admin: "Seating plan". Tables have a size and numbered seats; the people who said yes are
// dropped into open seats. All rules (full tables, taken seats, who may be seated) are enforced
// by the server (src/lib/server/plan.js); this page shows the plan and sends changes.
// Wording and "does it fit" helpers are shared with the server: static/shared/plan-text.js.
// Uses $, call, Admin from admin.html and Schedule from admin-functions.js.
"use strict";

(async () => {
  const Text = await import("/shared/plan-text.js");
  const sel = $("pl-fn"), size = $("pl-size"), count = $("pl-count"), status = $("pl-status");
  let fn = 0;          // the function being planned (0 = the event, when it has no schedule)
  let plan = null;     // the last plan the server sent

  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const say = (t) => { status.textContent = t || ""; };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  /** Sends a change; on success redraws from the plan the server returns. Errors show in the status line. */
  async function change(body, done) {
    say("");
    const j = await call("PUT", "seating", body, null, { f: String(fn) }, { onError: say });
    if (!j) return false;
    plan = j; render(); if (done) say(done);
    return true;
  }

  /** The seats a person is waiting for: the people of each household not yet at a table. */
  const waiting = () => (plan?.households ?? []).map((h) => ({ h, who: Text.unseated(h) })).filter((x) => x.who.length);

  function render() {
    if (!plan) return;
    if (document.activeElement !== size) size.value = plan.tableSize ?? "";

    // People who are seated but changed their answer to "not coming"
    const gone = $("pl-gone");
    gone.replaceChildren();
    gone.hidden = !plan.notComing.length;
    for (const p of plan.notComing) {
      const row = el("p", "", `${p.name} is no longer coming but still has a seat at ${p.table}.`);
      const b = el("button", "ghost", "Remove seat");
      b.type = "button"; b.addEventListener("click", () => change({ assign: [{ personId: p.personId, table: "" }] }));
      row.append(b); gone.append(row);
    }

    // Households waiting: seat them together at a table with room for all of them
    const wait = $("pl-wait");
    wait.replaceChildren(...waiting().map(({ h, who }) => {
      const li = el("li", "team-item");
      li.append(el("strong", "", h.name), el("span", "", ` ${who.map((p) => p.name).join(", ")}`));
      const fits = Text.tablesFitting(plan.tables, who.length);
      const pick = el("select");
      pick.setAttribute("aria-label", `Seat ${h.name} at`);
      pick.append(new Option(fits.length ? "Seat together at…" : `No table with ${plural(who.length, "free seat")}`, ""),
        ...fits.map((t) => new Option(`${t.name} (${plural(Text.freeSeats(t), "seat")} free)`, t.name)));
      pick.disabled = !fits.length;
      pick.addEventListener("change", () => pick.value && change({ assign: who.map((p) => ({ personId: p.id, table: pick.value })) }));
      li.append(el("br"), pick);
      return li;
    }));
    const left = plan.waiting;
    $("pl-waiting").textContent = (plan.households.length ? "" : "Nobody has said yes to this yet. ") +
      (left.people ? `${plural(left.people, "invited person")} (${plural(left.households, "household")}) haven't answered yet.` : "");

    // Table cards
    $("pl-tables").replaceChildren(...plan.tables.map(tableCard));
    if (!plan.tables.length) $("pl-tables").append(el("li", "hint", plan.tableSize ? "No tables yet. Use Add." : "Set seats per table, then add tables."));
  }

  function tableCard(t) {
    const li = el("li", "pl-table");
    const head = el("header");
    head.append(el("h3", "", t.name));
    const fill = el("span", "pl-fill" + (t.seated >= t.size ? " full" : ""), Text.fillText(t.seated, t.size));
    head.append(fill);
    li.append(head);

    // Everyone still waiting, to offer in an empty seat
    const people = waiting().flatMap(({ h, who }) => who.map((p) => ({ id: p.id, label: `${p.name} (${h.name})` })));
    const seats = el("ol", "pl-seats");
    seats.style.listStyle = "none";
    t.slots.forEach((s, i) => {
      const row = el("li", "pl-seat" + (s ? "" : " empty"));
      row.append(el("span", "n", String(i + 1)));
      if (s) {
        row.append(el("span", "who", s.name));
        const b = el("button", "ghost", "Unseat");
        b.type = "button"; b.setAttribute("aria-label", `Unseat ${s.name} from ${t.name} seat ${i + 1}`);
        b.disabled = !s.personId;      // seats from a CSV are edited under Manage guests
        b.title = s.personId ? "" : "This seat came from an uploaded list. Edit it under Manage guests.";
        b.addEventListener("click", () => s.personId && change({ assign: [{ personId: s.personId, table: "" }] }));
        row.append(b);
      } else {
        const pick = el("select");
        pick.setAttribute("aria-label", `Seat someone at ${t.name} seat ${i + 1}`);
        pick.append(new Option(people.length ? "Empty. Seat someone…" : "Empty", ""), ...people.map((p) => new Option(p.label, String(p.id))));
        pick.disabled = !people.length;
        pick.addEventListener("change", () => pick.value && change({ assign: [{ personId: Number(pick.value), table: t.name, seat: i + 1 }] }));
        row.append(pick, el("span"));
      }
      seats.append(row);
    });
    li.append(seats);
    // Seated without a numbered seat (from an uploaded list)
    if (t.extra.length) li.append(el("p", "hint", `Also at this table, without a seat number: ${t.extra.map((x) => x.name).join(", ")}.`));

    const row = el("div", "row");
    const sz = el("input", "pl-size"); sz.type = "number"; sz.min = "1"; sz.max = "100"; sz.value = String(t.size);
    sz.setAttribute("aria-label", `Seats at ${t.name}`);
    sz.addEventListener("change", async () => { if (!(await change({ tables: { resize: [{ name: t.name, size: Number(sz.value) }] } }))) sz.value = String(t.size); });
    const rm = el("button", "ghost", "Remove table");
    rm.type = "button"; rm.disabled = t.seated > 0; rm.title = t.seated ? "Unseat everyone first." : "";
    rm.addEventListener("click", () => change({ tables: { remove: [t.name] } }));
    row.append(el("span", "caps", "Seats"), sz, rm);
    li.append(row);
    return li;
  }

  async function load() {
    const j = await call("GET", "seating", null, null, { f: String(fn) }, { onError: say });
    if (j) { plan = j; render(); }
  }

  /** The plan-for picker: each function with its own seating; "The event" when there's no schedule. */
  function setFunctions(fns) {
    const seated = fns.filter((f) => f.seating);
    $("pl-fn-wrap").hidden = !fns.length;
    sel.replaceChildren(...seated.map((f) => new Option(f.name, String(f.id))));
    const next = fns.length ? (seated.some((f) => f.id === fn) ? fn : seated[0]?.id ?? null) : 0;
    $("pl-fn-wrap").hidden = !fns.length || !seated.length;
    plan = null;
    $("pl-tables").replaceChildren(); $("pl-wait").replaceChildren();
    if (next === null) { say(fns.length ? "Turn on seating for a function in the schedule to plan it here." : ""); return; }
    fn = next; sel.value = String(fn); say(""); load();
  }

  sel.addEventListener("change", () => { fn = Number(sel.value); load(); });
  size.addEventListener("change", () => change({ tableSize: size.value === "" ? null : Number(size.value) }));
  $("pl-setup").addEventListener("submit", async (e) => {
    e.preventDefault();
    const n = Math.max(1, Math.min(50, Number(count.value) || 1));
    // Seats per table, if just typed, goes along with the first tables
    const body = { tables: { add: Array.from({ length: n }, () => ({})) } };
    if (size.value !== "" && Number(size.value) !== plan?.tableSize) body.tableSize = Number(size.value);
    if (await change(body)) say(`Added ${plural(n, "table")}.`);
  });

  Schedule.onChange(setFunctions);
  document.addEventListener("admin:event", () => { plan = null; fn = 0; setFunctions(Schedule.fns ?? []); });
  // A change to the invite list or someone's answer can change who is waiting
  document.addEventListener("admin:households", () => plan && load());
  if (Admin.event) setFunctions(Schedule.fns ?? []);
})();
