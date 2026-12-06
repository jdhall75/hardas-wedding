// Admin: "RSVPs". The reply-by day and meal choices, then the counts: per function who's
// coming, who isn't and who hasn't answered; meals; households replied. Plus a CSV of
// every answer (for the caterer or planner).
// Uses $, call, auth, Admin from admin.html; Schedule; the "admin:households" event that
// admin-households.js sends whenever the invite list changes.
"use strict";

(() => {
  const form = $("rsvp-form"), status = $("rsvp-status"), summary = $("rsvp-summary");
  let households = [];
  let settings = { deadline: null, meals: [], closed: false };

  // Shared with the guests' RSVP page: isComing() and the "Please reply by" date
  let Rsvp = null, Text = null;
  Promise.all([import("/shared/rsvp-text.js"), import("/shared/event-text.js")])
    .then(([r, t]) => { Rsvp = r; Text = t; render(); }).catch(() => {});

  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const asked = () => (Schedule.fns?.length ? Schedule.fns : [{ id: 0, name: "Attending" }]);

  /** A small table: one row per function, with coming / not coming / no answer counts. */
  function render() {
    summary.replaceChildren();
    if (!Admin.event || !Rsvp) return;
    const people = households.flatMap((h) => h.people);
    const replied = households.filter((h) => h.rsvpAt).length;

    const lead = document.createElement("p");
    lead.textContent = households.length
      ? `${replied} of ${plural(households.length, "household")} replied.` +
        (settings.deadline ? ` ${settings.closed ? "Replies closed after" : "Reply by"} ${Text.dayText(settings.deadline)}.` : "")
      : "Add households to the invite list to start collecting RSVPs.";
    summary.append(lead);
    if (!people.length) return;

    const table = document.createElement("table");
    const head = table.createTHead().insertRow();
    for (const [i, t] of ["", "Yes", "No", "No reply"].entries()) {
      const th = document.createElement("th");
      th.scope = "col"; th.textContent = t;
      if (!i) { const sr = document.createElement("span"); sr.className = "sr-only"; sr.textContent = "Function"; th.replaceChildren(sr); }
      head.append(th);
    }
    const body = table.createTBody();
    for (const f of asked()) {
      let yes = 0, no = 0, none = 0;
      // only households asked about this function (family-only ones: just those invited)
      for (const h of households) {
        if (!Rsvp.askedFor(Schedule.fns ?? [], h.invitedTo).some((x) => x.id === f.id)) continue;
        for (const p of h.people) {
          const v = p.answers[f.id];
          if (v === 1) yes++; else if (v === 0) no++; else none++;
        }
      }
      const row = body.insertRow();
      const th = document.createElement("th");
      th.scope = "row"; th.textContent = f.name + (f.inviteOnly ? " (invited only)" : "");
      row.append(th);
      for (const n of [yes, no, none]) row.insertCell().textContent = String(n);
    }
    summary.append(table);

    // Meals among the people coming to anything
    if (settings.meals.length) {
      const counts = new Map(settings.meals.map((m) => [m, 0]));
      let unchosen = 0;
      for (const p of people) {
        if (!Rsvp.isComing(p.answers)) continue;
        if (counts.has(p.meal)) counts.set(p.meal, counts.get(p.meal) + 1); else unchosen++;
      }
      const meals = document.createElement("p");
      meals.textContent = "Meals: " + [...counts].map(([m, n]) => `${m} ${n}`).join(" · ") + (unchosen ? ` · not chosen ${unchosen}` : "");
      summary.append(meals);
    }
    const diet = people.filter((p) => p.dietary).length;
    if (diet) {
      const d = document.createElement("p");
      d.textContent = `${plural(diet, "guest")} noted dietary needs (in the CSV, and on each household's card).`;
      summary.append(d);
    }
  }

  function fill() {
    $("rsvp-deadline").value = settings.deadline ?? "";
    $("rsvp-meals").value = settings.meals.join("\n");
  }

  async function load() {
    status.textContent = "";
    if (!Admin.event) return;
    const j = await call("GET", "rsvp-settings", undefined, null, {}, { onError: (t) => (status.textContent = t) });
    if (!j) return;
    settings = j;
    fill();
    render();
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const j = await call("PUT", "rsvp-settings", { deadline: $("rsvp-deadline").value, meals: $("rsvp-meals").value },
                         null, {}, { onError: (t) => (status.textContent = t) });
    if (!j) return;
    settings = j;
    fill();
    render();
    status.textContent = "Saved. Guests see it next time they open their RSVP.";
  });

  $("rsvp-export").addEventListener("click", async () => {
    if (!Admin.event) return;
    try {
      const res = await fetch(`/api/admin/rsvps.csv?e=${encodeURIComponent(Admin.event)}`, { headers: auth() });
      if (!res.ok) { status.textContent = `Download failed (HTTP ${res.status}).`; return; }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = `${Admin.event}-rsvps.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (err) { status.textContent = String(err); }
  });

  document.addEventListener("admin:households", (e) => { households = e.detail; render(); });
  document.addEventListener("admin:event", load);
  Schedule.onChange(render);
})();
