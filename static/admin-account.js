// Admin: "Delete my account". For email-and-password accounts only (a mobile-number login is added by an
// event's owner, who removes it). Shows exactly what deleting would do to each event, then needs the
// password and the email address typed again. The rules live on the server (src/lib/server/account.js);
// this page only describes them and asks. Uses $ from admin.html; Signin (admin-signin.js).
"use strict";

(() => {
  const box = $("acct"), details = $("acct-details"), list = $("acct-events"), form = $("acct-form");
  const status = $("acct-status"), go = $("acct-go");
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  /** One line per event: what will happen to it. */
  function line(e) {
    const name = e.title ? `${e.title} (${e.event})` : e.event;
    const li = document.createElement("li");
    if (e.outcome === "delete") li.textContent = `${name}: deleted for good, with ${plural(e.households, "household")}, ${plural(e.people, "guest")} and ${plural(e.photos, "photo")}.`;
    else if (e.outcome === "blocked") li.textContent = `${name}: you're its only owner and others are on its team. Make someone else an owner, or remove them, before deleting your account.`;
    else li.textContent = `${name}: you're removed from its team. It carries on.`;
    return li;
  }

  /** Ask the server what deleting would do, and show or hide the section. */
  async function load() {
    box.hidden = true;
    if (Admin.mode !== "session") return;
    const r = await fetch("/api/auth/account");
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.canDelete) return;
    box.hidden = false;
    list.replaceChildren(...(j.events.length ? j.events.map(line) : [Object.assign(document.createElement("li"), { textContent: "You have no events. Only your sign-in is deleted." })]));
    go.disabled = j.events.some((e) => e.outcome === "blocked");
  }

  details.addEventListener("toggle", () => { if (details.open) { status.textContent = ""; load(); } });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    go.disabled = true;
    status.textContent = "Deleting…";
    try {
      const r = await fetch("/api/auth/delete-account", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: $("acct-pass").value, confirm: $("acct-confirm").value }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { status.textContent = j.error || "Couldn't delete the account. Try again."; return; }
      form.reset();
      details.open = false;
      Signin.leave("Your account has been deleted.");
    } catch { status.textContent = "Couldn't reach the server. Check your connection."; }
    finally { go.disabled = false; }
  });

  document.addEventListener("admin:event", load);
})();
