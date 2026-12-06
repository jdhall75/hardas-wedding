// Times shown and typed in the event's own time zone, whatever device is in use.
// Shared display logic: anything that shows or takes an event time uses this.
//   EventTime.format(ms, tz, options)  -> text, like toLocaleString, in tz
//   EventTime.toInput(ms, tz)          -> "YYYY-MM-DDTHH:MM" for <input type="datetime-local">
//   EventTime.fromInput(text, tz)      -> ms for that wall-clock time in tz (NaN if blank/invalid)
//   EventTime.sameDay(a, b, tz)        -> both on the same calendar day in tz
//   EventTime.zoneName(tz)             -> "Pacific Time"
//   EventTime.fillZoneSelect(select, tz) -> the time zone picker's options, tz (or this device's) chosen
//   EventTime.ZONES, EventTime.device()
// tz null/undefined means this device's own zone.
"use strict";

const EventTime = (() => {
  const ZONES = [
    "America/Los_Angeles", "America/Denver", "America/Phoenix", "America/Chicago",
    "America/New_York", "America/Anchorage", "Pacific/Honolulu",
  ];
  const device = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone = (tz) => tz || device();

  /** Wall-clock fields of ms in tz. */
  function parts(ms, tz) {
    const f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone(tz), hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) if (p.type !== "literal") o[p.type] = Number(p.value);
    return o;
  }

  /** How far tz's wall clock is ahead of UTC at ms. */
  function offset(ms, tz) {
    const p = parts(ms, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  }

  const format = (ms, tz, options = {}) => new Date(ms).toLocaleString([], { ...options, timeZone: zone(tz) });

  function toInput(ms, tz) {
    const p = parts(ms, tz), two = (n) => String(n).padStart(2, "0");
    return `${p.year}-${two(p.month)}-${two(p.day)}T${two(p.hour)}:${two(p.minute)}`;
  }

  function fromInput(text, tz) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(text || "");
    if (!m) return NaN;
    const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    const first = wall - offset(wall, tz);
    return wall - offset(first, tz);            // second pass settles DST changeovers
  }

  const sameDay = (a, b, tz) => { const x = parts(a, tz), y = parts(b, tz); return x.year === y.year && x.month === y.month && x.day === y.day; };

  function zoneName(tz) {
    try {
      const p = new Intl.DateTimeFormat("en-US", { timeZone: zone(tz), timeZoneName: "longGeneric" })
        .formatToParts(new Date()).find((x) => x.type === "timeZoneName");
      return p?.value ?? zone(tz);
    } catch { return zone(tz); }
  }

  function fillZoneSelect(select, tz) {
    const zones = [...new Set([...ZONES, device(), ...(tz ? [tz] : [])])];
    select.replaceChildren(...zones.map((z) => new Option(`${zoneName(z)} (${z.split("/").pop().replace(/_/g, " ")})`, z)));
    select.value = tz || device();
  }

  return { ZONES, device, format, toInput, fromInput, sameDay, zoneName, fillZoneSelect };
})();
