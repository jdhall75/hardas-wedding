<!--
  /slideshow?e=<event>&token=<token>: the guest gallery as a full-screen slideshow, for a
  TV or projector at the venue. A tap starts it (browsers only allow full screen after one).
-->
<script>
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { replaceState } from "$app/navigation";
  import { readSession } from "#lib/guest/session.js";
  import { EventInfo } from "#lib/guest/event-info.svelte.js";
  import Slideshow from "#lib/guest/Slideshow.svelte";

  // Opened from a link without ?e=: fall back to the last event this browser used
  const fromUrl = readSession(page.url);
  let lastEvent = "";
  try { lastEvent = localStorage.getItem("seating.lastEvent") || ""; } catch {}
  const { event, token } = fromUrl.event ? fromUrl : readSession(new URL(`?e=${encodeURIComponent(lastEvent)}`, page.url));
  const eventInfo = new EventInfo(event);

  /** @type {Slideshow | undefined} */ let show = $state();
  let started = $state(false);
  let wake = null;

  async function go() {
    started = true;
    try { await document.documentElement.requestFullscreen?.(); } catch {}
    try { wake = await navigator.wakeLock?.request("screen"); } catch {}
    show?.start();
  }

  onMount(() => {
    if (fromUrl.urlWithoutToken) replaceState(fromUrl.urlWithoutToken, {});
    // the screen lock comes back after the tab was hidden; take it again
    const onVisible = () => {
      if (!document.hidden && show?.isRunning()) navigator.wakeLock?.request("screen").then((w) => (wake = w)).catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => { document.removeEventListener("visibilitychange", onVisible); wake?.release().catch(() => {}); };
  });
</script>

<svelte:head>
  <title>{eventInfo.info ? eventInfo.fill("{title} · Slideshow") : "Slideshow"}</title>
  <meta name="robots" content="noindex" />
  <meta name="theme-color" content="#121a14" />
  <link rel="stylesheet" href="/slideshow.css" />
</svelte:head>

{#if !event || !token}
  <p class="notice">Open this page from the guest link (it needs the event's token).</p>
{:else}
  <Slideshow bind:this={show} {event} {token} {eventInfo} />
  {#if !started}
    <div class="go"><button type="button" onclick={go}>Start slideshow</button></div>
  {/if}
{/if}

<style>
  /* :global because <body> isn't part of this component */
  :global(body) { background: #121a14; }
  .go { position: fixed; inset: 0; display: grid; place-items: center; z-index: 60; }
  .go button {
    font: inherit; font-size: 1.4rem; min-height: 56px; padding: .75rem 2rem;
    background: var(--forest); color: var(--cream); border: 0; cursor: pointer;
  }
  .notice { color: #fbf8f1; text-align: center; font-size: 1.4rem; margin-top: 40vh; }
</style>
