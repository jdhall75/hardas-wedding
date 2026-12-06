<!--
  Full-screen slideshow of the guest gallery: two stacked images crossfade; photos
  that arrive while it runs jump the queue, older ones play in random order.
  Used by kiosk tablets (inside the seat finder) and by /slideshow.

  Props
    event, token   which event, and the guest key for its API
    caption        names in the corner (defaults to the hosts, from eventInfo)
    eventInfo      an EventInfo (event-info.svelte.js): kept up to date from /api/event
    onpointerdown  taps on the slideshow (the kiosk uses them)
    children       extra overlay content (the kiosk's "scan the QR code" hint)
  Methods (bind:this):  start(), stop(), running
-->
<script>
  import { tick, onDestroy } from "svelte";
  import { guestApi } from "./session.js";

  const HOLD_MS = 7000, POLL_MS = 20000, MAX_PHOTOS = 300;
  const enc = encodeURIComponent;

  /** @type {{ event: string, token: string, caption?: string, eventInfo?: any,
   *            onpointerdown?: (e: PointerEvent) => void, children?: import('svelte').Snippet }} */
  let { event, token, caption, eventInfo, onpointerdown, children } = $props();

  // ---- what's on screen ----
  let running = $state(false);
  let srcs = $state(["", ""]);      // the two <img> layers
  let front = $state(0);            // which layer is showing (the other loads the next photo)
  let fnName = $state("");          // the function the photo is from
  let empty = $state(false);        // no photos yet
  const names = $derived(caption ?? eventInfo?.hosts ?? "");
  /** @type {HTMLImageElement[]} */ const imgs = [];   // bound below; only read, never rendered from

  // ---- the queue (plain variables: nothing on screen depends on them directly) ----
  let ids = [], fresh = [], idx = 0, newest = 0, fns = [];
  const fnOf = new Map();
  let timer = null, pollTimer = null;
  const reduced = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }

  async function loadAll() {
    try {
      const ev = await guestApi(`/api/event?e=${enc(event)}`, token);
      fns = ev.functions;
      eventInfo?.use(ev);
    } catch {}
    let cursor = null, all = [];
    do {
      const j = await guestApi(`/api/gallery?e=${enc(event)}${cursor ? `&cursor=${enc(cursor)}` : ""}`, token);
      all.push(...j.photos);
      cursor = j.cursor;
    } while (cursor && all.length < MAX_PHOTOS);
    for (const p of all) fnOf.set(p.id, p.f);
    ids = shuffle(all.map((p) => p.id));
    newest = Math.max(1, ...all.map((p) => p.at));
  }

  async function poll() {
    try {
      const j = await guestApi(`/api/gallery?e=${enc(event)}&since=${newest}`, token);
      for (const p of j.photos.reverse()) {          // oldest of the new ones first
        if (fnOf.has(p.id)) continue;
        fnOf.set(p.id, p.f);
        fresh.push(p.id);
        newest = Math.max(newest, p.at);
      }
      if (fresh.length && !timer) next();            // it was showing "no photos yet"
    } catch {}
  }

  function pick() {
    if (fresh.length) { const id = fresh.shift(); ids.splice(idx, 0, id); return id; }
    if (!ids.length) return null;
    if (idx >= ids.length) { idx = 0; shuffle(ids); }
    return ids[idx++];
  }

  async function next() {
    clearTimeout(timer); timer = null;
    if (!running) return;
    const id = pick();
    empty = !id;
    if (!id) return;
    const back = 1 - front;
    srcs[back] = `/api/img?e=${enc(event)}&id=${enc(id)}&size=f&token=${enc(token)}`;
    // wait for the new photo to be ready before fading to it
    await tick();                                    // let Svelte put the new src on the <img>
    try { await imgs[back].decode(); } catch { timer = setTimeout(next, 1000); return; }   // hidden or deleted: skip
    if (!running) return;
    front = back;
    fnName = fns.find((f) => f.id === fnOf.get(id))?.name || "";
    timer = setTimeout(next, HOLD_MS);
  }

  export async function start() {
    if (running) return;
    running = true;
    try { if (!ids.length) await loadAll(); } catch {}
    if (!running) return;
    next();
    pollTimer = setInterval(poll, POLL_MS);
  }

  export function stop() {
    running = false;
    clearTimeout(timer); timer = null;
    clearInterval(pollTimer);
  }

  export function isRunning() { return running; }

  // Stop the timers if the page leaves while it's running
  onDestroy(stop);
</script>

<!-- role="img": screen readers hear one description instead of a stream of photos -->
<div class={["slideshow", reduced && "still"]} role="img" aria-label="Slideshow of the guests' photos"
     hidden={!running} {onpointerdown}>
  {#each [0, 1] as layer (layer)}
    <img class={[layer ? "ss-b" : "ss-a", front === layer && srcs[layer] && "on"]} alt="" decoding="async"
         src={srcs[layer] || undefined} bind:this={imgs[layer]} />
  {/each}
  <div class="ss-cap"><span class="ss-names">{names}</span><span class="ss-fn">{fnName}</span></div>
  <p class="ss-empty" hidden={!empty}>Photos from the event camera will appear here.</p>
  {@render children?.()}
</div>
