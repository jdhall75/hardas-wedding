// Admin: "Email invitations". The hosts' wording (subject, a personal note, reply-to),
// a preview, a test to their own inbox, then sending to the invite list in batches:
// invitations once per household, reminders to households that haven't replied.
// The server (src/lib/server/mailer.js) checks every household again before sending,
// so a double click or a stale page can't send an invitation twice.
// Uses $, call, Admin from admin.html; Gallery.twoTap; Households.load; the
// "admin:households" event (the list, with each household's emails: {invite, reminder, failed}).
"use strict";

const EmailInvites = (() => {
  const form = $("em-form"), status = $("em-status"), counts = $("em-counts");
  const sendBtn = $("em-send"), remindBtn = $("em-remind"), frame = $("em-preview");
  const BATCH = 25;   // the server's SEND_BATCH
  let households = [];
  let settings = null;
  let replyClosed = false;

  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  /** Who each button would email right now (the server checks again). */
  const toInvite = () => households.filter((h) => h.email && !h.emails?.invite);
  const toRemind = () => households.filter((h) => h.email && h.emails?.invite && !h.rsvpAt);

  function render() {
    const inv = toInvite(), rem = toRemind();
    const noEmail = households.filter((h) => !h.email).length;
    const failed = households.filter((h) => h.emails?.failed).length;
    const sent = households.filter((h) => h.emails?.invite).length;
    counts.textContent = !households.length ? "Add households to the invite list first." :
      [`${plural(sent, "household")} emailed`, `${inv.length} not yet`,
       noEmail && `${noEmail} with no email (print their cards: the invite list download has each RSVP link)`,
       failed && `${failed} failed (see their cards)`].filter(Boolean).join(" · ") + ".";
    if (!sendBtn.classList.contains("armed")) sendBtn.textContent = inv.length ? `Email invitations to ${plural(inv.length, "household")}` : "Everyone with an email is invited";
    sendBtn.disabled = !inv.length || !settings?.ready;
    if (!remindBtn.classList.contains("armed")) remindBtn.textContent = rem.length ? `Remind ${plural(rem.length, "household")} who haven't replied` : "No one to remind";
    remindBtn.disabled = !rem.length || !settings?.ready || replyClosed;
  }

  function fill() {
    $("em-subject").value = settings.subject ?? "";
    $("em-subject").placeholder = settings.defaultSubject;
    $("em-message").value = settings.message ?? "";
    $("em-reply-to").value = settings.replyTo ?? "";
    $("em-from").textContent = settings.ready
      ? `Invitations come from ${settings.from}. Guests who hit reply write to the reply-to address.`
      : "Email isn't connected on this site yet, so nothing can be sent.";
  }

  async function load() {
    status.textContent = ""; frame.hidden = true;
    if (!Admin.event) return;
    const [s, r] = await Promise.all([
      call("GET", "email-settings", undefined, null, {}, { onError: (t) => (status.textContent = t) }),
      call("GET", "rsvp-settings", undefined, null, {}, { onError: () => {} }),
    ]);
    if (!s) return;
    settings = s; replyClosed = !!r?.closed;
    fill(); render();
  }

  const body = () => ({ subject: $("em-subject").value, message: $("em-message").value, replyTo: $("em-reply-to").value });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const j = await call("PUT", "email-settings", body(), null, {}, { onError: (t) => (status.textContent = t) });
    if (!j) return;
    settings = j; fill(); render();
    status.textContent = "Saved.";
  });

  // Preview: the first household with an email, shown in a sandboxed frame (no scripts, no links followed)
  $("em-show").addEventListener("click", async () => {
    const save = await call("PUT", "email-settings", body(), null, {}, { onError: (t) => (status.textContent = t) });
    if (!save) return;
    settings = save;
    const j = await call("POST", "emails/preview", { kind: "invite" }, null, {}, { onError: (t) => (status.textContent = t) });
    if (!j) return;
    frame.srcdoc = j.html;
    frame.title = `Preview: ${j.subject}`;
    frame.hidden = false;
    status.textContent = `Subject: ${j.subject}` + (j.to ? ` (as ${j.to} would see it)` : "");
  });

  $("em-test-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const to = $("em-test-to").value.trim();
    status.textContent = "Sending…";
    const save = await call("PUT", "email-settings", body(), null, {}, { onError: (t) => (status.textContent = t) });
    if (!save) return;
    const j = await call("POST", "emails/test", { kind: "invite", to }, null, {}, { onError: (t) => (status.textContent = t) });
    if (j) status.textContent = `Test sent to ${j.to}. Check that inbox (and its spam folder).`;
  });

  /** Send to `list` in batches, showing progress; stops when the server says so. */
  async function run(kind, list) {
    const ids = list.map((h) => h.id);
    let sent = 0, failed = 0, skipped = 0, stopped = null;
    for (let i = 0; i < ids.length && !stopped; i += BATCH) {
      status.textContent = `Sending… ${sent} of ${ids.length}`;
      const j = await call("POST", "emails/send", { kind, ids: ids.slice(i, i + BATCH) }, null, {}, { onError: (t) => (stopped = t) });
      if (!j) break;
      for (const r of j.results) r.status === "sent" ? sent++ : r.status === "failed" ? failed++ : skipped++;
      stopped = j.stopped;
    }
    await Households.load();   // their cards show what went out; this list follows via admin:households
    const what = kind === "invite" ? "invitation" : "reminder";
    status.textContent = `Sent ${plural(sent, what)}.` + (failed ? ` ${failed} failed (see their cards).` : "") +
      (stopped ? ` Stopped: ${stopped}` : "");
  }

  Gallery.twoTap(sendBtn, {
    armed: () => ({ text: "Tap again to send", prompt: `Tap again to email ${plural(toInvite().length, "household")} their invitation. Each gets it once.` }),
    reset: render,
    announce: (t) => (status.textContent = t),
    run: () => run("invite", toInvite()),
  });
  Gallery.twoTap(remindBtn, {
    armed: () => ({ text: "Tap again to send", prompt: `Tap again to remind ${plural(toRemind().length, "household")} who haven't replied.` }),
    reset: render,
    announce: (t) => (status.textContent = t),
    run: () => run("reminder", toRemind()),
  });

  document.addEventListener("admin:households", (e) => { households = e.detail; render(); });
  document.addEventListener("admin:event", load);
  return { load };
})();
