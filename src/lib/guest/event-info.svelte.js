// The event's name and hosts for Svelte guest pages, kept up to date reactively.
//
// A ".svelte.js" file may use runes ($state) outside a component: `info` below is
// reactive, so any page that reads eventInfo.title re-renders when it changes.
// The wording rules live in static/shared/event-text.js, shared with the old pages.
import { hostsOf, titleOf, fillText, infoFrom } from "#shared/event-text.js";
import { guestTheme } from "./theme.svelte.js";

const key = (event) => `event.info.${event}`;

export class EventInfo {
  /** { title, hosts, date } or null until known */
  info = $state(null);

  /** @param {string} event  the event slug; last answer is kept per event in localStorage */
  constructor(event) {
    this.event = event;
    guestTheme.init(event);   // paints the event's theme from the last visit, before the network answers
    // A return visit paints the names at once, before the network answers
    try { this.info = JSON.parse(localStorage.getItem(key(event))) || null; } catch {}
  }

  /** Call with any /api/event answer. */
  use(json) {
    if (!json) return;
    this.info = infoFrom(json);
    guestTheme.use(json.theme);   // {theme, accent}
    try { localStorage.setItem(key(this.event), JSON.stringify(this.info)); } catch {}
  }

  get hosts() { return hostsOf(this.info); }
  get title() { return titleOf(this.info); }
  /** "Share your photos with {hosts}" -> "Share your photos with Ana & Ben" */
  fill(tpl) { return fillText(tpl, this.info); }
}
