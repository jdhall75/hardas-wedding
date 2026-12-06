// Admin sign-in: email and password (anyone can make an account), a 6-digit code by text
// (people added by mobile number), or the master admin token. A signed-in host with no
// events goes to "Create an event" (admin-create.js).
// Sets Admin.mode/event/token (admin.html) and fires "admin:event" when the event changes.
"use strict";

const Signin = (() => {
  const msg = $("signin-msg");
  const pretty = (l) => window.prettyLogin ? prettyLogin(l) : l;
  const say = (text, err = false) => { msg.textContent = text; msg.classList.toggle("err", err); };
  let login = "", events = [];

  async function post(path, body) {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { ok: r.ok, status: r.status, j: await r.json().catch(() => ({})) };
  }
  const lastEventKey = () => `admin.lastEvent.${login || "token"}`;
  const remember = (event) => { try { localStorage.setItem(lastEventKey(), event); localStorage.setItem("seating.event", event); } catch {} };
  const recall = () => { try { return localStorage.getItem(lastEventKey()); } catch { return null; } };

  function showStep(step) {
    $("login-form").hidden = step !== "login";
    $("code-form").hidden = step !== "code";
    if ($("sms-login").open) (step === "login" ? $("login-id") : $("login-code")).focus();
  }

  // ---- email and password ----
  let creating = false;          // the form is in "Create an account" mode
  function pwMode(signup) {
    creating = signup;
    $("pw-go").textContent = signup ? "Create account" : "Sign in";
    $("pw-switch-text").textContent = signup ? "Have an account?" : "New here?";
    $("pw-switch").textContent = signup ? "Sign in" : "Create an account";
    $("pw-hint").hidden = !signup;
    $("pw-pass").autocomplete = signup ? "new-password" : "current-password";
    $("pw-pass").minLength = signup ? 10 : 1;
    $("signin-title").textContent = signup ? "Create an account" : "Sign in";
    say("");
  }
  $("pw-switch").addEventListener("click", () => pwMode(!creating));
  $("pw-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("pw-go").disabled = true;
    say(creating ? "Creating your account…" : "Signing in…");
    try {
      const { ok, j } = await post(creating ? "/api/auth/signup" : "/api/auth/login",
        { email: $("pw-email").value, password: $("pw-pass").value });
      if (!ok) { say(j.error || "Something went wrong. Try again.", true); return; }
      try { localStorage.setItem("admin.email", j.login); } catch {}
      $("pw-pass").value = "";
      pwMode(false);                       // next time this browser signs in, not up
      enter("session", j.login, j.events);
    } catch { say("Couldn't reach the server. Check your connection.", true); }
    finally { $("pw-go").disabled = false; }
  });

  // ---- or: mobile number -> code ----
  async function sendCode() {
    login = $("login-id").value.trim();
    $("login-go").disabled = $("code-resend").disabled = true;
    say("Sending…");
    try {
      const { ok, j } = await post("/api/auth/start", { login });
      if (!ok) return say(j.error || "Something went wrong. Try again.", true);
      $("code-sent").textContent = `If ${login} can manage an event, we've texted it a 6-digit code. It works for 10 minutes.`;
      $("login-code").value = j.devCode || "";      // local testing only
      say("");
      showStep("code");
    } catch { say("Couldn't reach the server. Check your connection.", true); }
    finally { $("login-go").disabled = $("code-resend").disabled = false; }
  }
  $("login-form").addEventListener("submit", (e) => { e.preventDefault(); sendCode(); });
  $("code-resend").addEventListener("click", sendCode);
  $("code-back").addEventListener("click", () => { say(""); showStep("login"); });

  // ---- 2. code -> signed in ----
  $("code-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("code-go").disabled = true;
    try {
      const { ok, j } = await post("/api/auth/verify", { login, code: $("login-code").value });
      if (!ok) { say(j.error || "That code didn't work.", true); $("login-code").select(); return; }
      enter("session", j.login, j.events);
    } catch { say("Couldn't reach the server. Check your connection.", true); }
    finally { $("code-go").disabled = false; }
  });

  // ---- or: the master token ----
  $("token-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const event = $("event").value.trim().toLowerCase();
    const token = $("token").value;
    const r = await fetch(`/api/admin/whoami?e=${encodeURIComponent(event)}`, { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) return say(r.status === 401 ? "That admin token isn't right." : "Check the event code.", true);
    Admin.token = token;
    enter("token", null, [{ event, role: "master" }]);
  });

  // ---- the console ----
  function enter(mode, who, evs, chosen) {
    Admin.mode = mode;
    login = who || "";
    events = evs || [];
    $("signin").hidden = true;
    $("new-event").hidden = mode !== "session";
    if (!events.length) {                      // a new host: make the first event
      $("console").hidden = true;
      return Create.open(login, { first: true });
    }
    Create.close();
    $("token").value = "";
    $("signin").hidden = true;
    $("console").hidden = false;
    $("who").textContent = mode === "token" ? "Signed in with the admin token" : `Signed in as ${pretty(who)}`;
    const pick = $("event-pick");
    pick.replaceChildren(...events.map((x) => new Option(x.title ? `${x.title} (${x.event})` : x.event, x.event)));
    $("event-pick-wrap").hidden = events.length < 2;
    const last = chosen ?? recall();
    useEvent(events.some((x) => x.event === last) ? last : events[0].event);
    say("");
  }

  function useEvent(event) {
    Admin.event = event;
    $("event-pick").value = event;
    remember(event);
    document.title = `${events.find((x) => x.event === event)?.title || event} · Admin`;
    $("out").hidden = true;
    document.dispatchEvent(new CustomEvent("admin:event", { detail: { event, role: events.find((x) => x.event === event)?.role } }));
  }
  $("event-pick").addEventListener("change", (e) => useEvent(e.target.value));

  function leave(text = "") {
    Admin.mode = null; Admin.event = ""; Admin.token = "";
    $("console").hidden = true;
    Create.close();
    $("signin").hidden = false;
    $("bar").hidden = true;
    document.body.classList.remove("has-bar");
    $("login-code").value = "";
    showStep("login");
    say(text, !!text);
  }

  $("sign-out").addEventListener("click", async () => {
    if (Admin.mode === "session") await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    leave();
    say("You're signed out.");
  });

  // Session ended (signed out elsewhere, expired, or removed from the event)
  function expired() {
    if (Admin.mode === "token") return show(false, "The admin token was refused.");
    leave("Your sign-in has ended. Sign in again to carry on.");
  }

  // ---- already signed in on this browser? ----
  (async () => {
    try {
      $("login-id").value = localStorage.getItem("admin.login") || "";
      $("pw-email").value = localStorage.getItem("admin.email") || "";
    } catch {}
    if (new URLSearchParams(location.search).has("signup")) pwMode(true);
    const r = await fetch("/api/auth/me").catch(() => null);
    if (r?.ok) { const j = await r.json(); return enter("session", j.login, j.events); }
    $("signin").hidden = false;
  })();
  $("login-form").addEventListener("submit", () => { try { localStorage.setItem("admin.login", $("login-id").value.trim()); } catch {} });

  return { expired, enter, leave, get login() { return login; }, get events() { return events; } };
})();
