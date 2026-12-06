// The event's name and hosts on every guest page, from one place.
// Markup carries templates; this module fills them:
//   <p data-ev="with {hosts}">with the hosts</p>          -> text
//   <a data-ev-label="Send to {hosts}" aria-label="…">     -> aria-label
//   <html data-ev-title="{title} · Camera">                -> document.title
// {title} = "Maya & Theo's Wedding", {hosts} = "Maya & Theo" (falls back to the title);
// info.date = the first function's day, "6.12.2027", for the camera filters.
//   EventInfo.use(json)   -> after any /api/event fetch: remember and paint
//   EventInfo.load()      -> fetch it (pages that don't fetch /api/event themselves)
//   EventInfo.fill(tpl), EventInfo.hosts(), EventInfo.info, EventInfo.slug()
// The last answer is kept per event, so a return visit paints at once, before the network.
// Loaded as a module (<script type="module">) so it can share /shared/event-text.js with
// the Svelte pages. It still sets the global EventInfo for the classic scripts.
import { hostsOf, titleOf, fillText, infoFrom } from "/shared/event-text.js";

const EventInfo = (() => {
  const params = new URLSearchParams(location.search);
  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const EVENT = params.get("e") || get("seating.lastEvent") || "";
  const TOKEN = params.get("token") || get(`seating.token.${EVENT || "_default"}`) || "";
  const KEY = `event.info.${EVENT}`;
  let info = (() => { try { return JSON.parse(get(KEY)) || null; } catch { return null; } })();

  const hosts = (i = info) => hostsOf(i);
  const title = (i = info) => titleOf(i);
  const fill = (tpl, i = info) => fillText(tpl, i);
  /** A file-name-safe stem: the event's web address. */
  const slug = () => EVENT || "event";

  function apply(root = document) {
    if (!info) return;
    for (const el of root.querySelectorAll("[data-ev]")) el.textContent = fill(el.dataset.ev);
    for (const el of root.querySelectorAll("[data-ev-label]")) el.setAttribute("aria-label", fill(el.dataset.evLabel));
    const t = document.documentElement.dataset.evTitle;
    if (t) document.title = fill(t);
  }

  function use(json) {
    if (!json) return;
    info = infoFrom(json);
    try { localStorage.setItem(KEY, JSON.stringify(info)); } catch {}
    apply();
    document.dispatchEvent(new CustomEvent("eventinfo", { detail: info }));
  }

  let pending;
  function load() {
    pending ??= fetch(`/api/event?e=${encodeURIComponent(EVENT)}`, { headers: { "x-guest-token": TOKEN } })
      .then((r) => (r.ok ? r.json() : null)).then((j) => { use(j); return info; }).catch(() => info);
    return pending;
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => apply());
  else apply();

  return { use, load, apply, fill, hosts, title, slug, get info() { return info; } };
})();
globalThis.EventInfo = EventInfo;
