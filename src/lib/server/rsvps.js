/**
 * RSVPs in D1 (migration 0011). Two audiences:
 *
 * The household, at its own link (/r/<rsvp_token>). The token is the key: no event slug,
 * no sign-in. It only ever reads or writes that one household.
 *   GET  /api/rsvp/<token>   -> state(): what to ask, and their answers so far
 *   POST /api/rsvp/<token>   -> reply(): save the answers (until the reply-by day ends)
 *
 * The hosts (api.js checks admin access first):
 *   GET/PUT /api/admin/rsvp-settings?e=  -> reply-by day and meal choices
 *   GET     /api/admin/rsvps.csv?e=      -> everyone's answers, one row per person
 */
import { json, newGuestToken } from "./util.js";
import { cleanRsvp, cleanRsvpSettings, rsvpClosed, rsvpCsv } from "./rsvp.js";
import { list as listHouseholds } from "./households.js";
import { askedFor } from "#shared/rsvp-text.js";
import { themeOf } from "./theme.js";   // the one rule for who's asked about what

export const TOKEN_RE = /^[a-z0-9]{20}$/;

/**
 * What the RSVP asks about. With a household id: the functions that household is asked
 * about (askedFor: open ones plus the invite-only ones it's invited to). Without one: all
 * of them (the hosts' CSV). One stand-in {id: 0, "the event"} when there's no schedule.
 */
async function askedAbout(db, event, householdId = null) {
  const { results } = await db.prepare(
    "SELECT f.id, f.name, f.starts_at, f.ends_at, f.invite_only, hf.household_id AS invited FROM functions f " +
    "LEFT JOIN household_functions hf ON hf.function_id = f.id AND hf.household_id = ?2 " +
    "WHERE f.event = ?1 ORDER BY f.starts_at, f.id",
  ).bind(event, householdId ?? -1).all();
  const fns = results.map((f) => ({ id: f.id, name: f.name, startsAt: f.starts_at, endsAt: f.ends_at ?? null, inviteOnly: !!f.invite_only }));
  if (householdId == null) return askedFor(fns, fns.map((f) => f.id));
  return askedFor(fns, results.filter((f) => f.invited != null).map((f) => f.id));
}

const parseMeals = (text) => { try { const m = JSON.parse(text ?? "[]"); return Array.isArray(m) ? m : []; } catch { return []; } };

/** A household with the event settings the RSVP needs, found by `column` (rsvp_token or id); null if none. */
const loadHousehold = (db, column, value) => db.prepare(
  "SELECT h.id, h.event, h.name, h.plus_ones, h.rsvp_at, h.rsvp_note, e.title, e.hosts, e.tz, e.rsvp_deadline, e.meals, e.theme, e.theme_accent " +
  `FROM households h LEFT JOIN events e ON e.event = h.event WHERE h.${column} = ?1`,
).bind(value).first();

/** The household behind an RSVP link's token; null if unknown. */
const householdFor = (db, token) => (TOKEN_RE.test(token) ? loadHousehold(db, "rsvp_token", token) : null);

/** What the RSVP page shows: the event, who's invited, what's asked, and the answers so far. */
async function state(db, h) {
  const [functions, { results: ps }, { results: rs }] = await Promise.all([
    askedAbout(db, h.event, h.id),
    db.prepare("SELECT id, name, kind, meal, dietary FROM people WHERE household_id = ?1 ORDER BY kind = 'plus_one', position, id")
      .bind(h.id).all(),
    db.prepare("SELECT r.person_id, r.function_id, r.attending FROM rsvps r JOIN people p ON p.id = r.person_id WHERE p.household_id = ?1")
      .bind(h.id).all(),
  ]);
  const attending = new Map(ps.map((p) => [p.id, {}]));
  for (const r of rs) if (attending.has(r.person_id)) attending.get(r.person_id)[r.function_id] = !!r.attending;
  return {
    event: { title: h.title ?? null, hosts: h.hosts ?? null, tz: h.tz ?? null, theme: themeOf(h) },
    household: { name: h.name, plusOnes: h.plus_ones },
    deadline: h.rsvp_deadline ?? null,
    closed: rsvpClosed(h.rsvp_deadline, h.tz),
    meals: parseMeals(h.meals),
    functions,
    people: ps.map((p) => ({ id: p.id, name: p.name, kind: p.kind, meal: p.meal ?? "", dietary: p.dietary ?? "", attending: attending.get(p.id) })),
    note: h.rsvp_note ?? "",
    repliedAt: h.rsvp_at ?? null,
  };
}

/** Routes for the household's own link. `token` is the last part of /api/rsvp/<token>. */
export async function handle(request, db, method, token) {
  const h = await householdFor(db, token);
  if (!h) return json({ error: "This RSVP link isn't valid. Check the link in your invitation, or ask the hosts for a new one." }, 404);
  if (method === "GET") return json(await state(db, h));
  if (method === "POST") return reply(request, db, h);
  return json({ error: "not found" }, 404);
}

/** Save a household's answers. Replaces their previous reply in one batch. */
async function reply(request, db, h) {
  if (rsvpClosed(h.rsvp_deadline, h.tz)) {
    return json({ error: "Replies closed after the reply-by date. Please contact the hosts directly.", closed: true }, 403);
  }
  const [functions, { results: ps }] = await Promise.all([
    askedAbout(db, h.event, h.id),
    db.prepare("SELECT id, name, kind, search_key FROM people WHERE household_id = ?1 ORDER BY position, id").bind(h.id).all(),
  ]);
  const invited = ps.filter((p) => p.kind !== "plus_one");
  const earlierPlusOnes = ps.filter((p) => p.kind === "plus_one");
  const { answer, error } = cleanRsvp(await request.json().catch(() => null), {
    people: invited.map((p) => ({ id: p.id, name: p.name })),
    functions: functions.map((f) => ({ id: f.id, name: f.name })),
    meals: parseMeals(h.meals),
    plusOnes: h.plus_ones,
    plusOneIds: earlierPlusOnes.map((p) => p.id),
  });
  if (error) return json({ error }, 400);

  // A plus-one can't be someone already on the guest list (names are unique per event)
  if (answer.plusOnes.length) {
    const keys = answer.plusOnes.map((p) => p.searchKey);
    const taken = await db.prepare(
      `SELECT name FROM people WHERE event = ?1 AND NOT (household_id = ?2 AND kind = 'plus_one') ` +
      `AND search_key IN (${keys.map((_, i) => `?${i + 3}`).join(", ")}) LIMIT 1`,
    ).bind(h.event, h.id, ...keys).first();
    if (taken) return json({ error: `${taken.name} is already on the guest list with their own invitation, so they don't need a guest spot.` }, 409);
  }

  const keep = new Set(answer.plusOnes.filter((p) => p.id).map((p) => p.id));
  const vote = (personId, fid, v) =>
    db.prepare("INSERT INTO rsvps (person_id, function_id, attending) VALUES (?1, ?2, ?3)").bind(personId, fid, v);
  const voteByKey = (key, fid, v) =>
    db.prepare("INSERT INTO rsvps (person_id, function_id, attending) VALUES ((SELECT id FROM people WHERE event = ?1 AND search_key = ?2), ?3, ?4)")
      .bind(h.event, key, fid, v);

  const stmts = [
    db.prepare("DELETE FROM rsvps WHERE person_id IN (SELECT id FROM people WHERE household_id = ?1)").bind(h.id),
    // plus-ones they dropped this time
    ...earlierPlusOnes.filter((p) => !keep.has(p.id))
      .map((p) => db.prepare("DELETE FROM people WHERE id = ?1 AND household_id = ?2").bind(p.id, h.id)),
  ];
  for (const p of answer.people) {
    stmts.push(db.prepare("UPDATE people SET meal = ?2, dietary = ?3 WHERE id = ?1").bind(p.id, p.meal || null, p.dietary || null));
    for (const [fid, v] of Object.entries(p.attending)) stmts.push(vote(p.id, Number(fid), v));
  }
  answer.plusOnes.forEach((p, i) => {
    if (p.id) {
      stmts.push(db.prepare("UPDATE people SET name = ?2, search_key = ?3, meal = ?4, dietary = ?5, position = ?6 WHERE id = ?1")
        .bind(p.id, p.name, p.searchKey, p.meal || null, p.dietary || null, 100 + i));
      for (const [fid, v] of Object.entries(p.attending)) stmts.push(vote(p.id, Number(fid), v));
    } else {
      stmts.push(db.prepare("INSERT INTO people (event, household_id, name, search_key, position, kind, meal, dietary) " +
                            "VALUES (?1, ?2, ?3, ?4, ?5, 'plus_one', ?6, ?7)")
        .bind(h.event, h.id, p.name, p.searchKey, 100 + i, p.meal || null, p.dietary || null));
      for (const [fid, v] of Object.entries(p.attending)) stmts.push(voteByKey(p.searchKey, Number(fid), v));
    }
  });
  stmts.push(db.prepare("UPDATE households SET rsvp_at = ?2, rsvp_note = ?3 WHERE id = ?1").bind(h.id, Date.now(), answer.note || null));
  await db.batch(stmts);

  return json(await state(db, await loadHousehold(db, "id", h.id)));
}

// ---- Hosts ------------------------------------------------------------------------

export async function getSettings(db, event) {
  const r = await db.prepare("SELECT rsvp_deadline, meals, tz FROM events WHERE event = ?1").bind(event).first();
  return { deadline: r?.rsvp_deadline ?? null, meals: parseMeals(r?.meals), closed: rsvpClosed(r?.rsvp_deadline, r?.tz) };
}

export async function putSettings(request, db, event) {
  const { settings, error } = cleanRsvpSettings(await request.json().catch(() => null) ?? {});
  if (error) return json({ error }, 400);
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()),
    db.prepare("UPDATE events SET rsvp_deadline = ?2, meals = ?3 WHERE event = ?1")
      .bind(event, settings.deadline, settings.meals.length ? JSON.stringify(settings.meals) : null),
  ]);
  return json(await getSettings(db, event));
}

export async function exportCsv(db, event) {
  const [households, functions] = await Promise.all([listHouseholds(db, event), askedAbout(db, event)]);
  return new Response(rsvpCsv(households, functions), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${event}-rsvps.csv"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export { askedAbout };
