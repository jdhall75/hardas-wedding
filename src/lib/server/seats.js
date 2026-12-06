// Seating on the one guest list.
//
// There is ONE list of guests: `people` (each in a household). A seat is a fact about a person
// for one function: `seats (person_id, function_id) -> table_id, seat`, where the table is a row in
// `seating_tables` (a name and a size; see plan.js). Nothing here keeps a
// second list of names; searching, "Manage guests", a CSV upload and the seating plan all read
// and write the same seat rows, and a person's name, household and RSVP live only on the person.
//
// function_id 0 means "the event" (an event with no schedule, or a function without its own chart).
import { json, guestRow, normalizeName, buildSearchSql, MIN_QUERY_LEN, MAX_QUERY_TOKENS, newGuestToken } from "./util.js";

const NOW = () => Date.now();
const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** D1 reports a broken UNIQUE as an error message, not a code. */
export const isDuplicate = (err) => /UNIQUE constraint failed/i.test(String(err?.message ?? err));

/**
 * The household's name as a "party" label for a guest, or "" when the household is only
 * named after the person themselves (someone added alone, with no party).
 */
const partyOf = (householdName, searchKey) => (normalizeName(householdName) === searchKey ? "" : householdName);

/** Creates the event row if this is the event's first data (it holds the guest link token). */
export const ensureEvent = (db, event) =>
  db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken());

/** A household named `name` for this event, unless one exists already. */
const ensureHousehold = (db, event, name, key) =>
  db.prepare("INSERT OR IGNORE INTO households (event, name, name_key, rsvp_token, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(event, name, key, newGuestToken(), NOW());

/** Seats per table for a table made by typing its name (the function's default, else the event's, else this). */
const DEFAULT_TABLE_SIZE = 10;
const defaultSize = (ev, fnp) =>
  `COALESCE((SELECT table_size FROM functions WHERE event = ${ev} AND id = ${fnp}), (SELECT table_size FROM events WHERE event = ${ev}), ${DEFAULT_TABLE_SIZE})`;

/** Make sure the table a seat names exists for this function, so the seat can point at it. */
const ensureTable = (db, event, fn, name) =>
  db.prepare(`INSERT OR IGNORE INTO seating_tables (event, function_id, name, name_key, size) VALUES (?1, ?2, ?3, ?4, ${defaultSize("?1", "?2")})`)
    .bind(event, fn, name, normalizeName(name));

/** The id of a function's table, by name, for use inside a statement. Binds as ?1 event, ?2 function, then the key at `k`. */
const tableId = (k) => `(SELECT id FROM seating_tables WHERE event = ?1 AND function_id = ?2 AND name_key = ?${k})`;

/** Grow any table holding more people than it has seats (or a seat number past its size), so a typed-in table always fits. */
const fitTables = (db, event, fn) =>
  db.prepare(
    "UPDATE seating_tables SET size = MIN(100, MAX(size, " +
    "(SELECT COUNT(*) FROM seats s WHERE s.table_id = seating_tables.id), " +
    "COALESCE((SELECT MAX(CAST(s.seat AS INTEGER)) FROM seats s WHERE s.table_id = seating_tables.id " +
    "AND s.seat <> '' AND s.seat NOT GLOB '*[^0-9]*' AND length(s.seat) <= 3), 0))) WHERE event = ?1 AND function_id = ?2",
  ).bind(event, fn);

/** Households left with nobody in them are dropped. */
const dropEmpty = (db, event) =>
  db.prepare("DELETE FROM households WHERE event = ?1 AND id NOT IN (SELECT household_id FROM people WHERE event = ?1)").bind(event);

// ---- Finding a guest's seat (what guests do) -----------------------------------------

export async function search(db, event, fn, query) {
  const q = normalizeName(query);
  if (q.replaceAll(" ", "").length < MIN_QUERY_LEN) return [];
  // A seated function without its own chart uses the main list (function 0)
  if (fn && !(await db.prepare("SELECT 1 FROM seats WHERE event = ?1 AND function_id = ?2 LIMIT 1").bind(event, fn).first())) fn = 0;
  const { sql, params } = buildSearchSql(q.split(" ").slice(0, MAX_QUERY_TOKENS));
  const { results } = await db.prepare(sql).bind(event, fn, ...params).all();
  return results.map((r) => ({ id: r.id, name: r.display_name, table: r.table_name }));
}

/** Names only, from every seating list (for "who took this photo"), each person once. */
export async function names(db, event, query) {
  const q = normalizeName(query);
  if (q.replaceAll(" ", "").length < MIN_QUERY_LEN) return [];
  const { sql, params } = buildSearchSql(q.split(" ").slice(0, MAX_QUERY_TOKENS), { allLists: true, limit: 40 });
  const { results } = await db.prepare(sql).bind(event, 0, ...params).all();
  return [...new Set(results.map((r) => r.display_name))].slice(0, 8);
}

/**
 * One guest's seat and tablemates. `id` is the person; `fn` is the function the guest searched
 * in (falling back to the main list, then to wherever they have a seat).
 */
export async function getGuest(db, event, id, fn = 0) {
  const row = await db.prepare(
    "SELECT p.id, p.name, p.search_key, h.name AS household, s.function_id, s.table_id, t.name AS table_name, s.seat " +
    "FROM seats s JOIN people p ON p.id = s.person_id JOIN households h ON h.id = p.household_id JOIN seating_tables t ON t.id = s.table_id " +
    "WHERE s.event = ?1 AND s.person_id = ?2 ORDER BY (s.function_id = ?3) DESC, (s.function_id = 0) DESC, s.function_id LIMIT 1",
  ).bind(event, id, fn).first();
  if (!row) return null;
  const { results: mates } = await db.prepare(
    "SELECT p.name FROM seats s JOIN people p ON p.id = s.person_id " +
    "WHERE s.event = ?1 AND s.function_id = ?2 AND s.table_id = ?3 AND s.person_id != ?4 ORDER BY p.name",
  ).bind(event, row.function_id, row.table_id, id).all();
  return {
    id: row.id,
    name: row.name,
    table: row.table_name,
    seat: row.seat || null,
    party: partyOf(row.household, row.search_key) || null,
    tablemates: mates.map((m) => m.name),
  };
}

// ---- Counts ----------------------------------------------------------------------------

/** Seated people and tables per function, for the admin's schedule. */
export async function countsByFunction(db, event) {
  const { results } = await db
    .prepare("SELECT function_id, COUNT(*) AS n, COUNT(DISTINCT table_id) AS t FROM seats WHERE event = ?1 GROUP BY function_id")
    .bind(event).all();
  return new Map(results.map((r) => [r.function_id, r]));
}

export async function stats(db, event, fn) {
  const row = await db
    .prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT table_id) AS t FROM seats WHERE event = ?1 AND function_id = ?2")
    .bind(event, fn).first();
  return { count: row?.n ?? 0, tables: row?.t ?? 0 };
}

// ---- "Manage guests" (admin) --------------------------------------------------------------

/** Everyone seated for one function, for the admin editor. Tables sort naturally: "Table 2" before "Table 10". */
export async function list(db, event, fn) {
  const { results } = await db.prepare(
    "SELECT p.id, p.name, p.search_key, h.name AS household, t.name AS table_name, s.seat " +
    "FROM seats s JOIN people p ON p.id = s.person_id JOIN households h ON h.id = p.household_id JOIN seating_tables t ON t.id = s.table_id " +
    "WHERE s.event = ?1 AND s.function_id = ?2",
  ).bind(event, fn).all();
  return results
    .map((r) => ({ id: r.id, name: r.name, table: r.table_name, seat: r.seat || "", party: partyOf(r.household, r.search_key) }))
    .sort((a, b) => order.compare(a.table, b.table) || order.compare(a.name, b.name));
}

/** The function a guest-editing request means: the one asked for, else wherever they have a seat. */
async function seatFunction(db, event, id, fn, given) {
  if (given) return fn;
  const s = await db.prepare("SELECT function_id FROM seats WHERE event = ?1 AND person_id = ?2 ORDER BY function_id LIMIT 1").bind(event, id).first();
  return s ? s.function_id : fn;
}

/**
 * Seat a guest on a list (id = 0: adds them to the master list too if they're new) or change
 * one (id > 0: the person's name and party, and their table and seat for this function).
 * Uses guestRow(), the same checks as a CSV upload.
 */
export async function save(request, db, event, fn, fnGiven, id) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "send {name, table, seat, party}" }, 400);
  const { row, error } = guestRow(body);
  if (error) return json({ error }, 400);
  const partyName = normalizeName(row.party) ? row.party : "";
  const partyKey = normalizeName(partyName);

  if (id) {
    fn = await seatFunction(db, event, id, fn, fnGiven);
    const now = await db.prepare(
      "SELECT p.household_id, h.name_key FROM seats s JOIN people p ON p.id = s.person_id JOIN households h ON h.id = p.household_id " +
      "WHERE s.event = ?1 AND s.person_id = ?2 AND s.function_id = ?3",
    ).bind(event, id, fn).first();
    if (!now) return json({ error: "guest not found (the list may have been replaced)" }, 404);
    // A new party moves them to that household (made if it doesn't exist); an empty party leaves them where they are
    const moving = partyKey && partyKey !== now.name_key;
    const stmts = [];
    if (moving) stmts.push(ensureHousehold(db, event, partyName, partyKey));
    stmts.push(
      ensureTable(db, event, fn, row.tableName),
      db.prepare(`UPDATE people SET name = ?3, search_key = ?4${moving ? ", household_id = (SELECT id FROM households WHERE event = ?1 AND name_key = ?5)" : ""} WHERE event = ?1 AND id = ?2`)
        .bind(event, id, row.displayName, row.searchKey, ...(moving ? [partyKey] : [])),
      db.prepare(`UPDATE seats SET table_id = ${tableId(4)}, seat = ?5 WHERE event = ?1 AND person_id = ?6 AND function_id = ?2`)
        .bind(event, fn, 0, normalizeName(row.tableName), row.seat, id),
      fitTables(db, event, fn),
      dropEmpty(db, event),
    );
    try { await db.batch(stmts); } catch (err) {
      if (isDuplicate(err)) return json({ error: `'${row.displayName}' is already on the guest list. Add a middle initial or suffix to tell them apart.` }, 409);
      throw err;
    }
    return json({ ok: true, id, guests: await list(db, event, fn) });
  }

  if (fn) {
    const f = await db.prepare("SELECT id FROM functions WHERE event = ?1 AND id = ?2").bind(event, fn).first();
    if (!f) return json({ error: "function not found" }, 404);
  }
  // Already on the master list? Then adding them here just seats them.
  const have = await db.prepare("SELECT id FROM people WHERE event = ?1 AND search_key = ?2").bind(event, row.searchKey).first();
  if (have) {
    const seated = await db.prepare("SELECT 1 FROM seats WHERE person_id = ?1 AND function_id = ?2").bind(have.id, fn).first();
    if (seated) return json({ error: `'${row.displayName}' is already on this list. Add a middle initial or suffix to tell them apart.` }, 409);
    await db.batch([
      ensureTable(db, event, fn, row.tableName),
      db.prepare(`INSERT INTO seats (person_id, event, function_id, table_id, seat) VALUES (?3, ?1, ?2, ${tableId(4)}, ?5)`)
        .bind(event, fn, have.id, normalizeName(row.tableName), row.seat),
      fitTables(db, event, fn),
    ]);
    return json({ ok: true, id: have.id, guests: await list(db, event, fn) });
  }
  // A new guest: a household (their party, or just themselves), the person, and the seat
  const hName = partyName || row.displayName, hKey = normalizeName(hName);
  const [, , , , ins] = await db.batch([
    ensureEvent(db, event),   // the first guest added by hand also creates the event's guest link, as an upload does
    ensureHousehold(db, event, hName, hKey),
    db.prepare("INSERT INTO people (event, household_id, name, search_key, position) " +
               "VALUES (?1, (SELECT id FROM households WHERE event = ?1 AND name_key = ?2), ?3, ?4, " +
               "(SELECT COUNT(*) FROM people WHERE household_id = (SELECT id FROM households WHERE event = ?1 AND name_key = ?2)))")
      .bind(event, hKey, row.displayName, row.searchKey),
    ensureTable(db, event, fn, row.tableName),
    db.prepare(`INSERT INTO seats (person_id, event, function_id, table_id, seat) ` +
               `VALUES ((SELECT id FROM people WHERE event = ?1 AND search_key = ?3), ?1, ?2, ${tableId(4)}, ?5) RETURNING person_id`)
      .bind(event, fn, row.searchKey, normalizeName(row.tableName), row.seat),
    fitTables(db, event, fn),
  ]);
  return json({ ok: true, id: ins.results[0].person_id, guests: await list(db, event, fn) });
}

/** Take a guest off one list. They stay on the master list (their household, RSVP and other seats are untouched). */
export async function unseat(db, event, id, fn, fnGiven) {
  fn = await seatFunction(db, event, id, fn, fnGiven);
  const gone = await db.prepare("DELETE FROM seats WHERE event = ?1 AND person_id = ?2 AND function_id = ?3 RETURNING function_id")
    .bind(event, id, fn).first();
  if (!gone) return json({ error: "guest not found (the list may have been replaced)" }, 404);
  return json({ ok: true, guests: await list(db, event, fn) });
}

// ---- CSV upload ----------------------------------------------------------------------

/**
 * Make one function's seating match an uploaded list: seats not in the file are dropped, and
 * everyone in the file is seated. Names not yet on the master list are added to it (each in a
 * household named for their party, or for themselves); names already there keep their household,
 * RSVP and details. One D1 batch = one transaction, so a failed upload leaves the old list intact.
 * The rows travel as one JSON value so a long list is four statements, not thousands.
 */
export function replaceList(db, event, fn, rows) {
  const payload = JSON.stringify(rows.map((r) => {
    const hName = r.party || r.displayName;
    return { n: r.displayName, k: r.searchKey, h: hName, hk: normalizeName(hName), t: r.tableName, tk: normalizeName(r.tableName), s: r.seat };
  }));
  return [
    ensureEvent(db, event),
    db.prepare("DELETE FROM seats WHERE event = ?1 AND function_id = ?2").bind(event, fn),
    // the tables the file names (tables already there are kept, with their sizes)
    db.prepare(
      "INSERT OR IGNORE INTO seating_tables (event, function_id, name, name_key, size) " +
      `SELECT ?1, ?3, MIN(json_extract(j.value, '$.t')), json_extract(j.value, '$.tk'), ${defaultSize("?1", "?3")} FROM json_each(?2) j GROUP BY json_extract(j.value, '$.tk')`,
    ).bind(event, payload, fn),
    // households only for names that aren't on the master list yet
    db.prepare(
      "INSERT OR IGNORE INTO households (event, name, name_key, rsvp_token, created_at) " +
      "SELECT ?1, MIN(json_extract(j.value, '$.h')), json_extract(j.value, '$.hk'), lower(hex(randomblob(10))), ?3 FROM json_each(?2) j " +
      "WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.event = ?1 AND p.search_key = json_extract(j.value, '$.k')) " +
      "GROUP BY json_extract(j.value, '$.hk')",
    ).bind(event, payload, NOW()),
    db.prepare(
      "INSERT OR IGNORE INTO people (event, household_id, name, search_key, position) " +
      "SELECT ?1, (SELECT id FROM households WHERE event = ?1 AND name_key = json_extract(j.value, '$.hk')), " +
      "json_extract(j.value, '$.n'), json_extract(j.value, '$.k'), j.key FROM json_each(?2) j ORDER BY j.key",
    ).bind(event, payload),
    db.prepare(
      "INSERT INTO seats (person_id, event, function_id, table_id, seat) " +
      "SELECT (SELECT id FROM people WHERE event = ?1 AND search_key = json_extract(j.value, '$.k')), ?1, ?3, " +
      "(SELECT id FROM seating_tables WHERE event = ?1 AND function_id = ?3 AND name_key = json_extract(j.value, '$.tk')), " +
      "json_extract(j.value, '$.s') FROM json_each(?2) j",
    ).bind(event, payload, fn),
    fitTables(db, event, fn),
  ];
}
