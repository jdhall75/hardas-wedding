/**
 * The invite list in D1: households and the people in them (migration 0010).
 * Admin-only; api.js checks the caller's access before any of these run.
 *
 *   GET    /api/admin/households?e=            -> list(db, event)
 *   POST   /api/admin/households/import?e=     -> importCsv: merge a CSV in (adds and updates, never removes)
 *   POST   /api/admin/households?e=            -> save(..., id = 0): add one household
 *   PUT    /api/admin/household?e=&id=         -> save(..., id): edit one household and its people
 *   DELETE /api/admin/household?e=&id=         -> remove
 *   GET    /api/admin/households.csv?e=        -> exportCsv: one row per household, for printers and labels
 */
import { json, newGuestToken, MAX_UPLOAD_BYTES, normalizeName } from "./util.js";
import { summaries as emailSummaries } from "./mailer.js";
import { cleanHousehold, parseInviteCsv, householdsCsv, CONTACT_FIELDS, MAX_HOUSEHOLDS } from "./invites.js";

const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * Every household with its people, sorted by name. Contact fields come back as "" when empty.
 * Each person carries their RSVP: kind ("invited" or "plus_one"), meal, dietary, and
 * answers {functionId: 1 | 0} (missing = not answered). The household carries rsvpAt
 * (ms, or null before they reply), rsvpNote and rsvpToken (their link: /r/<token>).
 */
export async function list(db, event) {
  const [{ results: hs }, { results: ps }, { results: rs }, { results: inv }] = await db.batch([
    db.prepare(`SELECT id, name, ${CONTACT_FIELDS.join(", ")}, plus_ones, rsvp_token, rsvp_at, rsvp_note FROM households WHERE event = ?1`).bind(event),
    db.prepare("SELECT id, household_id, name, kind, meal, dietary FROM people WHERE event = ?1 " +
               "ORDER BY kind = 'plus_one', position, id").bind(event),
    db.prepare("SELECT r.person_id, r.function_id, r.attending FROM rsvps r JOIN people p ON p.id = r.person_id WHERE p.event = ?1").bind(event),
    db.prepare("SELECT hf.household_id, hf.function_id FROM household_functions hf JOIN households h ON h.id = hf.household_id WHERE h.event = ?1").bind(event),
  ]);
  const emails = await emailSummaries(db, event);
  const invitedTo = new Map(hs.map((h) => [h.id, []]));
  for (const r of inv) invitedTo.get(r.household_id)?.push(r.function_id);
  const answers = new Map();
  for (const r of rs) {
    if (!answers.has(r.person_id)) answers.set(r.person_id, {});
    answers.get(r.person_id)[r.function_id] = r.attending;
  }
  const byHousehold = new Map(hs.map((h) => [h.id, []]));
  for (const p of ps) {
    byHousehold.get(p.household_id)?.push({
      id: p.id, name: p.name, kind: p.kind, meal: p.meal ?? "", dietary: p.dietary ?? "", answers: answers.get(p.id) ?? {},
    });
  }
  return hs
    .map((h) => ({
      id: h.id, name: h.name, plusOnes: h.plus_ones, people: byHousehold.get(h.id),
      ...Object.fromEntries(CONTACT_FIELDS.map((f) => [f, h[f] ?? ""])),
      rsvpToken: h.rsvp_token, rsvpAt: h.rsvp_at ?? null, rsvpNote: h.rsvp_note ?? "",
      invitedTo: invitedTo.get(h.id),   // invite-only functions this household is invited to
      emails: emails.get(h.id) ?? { invite: null, reminder: null, failed: null },   // when invite/reminder emails went
    }))
    .sort((a, b) => order.compare(a.name, b.name));
}

/** Empty strings are stored as NULL, so "no email yet" is easy to query later. */
const nul = (v) => (v === "" ? null : v);

/** Creates the event row if this is the event's first data (it holds the guest link token). */
const ensureEvent = (db, event) =>
  db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken());

/**
 * Upsert one person into the household named `nameKey`. The household id is looked
 * up inside the statement, so a household and its people go in one atomic batch.
 */
const upsertPerson = (db, event, nameKey, p, position) =>
  db.prepare(
    "INSERT INTO people (event, household_id, name, search_key, position) " +
    "VALUES (?1, (SELECT id FROM households WHERE event = ?1 AND name_key = ?2), ?3, ?4, ?5) " +
    "ON CONFLICT (event, search_key) DO UPDATE SET household_id = excluded.household_id, name = excluded.name, position = excluded.position",
  ).bind(event, nameKey, p.name, p.searchKey, position);

/** Households left with nobody in them (everyone moved elsewhere by an import) are dropped. */
const dropEmpty = (db, event) =>
  db.prepare("DELETE FROM households WHERE event = ?1 AND id NOT IN (SELECT household_id FROM people WHERE event = ?1)").bind(event);

/**
 * Merge an uploaded invite list into the event:
 * - a household whose name is already on the list is updated: contact details from the
 *   file fill in or replace what's there, but an empty cell never wipes a saved value;
 * - a person already on the list moves to the household the file puts them in;
 * - nothing is removed (that's done one household at a time in the admin).
 * All in one D1 batch, so a failure leaves the list as it was.
 * An "Invited to" column adds invitations to invite-only functions (matched by name to
 * `functions`, the event's schedule); it never removes one.
 */
export async function importCsv(request, db, event, functions = []) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_UPLOAD_BYTES) return json({ error: "file too large (1 MB max)" }, 413);
  const { households, errors } = parseInviteCsv(text);
  // "Invited to" names -> function ids (any capitalisation or accents)
  const byName = new Map(functions.map((f) => [normalizeName(f.name), f]));
  for (const h of households) {
    h.invitedIds = [];
    for (const name of h.invitedTo ?? []) {
      const f = byName.get(normalizeName(name));
      if (f) h.invitedIds.push(f.id);
      else errors.push(`${h.name}: no function called '${name}' (the schedule has: ${functions.map((x) => x.name).join(", ") || "no functions yet"})`);
    }
  }
  if (errors.length) return json({ error: "validation failed", details: [...new Set(errors)].slice(0, 50) }, 400);

  const { results } = await db.prepare("SELECT name_key FROM households WHERE event = ?1").bind(event).all();
  const existing = new Set(results.map((r) => r.name_key));
  const added = households.filter((h) => !existing.has(h.nameKey)).length;
  if (existing.size + added > MAX_HOUSEHOLDS) return json({ error: `at most ${MAX_HOUSEHOLDS} households per event` }, 400);

  const now = Date.now();
  const cols = CONTACT_FIELDS.join(", ");
  const upsertHousehold = db.prepare(
    `INSERT INTO households (event, name, name_key, ${cols}, plus_ones, rsvp_token, created_at) ` +
    `VALUES (?1, ?2, ?3, ${CONTACT_FIELDS.map((_, i) => `NULLIF(?${i + 4}, '')`).join(", ")}, ?12, ?13, ?14) ` +
    "ON CONFLICT (event, name_key) DO UPDATE SET name = excluded.name, " +
    CONTACT_FIELDS.map((f) => `${f} = COALESCE(excluded.${f}, households.${f})`).join(", ") + ", " +
    "plus_ones = CASE WHEN excluded.plus_ones > 0 THEN excluded.plus_ones ELSE households.plus_ones END",
  );
  await db.batch([
    ensureEvent(db, event),
    ...households.map((h) =>
      upsertHousehold.bind(event, h.name, h.nameKey, ...CONTACT_FIELDS.map((f) => h[f]), h.plusOnes, newGuestToken(), now)),
    ...households.flatMap((h) => h.people.map((p, i) => upsertPerson(db, event, h.nameKey, p, i))),
    ...households.flatMap((h) => h.invitedIds.map((fid) => db.prepare(
      "INSERT OR IGNORE INTO household_functions (household_id, function_id) " +
      "VALUES ((SELECT id FROM households WHERE event = ?1 AND name_key = ?2), ?3)").bind(event, h.nameKey, fid))),
    dropEmpty(db, event),
  ]);
  return json({
    ok: true,
    added,
    updated: households.length - added,
    people: households.reduce((n, h) => n + h.people.length, 0),
    households: await list(db, event),
  });
}

/**
 * Add a household (id = 0) or edit one: its name, contact details and the people the hosts
 * invited (plus-ones are the household's own, managed on their RSVP).
 * Editing keeps answers attached: a name that's still listed keeps its person; a changed
 * name takes over a removed one in order (renaming "Asha Rao" to "Asha Rao-Mehta" keeps her RSVP).
 */
export async function save(request, db, event, id) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "send {name, people: [...], email, ...}" }, 400);
  const { household: h, error } = cleanHousehold(body);
  if (error) return json({ error }, 400);

  let current = [];   // the household's invited people now, in order
  if (id) {
    const old = await db.prepare("SELECT 1 FROM households WHERE event = ?1 AND id = ?2").bind(event, id).first();
    if (!old) return json({ error: "household not found" }, 404);
    ({ results: current } = await db.prepare(
      "SELECT id, search_key FROM people WHERE event = ?1 AND household_id = ?2 AND kind = 'invited' ORDER BY position, id",
    ).bind(event, id).all());
  } else {
    const n = (await db.prepare("SELECT COUNT(*) AS n FROM households WHERE event = ?1").bind(event).first()).n;
    if (n >= MAX_HOUSEHOLDS) return json({ error: `at most ${MAX_HOUSEHOLDS} households per event` }, 400);
  }

  // Clear refusals rather than D1's "UNIQUE constraint failed"
  const clash = await db.prepare("SELECT id, name FROM households WHERE event = ?1 AND name_key = ?2 AND id != ?3")
    .bind(event, h.nameKey, id).first();
  if (clash) return json({ error: `There's already a household called '${clash.name}'.` }, 409);
  const keys = h.people.map((p) => p.searchKey);
  const elsewhere = await db.prepare(
    `SELECT p.name, p.kind, hh.name AS household FROM people p JOIN households hh ON hh.id = p.household_id ` +
    `WHERE p.event = ?1 AND (p.household_id != ?2 OR p.kind != 'invited') ` +
    `AND p.search_key IN (${keys.map((_, i) => `?${i + 3}`).join(", ")}) LIMIT 1`,
  ).bind(event, id, ...keys).first();
  if (elsewhere) {
    return json({ error: elsewhere.kind === "plus_one"
      ? `'${elsewhere.name}' is already coming as a plus-one with ${elsewhere.household}.`
      : `'${elsewhere.name}' is already in ${elsewhere.household}. Remove them there first, or add a middle initial to tell them apart.` }, 409);
  }

  const set = CONTACT_FIELDS.map((f, i) => `${f} = ?${i + 5}`).join(", ");
  const contact = CONTACT_FIELDS.map((f) => nul(h[f]));
  if (!id) {
    await db.batch([
      ensureEvent(db, event),
      db.prepare(`INSERT INTO households (event, name, name_key, ${CONTACT_FIELDS.join(", ")}, plus_ones, rsvp_token, created_at) ` +
                 `VALUES (?1, ?2, ?3, ${CONTACT_FIELDS.map((_, i) => `?${i + 4}`).join(", ")}, ?12, ?13, ?14)`)
        .bind(event, h.name, h.nameKey, ...contact, h.plusOnes, newGuestToken(), Date.now()),
      ...h.people.map((p, i) => upsertPerson(db, event, h.nameKey, p, i)),
    ]);
  } else {
    // Match the new list to the people already there: same name = same person; then pair
    // the leftovers in order as renames; anyone still left over is removed or added.
    const byKey = new Map(current.map((c) => [c.search_key, c]));
    const kept = new Set(h.people.filter((p) => byKey.has(p.searchKey)).map((p) => byKey.get(p.searchKey).id));
    const freed = current.filter((c) => !kept.has(c.id));
    const stmts = [
      db.prepare(`UPDATE households SET name = ?3, name_key = ?4, ${set}, plus_ones = ?13 WHERE event = ?1 AND id = ?2`)
        .bind(event, id, h.name, h.nameKey, ...contact, h.plusOnes),
    ];
    h.people.forEach((p, i) => {
      const same = byKey.get(p.searchKey);
      const reuse = same ?? freed.shift();
      if (reuse) {
        stmts.push(db.prepare("UPDATE people SET name = ?3, search_key = ?4, position = ?5 WHERE event = ?1 AND id = ?2")
          .bind(event, reuse.id, p.name, p.searchKey, i));
      } else {
        stmts.push(upsertPerson(db, event, h.nameKey, p, i));
      }
    });
    for (const gone of freed) stmts.unshift(...deletePerson(db, event, gone.id));   // before the renames, which may reuse their names
    await db.batch(stmts);
  }

  const row = await db.prepare("SELECT id FROM households WHERE event = ?1 AND name_key = ?2").bind(event, h.nameKey).first();
  return json({ ok: true, id: row?.id ?? id, households: await list(db, event) });
}

/** A person and their answers (D1 enforces ON DELETE CASCADE, but saying it keeps this obvious). */
const deletePerson = (db, event, personId) => [
  db.prepare("DELETE FROM rsvps WHERE person_id = ?1").bind(personId),
  db.prepare("DELETE FROM people WHERE event = ?1 AND id = ?2").bind(event, personId),
];

export async function remove(db, event, id) {
  const [, , gone] = await db.batch([
    db.prepare("DELETE FROM rsvps WHERE person_id IN (SELECT id FROM people WHERE event = ?1 AND household_id = ?2)").bind(event, id),
    db.prepare("DELETE FROM people WHERE event = ?1 AND household_id = ?2").bind(event, id),
    db.prepare("DELETE FROM households WHERE event = ?1 AND id = ?2").bind(event, id),
    db.prepare("DELETE FROM household_functions WHERE household_id = ?1").bind(id),
    db.prepare("DELETE FROM email_log WHERE household_id = ?1").bind(id),
  ]);
  if (!gone.meta.changes) return json({ error: "household not found" }, 404);
  return json({ ok: true, households: await list(db, event) });
}

/**
 * Invite a household to an invite-only function, or take the invitation back
 * (body {invited: true|false}). Taking it back also drops their answers for it.
 */
export async function setInvite(request, db, event, id, fid) {
  const body = await request.json().catch(() => null);
  if (typeof body?.invited !== "boolean") return json({ error: "send {invited: true or false}" }, 400);
  const [h, f] = await Promise.all([
    db.prepare("SELECT id FROM households WHERE event = ?1 AND id = ?2").bind(event, id).first(),
    db.prepare("SELECT id, invite_only FROM functions WHERE event = ?1 AND id = ?2").bind(event, fid).first(),
  ]);
  if (!h) return json({ error: "household not found" }, 404);
  if (!f) return json({ error: "function not found" }, 404);
  if (body.invited) {
    await db.prepare("INSERT OR IGNORE INTO household_functions (household_id, function_id) VALUES (?1, ?2)").bind(id, fid).run();
  } else {
    await db.batch([
      db.prepare("DELETE FROM household_functions WHERE household_id = ?1 AND function_id = ?2").bind(id, fid),
      // answers to an invite-only function they're no longer invited to would only confuse the counts
      ...(f.invite_only ? [db.prepare("DELETE FROM rsvps WHERE function_id = ?2 AND person_id IN (SELECT id FROM people WHERE household_id = ?1)").bind(id, fid)] : []),
    ]);
  }
  const { results } = await db.prepare("SELECT function_id FROM household_functions WHERE household_id = ?1").bind(id).all();
  return json({ ok: true, invitedTo: results.map((r) => r.function_id) });
}

/** The address list as a CSV download (opens in Excel / Numbers / a label maker). */
export async function exportCsv(db, event, origin) {
  return new Response(householdsCsv(await list(db, event), origin), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${event}-invite-list.csv"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
