<!--
  Shared shell for guest pages: the site's fonts and stylesheet, and the update helper.
  styles.css is still the plain file in static/ that the not-yet-ported pages use too.
-->
<script>
  /** @type {{ children: import('svelte').Snippet }} */
  let { children } = $props();
</script>

<svelte:head>
  <meta name="theme-color" content="#f6f1e7" />
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
  <link rel="preload" href="/fonts/pinyon-script-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin="anonymous" />
  <link rel="preload" href="/fonts/cormorant-garamond-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin="anonymous" />
  <link rel="stylesheet" href="/styles.css" />
  <!-- registers the service worker, reloads quietly into a new deploy (see sw-update.js) -->
  <script src="/sw-update.js" defer></script>
</svelte:head>

{@render children()}
