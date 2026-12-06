// The event's name and hosts as guests read them: the one copy of this logic, used by
//   - Svelte pages through src/lib/guest/event-info.svelte.js ("#shared/event-text.js")
//   - the old classic pages through /event-info.js (loaded from /shared/event-text.js)
// info = { title, hosts, date } as saved from /api/event.

/** Who guests send photos to: the hosts, else the event's name. */
export const hostsOf = (info) => info?.hosts || info?.title || "the hosts";
/** The event's name, else the hosts. */
export const titleOf = (info) => info?.title || info?.hosts || "our event";

/** Fill "{title}" and "{hosts}" in a template. */
export const fillText = (tpl, info) =>
  tpl.replace(/\{(title|hosts)\}/g, (_, k) => (k === "hosts" ? hostsOf(info) : titleOf(info)));

/**
 * The parts of an /api/event answer that guest pages show.
 * date = the first function's day in the venue's time zone, "12.13.2026" (camera filters).
 */
export function infoFrom(json) {
  const first = json.functions?.length ? Math.min(...json.functions.map((f) => f.startsAt)) : null;
  let date = null;
  try {
    date = first == null ? null : new Intl.DateTimeFormat("en-US", {
      timeZone: json.tz || undefined, month: "numeric", day: "numeric", year: "numeric",
    }).format(first).replace(/\//g, ".");
  } catch {}
  return { title: json.title ?? null, hosts: json.hosts ?? null, date };
}

/**
 * The function happening now: the last one to start, or the first before anything starts.
 * Guest pages follow it (seat search while it has seating, photos otherwise).
 */
export function currentFunction(fns, now = Date.now()) {
  if (!fns?.length) return null;
  let cur = fns[0];
  for (const f of fns) if (f.startsAt <= now) cur = f;
  return cur;
}

/** "Saturday, December 12, 6:00 PM" in the event's time zone ("" when there's no time). */
export function whenText(ms, tz) {
  if (ms == null) return "";
  const opts = { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" };
  try { return new Intl.DateTimeFormat("en-US", { ...opts, timeZone: tz || undefined }).format(ms); }
  catch { return new Intl.DateTimeFormat("en-US", opts).format(ms); }
}

/** A calendar day "2026-11-15" as "November 15, 2026" (no time zone: it's a date, not a moment). */
export function dayText(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  if (!m) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" })
    .format(Date.UTC(+m[1], +m[2] - 1, +m[3]));
}
