// The seating plan: tables with a size and numbered seats; the people who said yes are
// dropped into open seats.
//
//   GET /api/admin/seating?e=&f=   -> the plan for one function (f = its id; 0 when the event has no schedule)
//   PUT /api/admin/seating?e=&f=   {tableSize?, tables?: {add, remove, resize}, assign?: [...]} -> the plan, after
//
// Tables are rows in seating_tables (name + size). A seat is a row in `guests`, the list guests
// search: table_name + seat "3" (seat number = slot). Placing someone from the plan sets
// guests.person_id; rows without it came from a CSV or "Manage guests" and fill seats too.
// A guest already on the list by name is taken over rather than duplicated. A table can't be
// overfilled, and changing an RSVP to "no" doesn't remove a seat by itself: the plan lists those
// people so the hosts decide.
import { json, GUEST_LIMITS, normalizeName } from "./util.js";
import { nextTableName } from "#shared/plan-text.js";

export const MAX_ASSIGN = 200;      // people placed in one request
export const MAX_TABLES = 300;      // tables per function
const MAX_SIZE = 100;

/** The function being planned (or null). Id 0 is "the event", valid only when there's no schedule. */
async function functionRow(db, event, fn) {
  if (fn === 0) {
    const n = await db.prepare("SELECT COUNT(*) AS n FROM functions WHERE event = ?1").bind(event).first();
    if (n.n) return null;
    const e = await db.prepare("SELECT table_size FROM events WHERE event = ?1").bind(event).first();
    return { id: 0, name: "The event", invite_only: 0, table_size: e?.table_size ?? null };
  }
  return db.prepare("SELECT id, name, invite_only, table_size FROM functions WHERE event = ?1 AND id = ?2").bind(event, fn).first();
}

const slotOf = (seat, size) => (/^\d{1,3}$/.test(seat ?? "") && Number(seat) >= 1 && Number(seat) <= size ? Number(seat) : 0);

/**
 * The function's tables and everyone seated. Tables that exist only as names on the guest list
 * (a CSV upload) are adopted: each becomes a table sized to fit who's there, or the default size.
 */
async function load(db, event, fn, f) {
  let [{ results: tables }, { results: guests }] = await db.batch([
    db.prepare("SELECT id, name, name_key, size FROM seating_tables WHERE event = ?1 AND function_id = ?2 ORDER BY id").bind(event, fn),
    db.prepare("SELECT id, person_id, search_key, display_name, table_name, seat, party FROM guests WHERE event = ?1 AND function_id = ?2").bind(event, fn),
  ]);
  const known = new Set(tables.map((t) => t.name_key));
  const adopt = new Map();
  for (const g of guests) {
    const key = normalizeName(g.table_name);
    if (known.has(key)) continue;
    const a = adopt.get(key) ?? { name: g.table_name, key, count: 0, top: 0 };
    a.count++; a.top = Math.max(a.top, slotOf(g.seat, 999));
    adopt.set(key, a);
  }
  if (adopt.size) {
    await db.batch([...adopt.values()].map((a) => db.prepare(
      "INSERT OR IGNORE INTO seating_tables (event, function_id, name, name_key, size) VALUES (?1, ?2, ?3, ?4, ?5)",
    ).bind(event, fn, a.name, a.key, Math.min(MAX_SIZE, Math.max(f.table_size ?? 0, a.count, a.top, 1)))));
    ({ results: tables } = await db.prepare("SELECT id, name, name_key, size FROM seating_tables WHERE event = ?1 AND function_id = ?2 ORDER BY id").bind(event, fn).all());
  }
  return { tables, guests };
}

export async function get(db, event, fn) {
  const f = await functionRow(db, event, fn);
  if (!f) return json({ error: "That function isn't on this event's schedule." }, 404);
  const { tables, guests } = await load(db, event, fn, f);

  const [yes, notComing, waiting] = await db.batch([
    // people who said yes to this function, household by household (with their seat, if any)
    db.prepare(
      "SELECT p.id, p.name, p.kind, h.id AS hid, h.name AS household, g.table_name, g.seat " +
      "FROM rsvps r JOIN people p ON p.id = r.person_id JOIN households h ON h.id = p.household_id " +
      "LEFT JOIN guests g ON g.event = p.event AND g.function_id = r.function_id AND (g.person_id = p.id OR g.search_key = p.search_key) " +
      "WHERE p.event = ?1 AND r.function_id = ?2 AND r.attending = 1 ORDER BY h.name COLLATE NOCASE, p.position, p.id",
    ).bind(event, fn),
    // seated people who are no longer coming
    db.prepare(
      "SELECT g.person_id AS id, g.display_name AS name, g.table_name FROM guests g " +
      "WHERE g.event = ?1 AND g.function_id = ?2 AND g.person_id IS NOT NULL AND NOT EXISTS " +
      "(SELECT 1 FROM rsvps r WHERE r.person_id = g.person_id AND r.function_id = ?2 AND r.attending = 1) ORDER BY g.table_name, g.display_name",
    ).bind(event, fn),
    // invited people with no answer yet (asked: an open function, or one they're invited to)
    db.prepare(
      "SELECT COUNT(DISTINCT h.id) AS households, COUNT(*) AS people FROM people p JOIN households h ON h.id = p.household_id " +
      "WHERE p.event = ?1 AND p.kind = 'invited' AND NOT EXISTS (SELECT 1 FROM rsvps r WHERE r.person_id = p.id AND r.function_id = ?2) " +
      "AND (?3 = 0 OR EXISTS (SELECT 1 FROM household_functions hf WHERE hf.household_id = h.id AND hf.function_id = ?2))",
    ).bind(event, fn, f.invite_only ? 1 : 0),
  ]);

  // Each table: its seats 1..size with who's in them, plus anyone at the table without a usable seat number
  const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  const out = tables.map((t) => {
    const here = guests.filter((g) => normalizeName(g.table_name) === t.name_key);
    const slots = Array.from({ length: t.size }, () => null);
    const extra = [];
    for (const g of here) {
      const who = { guestId: g.id, personId: g.person_id ?? null, name: g.display_name, party: g.party || "" };
      const n = slotOf(g.seat, t.size);
      if (n && !slots[n - 1]) slots[n - 1] = who; else extra.push({ ...who, seat: g.seat || "" });
    }
    return { name: t.name, size: t.size, seated: here.length, slots, extra };
  }).sort((a, b) => order.compare(a.name, b.name));

  const households = [];
  for (const r of yes.results) {
    let h = households.at(-1);
    if (!h || h.id !== r.hid) households.push((h = { id: r.hid, name: r.household, people: [] }));
    h.people.push({ id: r.id, name: r.name, plusOne: r.kind === "plus_one", table: r.table_name ?? null, seat: r.seat ?? "" });
  }
  return json({
    function: { id: f.id, name: f.name },
    tableSize: f.table_size ?? null,
    tables: out,
    households,
    notComing: notComing.results.map((r) => ({ personId: r.id, name: r.name, table: r.table_name })),
    waiting: { households: waiting.results[0].households, people: waiting.results[0].people },
  });
}

/**
 * Apply changes, in order: the default size, table changes, then seat placements. Everything is
 * checked against the plan as it would stand after the earlier changes, and applied together
 * or not at all.
 */
export async function put(request, db, event, fn) {
  const f = await functionRow(db, event, fn);
  if (!f) return json({ error: "That function isn't on this event's schedule." }, 404);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "send {tableSize, tables, assign}" }, 400);
  const { tables, guests } = await load(db, event, fn, f);

  const stmts = [];
  const sizeOk = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_SIZE;
  const sizeError = `Seats per table: a whole number from 1 to ${MAX_SIZE}.`;

  // ---- the default size for new tables ----
  let defaultSize = f.table_size;
  if (body.tableSize !== undefined) {
    const n = body.tableSize === null || body.tableSize === "" ? null : Number(body.tableSize);
    if (n !== null && !sizeOk(n)) return json({ error: sizeError }, 400);
    defaultSize = n;
    stmts.push(fn
      ? db.prepare("UPDATE functions SET table_size = ?3 WHERE event = ?1 AND id = ?2").bind(event, fn, n)
      : db.prepare("UPDATE events SET table_size = ?2 WHERE event = ?1").bind(event, n));
  }

  // ---- the plan as it stands, to check each change against ----
  const byKey = new Map(tables.map((t) => [t.name_key, { ...t }]));
  const seatsAt = (key) => guests.filter((g) => normalizeName(g.table_name) === key);
  const taken = new Map([...byKey.keys()].map((k) => [k, new Set(seatsAt(k).map((g) => slotOf(g.seat, byKey.get(k).size)).filter(Boolean))]));
  const count = new Map([...byKey.keys()].map((k) => [k, seatsAt(k).length]));

  // ---- tables: add, resize, remove ----
  const t = body.tables ?? {};
  for (const a of t.add ?? []) {
    if (byKey.size >= MAX_TABLES) return json({ error: `At most ${MAX_TABLES} tables.` }, 400);
    const size = a?.size == null || a.size === "" ? defaultSize : Number(a.size);
    if (!size) return json({ error: "Set seats per table first." }, 400);
    if (!sizeOk(size)) return json({ error: sizeError }, 400);
    const name = String(a?.name ?? "").trim().replace(/\s+/g, " ") || nextTableName([...byKey.values()].map((x) => x.name));
    if (name.length > GUEST_LIMITS.table) return json({ error: `Keep table names under ${GUEST_LIMITS.table} characters.` }, 400);
    const key = normalizeName(name);
    if (byKey.has(key)) return json({ error: `There's already a table called ${byKey.get(key).name}.` }, 409);
    byKey.set(key, { name, name_key: key, size });
    taken.set(key, new Set()); count.set(key, 0);
    stmts.push(db.prepare("INSERT INTO seating_tables (event, function_id, name, name_key, size) VALUES (?1, ?2, ?3, ?4, ?5)").bind(event, fn, name, key, size));
  }
  for (const r of t.resize ?? []) {
    const tb = byKey.get(normalizeName(r?.name));
    if (!tb) return json({ error: `There's no table called ${r?.name}.` }, 404);
    const size = Number(r.size);
    if (!sizeOk(size)) return json({ error: sizeError }, 400);
    const k = tb.name_key, top = Math.max(0, ...taken.get(k));
    if (count.get(k) > size || top > size) {
      return json({ error: `${tb.name} has ${count.get(k)} seated${top > size ? ` and someone in seat ${top}` : ""}. Move them first.` }, 400);
    }
    tb.size = size;
    stmts.push(db.prepare("UPDATE seating_tables SET size = ?4 WHERE event = ?1 AND function_id = ?2 AND name_key = ?3").bind(event, fn, k, size));
  }
  for (const name of t.remove ?? []) {
    const tb = byKey.get(normalizeName(name));
    if (!tb) return json({ error: `There's no table called ${name}.` }, 404);
    if (count.get(tb.name_key)) return json({ error: `${tb.name} still has ${count.get(tb.name_key)} seated. Move them first.` }, 400);
    byKey.delete(tb.name_key);
    stmts.push(db.prepare("DELETE FROM seating_tables WHERE event = ?1 AND function_id = ?2 AND name_key = ?3").bind(event, fn, tb.name_key));
  }

  // ---- seats ----
  const assign = body.assign ?? [];
  if (!Array.isArray(assign) || assign.length > MAX_ASSIGN) return json({ error: `Change at most ${MAX_ASSIGN} people at a time.` }, 400);
  if (assign.length) {
    const ids = [...new Set(assign.map((a) => Number(a?.personId)))];
    if (ids.some((id) => !Number.isInteger(id))) return json({ error: "each change needs a personId" }, 400);
    const { results } = await db.prepare(
      `SELECT p.id, p.name, p.search_key, h.name AS household,
              EXISTS (SELECT 1 FROM rsvps r WHERE r.person_id = p.id AND r.function_id = ?2 AND r.attending = 1) AS coming
       FROM people p JOIN households h ON h.id = p.household_id WHERE p.event = ?1 AND p.id IN (${ids.map(() => "?").join(",")})`,
    ).bind(event, fn, ...ids).all();
    const people = new Map(results.map((p) => [p.id, p]));
    // Who sits where now: by link, or (a CSV list) by the same name, which a placement takes over
    const byName = new Map(guests.map((g) => [g.search_key, g]));
    const seatOf = new Map(results.flatMap((p) => { const g = byName.get(p.search_key); return g ? [[p.id, g]] : []; }));
    const whoIn = new Map(guests.map((g) => [`${normalizeName(g.table_name)}#${slotOf(g.seat, 999)}`, g.display_name]));

    for (const a of assign) {
      const p = people.get(Number(a.personId));
      if (!p) return json({ error: "That person isn't on this event's invite list." }, 404);
      // They leave their current seat first (moving, or taking the seat away)
      const now = seatOf.get(p.id);
      if (now) {
        const k = normalizeName(now.table_name);
        if (taken.has(k)) { taken.get(k).delete(slotOf(now.seat, 999)); count.set(k, count.get(k) - 1); }
        whoIn.delete(`${k}#${slotOf(now.seat, 999)}`);
        seatOf.delete(p.id);
      }
      const want = String(a.table ?? "").trim();
      if (!want) {   // no table: take the seat away
        stmts.push(db.prepare("DELETE FROM guests WHERE event = ?1 AND function_id = ?2 AND person_id = ?3").bind(event, fn, p.id));
        continue;
      }
      if (!p.coming) return json({ error: `${p.name} hasn't said they're coming to ${f.name}.` }, 400);
      const tb = byKey.get(normalizeName(want));
      if (!tb) return json({ error: `There's no table called ${want}. Add it first.` }, 404);
      const k = tb.name_key;
      if (count.get(k) >= tb.size) return json({ error: `${tb.name} is full (${tb.size} seats).` }, 409);
      let n;
      if (a.seat != null && a.seat !== "") {
        n = Number(a.seat);
        if (!Number.isInteger(n) || n < 1 || n > tb.size) return json({ error: `Seats at ${tb.name} are numbered 1 to ${tb.size}.` }, 400);
        if (taken.get(k).has(n)) return json({ error: `Seat ${n} at ${tb.name} is taken by ${whoIn.get(`${k}#${n}`) ?? "someone"}.` }, 409);
      } else {
        for (n = 1; n <= tb.size && taken.get(k).has(n); n++);
        if (n > tb.size) return json({ error: `${tb.name} has no numbered seat free. Move someone first.` }, 409);
      }
      taken.get(k).add(n); count.set(k, count.get(k) + 1); whoIn.set(`${k}#${n}`, p.name);
      stmts.push(db.prepare(
        "INSERT INTO guests (event, function_id, display_name, search_key, table_name, seat, party, person_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) " +
        "ON CONFLICT (event, function_id, search_key) DO UPDATE SET display_name = excluded.display_name, table_name = excluded.table_name, " +
        "seat = excluded.seat, party = excluded.party, person_id = excluded.person_id",
      ).bind(event, fn, p.name, p.search_key, tb.name, String(n), p.household, p.id));
    }
  }
  if (stmts.length) await db.batch(stmts);
  return get(db, event, fn);
}
