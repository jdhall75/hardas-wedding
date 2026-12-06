// The planning timeline: when each step of an event should happen, worked out from the
// event type, the event date and today. Pure (no DOM, no network, no clock), so the server,
// the admin page and the tests all use the same rules.
//
//   timelineFor("wedding", "2027-06-12", "2026-12-06") -> { mode, leadDays, steps, dropped, notes }
//   timelineFor("wedding", "2027-06-12", "2026-12-06", { config, medium: "physical", style: "classic" })
//
// The numbers are DEFAULTS. The owner can change them in the super admin (/super); the saved
// config is passed in as `config` (resolveConfig() fills anything missing from the defaults, and
// cleanTimelineConfig() is the one place that decides what a valid config is: the server and the
// super admin page both use it).
//
// Printed invitations (medium "physical" or "both") need extra steps before the mailing day:
// order them, having collected every mailing address first. The order date is the mailing day
// plus the days to design, print and ship that invitation STYLE. Hosts choose a style; each style
// is tied to a printer by the owner, and hosts never see which. (The printer's days, plus any extra
// days the style needs, make the style's lead time.) If there isn't time, the plan falls back to
// e-invitations and says so.
//
// Where the numbers come from: invitation-etiquette guidance (see claude/etiquette-norms.md in
// the Hostlane project). Each step has an IDEAL number of days before the event, taken from
// inside the range the guides give. They are defaults, meant to be tuned, in one table below.
//
// How a short lead time is handled (Jason's rules, Dec 6 2026):
//   full      the event is far enough away that every step lands on its ideal day.
//   squeezed  the invitation's ideal day has passed. The invitation goes out today, and every
//             step after it is moved in proportion (scaled by lead / ideal invitation lead),
//             but never past its own minimum (an RSVP deadline never less than a week out).
//             Steps before the invitation (save-the-date) are dropped unless there's still room.
//   short     14 days or fewer: too short for the formal steps. Digital invitations now,
//             no RSVP deadline, no reminders: guests reply when they can.
//   past      the event date has passed: only the thank-yous remain.

export const SHORT_NOTICE_DAYS = 14;
export const MEDIA = ["electronic", "physical", "both"];

/**
 * One row per event type. Every `before` is days before the event; `min` is the closest a
 * compressed step may get to the event; `after` is days after the event.
 *   std       save-the-date (optional): kept only while there's still room
 *   invite    the invitation (the anchor: the plan is measured from here)
 *   remind1   first reminder, to people who haven't replied
 *   rsvp      reply-by day
 *   remind2   short last reminder, just before the reply-by day
 *   headcount final numbers to the caterer or venue
 *   seating   seating plan settled (only offered for events that seat people)
 *   thanks    thank-yous: `target` days after the event to aim for, `deadline` to finish by
 * `confidence` says how well the research backs the numbers ("low" = borrowed from a similar event).
 */
export const EVENT_TYPES = {
  wedding: {
    name: "Wedding", seats: true, confidence: "high",
    std:       { before: 210, min: 120 },
    invite:    { before: 56 },
    remind1:   { before: 32, min: 10 },
    rsvp:      { before: 25, min: 7 },
    remind2:   { before: 24, min: 6 },
    headcount: { before: 14, min: 4 },
    seating:   { before: 10, min: 3 },
    thanks:    { target: 21, deadline: 90 },
  },
  anniversary: {
    name: "Anniversary party", seats: true, confidence: "low",
    invite:    { before: 28 },
    remind1:   { before: 21, min: 8 },
    rsvp:      { before: 14, min: 5 },
    remind2:   { before: 13, min: 4 },
    headcount: { before: 10, min: 3 },
    seating:   { before: 7, min: 2 },
    thanks:    { target: 14, deadline: 30 },
  },
  mitzvah: {
    name: "Bar or bat mitzvah", seats: true, confidence: "medium",
    std:       { before: 180, min: 90 },
    invite:    { before: 56 },
    remind1:   { before: 32, min: 10 },
    rsvp:      { before: 25, min: 7 },
    remind2:   { before: 24, min: 6 },
    headcount: { before: 14, min: 4 },
    seating:   { before: 10, min: 3 },
    thanks:    { target: 21, deadline: 90 },
  },
  engagement: {
    name: "Engagement party", seats: false, confidence: "medium",
    invite:    { before: 35 },
    remind1:   { before: 21, min: 8 },
    rsvp:      { before: 14, min: 5 },
    remind2:   { before: 13, min: 4 },
    headcount: { before: 7, min: 3 },
    thanks:    { target: 14, deadline: 30 },
  },
  shower: {
    name: "Baby shower", seats: false, confidence: "medium",
    std:       { before: 63, min: 49 },
    invite:    { before: 35 },
    remind1:   { before: 24, min: 8 },
    rsvp:      { before: 17, min: 5 },
    remind2:   { before: 16, min: 4 },
    headcount: { before: 10, min: 3 },
    thanks:    { target: 14, deadline: 21 },
  },
};

/** Printers and how long they take (the owner edits these). Totals are calendar days. */
export const DEFAULT_VENDORS = [
  { id: "standard", name: "Standard printer", proofDays: 10, productionDays: 9, shippingDays: 5 },
];

/**
 * Invitation styles (what a host picks). `vendor` says which printer makes it, `extraDays` any
 * extra time the style needs on top (foil, letterpress, a custom design). Hosts never see the printer.
 */
export const DEFAULT_STYLES = [
  { id: "classic", name: "Classic", vendor: "standard", extraDays: 0 },
];

/** Everything the owner can tune. `types` is EVENT_TYPES above. */
export const DEFAULT_CONFIG = {
  shortNoticeDays: SHORT_NOTICE_DAYS,   // this many days or fewer: digital invitations now, no reply-by day
  addressDays: 14,                      // printed: have every mailing address this many days before ordering
  minPrintedMailDays: 21,               // printed: mail no later than this many days before the event, or go digital
  vendors: DEFAULT_VENDORS,              // owner only: who prints, and how long they take
  defaultStyle: "classic",
  styles: DEFAULT_STYLES,                // what hosts choose from: each is tied to a printer
  types: EVENT_TYPES,
};

const LABELS = {
  address: "Have every mailing address collected",
  order: "Order the printed invitations",
  std: "Send save-the-dates",
  invite: "Send invitations",
  remind1: "First reminder to anyone who hasn't replied",
  rsvp: "Reply-by day",
  remind2: "Last reminder to anyone who hasn't replied",
  headcount: "Give the final headcount to the caterer or venue",
  seating: "Finish the seating plan",
  thanks: "Send thank-yous",
};

/** Plain-words names of the steps (also used by the owner's settings page). */
export const STEP_LABELS = LABELS;

const DAY = 86400000;
const parse = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s));
  if (!m) return NaN;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(t);   // reject 2027-02-31 and the like
  return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? t : NaN;
};
const iso = (t) => new Date(t).toISOString().slice(0, 10);

/** The event types, for a picker: [{id, name}]. */
export const eventTypeChoices = (config = DEFAULT_CONFIG) => Object.entries(config.types).map(([id, t]) => ({ id, name: t.name }));

const isInt = (n) => Number.isInteger(n);

/**
 * A full config from whatever was saved: anything missing or not a whole number falls back to
 * the default, so adding an event type or a field later never breaks a saved config.
 * Names, `seats` and `confidence` of the types are never taken from the saved copy.
 */
export function resolveConfig(saved) {
  const src = saved && typeof saved === "object" ? saved : {};
  const types = {};
  for (const [id, def] of Object.entries(EVENT_TYPES)) {
    const t = { ...def };
    for (const [step, fields] of Object.entries(def)) {
      if (!fields || typeof fields !== "object") continue;           // name, seats, confidence stay as they are
      t[step] = Object.fromEntries(Object.entries(fields).map(([k, v]) => {
        const got = src.types?.[id]?.[step]?.[k];
        return [k, isInt(got) ? got : v];
      }));
    }
    types[id] = t;
  }
  const vendors = Array.isArray(src.vendors) && src.vendors.length ? src.vendors.filter((v) => v && typeof v.id === "string") : DEFAULT_VENDORS;
  const pick = (k) => (isInt(src[k]) ? src[k] : DEFAULT_CONFIG[k]);
  // a style must name a printer we have; one that doesn't is left out, and there is always at least one style
  const goodStyles = (Array.isArray(src.styles) ? src.styles : []).filter((x) => x && typeof x.id === "string" && vendors.some((v) => v.id === x.vendor))
    .map((x) => ({ id: x.id, name: String(x.name ?? x.id), vendor: x.vendor, extraDays: isInt(x.extraDays) ? x.extraDays : 0 }));
  const styles = goodStyles.length ? goodStyles : [{ ...DEFAULT_STYLES[0], vendor: vendors[0].id }];
  return {
    shortNoticeDays: pick("shortNoticeDays"), addressDays: pick("addressDays"), minPrintedMailDays: pick("minPrintedMailDays"),
    defaultStyle: styles.some((x) => x.id === src.defaultStyle) ? src.defaultStyle : styles[0].id,
    vendors, styles, types,
  };
}

const RANGES = { before: [1, 730], min: [0, 365], target: [0, 365], deadline: [1, 730] };
const FIELD_NAMES = { before: "days before", min: "closest it may get", target: "days after (target)", deadline: "days after (latest)" };
const VENDOR_FIELDS = { proofDays: "design and proofing days", productionDays: "printing days", shippingDays: "shipping days" };

/**
 * Checks a config someone typed in. Returns {config} (resolved, safe to save and use) or
 * {error} in plain words. The rules keep every plan in a sensible order for any lead time:
 * invitation before reminder before reply-by before last reminder before headcount, a step's
 * "closest" never past its own ideal, and the same order among the closest days.
 */
export function cleanTimelineConfig(raw) {
  if (!raw || typeof raw !== "object") return { error: "Send the timeline settings." };
  const bad = (m) => ({ error: m });
  const num = (v, lo, hi, what) => (isInt(v) && v >= lo && v <= hi ? null : `${what}: a whole number from ${lo} to ${hi}.`);
  let e;
  if ((e = num(raw.shortNoticeDays, 1, 60, "Short notice days"))) return bad(e);
  if ((e = num(raw.addressDays, 0, 90, "Days to collect addresses"))) return bad(e);
  if ((e = num(raw.minPrintedMailDays, 14, 120, "Latest mailing day for printed invitations"))) return bad(e);
  if (raw.minPrintedMailDays <= raw.shortNoticeDays) return bad("The latest mailing day for printed invitations must be later than the short-notice cutoff.");

  // vendors
  const vendors = raw.vendors;
  if (!Array.isArray(vendors) || !vendors.length || vendors.length > 20) return bad("Keep between 1 and 20 printers.");
  const seen = new Set();
  for (const v of vendors) {
    if (!v || typeof v.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(v.id)) return bad("Each printer needs a short id of lowercase letters, digits and dashes.");
    if (seen.has(v.id)) return bad(`Two printers share the id ${v.id}.`);
    seen.add(v.id);
    const name = String(v.name ?? "").trim();
    if (!name || name.length > 60) return bad(`Printer ${v.id}: a name up to 60 characters.`);
    for (const [k, what] of Object.entries(VENDOR_FIELDS)) if ((e = num(v[k], 0, 120, `${name}, ${what}`))) return bad(e);
  }

  // styles: what hosts pick from. Each is made by one of the printers above.
  const styles = raw.styles;
  if (!Array.isArray(styles) || !styles.length || styles.length > 50) return bad("Keep between 1 and 50 invitation styles.");
  const styleIds = new Set();
  for (const x of styles) {
    if (!x || typeof x.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(x.id)) return bad("Each style needs a short id of lowercase letters, digits and dashes.");
    if (styleIds.has(x.id)) return bad(`Two styles share the id ${x.id}.`);
    styleIds.add(x.id);
    const sname = String(x.name ?? "").trim();
    if (!sname || sname.length > 60) return bad(`Style ${x.id}: a name up to 60 characters.`);
    if (!seen.has(x.vendor)) return bad(`${sname}: pick a printer for it.`);
    if ((e = num(x.extraDays, 0, 120, `${sname}, extra days`))) return bad(e);
  }
  if (!styleIds.has(raw.defaultStyle)) return bad("Pick which style is the default.");

  // types: every default field must be present and in range, and the order rules must hold
  for (const [id, def] of Object.entries(EVENT_TYPES)) {
    const t = raw.types?.[id];
    if (!t) return bad(`${def.name}: missing.`);
    for (const [step, fields] of Object.entries(def)) {
      if (!fields || typeof fields !== "object") continue;
      for (const k of Object.keys(fields)) {
        const [lo, hi] = RANGES[k];
        if ((e = num(t[step]?.[k], lo, hi, `${def.name}, ${LABELS[step] ?? step} (${FIELD_NAMES[k]})`))) return bad(e);
      }
      if (t[step].min != null && t[step].min > t[step].before) return bad(`${def.name}, ${LABELS[step]}: the closest day can't be later than the ideal day.`);
    }
    const chain = ["invite", "remind1", "rsvp", "remind2", "headcount"].filter((k) => t[k]);
    for (let i = 1; i < chain.length; i++) {
      const a = t[chain[i - 1]], b = t[chain[i]];
      if (a.before < b.before || (a.min != null && b.min != null && a.min < b.min)) {   // the invitation has no "closest" day: it is the anchor
        return bad(`${def.name}: ${LABELS[chain[i - 1]]} must come before or on the same day as ${LABELS[chain[i]].toLowerCase()}.`);
      }
    }
    if (t.std && t.std.before <= t.invite.before) return bad(`${def.name}: save-the-dates must come before the invitations.`);
    if (t.std && t.std.min > t.std.before) return bad(`${def.name}: save-the-dates' closest day can't be later than the ideal day.`);
    if (t.thanks.target > t.thanks.deadline) return bad(`${def.name}: the thank-you target can't be later than the latest day.`);
  }
  return { config: resolveConfig(raw) };
}

/** How long a printer takes in all: proofing, printing and shipping. */
export const vendorDays = (v) => (v ? v.proofDays + v.productionDays + v.shippingDays : 0);

/**
 * Days to design, print and ship an invitation style: its printer's days plus its own extra days.
 * A host-safe config (publicConfig) has this precomputed as `days` and no printers.
 */
export function styleDays(config, style) {
  if (!style) return 0;
  if (Number.isInteger(style.days)) return style.days;
  return vendorDays(config.vendors?.find((v) => v.id === style.vendor)) + (style.extraDays ?? 0);
}

/**
 * The settings hosts' screens may see: the timing rules and the invitation styles with how many
 * days each takes, but no printers (hosts never learn who prints their invitations).
 */
export function publicConfig(config) {
  const { vendors, styles, ...rest } = config;
  return { ...rest, styles: styles.map((x) => ({ id: x.id, name: x.name, days: styleDays(config, x) })) };
}

/**
 * @param {string} type      a key of the config's types (see EVENT_TYPES)
 * @param {string} eventDate "YYYY-MM-DD" (the event's own day)
 * @param {string} today     "YYYY-MM-DD" (passed in, so tests and servers choose the clock)
 * @param {{seating?: boolean, config?: object, medium?: "electronic"|"physical"|"both", style?: string}} [opts]
 *        seating: false leaves out the seating step. config: the owner's settings (default: the
 *        built-in ones). medium: how invitations go out (default electronic). style: the invitation style's id
 *        (printed only; default is the config's default style).
 * @returns {{mode: "full"|"squeezed"|"short"|"past", leadDays: number, type: string,
 *            medium: string, style: string|null, vendor: string|null,
 *            steps: {id, label, date, daysBefore: number|null, note?: string}[],
 *            dropped: {id, label, why}[], notes: string[]}}
 *          steps are in date order; `daysBefore` is negative after the event. `medium` is what the
 *          plan really uses (printed falls back to electronic when there isn't time to print).
 */
export function timelineFor(type, eventDate, today, opts = {}) {
  const cfg = opts.config ?? DEFAULT_CONFIG;
  const spec = cfg.types[type];
  if (!spec) throw new Error(`Unknown event type: ${type}`);
  const ev = parse(eventDate), now = parse(today);
  if (Number.isNaN(ev) || Number.isNaN(now)) throw new Error("Dates must be YYYY-MM-DD");
  const lead = Math.round((ev - now) / DAY);
  const on = (daysBefore) => iso(ev - daysBefore * DAY);
  const steps = [], dropped = [], notes = [];
  const add = (id, daysBefore, note, label) => steps.push({ id, label: label ?? LABELS[id], date: on(daysBefore), daysBefore, ...(note ? { note } : {}) });
  const wantSeating = spec.seats && opts.seating !== false;
  const wantPrinted = MEDIA.includes(opts.medium) && opts.medium !== "electronic";
  const style = cfg.styles?.find((x) => x.id === opts.style) ?? cfg.styles?.find((x) => x.id === cfg.defaultStyle) ?? cfg.styles?.[0];
  // `vendor` is for the owner's eyes (the settings page). A host-safe config has no printers, so it stays null,
  // and nothing written into the steps or notes names a printer.
  const printerName = (style && cfg.vendors?.find((v) => v.id === style.vendor)?.name) ?? null;
  const result = (mode, medium, withStyle) => ({
    mode, leadDays: lead, type, medium, style: withStyle ? style.name : null, vendor: withStyle ? printerName : null,
    steps: sorted(steps), dropped, notes,
  });

  /** Thank-yous come after the event in every mode. */
  const addThanks = () => {
    add("thanks", -spec.thanks.target, `Aim for about ${spec.thanks.target} days after. Etiquette allows until ${on(-spec.thanks.deadline)}.`);
  };
  if (spec.confidence === "low") notes.push("The timing for this kind of event is based on general party etiquette, so treat the dates as a guide.");

  // ---- the event has passed ----
  if (lead < 0) {
    steps.push({ id: "thanks", label: LABELS.thanks, date: today, daysBefore: lead, note: `Send them as soon as you can. Etiquette allows until ${on(-spec.thanks.deadline)}.` });
    return result("past", "electronic", false);
  }

  // ---- short notice: too short for the formal steps ----
  if (lead <= cfg.shortNoticeDays) {
    add("invite", lead, "Send digital invitations now. At this notice a text or email invitation is the right call.");
    if (wantSeating && lead >= 3) add("seating", Math.min(2, lead), "A quick seating list, if you're seating people.");
    for (const id of ["std", "remind1", "rsvp", "remind2", "headcount"]) {
      if (spec[id]) dropped.push({ id, label: LABELS[id], why: "too short for the formal steps" });
    }
    if (wantPrinted) notes.push("There isn't time to print and mail invitations, so send digital ones.");
    notes.push("With this little time, skip the formal reply-by day: ask guests to let you know when they can, and check in with a quick message to anyone you haven't heard from.");
    addThanks();
    return result("short", "electronic", false);
  }

  // ---- longer: the mailing/sending day anchors the plan ----
  const inviteIdeal = spec.invite.before;
  const extra = styleDays(cfg, style);
  let printed = wantPrinted && !!style;
  let mail = Math.min(inviteIdeal, lead);       // days before the event the invitations go out
  let orderAt = 0;                              // days before the event to order them (printed only)
  if (printed) {
    if (lead >= inviteIdeal + extra) { mail = inviteIdeal; orderAt = inviteIdeal + extra; }
    else if (lead - extra >= cfg.minPrintedMailDays) { mail = lead - extra; orderAt = lead; }   // order today, mail later than ideal
    else {
      printed = false;
      notes.push(`There isn't time to print and mail invitations (the ${style.name} style needs about ${extra} days to design, print and ship, and invitations should be in the mail at least ${cfg.minPrintedMailDays} days before the event). Send e-invitations instead.`);
    }
  }
  const squeezed = mail < inviteIdeal;
  // After-the-invitation steps shrink together by the same factor when time is short.
  const f = squeezed ? mail / inviteIdeal : 1;
  const place = (id) => {
    const s = spec[id];
    return squeezed ? Math.min(mail - 1, Math.max(s.min ?? 0, Math.round(s.before * f))) : s.before;
  };

  if (spec.std) {
    // A save-the-date only makes sense while it can still arrive well before the invitation
    const first = printed ? orderAt : mail;
    if (lead >= spec.std.before) add("std", spec.std.before);
    else if (lead >= spec.std.min && lead - first >= 14) add("std", lead, "Send these now. You are past the ideal date but still have room.");
    else dropped.push({ id: "std", label: LABELS.std, why: "not enough time before the invitations" });
  }
  if (printed) {
    add("address", Math.min(lead, orderAt + cfg.addressDays),
      orderAt + cfg.addressDays > lead ? "Collect addresses right away: ordering waits on them." : "Collect them from the invite list so your invitations and labels can be addressed.");
    add("order", orderAt, orderAt === lead ? `Order today. The ${style.name} style needs about ${extra} days to design, print and ship.` : `The ${style.name} style needs about ${extra} days to design, print and ship.`);
  }
  const sendLabel = printed ? (opts.medium === "both" ? "Mail the printed invitations and send the e-invitations" : "Mail the printed invitations") : undefined;
  add("invite", mail, squeezed ? (printed ? "Later than ideal, because the printed invitations need time to be made." : "The ideal day has passed, so send these today.") : undefined, sendLabel);
  for (const id of ["remind1", "rsvp", "remind2", "headcount"]) add(id, place(id));
  if (wantSeating) add("seating", place("seating"));
  addThanks();
  if (squeezed) notes.push("There's less time than the usual lead, so every step after the invitations is moved closer together.");
  return result(squeezed ? "squeezed" : "full", printed ? opts.medium : "electronic", printed);
}

/** Date order, with the preparation steps ahead of the invitation among steps that share a day. */
function sorted(steps) {
  const order = ["std", "address", "order", "invite", "remind1", "rsvp", "remind2", "headcount", "seating", "thanks"];
  return steps.sort((a, b) => a.date.localeCompare(b.date) || order.indexOf(a.id) - order.indexOf(b.id));
}

/** The step to show as "what's next": the first one dated today or later. */
export const nextStep = (plan, today) => plan.steps.find((s) => s.date >= today) ?? null;
