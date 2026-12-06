// Kiosk mode for a tablet at the venue: only "type your name, pick it, see your table".
// Hidden switch: tap "Welcome" 5 times quickly (or Ctrl+Shift+K on a keyboard).
//  - off -> set an exit code, kiosk turns on (remembered on this device only)
//  - on  -> enter the exit code to turn it off
// In kiosk mode: no links, results clear themselves, the screen stays awake.
// Uses reset(), input and result from app.js.
"use strict";

const Kiosk = (() => {
  const KEY = "seating.kiosk";               // stores a hash of the exit code, never the code
  const RESULT_MS = 30000, IDLE_MS = 60000, TAPS = 5, TAP_WINDOW = 3000;
  const body = document.body;
  let wake = null, resultTimer = null, idleTimer = null, fails = 0, lockedUntil = 0;

  const stored = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };
  const on = () => !!stored()?.hash;
  async function hash(code, salt) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${code}`));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  // ---- the switch dialog ---------------------------------------------------------------
  const dlg = document.createElement("dialog");
  dlg.className = "kiosk-dialog";
  dlg.setAttribute("aria-labelledby", "k-title");
  dlg.innerHTML = `
    <form method="dialog" novalidate>
      <h2 id="k-title"></h2>
      <p id="k-text"></p>
      <label for="k-code">Exit code</label>
      <input id="k-code" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off"
             minlength="4" maxlength="8" aria-describedby="k-text k-msg">
      <p id="k-msg" class="k-msg" role="status"></p>
      <div class="k-buttons">
        <button type="button" id="k-cancel">Cancel</button>
        <button type="submit" id="k-ok"></button>
      </div>
    </form>`;
  body.append(dlg);
  const $k = (id) => document.getElementById(id);
  const codeEl = $k("k-code"), msg = $k("k-msg");

  function openSwitch() {
    const enabling = !on();
    $k("k-title").textContent = enabling ? "Turn on kiosk mode" : "Leave kiosk mode";
    $k("k-text").textContent = enabling
      ? "Choose a 4 to 8 digit code. You'll need it to turn kiosk mode off on this tablet."
      : "Enter the exit code.";
    $k("k-ok").textContent = enabling ? "Turn on" : "Turn off";
    codeEl.value = ""; msg.textContent = "";
    dlg.showModal();
    codeEl.focus();
  }
  $k("k-cancel").addEventListener("click", () => dlg.close());

  dlg.querySelector("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = codeEl.value.trim();
    if (!/^\d{4,8}$/.test(code)) { msg.textContent = "Use 4 to 8 digits."; codeEl.focus(); return; }
    if (!on()) {
      const salt = crypto.getRandomValues(new Uint32Array(2)).join("-");
      try { localStorage.setItem(KEY, JSON.stringify({ salt, hash: await hash(code, salt) })); }
      catch { msg.textContent = "This browser won't save settings (private mode?)."; return; }
      dlg.close();
      apply();
      return;
    }
    if (Date.now() < lockedUntil) { msg.textContent = "Too many tries. Wait a moment."; return; }
    const s = stored();
    if (await hash(code, s.salt) === s.hash) {
      fails = 0;
      try { localStorage.removeItem(KEY); } catch {}
      dlg.close();
      apply();
    } else {
      fails++;
      if (fails >= 5) { lockedUntil = Date.now() + 30000; fails = 0; }
      msg.textContent = "That code isn't right.";
      codeEl.value = ""; codeEl.focus();
    }
  });

  // Secret gesture: 5 quick taps on "Welcome"; or Ctrl+Shift+K
  let taps = [];
  document.querySelector(".welcome")?.addEventListener("pointerdown", () => {
    const now = Date.now();
    taps = taps.filter((t) => now - t < TAP_WINDOW).concat(now);
    if (taps.length >= TAPS) { taps = []; openSwitch(); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); openSwitch(); }
  });

  // ---- kiosk behaviour --------------------------------------------------------------------
  // ---- slideshow: while the tablet isn't seating anyone ------------------------------------
  // Shows after a minute idle on a clean search screen, or all the time during a function
  // without seating. A tap brings the search back (when there is one).
  let show = null, hintTimer, ssTaps = [];
  const photosMode = () => body.dataset.mode === "photos";
  function slideshow() {
    if (show || typeof Slideshow === "undefined" || !TOKEN) return show;
    show = Slideshow.create({ event: EVENT, token: TOKEN });
    const hint = document.createElement("p");
    hint.className = "ss-hint"; hint.hidden = true;
    hint.textContent = "Scan the QR code to share your photos";
    show.el.append(hint);
    document.body.append(show.el);
    show.el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const now = Date.now();                      // the same 5-tap secret switch works here
      ssTaps = [...ssTaps.filter((t) => now - t < TAP_WINDOW), now];
      if (ssTaps.length >= TAPS) { ssTaps = []; openSwitch(); return; }
      if (!photosMode()) { stopSlideshow(); idle(); input.focus(); return; }
      hint.hidden = false;
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => (hint.hidden = true), 4000);
    });
    return show;
  }
  function startSlideshow() { if (on() && !dlg.open) slideshow()?.start(); }
  function stopSlideshow() { show?.stop(); }
  document.addEventListener("schedule:change", () => {
    if (!on()) return;
    if (photosMode()) startSlideshow(); else if (show?.running) { stopSlideshow(); idle(); }
  });

  function apply() {
    const k = on();
    body.classList.toggle("kiosk", k);
    if (!k) stopSlideshow(); else if (photosMode()) startSlideshow();
    document.getElementById("reset").textContent = k ? "Find another guest" : "Not you? Search again";
    if (k) { keepAwake(); fullscreen(); idle(); }
    else {
      wake?.release().catch(() => {}); wake = null;
      clearTimeout(resultTimer); clearTimeout(idleTimer);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
  }

  async function keepAwake() {
    if (!on() || wake || !("wakeLock" in navigator)) return;
    try { wake = await navigator.wakeLock.request("screen"); wake.addEventListener("release", () => (wake = null)); }
    catch {}
  }
  function fullscreen() {
    if (on() && !document.fullscreenElement && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
    }
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) keepAwake(); });
  // fullscreen and wake lock need a tap; re-take them on any touch (e.g. after the screen slept)
  document.addEventListener("pointerdown", () => { if (on()) { fullscreen(); keepAwake(); } }, true);

  // Back to a clean search screen, keyboard down, ready for the next guest
  function cleanSlate() {
    clearTimeout(resultTimer);
    if (dlg.open) return;
    reset();
    input.blur();
    window.scrollTo(0, 0);
  }
  function idle() {
    clearTimeout(idleTimer);
    if (!on()) return;
    idleTimer = setTimeout(() => {
      if (input.value || !result.hidden) { cleanSlate(); idle(); }   // tidy up first, slideshow a minute later
      else startSlideshow();
    }, IDLE_MS);
  }
  ["pointerdown", "keydown", "input"].forEach((t) => document.addEventListener(t, () => { if (!show?.running) idle(); }, true));

  document.addEventListener("seat:shown", () => {
    if (!on()) return;
    clearTimeout(resultTimer);
    resultTimer = setTimeout(cleanSlate, RESULT_MS);
  });

  // No long-press menus, link previews or text selection on the tablet
  document.addEventListener("contextmenu", (e) => { if (on()) e.preventDefault(); });
  // Belt and braces: nothing navigates away while in kiosk mode
  document.addEventListener("click", (e) => { if (on() && e.target.closest("a[href]")) e.preventDefault(); }, true);

  apply();
  return { get on() { return on(); }, openSwitch };
})();
