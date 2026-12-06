// The event's theme on guest pages: sets the CSS variables styles.css reads, and says
// whether the watercolor corner art belongs. The packs are in static/shared/themes.js.
//
// A ".svelte.js" file may use runes outside a component: `guestTheme.resolved` is reactive,
// so Blooms.svelte shows or hides itself when the theme arrives.
//
// The default look lives in styles.css, so for it nothing is set here (no drift, no flash).
// Another theme is applied as soon as it's known: a return visit paints it at once from
// localStorage; a first visit waits for the server's answer (up to WAIT_MS) before showing
// artwork, so a pink event never flashes green leaves.
import { resolveTheme, themeVars, DEFAULT_THEME } from "#shared/themes.js";

const key = (event) => `event.theme.${event}`;
const WAIT_MS = 1500;

class GuestTheme {
  resolved = $state.raw(resolveTheme());
  /** false until the theme is known (cache or server) or WAIT_MS has passed */
  known = $state(false);
  #applied = new Set();

  /** @param {string|null} event  the slug when the page has one (the RSVP page doesn't) */
  init(event) {
    this.event = event;
    let cached = null;
    if (event) { try { cached = JSON.parse(localStorage.getItem(key(event))); } catch {} }
    if (cached) this.#apply(cached);
    else setTimeout(() => (this.known = true), WAIT_MS);
  }

  /** @param {{theme: string, accent: string|null}|undefined} choice  from /api/event or an RSVP state */
  use(choice) {
    if (!choice) return;
    this.#apply(choice);
    if (this.event) { try { localStorage.setItem(key(this.event), JSON.stringify(choice)); } catch {} }
  }

  #apply(choice) {
    const t = resolveTheme(choice.theme, choice.accent);
    this.resolved = t;
    this.known = true;
    const root = document.documentElement.style;
    for (const name of this.#applied) root.removeProperty(name);
    this.#applied.clear();
    if (t.id === DEFAULT_THEME && !choice.accent) return;   // styles.css already has this look
    for (const [name, value] of Object.entries(themeVars(t))) { root.setProperty(name, value); this.#applied.add(name); }
  }
}

export const guestTheme = new GuestTheme();
