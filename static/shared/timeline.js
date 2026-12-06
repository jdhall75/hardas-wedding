// The planning timeline: when each step of an event should happen, worked out from the
// event type, the event date and today. Pure (no DOM, no network, no clock), so the server,
// the admin page and the tests all use the same rules.
//
//   timelineFor("wedding", "2027-06-12", "2026-12-06") -> { mode, leadDays, steps, dropped, notes }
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

const LABELS = {
  std: "Send save-the-dates",
  invite: "Send invitations",
  remind1: "First reminder to anyone who hasn't replied",
  rsvp: "Reply-by day",
  remind2: "Last reminder to anyone who hasn't replied",
  headcount: "Give the final headcount to the caterer or venue",
  seating: "Finish the seating plan",
  thanks: "Send thank-yous",
};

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
export const eventTypeChoices = () => Object.entries(EVENT_TYPES).map(([id, t]) => ({ id, name: t.name }));

/**
 * @param {string} type      a key of EVENT_TYPES
 * @param {string} eventDate "YYYY-MM-DD" (the event's own day)
 * @param {string} today     "YYYY-MM-DD" (passed in, so tests and servers choose the clock)
 * @param {{seating?: boolean}} [opts] seating: false leaves out the seating step
 * @returns {{mode: "full"|"squeezed"|"short"|"past", leadDays: number, type: string,
 *            steps: {id, label, date, daysBefore: number|null, note?: string}[],
 *            dropped: {id, label, why}[], notes: string[]}}
 *          steps are in date order; `daysBefore` is negative after the event.
 */
export function timelineFor(type, eventDate, today, opts = {}) {
  const spec = EVENT_TYPES[type];
  if (!spec) throw new Error(`Unknown event type: ${type}`);
  const ev = parse(eventDate), now = parse(today);
  if (Number.isNaN(ev) || Number.isNaN(now)) throw new Error("Dates must be YYYY-MM-DD");
  const lead = Math.round((ev - now) / DAY);
  const on = (daysBefore) => iso(ev - daysBefore * DAY);
  const steps = [], dropped = [], notes = [];
  const add = (id, daysBefore, note) => steps.push({ id, label: LABELS[id], date: on(daysBefore), daysBefore, ...(note ? { note } : {}) });
  const wantSeating = spec.seats && opts.seating !== false;

  /** Thank-yous come after the event in every mode. */
  const addThanks = () => {
    add("thanks", -spec.thanks.target, `Aim for about ${spec.thanks.target} days after. Etiquette allows until ${on(-spec.thanks.deadline)}.`);
  };
  if (spec.confidence === "low") notes.push("The timing for this kind of event is based on general party etiquette, so treat the dates as a guide.");

  // ---- the event has passed ----
  if (lead < 0) {
    steps.push({ id: "thanks", label: LABELS.thanks, date: today, daysBefore: lead, note: `Send them as soon as you can. Etiquette allows until ${on(-spec.thanks.deadline)}.` });
    return { mode: "past", leadDays: lead, type, steps, dropped, notes };
  }

  // ---- 14 days or fewer: too short for the formal steps ----
  if (lead <= SHORT_NOTICE_DAYS) {
    add("invite", lead, "Send digital invitations now. At this notice a text or email invitation is the right call.");
    if (wantSeating && lead >= 3) add("seating", Math.min(2, lead), "A quick seating list, if you're seating people.");
    for (const id of ["std", "remind1", "rsvp", "remind2", "headcount"]) {
      if (spec[id]) dropped.push({ id, label: LABELS[id], why: "too short for the formal steps" });
    }
    notes.push("With this little time, skip the formal reply-by day: ask guests to let you know when they can, and check in with a quick message to anyone you haven't heard from.");
    addThanks();
    return { mode: "short", leadDays: lead, type, steps: sorted(steps), dropped, notes };
  }

  // ---- longer: the invitation anchors the plan ----
  const inviteIdeal = spec.invite.before;
  const squeezed = lead < inviteIdeal;
  // After-the-invitation steps shrink together by the same factor when time is short.
  const f = squeezed ? lead / inviteIdeal : 1;
  const place = (id) => {
    const s = spec[id];
    if (!s) return null;
    return squeezed ? Math.min(lead - 1, Math.max(s.min ?? 0, Math.round(s.before * f))) : s.before;
  };

  if (spec.std) {
    // A save-the-date only makes sense while it can still arrive well before the invitation
    if (lead >= spec.std.before) add("std", spec.std.before);
    else if (lead >= spec.std.min && lead - inviteIdeal >= 14) add("std", lead, "Send these now. You are past the ideal date but still have room.");
    else dropped.push({ id: "std", label: LABELS.std, why: "not enough time before the invitations" });
  }
  add("invite", squeezed ? lead : inviteIdeal, squeezed ? "The ideal day has passed, so send these today." : undefined);
  for (const id of ["remind1", "rsvp", "remind2", "headcount"]) add(id, place(id));
  if (wantSeating) add("seating", place("seating"));
  addThanks();
  if (squeezed) notes.push("There's less time than the usual lead, so every step after the invitations is moved closer together.");
  return { mode: squeezed ? "squeezed" : "full", leadDays: lead, type, steps: sorted(steps), dropped, notes };
}

/** Date order, with the invitation first among steps that share a day (a squeeze can stack them). */
function sorted(steps) {
  const order = ["std", "invite", "remind1", "rsvp", "remind2", "headcount", "seating", "thanks"];
  return steps.sort((a, b) => a.date.localeCompare(b.date) || order.indexOf(a.id) - order.indexOf(b.id));
}

/** The step to show as "what's next": the first one dated today or later. */
export const nextStep = (plan, today) => plan.steps.find((s) => s.date >= today) ?? null;
