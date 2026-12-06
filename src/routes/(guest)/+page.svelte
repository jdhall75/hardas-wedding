<!--
  The guest home page (from the venue QR code): /?e=<event>&token=<token>

  Follows the event's schedule: while the current function has seating, guests find
  their seat; during one without seating, it's a page of photo links (and kiosk
  tablets play the slideshow). With no event in the link it's not for guests: hosts
  go to /admin.
-->
<script>
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { replaceState } from "$app/navigation";
  import { readSession, forgetToken, rememberEvent, guestApi, GuestLocked } from "#lib/guest/session.js";
  import { EventInfo } from "#lib/guest/event-info.svelte.js";
  import { currentFunction } from "#shared/event-text.js";
  import SeatSearch from "#lib/guest/SeatSearch.svelte";
  import SeatCard from "#lib/guest/SeatCard.svelte";
  import Kiosk from "#lib/guest/Kiosk.svelte";

  // ---- who and where (read once; these pages render only in the browser) ----
  const { event, token: savedToken, urlWithoutToken } = readSession(page.url);
  const eventInfo = new EventInfo(event);
  const enc = encodeURIComponent;
  const linkQuery = `e=${enc(event)}&token=${enc(savedToken)}`;

  // ---- state ----
  let token = $state(savedToken);
  let locked = $state(!savedToken);        // no or refused token: "scan the QR code"
  let schedule = $state.raw(null);         // /api/event answer
  let guest = $state.raw(null);            // picked guest (SeatSearch fills it)
  let kioskOn = $state(false);

  /** @type {SeatSearch | undefined} */ let search = $state();
  /** @type {Kiosk | undefined} */ let kiosk = $state();

  // What the schedule says right now. `now` ticks every 30 s so the page moves on by itself.
  let now = $state(Date.now());
  const current = $derived(schedule ? currentFunction(schedule.functions, now) : null);
  const seating = $derived(!current || current.seating);
  const functionId = $derived(seating && current ? current.id : 0);
  const photos = $derived(!!schedule && !seating);

  function lock() {
    forgetToken(event);
    token = "";
    locked = true;
  }

  // ---- schedule ----
  let fetchedAt = 0;
  async function loadSchedule() {
    try {
      schedule = await guestApi(`/api/event?e=${enc(event)}`, token);
      eventInfo.use(schedule);
      fetchedAt = Date.now();
      now = Date.now();
      followSchedule();
    } catch (err) {
      if (err instanceof GuestLocked) lock();
      else console.warn("schedule failed", err);
    }
  }

  // After the schedule or the clock moves on: if a different function is now on,
  // start a fresh search for its seating chart and let the kiosk switch between search
  // and slideshow. Called from the code that changes `schedule` / `now` (not from an
  // $effect), so the order of events stays easy to follow.
  let lastKey = "";
  function followSchedule() {
    const key = `${functionId}:${photos}`;     // $derived values are current right after the change
    document.body.dataset.mode = photos ? "photos" : "seating";   // styles.css hides the search in photos mode
    if (key === lastKey) return;
    const first = !lastKey;
    lastKey = key;
    if (first) return;
    search?.reset(false);
    guest = null;
    kiosk?.scheduleChanged();
  }

  function picked() {
    // remember who this phone belongs to, for the camera's "your name"
    try { if (!kioskOn && !localStorage.getItem("camera.uploader")) localStorage.setItem("camera.uploader", guest.name); } catch {}
    kiosk?.seatShown();
  }

  /** Focus the card when it appears, so screen readers read it out. */
  const focusOnShow = (el) => { el.focus(); };

  onMount(() => {
    if (!event && !urlWithoutToken && !savedToken) {   // no event in the link: hosts' sign-in
      location.replace("/admin");
      return;
    }
    if (urlWithoutToken) replaceState(urlWithoutToken, {});      // take the token out of the address bar
    if (!token) return;
    rememberEvent(event);
    document.body.dataset.mode = "seating";
    loadSchedule();

    // sw-update.js: never reload into a new version mid-search, on a card, or on a kiosk tablet
    window.appBusy = () => !!search?.isBusy() || kioskOn;

    // Pages left open (and kiosk tablets) move on to the next function by themselves
    const tick = setInterval(() => {
      if (!token) return;
      if (Date.now() - fetchedAt > 10 * 60e3) loadSchedule(); else { now = Date.now(); followSchedule(); }
    }, 30e3);
    const onVisible = () => { if (!document.hidden && token) loadSchedule(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
      delete document.body.dataset.mode;
      delete window.appBusy;
    };
  });
</script>

<svelte:head>
  <title>{eventInfo.info ? eventInfo.fill("{title} · Find Your Seat") : "Find Your Seat"}</title>
  <link rel="stylesheet" href="/slideshow.css" />
</svelte:head>

<!-- watercolor bouquets (the current theme's art) -->
<img class="bloom bloom-tl" alt="" aria-hidden="true" decoding="async" fetchpriority="high"
     src="/art/bloom/top-left-800.webp"
     srcset="/art/bloom/top-left-800.webp 645w, /art/bloom/top-left-1400.webp 1129w"
     sizes="(orientation: landscape) 52vh, 78vw" />
<img class="bloom bloom-br" alt="" aria-hidden="true" decoding="async"
     src="/art/bloom/bottom-right-800.webp"
     srcset="/art/bloom/bottom-right-800.webp 664w, /art/bloom/bottom-right-1400.webp 1162w"
     sizes="(orientation: landscape) 56vh, 82vw" />

<main>
  <!-- Box 1: the welcome and the search -->
  <section class="panel panel-intro">
    <header>
      <!-- five quick taps on "Welcome" open the kiosk switch (see Kiosk.svelte) -->
      <p class="script welcome" onpointerdown={() => kiosk?.tap()}>Welcome</p>
      <p class="caps">to</p>
      <h1><span class="script name">{eventInfo.info ? eventInfo.title : ""}</span></h1>
    </header>

    {#if current}<p id="fn-now" class="fn-now">{current.name}</p>{/if}

    {#if locked}
      <p id="help" class="help">Please scan the QR code at the venue to find your seat.</p>
    {:else if seating}
      <SeatSearch bind:this={search} bind:guest {event} {token} {functionId} onlocked={lock} onpicked={picked} />
    {/if}
  </section>

  <!-- Box 2: the seat card -->
  {#if guest && !locked}
    <section id="result" class="panel seat-card" aria-live="polite" tabindex="-1" {@attach focusOnShow}>
      <SeatCard {guest} />
      <button type="button" id="reset" onclick={() => search?.reset()}>
        {kioskOn ? "Find another guest" : "Not you? Search again"}
      </button>
    </section>
  {/if}

  {#if !locked}
    <nav id="photo-links" class="photo-links" aria-label="Photos">
      <a id="camera-link" class="camera-link" href="/camera?{linkQuery}" data-sveltekit-reload>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7h-3.2l-1.6-2H8.8L7.2 7H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1z"/><circle cx="12" cy="13" r="3.5"/></svg>
        <span>Event camera</span>
      </a>
      <a id="share-link" class="camera-link" href="/share?{linkQuery}" data-sveltekit-reload>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3m0 0L7 8m5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>
        <span>{eventInfo.fill("Share your photos with {hosts}")}</span>
      </a>
      {#if schedule?.galleryOpen}
        <a id="gallery-link" class="camera-link" href="/gallery?{linkQuery}" data-sveltekit-reload>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7.5" height="7.5"/><rect x="13.5" y="3" width="7.5" height="7.5"/><rect x="3" y="13.5" width="7.5" height="7.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5"/></svg>
          <span>See everyone's photos</span>
        </a>
      {/if}
    </nav>
  {/if}
</main>

<Kiosk bind:this={kiosk} bind:on={kioskOn} {event} {token} {eventInfo} {photos}
       isBusy={() => !!search?.isBusy()}
       cleanSlate={() => { search?.reset(false); search?.blur(); }}
       focusSearch={() => search?.focus()} />
