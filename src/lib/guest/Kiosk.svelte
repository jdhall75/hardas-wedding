<!--
  Kiosk mode for a tablet at the venue: only "type your name, pick it, see your table".

  Hidden switch: tap "Welcome" 5 times quickly (the page calls tap()), or Ctrl+Shift+K.
    off -> set a 4 to 8 digit exit code; kiosk turns on (remembered on this tablet only,
           and only a salted hash of the code is stored)
    on  -> enter the exit code to turn it off (5 wrong tries: a 30 s pause)
  While on: no links, a seat card clears itself after 30 s, the screen stays awake and
  full screen, and the slideshow plays when idle or during a function without seating.

  Props
    event, token, eventInfo   for the slideshow
    photos       true during a function without seating (slideshow all the time)
    isBusy()     someone is typing or reading a card
    cleanSlate() back to an empty search with the keyboard down
    focusSearch()
    on           (bindable) kiosk mode is on; the page changes its wording with it
  Methods (bind:this)
    tap()              one tap of the secret gesture
    scheduleChanged()  after `photos` changes
    seatShown()        a seat card came up
-->
<script>
  import { onMount } from "svelte";
  import Slideshow from "./Slideshow.svelte";

  const KEY = "seating.kiosk";
  const RESULT_MS = 30000, IDLE_MS = 60000, TAPS = 5, TAP_WINDOW = 3000;

  /** @type {{ event: string, token: string, eventInfo: any, photos: boolean,
   *            isBusy: () => boolean, cleanSlate: () => void, focusSearch: () => void, on?: boolean }} */
  let { event, token, eventInfo, photos, isBusy, cleanSlate, focusSearch, on = $bindable(false) } = $props();

  // ---- the saved switch ----
  const stored = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };
  on = !!stored()?.hash;

  async function hash(code, salt) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${code}`));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  // ---- the switch dialog ----
  /** @type {HTMLDialogElement | undefined} */ let dlg = $state();
  /** @type {HTMLInputElement | undefined} */ let codeEl = $state();
  let enabling = $state(true);
  let code = $state("");
  let msg = $state("");
  let fails = 0, lockedUntil = 0;

  function openSwitch() {
    enabling = !on;
    code = ""; msg = "";
    dlg?.showModal();
    codeEl?.focus();
  }

  async function submit(e) {
    e.preventDefault();
    const c = code.trim();
    if (!/^\d{4,8}$/.test(c)) { msg = "Use 4 to 8 digits."; codeEl?.focus(); return; }
    if (!on) {
      const salt = crypto.getRandomValues(new Uint32Array(2)).join("-");
      try { localStorage.setItem(KEY, JSON.stringify({ salt, hash: await hash(c, salt) })); }
      catch { msg = "This browser won't save settings (private mode?)."; return; }
      dlg?.close();
      setOn(true);
      return;
    }
    if (Date.now() < lockedUntil) { msg = "Too many tries. Wait a moment."; return; }
    const s = stored();
    if (await hash(c, s.salt) === s.hash) {
      fails = 0;
      try { localStorage.removeItem(KEY); } catch {}
      dlg?.close();
      setOn(false);
    } else {
      fails++;
      if (fails >= 5) { lockedUntil = Date.now() + 30000; fails = 0; }
      msg = "That code isn't right.";
      code = ""; codeEl?.focus();
    }
  }

  // ---- the secret gesture ----
  let taps = [];
  export function tap() {
    const now = Date.now();
    taps = [...taps.filter((t) => now - t < TAP_WINDOW), now];
    if (taps.length >= TAPS) { taps = []; openSwitch(); }
  }

  // ---- kiosk behaviour ----
  /** @type {Slideshow | undefined} */ let show = $state();
  let hint = $state(false);
  let wake = null, resultTimer, idleTimer, hintTimer;

  function setOn(k) {
    on = k;
    document.body.classList.toggle("kiosk", k);
    if (k) { keepAwake(); fullscreen(); idle(); if (photos) startSlideshow(); }
    else {
      show?.stop();
      wake?.release().catch(() => {}); wake = null;
      clearTimeout(resultTimer); clearTimeout(idleTimer);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
  }

  async function keepAwake() {
    if (!on || wake || !("wakeLock" in navigator)) return;
    try { wake = await navigator.wakeLock.request("screen"); wake.addEventListener("release", () => (wake = null)); }
    catch {}
  }
  function fullscreen() {
    if (on && !document.fullscreenElement && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
    }
  }

  function startSlideshow() { if (on && !dlg?.open && token) show?.start(); }

  /** Back to a clean search screen, ready for the next guest. */
  function tidy() {
    clearTimeout(resultTimer);
    if (dlg?.open) return;
    cleanSlate();
    window.scrollTo(0, 0);
  }

  // After a minute untouched: tidy up first, slideshow a minute later
  function idle() {
    clearTimeout(idleTimer);
    if (!on) return;
    idleTimer = setTimeout(() => {
      if (isBusy()) { tidy(); idle(); } else startSlideshow();
    }, IDLE_MS);
  }

  function onSlideshowTap(e) {
    e.preventDefault();
    tap();                                        // the secret switch works here too
    if (!photos) { show?.stop(); idle(); focusSearch(); return; }
    hint = true;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => (hint = false), 4000);
  }

  // ---- calls from the page ----
  /** The schedule moved on: photos-only means slideshow; back to seating stops it. */
  export function scheduleChanged() {
    if (!on) return;
    if (photos) startSlideshow(); else if (show?.isRunning()) { show.stop(); idle(); }
  }

  /** A seat card came up: clear it after RESULT_MS. */
  export function seatShown() {
    if (!on) return;
    clearTimeout(resultTimer);
    resultTimer = setTimeout(tidy, RESULT_MS);
  }

  onMount(() => {
    setOn(on);
    // listeners on the whole page (capture: before anything else sees the event)
    const activity = () => { if (!show?.isRunning()) idle(); };
    const retake = () => { if (on) { fullscreen(); keepAwake(); } };
    const keys = (e) => { if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); openSwitch(); } };
    const noMenu = (e) => { if (on) e.preventDefault(); };           // no long-press menus
    const noLinks = (e) => { if (on && e.target.closest("a[href]")) e.preventDefault(); };
    const visible = () => { if (!document.hidden) keepAwake(); };
    const opts = { capture: true };
    for (const t of ["pointerdown", "keydown", "input"]) document.addEventListener(t, activity, opts);
    document.addEventListener("pointerdown", retake, opts);
    document.addEventListener("keydown", keys);
    document.addEventListener("contextmenu", noMenu);
    document.addEventListener("click", noLinks, opts);
    document.addEventListener("visibilitychange", visible);
    return () => {                                 // the page is leaving: undo all of it
      for (const t of ["pointerdown", "keydown", "input"]) document.removeEventListener(t, activity, opts);
      document.removeEventListener("pointerdown", retake, opts);
      document.removeEventListener("keydown", keys);
      document.removeEventListener("contextmenu", noMenu);
      document.removeEventListener("click", noLinks, opts);
      document.removeEventListener("visibilitychange", visible);
      clearTimeout(resultTimer); clearTimeout(idleTimer); clearTimeout(hintTimer);
      wake?.release().catch(() => {});
      document.body.classList.remove("kiosk");
    };
  });
</script>

<dialog class="kiosk-dialog" aria-labelledby="k-title" bind:this={dlg}>
  <form method="dialog" novalidate onsubmit={submit}>
    <h2 id="k-title">{enabling ? "Turn on kiosk mode" : "Leave kiosk mode"}</h2>
    <p id="k-text">
      {enabling ? "Choose a 4 to 8 digit code. You'll need it to turn kiosk mode off on this tablet." : "Enter the exit code."}
    </p>
    <label for="k-code">Exit code</label>
    <input id="k-code" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off"
           minlength="4" maxlength="8" aria-describedby="k-text k-msg" bind:this={codeEl} bind:value={code} />
    <p id="k-msg" class="k-msg" role="status">{msg}</p>
    <div class="k-buttons">
      <button type="button" onclick={() => dlg?.close()}>Cancel</button>
      <button type="submit">{enabling ? "Turn on" : "Turn off"}</button>
    </div>
  </form>
</dialog>

<!-- always there (hidden until started), so it can start the moment kiosk mode turns on -->
{#if token}
  <Slideshow {event} {token} {eventInfo} bind:this={show} onpointerdown={onSlideshowTap}>
    <p class="ss-hint" hidden={!hint}>Scan the QR code to share your photos</p>
  </Slideshow>
{/if}
