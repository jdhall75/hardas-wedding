// Admin: "Create an event" for a signed-in host (self-serve). Name, web address
// (suggested from the name, checked as you type), the venue's time zone, and what kind of event
// it is, when, and how invitations go out (the timeline form in admin-timeline.js, which shows the
// dated plan as you choose).
// Uses $ from admin.html; Signin (admin-signin.js); EventTime (event-time.js).
"use strict";

const Create = (() => {
  const panel = $("create"), form = $("create-form"), msg = $("create-msg");
  const title = $("ev-title"), slug = $("ev-slug"), note = $("ev-slug-note");
  const say = (text, err = false) => { msg.textContent = text; msg.classList.toggle("err", err); };
  const NOTE = note.textContent;
  let slugEdited = false, hostsEdited = false, timer, seq = 0;
  const hostsIn = $("ev-hosts");
  const plan = TimelineForm.mount($("ev-plan"), { prefix: "evp", required: true });   // type, date, invitations: shared with the Plan section
  /** "Maya & Theo's Wedding" -> "Maya & Theo"; otherwise nothing to suggest */
  const hostsFrom = (t) => (/^(.+?)['’]s\s+\S/.exec(t.trim())?.[1] ?? "");

  /** "Maya & Theo's Wedding" -> "maya-theos-wedding" */
  const slugify = (t) => t.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " ").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);

  async function check() {
    const mine = ++seq, value = slug.value.trim().toLowerCase();
    if (!value) { note.textContent = NOTE; note.classList.remove("err"); return; }
    try {
      const r = await fetch(`/api/events/available?e=${encodeURIComponent(value)}`);
      const j = await r.json();
      if (mine !== seq) return;
      note.textContent = j.available ? `Available. Guests' links will use ?e=${j.event}` : j.reason;
      note.classList.toggle("err", !j.available);
      slug.setCustomValidity(j.available ? "" : j.reason);
    } catch { /* offline: the server checks again on create */ }
  }
  const later = () => { clearTimeout(timer); timer = setTimeout(check, 250); };

  title.addEventListener("input", () => {
    if (!slugEdited) { slug.value = slugify(title.value); later(); }
    if (!hostsEdited) hostsIn.value = hostsFrom(title.value);
  });
  hostsIn.addEventListener("input", () => { hostsEdited = hostsIn.value !== ""; });
  slug.addEventListener("input", () => {
    slugEdited = slug.value !== "";
    slug.value = slug.value.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    slug.setCustomValidity("");
    later();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    $("ev-go").disabled = true;
    say("Creating…");
    try {
      const about = (await plan).value();
      const r = await fetch("/api/events", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: title.value, event: slug.value, hosts: hostsIn.value, tz: $("ev-tz").value, ...about }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 401) return Signin.leave("Your sign-in has ended. Sign in again to carry on.");
      if (!r.ok) return say(j.error || "Couldn't create the event. Try again.", true);
      say("");
      Signin.enter("session", Signin.login, j.events, j.event);
    } catch { say("Couldn't reach the server. Check your connection.", true); }
    finally { $("ev-go").disabled = false; }
  });

  function open(login, { first = false } = {}) {
    form.reset();
    slugEdited = hostsEdited = false;
    note.textContent = NOTE; note.classList.remove("err");
    slug.setCustomValidity("");
    EventTime.fillZoneSelect($("ev-tz"), null);
    plan.then((p) => p.set({}));
    $("create-who").textContent = first
      ? `Signed in as ${login}. Start with your event's name; you can change everything else later.`
      : `Signed in as ${login}.`;
    $("ev-cancel").hidden = first;
    $("console").hidden = true;
    panel.hidden = false;
    say("");
    title.focus();
  }
  function close() { panel.hidden = true; }

  $("ev-cancel").addEventListener("click", () => { close(); $("console").hidden = false; });
  $("ev-signout").addEventListener("click", () => $("sign-out").click());
  $("new-event").addEventListener("click", () => open(Signin.login));

  return { open, close, slugify };
})();
