// The planning timeline of one event: what the host said (type, date, how invitations go out and
// in which style) and the plan worked out from it. The rules are in static/shared/timeline.js and
// the owner's settings are loaded from timeline_config; this file only stores the host's answers
// and uses the plan to pre-fill the reply-by day.
//
//   GET /api/admin/plan?e=  -> {type, date, medium, style, today, set}      (set: false until the host has answered)
//   PUT /api/admin/plan?e=  {type, date, medium, style} -> the same, saved
//
// Hosts only ever work with publicConfig(): the invitation styles and how long each takes, never
// who prints them.
import { json } from "./util.js";
import { MEDIA, timelineFor, publicConfig } from "#shared/timeline.js";
import { load as loadConfig } from "./timeline-config.js";

/** "2026-12-06" for the moment `now` in time zone `tz` (UTC when there is none). */
export function todayIn(tz, now = Date.now()) {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now); }
  catch { return new Date(now).toISOString().slice(0, 10); }
}

const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/**
 * Check what a host sent. Returns {plan: null} when they sent none of it, {plan: {type, date,
 * medium, style}} when it's good, or {error} in plain words. Type and date go together.
 */
export async function clean(db, body) {
  const type = String(body?.type ?? "").trim(), date = String(body?.date ?? "").trim();
  if (!type && !date) return { plan: null };
  const { config } = await loadConfig(db);
  if (!config.types[type]) return { error: "Choose what kind of event this is." };
  if (!validDate(date)) return { error: "Enter the event's date." };
  const year = Number(date.slice(0, 4));
  if (year < new Date().getUTCFullYear() - 1 || year > new Date().getUTCFullYear() + 10) return { error: "That date looks wrong. Check the year." };
  const medium = body?.medium == null || body.medium === "" ? "electronic" : String(body.medium);
  if (!MEDIA.includes(medium)) return { error: "Choose email, printed, or both." };
  let style = null;
  if (medium !== "electronic") {
    style = String(body?.style ?? "") || config.defaultStyle;
    if (!config.styles.some((x) => x.id === style)) return { error: "Choose an invitation style." };
  }
  return { plan: { type, date, medium, style } };
}

/** The reply-by day the plan suggests (null when it has none, e.g. short notice). Uses the host-safe config. */
export async function suggestedReplyBy(db, plan, tz) {
  const { config } = await loadConfig(db);
  const result = timelineFor(plan.type, plan.date, todayIn(tz), { config: publicConfig(config), medium: plan.medium, style: plan.style ?? undefined });
  return result.steps.find((s) => s.id === "rsvp")?.date ?? null;
}

/** The statements that store a plan on an event (and pre-fill the reply-by day if the host hasn't set one). */
export async function saveStatements(db, event, plan, tz) {
  const replyBy = await suggestedReplyBy(db, plan, tz);
  return db.prepare(
    "UPDATE events SET type = ?2, event_date = ?3, invite_medium = ?4, invite_style = ?5, " +
    "rsvp_deadline = COALESCE(rsvp_deadline, ?6) WHERE event = ?1",
  ).bind(event, plan.type, plan.date, plan.medium, plan.style, replyBy);
}

async function read(db, event) {
  const r = await db.prepare("SELECT type, event_date, invite_medium, invite_style, tz FROM events WHERE event = ?1").bind(event).first();
  return {
    type: r?.type ?? null, date: r?.event_date ?? null, medium: r?.invite_medium ?? "electronic", style: r?.invite_style ?? null,
    today: todayIn(r?.tz), set: !!(r?.type && r?.event_date),
  };
}

export async function get(db, event) { return json(await read(db, event)); }

export async function put(request, db, event) {
  const body = await request.json().catch(() => null);
  const { plan, error } = await clean(db, body);
  if (error) return json({ error }, 400);
  if (!plan) return json({ error: "Choose the kind of event and its date." }, 400);
  const tz = (await db.prepare("SELECT tz FROM events WHERE event = ?1").bind(event).first())?.tz;
  await (await saveStatements(db, event, plan, tz)).run();
  return json(await read(db, event));
}
