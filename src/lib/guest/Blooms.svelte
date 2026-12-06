<!--
  The watercolor bouquets in two corners: the current theme's art, behind every guest page.
  Shown only when the event's theme has it (imagery.blooms, static/shared/themes.js), and
  only once the theme is known, so another theme never flashes these leaves.
  Decorative only (hidden from screen readers). Styles: .bloom in /styles.css.
-->
<script>
  import { guestTheme } from "./theme.svelte.js";
</script>

{#if guestTheme.known && guestTheme.resolved.imagery.blooms}
<img class="bloom bloom-tl" alt="" aria-hidden="true" decoding="async" fetchpriority="high"
     src="/art/bloom/top-left-800.webp"
     srcset="/art/bloom/top-left-800.webp 645w, /art/bloom/top-left-1400.webp 1129w"
     sizes="(orientation: landscape) 52vh, 78vw" />
<img class="bloom bloom-br" alt="" aria-hidden="true" decoding="async"
     src="/art/bloom/bottom-right-800.webp"
     srcset="/art/bloom/bottom-right-800.webp 664w, /art/bloom/bottom-right-1400.webp 1162w"
     sizes="(orientation: landscape) 56vh, 82vw" />
{/if}
