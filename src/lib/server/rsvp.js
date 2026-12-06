/**
 * RSVPs: pure helpers (no bindings; unit-tested in tests/helpers.test.js).
 *
 *   cleanRsvpSettings(body)        the host's settings -> { settings } or { error }
 *   todayIn(tz), rsvpClosed(...)   is it past the reply-by day?
 *   cleanRsvp(body, ctx)           a household's reply -> { answer } or { error }
 *   rsvpCsv(households, functions) every person's answers as a CSV (caterers, planners)
 *
 * Answers are per person per function. An event with no schedule asks once,
 * stored as function 0 ("the event").
 */
import { normalizeName } from "./util.js";
import { csvCell } from "./invites.js";

export const RSVP_LIMITS = { meal: 40, meals: 8, dietary: 200, note: 1000, name: 120 };
const squash = (v) => String(v ?? "").trim().split(/\s+/).join(" ");

/**
 * Host settings: reply-by day ("YYYY-MM-DD" or empty for no deadline) and meal choices
 * (a list, or one per line; empty = the RSVP doesn't ask about meals).
 */
export function cleanRsvpSettings(body = {}) {
  let deadline = squash(body.deadline);
  if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) return { error: "reply-by date must look like 2026-11-15" };
  if (deadline && Number.isNaN(Date.parse(deadline + "T00:00:00Z"))) return { error: "that reply-by date doesn't exist" };
  const raw = Array.isArray(body.meals) ? body.meals : String(body.meals ?? "").split("\n");
  const meals = [...new Set(raw.map(squash).filter(Boolean))];
  if (meals.length > RSVP_LIMITS.meals) return { error: `at most ${RSVP_LIMITS.meals} meal choices` };
  const long = meals.find((m) => m.length > RSVP_LIMITS.meal);
  if (long) return { error: `meal '${long.slice(0, 30)}…' is too long (${RSVP_LIMITS.meal} characters max)` };
  return { settings: { deadline: deadline || null, meals } };
}

/**
 * Today's date as "YYYY-MM-DD" in tz. With no event time zone we use the last place on
 * Earth to reach a new day (UTC-12), so a reply-by day ends only once it has ended everywhere.
 */
export function todayIn(tz, now = Date.now()) {
  const f = (zone) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  try { return f(tz || "Etc/GMT+12"); } catch { return f("Etc/GMT+12"); }
}

/** Replies close the day after the reply-by day (in the event's time zone). */
export const rsvpClosed = (deadline, tz, now = Date.now()) => !!deadline && todayIn(tz, now) > deadline;

/**
 * Check a household's reply against what was asked.
 * ctx = {
 *   people:     [{id, name}]   the household's invited people (plus-ones come in body.plusOnes)
 *   functions:  [{id, name}]   what they're asked about ([{id: 0, name: "the event"}] with no schedule)
 *   meals:      [...]          choices, or [] when meals aren't asked
 *   plusOnes:   number         how many extra guests this household may bring
 *   plusOneIds: [...]          ids of plus-ones they added before (so edits keep them)
 * }
 * body = { people: [{id, attending: {<functionId>: true|false}, meal, dietary}],
 *          plusOnes: [{id?, name, attending, meal, dietary}], note }
 * Every person must answer every function; anyone coming to something picks a meal (if asked).
 */
export function cleanRsvp(body, ctx) {
  if (!body || typeof body !== "object") return { error: "send your answers" };
  const fnName = (id) => ctx.functions.find((f) => f.id === id)?.name ?? "the event";

  /** One person's answers: attending per function, meal, dietary. `who` is their name for messages. */
  function answersFor(src, who) {
    const attending = {};
    for (const f of ctx.functions) {
      const v = src?.attending?.[f.id];
      if (v !== true && v !== false) {
        return { error: ctx.functions.length > 1 ? `Please answer for ${who} at ${fnName(f.id)}.` : `Please answer for ${who}.` };
      }
      attending[f.id] = v ? 1 : 0;
    }
    const coming = Object.values(attending).some(Boolean);
    let meal = squash(src?.meal);
    if (!coming) meal = "";
    else if (ctx.meals.length && !ctx.meals.includes(meal)) return { error: `Please choose a meal for ${who}.` };
    else if (!ctx.meals.length) meal = "";
    const dietary = coming ? squash(src?.dietary) : "";
    if (dietary.length > RSVP_LIMITS.dietary) return { error: `Dietary needs for ${who} are too long (${RSVP_LIMITS.dietary} characters max).` };
    return { attending, meal, dietary };
  }

  const given = new Map((Array.isArray(body.people) ? body.people : []).map((p) => [Number(p?.id), p]));
  const people = [];
  for (const p of ctx.people) {
    const a = answersFor(given.get(p.id), p.name);
    if (a.error) return a;
    people.push({ id: p.id, ...a });
  }

  const extra = Array.isArray(body.plusOnes) ? body.plusOnes : [];
  if (extra.length > ctx.plusOnes) {
    return { error: ctx.plusOnes ? `You can bring up to ${ctx.plusOnes} guest${ctx.plusOnes === 1 ? "" : "s"}.` : "This invitation doesn't include extra guests." };
  }
  const seen = new Set(ctx.people.map((p) => normalizeName(p.name)));
  const plusOnes = [];
  for (const [i, src] of extra.entries()) {
    const name = squash(src?.name);
    if (!name) return { error: `Please add a name for guest ${i + 1}.` };
    if (name.length > RSVP_LIMITS.name) return { error: `Guest ${i + 1}'s name is too long.` };
    const searchKey = normalizeName(name);
    if (!searchKey) return { error: `Please add a name for guest ${i + 1}.` };
    if (seen.has(searchKey)) return { error: `${name} is already on this reply.` };
    seen.add(searchKey);
    const a = answersFor(src, name);
    if (a.error) return a;
    const id = ctx.plusOneIds.includes(Number(src?.id)) ? Number(src.id) : null;   // only their own earlier plus-ones
    plusOnes.push({ id, name, searchKey, ...a });
  }

  const note = String(body.note ?? "").trim();
  if (note.length > RSVP_LIMITS.note) return { error: `Your note is too long (${RSVP_LIMITS.note} characters max).` };
  return { answer: { people, plusOnes, note } };
}

/**
 * One row per person: household, name, plus-one or not, an answer column per function
 * ("Not invited" where an invite-only function doesn't include their household),
 * meal, dietary, the household's note, and when they replied (ISO, UTC).
 * households: as households.list() returns them (people with answers, meal, dietary).
 */
export function rsvpCsv(households, functions) {
  const head = ["Household", "Guest", "Plus-one", ...functions.map((f) => f.name), "Meal", "Dietary", "Note", "Replied"];
  const rows = [];
  for (const h of households) {
    for (const p of h.people) {
      rows.push([
        h.name, p.name, p.kind === "plus_one" ? "Yes" : "",
        ...functions.map((f) => (f.inviteOnly && !(h.invitedTo ?? []).includes(f.id) ? "Not invited"
          : p.answers[f.id] === 1 ? "Yes" : p.answers[f.id] === 0 ? "No" : "")),
        p.meal, p.dietary, h.rsvpNote, h.rsvpAt ? new Date(h.rsvpAt).toISOString() : "",
      ]);
    }
  }
  return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
