// How a plan from timeline.js is put into words, shared by every screen that shows one: the
// owner's "Try it", the host's create-an-event screen, and the host's Plan section. Pure (no DOM,
// no network), so the wording is the same everywhere and the tests can check it.

/** How invitations go out: the choices on the host's screens (the ids are timeline.js's MEDIA). */
export const MEDIUM_CHOICES = [
  { id: "electronic", name: "Email only" },
  { id: "physical", name: "Printed" },
  { id: "both", name: "Printed and email" },
];

export const MODE_NAMES = { full: "Full plan", squeezed: "Squeezed to fit", short: "Short notice", past: "Event has passed" };

const dayFmt = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
/** "2027-06-12" -> "Sat, Jun 12, 2027" */
export const formatDay = (iso) => dayFmt.format(new Date(`${iso}T00:00:00Z`));

/** "56 days before", "event day", "21 days after"; "" when the step has no day count. */
export const whenText = (daysBefore) =>
  daysBefore == null ? "" : daysBefore > 0 ? `${daysBefore} days before` : daysBefore === 0 ? "event day" : `${-daysBefore} days after`;

/** The steps, ready to draw: [{id, label, date, dateText, when, note}] in date order. */
export const planRows = (plan) =>
  plan.steps.map((s) => ({ id: s.id, label: s.label, date: s.date, dateText: formatDay(s.date), when: whenText(s.daysBefore), note: s.note ?? "" }));

/** The plan's own notes, then what was left out and why. */
export const planNotes = (plan) => [...plan.notes, ...plan.dropped.map((d) => `Left out: ${d.label.toLowerCase()} (${d.why}).`)];

/** "Full plan. 190 days to go." */
export const planHead = (plan) => `${MODE_NAMES[plan.mode]}.${plan.mode === "past" ? "" : ` ${plan.leadDays} days to go.`}`;

/** One plain sentence on what kind of plan this is, for the host. */
export function modeText(plan) {
  switch (plan.mode) {
    case "full": return "You have plenty of time, so every step lands on its usual day.";
    case "squeezed": return "You have less time than usual, so the steps after the invitations are moved closer together.";
    case "short": return "With this little notice the formal steps don't fit. Send invitations now and let guests reply when they can.";
    default: return "This date has passed. Only the thank-yous are left.";
  }
}
