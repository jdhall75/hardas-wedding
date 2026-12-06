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
import { json, newGuestToken, MAX_UPLOAD_BYTES } from "./util.js";
import { cleanHousehold, parseInviteCsv, householdsCsv, CONTACT_FIELDS, MAX_HOUSEHOLDS } from "./invites.js";

const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Every household with its people, sorted by name. Contact fields come back as "" when empty. */
export async function list(db, event) {
  const [{ results: hs }, { results: ps }] = await db.batch([
    db.prepare(`SELECT id, name, ${CONTACT_FIELDS.join(", ")}, plus_ones FROM households WHERE event = ?1`).bind(event),
    db.prepare("SELECT id, household_id, name FROM people WHERE event = ?1 ORDER BY position, id").bind(event),
  ]);
  const byHousehold = new Map(hs.map((h) => [h.id, []]));
  for (const p of ps) byHousehold.get(p.household_id)?.push({ id: p.id, name: p.name });
  return hs
    .map((h) => ({
      id: h.id, name: h.name, plusOnes: h.plus_ones, people: byHousehold.get(h.id),
      ...Object.fromEntries(CONTACT_FIELDS.map((f) => [f, h[f] ?? ""])),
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
 */
export async function importCsv(request, db, event) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_UPLOAD_BYTES) return json({ error: "file too large (1 MB max)" }, 413);
  const { households, errors } = parseInviteCsv(text);
  if (errors.length) return json({ error: "validation failed", details: errors.slice(0, 50) }, 400);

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
 * Add a household (id = 0) or edit one: its name, contact details and the people in it.
 * People are matched by name, so renaming "Asha Rao" to "Asha Rao-Mehta" is a remove and
 * an add (fine until RSVPs exist; phase 2 sends person ids to keep answers attached).
 */
export async function save(request, db, event, id) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "send {name, people: [...], email, ...}" }, 400);
  const { household: h, error } = cleanHousehold(body);
  if (error) return json({ error }, 400);

  if (id) {
    const old = await db.prepare("SELECT 1 FROM households WHERE event = ?1 AND id = ?2").bind(event, id).first();
    if (!old) return json({ error: "household not found" }, 404);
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
    `SELECT p.name, hh.name AS household FROM people p JOIN households hh ON hh.id = p.household_id ` +
    `WHERE p.event = ?1 AND p.household_id != ?2 AND p.search_key IN (${keys.map((_, i) => `?${i + 3}`).join(", ")}) LIMIT 1`,
  ).bind(event, id, ...keys).first();
  if (elsewhere) {
    return json({ error: `'${elsewhere.name}' is already in ${elsewhere.household}. Remove them there first, or add a middle initial to tell them apart.` }, 409);
  }

  const set = CONTACT_FIELDS.map((f, i) => `${f} = ?${i + 5}`).join(", ");
  const contact = CONTACT_FIELDS.map((f) => nul(h[f]));
  const stmts = id
    ? [
        db.prepare(`UPDATE households SET name = ?3, name_key = ?4, ${set}, plus_ones = ?13 WHERE event = ?1 AND id = ?2`)
          .bind(event, id, h.name, h.nameKey, ...contact, h.plusOnes),
        // people no longer listed leave the household
        db.prepare(`DELETE FROM people WHERE event = ?1 AND household_id = ?2 AND search_key NOT IN (${keys.map((_, i) => `?${i + 3}`).join(", ")})`)
          .bind(event, id, ...keys),
      ]
    : [
        ensureEvent(db, event),
        db.prepare(`INSERT INTO households (event, name, name_key, ${CONTACT_FIELDS.join(", ")}, plus_ones, rsvp_token, created_at) ` +
                   `VALUES (?1, ?2, ?3, ${CONTACT_FIELDS.map((_, i) => `?${i + 4}`).join(", ")}, ?12, ?13, ?14)`)
          .bind(event, h.name, h.nameKey, ...contact, h.plusOnes, newGuestToken(), Date.now()),
      ];
  await db.batch([...stmts, ...h.people.map((p, i) => upsertPerson(db, event, h.nameKey, p, i))]);

  const row = await db.prepare("SELECT id FROM households WHERE event = ?1 AND name_key = ?2").bind(event, h.nameKey).first();
  return json({ ok: true, id: row?.id ?? id, households: await list(db, event) });
}

export async function remove(db, event, id) {
  const [, gone] = await db.batch([
    db.prepare("DELETE FROM people WHERE event = ?1 AND household_id = ?2").bind(event, id),
    db.prepare("DELETE FROM households WHERE event = ?1 AND id = ?2").bind(event, id),
  ]);
  if (!gone.meta.changes) return json({ error: "household not found" }, 404);
  return json({ ok: true, households: await list(db, event) });
}

/** The address list as a CSV download (opens in Excel / Numbers / a label maker). */
export async function exportCsv(db, event) {
  return new Response(householdsCsv(await list(db, event)), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${event}-invite-list.csv"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
