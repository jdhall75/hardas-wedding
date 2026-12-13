/**
 * Wedding seating finder + event photos — Cloudflare Worker (JavaScript, ES modules).
 *
 * Guest routes need the event's guest token (from the QR URL), sent as the
 * X-Guest-Token header or ?token= query param:
 *
 *   GET  /api/event?e=                      -> the schedule of functions + whether the gallery is open
 *   GET  /api/search?e=&q=&f=<function>     -> autocomplete suggestions from the list that function uses (f=0: the main list)
 *   GET  /api/guest/<id>?e=                 -> one guest's seating + tablemates
 *   GET  /api/names?e=&q=                   -> matching names from every list (photo credit autocomplete)
 *   POST /api/photos?e=                     -> upload a photo: raw JPEG body, or multipart {photo, thumb}
 *                                              headers: x-taken-at, x-uploader, x-camera, x-private
 *   GET  /api/gallery?e=&f=&cursor=&since=  -> guest gallery, newest first (no names or times)
 *   GET  /api/img?e=&id=&size=t|f&token=    -> one gallery image (thumbnail or full size)
 *   POST /api/log?e=                        -> phone-side error report (2 KB max, 30 a minute per event)
 *
 *   GET  /api/manifest?e=&token=            -> PWA manifest for the event camera (no token check)
 *
 * Sign-in with a code by text (see auth.js): POST /api/auth/start, /api/auth/verify, /api/auth/logout; GET /api/auth/me
 *
 * Admin routes need  Authorization: Bearer <ADMIN_TOKEN>  (the master key), or the session
 * cookie of someone on that event's admin list:
 *
 *   GET  /api/admin/whoami?e=               -> your role for this event (master | owner | admin)
 *   GET  /api/admin/team?e=                 -> who can manage this event
 *   POST /api/admin/team?e=                 -> owners: add {login: mobile number, role: owner|admin}
 *   DELETE /api/admin/team?e=&login=        -> owners: remove (an event keeps at least one owner)
 *
 *   POST /api/admin/upload?e=&name=[&headers=0] -> add a named guest list from CSV (Guest, Table[, Seat][, Party])
 *                                              (409 if the event already has a list with that name)
 *   GET  /api/admin/lists?e=                -> the uploaded lists: name, created date, counts, who uses each
 *   DELETE /api/admin/list?e=&id=           -> delete a list and its guests
 *   PUT  /api/admin/main-list?e=            -> {id}: the list used when there is no schedule, or a seated function has none chosen
 *   GET  /api/admin/guests?e=&list=         -> every guest of one list: [{id, name, table, seat, party}]
 *   GET  /api/admin/export?e=&list=         -> the list as a CSV download (Guest,Table,Seat,Party), same columns as an upload
 *   PUT  /api/admin/guests?e=&list=         -> {changes: [{id, name, table, seat, party}], deletes: [id]}, all or nothing
 *   GET  /api/admin/stats?e=&f=             -> counts of the list function f uses (0 = the main list) + current guest_url
 *   POST /api/admin/rotate-token?e=         -> new guest token (old QR codes stop working)
 *   GET  /api/admin/errors?e=               -> the latest 100 phone-side error reports
 *   GET  /api/admin/functions?e=            -> schedule (+ guest counts) and the event's time zone
 *   PUT  /api/admin/timezone?e=             -> {tz: IANA name, or null for "each device's own"}
 *   POST /api/admin/functions?e=            -> add {name, startsAt, endsAt?, seating, listId?}
 *   PUT  /api/admin/function?e=&id=         -> edit
 *   DELETE /api/admin/function?e=&id=       -> remove (its guest list stays: other functions may use it)
 *   GET  /api/admin/photos?e=&f=&cursor=    -> newest-first page of photos (incl. hidden/private); f=none: Unsorted
 *   GET or DELETE /api/admin/photo?e=&key=  -> one photo (download / remove); GET &size=t for the preview
 *   POST /api/admin/photos/delete?e=        -> {keys:[...]} bulk delete
 *   POST /api/admin/photos/hide?e=          -> {keys:[...], hidden:true|false}
 *   POST /api/admin/photos/album?e=         -> {keys:[...], f} file photos under function f (0 = by time taken)
 *
 * Static files in ./public are served by the assets binding; only /api/* reaches
 * this code (run_worker_first in wrangler.toml).
 */

import {
  MIN_QUERY_LEN, MAX_QUERY_TOKENS, MAX_UPLOAD_BYTES, GUEST_PATH_RE,
  normalizeName, normalizeEvent, parseGuestCsv, buildSearchSql,
  newGuestToken, safeEqual, guestUrl,
  MAX_PHOTO_BYTES, PHOTO_PAGE_SIZE, isJpeg, photoKey, cleanUploader, isEventPhotoKey, buildManifest,
  MAX_FUNCTIONS, GALLERY_OPEN_DAYS, parseFunctionInput, functionRange, functionWindow, functionTaken, thumbKeyFor,
  cleanTimeZone, cleanListName, listKey,
} from "./lib.js";
import { handleAuth, sessionLogin, sameOrigin, roleFor, normalizeLogin } from "./auth.js";

// Only the default export may live in this file: Workers treat named
// exports of the entry module as additional entrypoints.

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

const intParam = (v, dflt = 0) => (/^\d{1,9}$/.test(v ?? "") ? Number(v) : dflt);

// --------------------------------------------------------------------------- //
// Auth
// --------------------------------------------------------------------------- //

async function getToken(db, event) {
  const row = await db.prepare("SELECT guest_token FROM events WHERE event = ?1").bind(event).first();
  return row?.guest_token ?? null;
}

async function checkGuest(db, event, supplied) {
  if (!supplied) return false;
  const expected = await getToken(db, event);
  return !!expected && safeEqual(supplied.trim().toLowerCase(), expected);
}

/**
 * Who may use the admin routes for this event:
 *   {role: "master"}            the ADMIN_TOKEN secret (Authorization: Bearer)
 *   {role: "owner"|"admin", login}  signed in by text and on this event's list
 *   null                         nobody
 */
async function adminAccess(request, env, event) {
  if (checkAdmin(request, env)) return { role: "master", login: null };
  const login = await sessionLogin(request, env.DB);
  if (!login) return null;
  const role = await roleFor(env.DB, login, event);
  return role ? { role, login } : null;
}

const ROLES = ["owner", "admin"];

async function team(db, event) {
  const { results } = await db.prepare("SELECT login, role, added_at, added_by FROM admins WHERE event = ?1 ORDER BY role DESC, login")
    .bind(event).all();
  return results;
}

function checkAdmin(request, env) {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return false; // fail closed if the secret was never set
  const header = request.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return false;
  return safeEqual(header.slice(7).trim(), expected);
}

// --------------------------------------------------------------------------- //
// Functions (schedule)
// --------------------------------------------------------------------------- //

async function listFunctions(db, event) {
  const { results } = await db
    .prepare("SELECT id, name, starts_at, ends_at, seating, list_id FROM functions WHERE event = ?1 ORDER BY starts_at, id")
    .bind(event).all();
  return results.map((r) => ({ id: r.id, name: r.name, startsAt: r.starts_at, endsAt: r.ends_at ?? null, seating: !!r.seating, listId: r.list_id ?? null }));
}

/** Guest gallery closes this many days after the last function starts (open if no schedule). */
function galleryOpen(fns, now = Date.now()) {
  if (!fns.length) return true;
  return now < fns[fns.length - 1].startsAt + GALLERY_OPEN_DAYS * 86400e3;
}

async function saveFunction(request, db, event, id) {
  const { errors, value } = parseFunctionInput(await request.json().catch(() => null));
  if (errors.length) return json({ error: errors.join("; ") }, 400);
  // Only a seated function has a guest list, and it must be one of this event's lists
  if (!value.seating) value.listId = null;
  if (value.listId && !(await db.prepare("SELECT 1 FROM guest_lists WHERE event = ?1 AND id = ?2").bind(event, value.listId).first())) {
    return json({ error: "guest list not found" }, 404);
  }
  if (id) {
    const r = await db.prepare("UPDATE functions SET name = ?3, starts_at = ?4, seating = ?5, ends_at = ?6, list_id = ?7 WHERE event = ?1 AND id = ?2")
      .bind(event, id, value.name, value.startsAt, value.seating, value.endsAt, value.listId).run();
    if (!r.meta.changes) return json({ error: "function not found" }, 404);
  } else {
    const n = (await db.prepare("SELECT COUNT(*) AS n FROM functions WHERE event = ?1").bind(event).first()).n;
    if (n >= MAX_FUNCTIONS) return json({ error: `at most ${MAX_FUNCTIONS} functions` }, 400);
    await db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()).run();
    const r = await db.prepare("INSERT INTO functions (event, name, starts_at, seating, ends_at, list_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(event, value.name, value.startsAt, value.seating, value.endsAt, value.listId).run();
    id = r.meta.last_row_id;
  }
  return json({ ok: true, id, functions: await adminFunctions(db, event) });
}

async function getTimeZone(db, event) {
  return (await db.prepare("SELECT tz FROM events WHERE event = ?1").bind(event).first())?.tz ?? null;
}

async function setTimeZone(request, db, event) {
  const body = await request.json().catch(() => null);
  const tz = body?.tz == null || body.tz === "" ? null : cleanTimeZone(body.tz);
  if (body?.tz && !tz) return json({ error: "unknown time zone" }, 400);
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()),
    db.prepare("UPDATE events SET tz = ?2 WHERE event = ?1").bind(event, tz),
  ]);
  return json({ tz });
}

async function adminFunctions(db, event) {
  const fns = await listFunctions(db, event);
  const lists = await listCounts(db, event);
  const main = await mainListId(db, event);
  return fns.map((f) => {
    const l = lists.get(f.listId) ?? (f.seating ? lists.get(main) : null);   // a seated function with none chosen uses the main list
    return { ...f, guests: l?.guests ?? 0, tables: l?.tables ?? 0, listName: l?.name ?? null, usesMain: f.seating && !lists.has(f.listId) && !!l };
  });
}

// --------------------------------------------------------------------------- //
// Guest lists: uploaded once, with a unique name, then chosen per function
// --------------------------------------------------------------------------- //

async function mainListId(db, event) {
  return (await db.prepare("SELECT main_list_id FROM events WHERE event = ?1").bind(event).first())?.main_list_id ?? null;
}

/** id -> {id, name, createdAt, guests, tables} for every list of the event. */
async function listCounts(db, event) {
  const { results } = await db.prepare(
    "SELECT l.id, l.name, l.created_at, COUNT(g.id) AS n, COUNT(DISTINCT g.table_name) AS t " +
    "FROM guest_lists l LEFT JOIN guests g ON g.list_id = l.id WHERE l.event = ?1 GROUP BY l.id ORDER BY l.created_at DESC, l.id DESC",
  ).bind(event).all();
  return new Map(results.map((r) => [r.id, { id: r.id, name: r.name, createdAt: r.created_at, guests: r.n, tables: r.t }]));
}

/** The lists with who uses each: [{id, name, createdAt, guests, tables, isMain, usedBy: [function names]}] */
async function adminLists(db, event) {
  const lists = await listCounts(db, event);
  const fns = await listFunctions(db, event);
  const main = await mainListId(db, event);
  return [...lists.values()].map((l) => ({
    ...l,
    isMain: l.id === main,
    usedBy: fns.filter((f) => f.seating && (f.listId ?? main) === l.id).map((f) => f.name),
  }));
}

/** The list a function's guests look in: its own choice, else the event's main list (also for f=0). null = none yet. */
async function listFor(db, event, fn) {
  if (fn) {
    const own = (await db.prepare(
      "SELECT f.list_id FROM functions f JOIN guest_lists l ON l.id = f.list_id WHERE f.event = ?1 AND f.id = ?2",
    ).bind(event, fn).first())?.list_id;
    if (own) return own;
  }
  return mainListId(db, event);
}

async function uploadList(request, db, event, origin) {
  const url = new URL(request.url);
  const name = cleanListName(url.searchParams.get("name"));
  if (!name) return json({ error: "Give the list a name." }, 400);
  const key = listKey(name);
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_UPLOAD_BYTES) {
    return json({ error: "file too large (1 MB max)" }, 413);
  }
  // ?headers=0: the file has no header row; columns are Guest, Table, Seat, Party in that order
  const hasHeader = url.searchParams.get("headers") !== "0";
  const { rows, errors } = parseGuestCsv(text, { hasHeader });
  if (errors.length) return json({ error: "validation failed", details: errors }, 400);
  const taken = () => json({ error: `There is already a guest list named "${name}". Use another name, or delete that list first.` }, 409);
  if (await db.prepare("SELECT 1 FROM guest_lists WHERE event = ?1 AND name_key = ?2").bind(event, key).first()) return taken();

  // each guest row finds its list by the name key (the list row is inserted earlier in the same batch)
  const insert = db.prepare(
    "INSERT INTO guests (event, list_id, display_name, search_key, table_name, seat, party) " +
    "VALUES (?1, (SELECT id FROM guest_lists WHERE event = ?1 AND name_key = ?7), ?2, ?3, ?4, ?5, ?6)");
  // One D1 batch = one transaction: a failed upload leaves nothing behind.
  try {
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()),
      db.prepare("INSERT INTO guest_lists (event, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4)").bind(event, name, key, Date.now()),
      // the first list an event gets becomes its main list
      db.prepare("UPDATE events SET main_list_id = (SELECT id FROM guest_lists WHERE event = ?1 AND name_key = ?2) WHERE event = ?1 AND main_list_id IS NULL")
        .bind(event, key),
      ...rows.map((r) => insert.bind(event, r.displayName, r.searchKey, r.tableName, r.seat, r.party, key)),
    ]);
  } catch (err) {
    if (/UNIQUE/i.test(String(err?.message ?? err))) return taken();   // two uploads with the same name at once
    throw err;
  }

  return json({
    event,
    name,
    count: rows.length,
    tables: new Set(rows.map((r) => r.tableName)).size,
    guest_url: guestUrl(origin, event, await getToken(db, event)),
    lists: await adminLists(db, event),
  });
}

async function deleteList(db, event, id) {
  if (!(await db.prepare("SELECT 1 FROM guest_lists WHERE event = ?1 AND id = ?2").bind(event, id).first())) return json({ error: "list not found" }, 404);
  await db.batch([
    db.prepare("DELETE FROM guests WHERE event = ?1 AND list_id = ?2").bind(event, id),
    // functions that used it go back to the main list
    db.prepare("UPDATE functions SET list_id = NULL WHERE event = ?1 AND list_id = ?2").bind(event, id),
    db.prepare("UPDATE events SET main_list_id = NULL WHERE event = ?1 AND main_list_id = ?2").bind(event, id),
    db.prepare("DELETE FROM guest_lists WHERE event = ?1 AND id = ?2").bind(event, id),
    // if that was the main list, the oldest remaining list takes over (the host can pick another)
    db.prepare("UPDATE events SET main_list_id = (SELECT id FROM guest_lists WHERE event = ?1 ORDER BY created_at, id LIMIT 1) WHERE event = ?1 AND main_list_id IS NULL").bind(event),
  ]);
  return json({ ok: true, lists: await adminLists(db, event), functions: await adminFunctions(db, event) });
}

// --------------------------------------------------------------------------- //
// Editing the guests of one list (the admin's editable table)
// --------------------------------------------------------------------------- //

const MAX_EDIT_ROWS = 5000;

async function guestRows(db, event, list) {
  const { results } = await db.prepare(
    "SELECT id, display_name, table_name, seat, party FROM guests WHERE event = ?1 AND list_id = ?2 ORDER BY display_name, id LIMIT ?3",
  ).bind(event, list, MAX_EDIT_ROWS).all();
  return results.map((r) => ({ id: r.id, name: r.display_name, table: r.table_name, seat: r.seat ?? "", party: r.party ?? "" }));
}

const csvCell = (v) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

/** The saved guests of one list as a CSV a spreadsheet opens (and the upload form accepts again). */
async function exportList(db, event, list) {
  const info = await db.prepare("SELECT name FROM guest_lists WHERE event = ?1 AND id = ?2").bind(event, list).first();
  const guests = await guestRows(db, event, list);
  const csv = ["Guest,Table,Seat,Party", ...guests.map((g) => [g.name, g.table, g.seat, g.party].map(csvCell).join(","))].join("\r\n") + "\r\n";
  const file = `${info.name.replace(/[^\p{L}\p{N} ._-]/gu, "").trim() || "guest-list"}.csv`;
  return new Response("\ufeff" + csv, { headers: {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="guest-list.csv"; filename*=UTF-8''${encodeURIComponent(file)}`,
    "cache-control": "no-store",
  } });
}

const oneLine = (v, max) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** Apply the edits of one Save: all of them or none. Names stay unique within the list. */
async function saveGuests(request, db, event, list) {
  const body = await request.json().catch(() => null);
  const changes = Array.isArray(body?.changes) ? body.changes : [];
  const deletes = Array.isArray(body?.deletes) ? body.deletes.map(Number) : [];
  if (changes.length + deletes.length > MAX_EDIT_ROWS) return json({ error: "too many changes at once" }, 400);

  const current = new Map((await guestRows(db, event, list)).map((r) => [r.id, r]));
  const problems = [], edits = [];
  for (const c of changes) {
    const row = current.get(Number(c?.id));
    if (!row) { problems.push("A guest you changed was removed in the meantime. Reload the list and try again."); break; }
    const name = oneLine(c.name, 100), table = oneLine(c.table, 60);
    if (!name) { problems.push(`${row.name}: the name can't be empty`); continue; }
    if (!table) { problems.push(`${name}: the table can't be empty`); continue; }
    if (!normalizeName(name)) { problems.push(`${name}: the name has no letters or numbers to search for`); continue; }
    edits.push({ id: row.id, name, table, seat: oneLine(c.seat, 20), party: oneLine(c.party, 100) });
  }
  for (const id of deletes) if (!current.has(id)) { problems.push("A guest you deleted was already removed. Reload the list and try again."); break; }
  if (problems.length) return json({ error: problems.join("\n") }, 400);

  // the list as it would be afterwards: names must stay unique (guests find themselves by name)
  const after = new Map(current);
  for (const id of deletes) after.delete(id);
  for (const e of edits) after.set(e.id, e);
  const seen = new Map();
  for (const r of after.values()) {
    const key = normalizeName(r.name);
    if (seen.has(key)) return json({ error: `Two guests would both be named "${r.name}" (or "${seen.get(key)}"). Add a middle initial or suffix to tell them apart.` }, 409);
    seen.set(key, r.name);
  }

  const upd = db.prepare("UPDATE guests SET display_name = ?4, search_key = ?5, table_name = ?6, seat = ?7, party = ?8 WHERE event = ?1 AND list_id = ?2 AND id = ?3");
  const del = db.prepare("DELETE FROM guests WHERE event = ?1 AND list_id = ?2 AND id = ?3");
  try {
    // Deletes first. Then edited rows get a throwaway key ("#<id>": normalized names never contain "#") so that
    // two guests can swap names in one save without the unique key objecting halfway through.
    const park = db.prepare("UPDATE guests SET search_key = '#' || id WHERE event = ?1 AND list_id = ?2 AND id = ?3");
    await db.batch([
      ...deletes.map((id) => del.bind(event, list, id)),
      ...edits.map((e) => park.bind(event, list, e.id)),
      ...edits.map((e) => upd.bind(event, list, e.id, e.name, normalizeName(e.name), e.table, e.seat, e.party)),
    ]);
  } catch (err) {
    if (/UNIQUE/i.test(String(err?.message ?? err))) return json({ error: "Two guests would have the same name. Change one and save again." }, 409);
    throw err;
  }
  return json({ ok: true, saved: edits.length, deleted: deletes.length, guests: await guestRows(db, event, list), lists: await adminLists(db, event), functions: await adminFunctions(db, event) });
}

async function setMainList(request, db, event) {
  const id = Number((await request.json().catch(() => null))?.id);
  if (!Number.isInteger(id) || id < 1 || !(await db.prepare("SELECT 1 FROM guest_lists WHERE event = ?1 AND id = ?2").bind(event, id).first())) {
    return json({ error: "list not found" }, 404);
  }
  await db.prepare("UPDATE events SET main_list_id = ?2 WHERE event = ?1").bind(event, id).run();
  return json({ ok: true, lists: await adminLists(db, event), functions: await adminFunctions(db, event) });
}

// --------------------------------------------------------------------------- //
// Seating
// --------------------------------------------------------------------------- //

async function search(db, event, fn, query) {
  const q = normalizeName(query);
  if (q.replaceAll(" ", "").length < MIN_QUERY_LEN) return [];
  const list = await listFor(db, event, fn);
  if (!list) return [];
  const { sql, params } = buildSearchSql(q.split(" ").slice(0, MAX_QUERY_TOKENS));
  const { results } = await db.prepare(sql).bind(event, list, ...params).all();
  return results.map((r) => ({ id: r.id, name: r.display_name, table: r.table_name }));
}

/** Names only, from every guest list (for "who took this photo"), each person once. */
async function names(db, event, query) {
  const q = normalizeName(query);
  if (q.replaceAll(" ", "").length < MIN_QUERY_LEN) return [];
  const { sql, params } = buildSearchSql(q.split(" ").slice(0, MAX_QUERY_TOKENS), { allLists: true, limit: 40 });
  const { results } = await db.prepare(sql).bind(event, 0, ...params).all();
  return [...new Set(results.map((r) => r.display_name))].slice(0, 8);
}

async function getGuest(db, event, id) {
  const row = await db
    .prepare("SELECT id, list_id, display_name, table_name, seat, party FROM guests WHERE event = ?1 AND id = ?2")
    .bind(event, id).first();
  if (!row) return null;
  const { results: mates } = await db
    .prepare("SELECT display_name FROM guests WHERE event = ?1 AND list_id = ?2 AND table_name = ?3 AND id != ?4 ORDER BY display_name")
    .bind(event, row.list_id, row.table_name, id).all();
  return {
    id: row.id,
    name: row.display_name,
    table: row.table_name,
    seat: row.seat || null,
    party: row.party || null,
    tablemates: mates.map((m) => m.display_name),
  };
}

async function stats(db, event, fn, origin) {
  const list = await listFor(db, event, fn);
  const row = list
    ? await db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT table_name) AS t FROM guests WHERE event = ?1 AND list_id = ?2").bind(event, list).first()
    : null;
  const token = await getToken(db, event);
  return {
    event,
    function: fn,
    count: row?.n ?? 0,
    tables: row?.t ?? 0,
    guest_url: token ? guestUrl(origin, event, token) : null,
  };
}

async function rotateToken(db, event) {
  const token = newGuestToken();
  await db.prepare(
    "INSERT INTO events (event, guest_token) VALUES (?1, ?2) " +
    "ON CONFLICT(event) DO UPDATE SET guest_token = excluded.guest_token",
  ).bind(event, token).run();
  return token;
}

// --------------------------------------------------------------------------- //
// Photos: images in R2, an index row per photo in D1
// --------------------------------------------------------------------------- //

async function uploadPhoto(request, env, event) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_PHOTO_BYTES + 1e6) return json({ error: "photo too large (20 MB max)" }, 413);

  // Raw JPEG body (older clients), or multipart with the photo and its small preview
  let bytes, thumb = null;
  if ((request.headers.get("content-type") || "").startsWith("multipart/form-data")) {
    const form = await request.formData().catch(() => null);
    const photo = form?.get("photo");
    if (!photo || typeof photo === "string") return json({ error: "missing photo" }, 400);
    bytes = new Uint8Array(await photo.arrayBuffer());
    const t = form.get("thumb");
    if (t && typeof t !== "string" && t.size <= 512 * 1024) {
      const tb = new Uint8Array(await t.arrayBuffer());
      if (isJpeg(tb)) thumb = tb;
    }
  } else {
    bytes = new Uint8Array(await request.arrayBuffer());
  }
  if (bytes.length > MAX_PHOTO_BYTES) return json({ error: "photo too large (20 MB max)" }, 413);
  if (!isJpeg(bytes)) return json({ error: "only JPEG photos are accepted" }, 415);

  const key = photoKey(event);
  const now = Date.now();
  const sent = Number(request.headers.get("x-taken-at"));
  // the phone's clock: trust it unless it's nonsense (before 2020, or more than an hour ahead)
  const takenAt = Number.isFinite(sent) && sent > Date.UTC(2020, 0) && sent < now + 3600e3 ? Math.round(sent) : now;
  const uploader = cleanUploader(request.headers.get("x-uploader"));
  const source = { user: "front", library: "library" }[request.headers.get("x-camera")] || "back";
  const isPrivate = request.headers.get("x-private") === "1" ? 1 : 0;
  // The guest can say which function their photos are from; otherwise it follows the time taken
  let album = intParam(request.headers.get("x-function"));
  if (album && !(await env.DB.prepare("SELECT 1 FROM functions WHERE event = ?1 AND id = ?2").bind(event, album).first())) album = null;

  await env.PHOTOS.put(key, bytes, {
    httpMetadata: { contentType: "image/jpeg" },
    customMetadata: { uploader, takenAt: new Date(takenAt).toISOString(), camera: source, private: String(isPrivate),
                      ...(album ? { function: String(album) } : {}) },
  });
  if (thumb) await env.PHOTOS.put(thumbKeyFor(key), thumb, { httpMetadata: { contentType: "image/jpeg" } });
  await env.DB.prepare(
    "INSERT INTO photos (key, event, thumb_key, taken_at, uploaded_at, bytes, uploader, source, private, function_id) " +
    "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
  ).bind(key, event, thumb ? thumbKeyFor(key) : null, takenAt, now, bytes.length, uploader || null, source, isPrivate, album || null).run();
  return json({ ok: true, key, bytes: bytes.length }, 201);
}

/** Photos uploaded before the D1 index existed: add rows for anything in R2 without one. */
async function reindexPhotos(env, event) {
  let cursor, added = 0;
  do {
    const res = await env.PHOTOS.list({ prefix: `${event}/p/`, limit: 500, cursor, include: ["customMetadata"] });
    const stmt = env.DB.prepare(
      "INSERT OR IGNORE INTO photos (key, event, taken_at, uploaded_at, bytes, uploader, source, private) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)");
    const rows = res.objects.map((o) => {
      const up = new Date(o.uploaded).getTime();
      const taken = Date.parse(o.customMetadata?.takenAt || "") || up;
      return stmt.bind(o.key, event, taken, up, o.size, o.customMetadata?.uploader || null,
        o.customMetadata?.camera || null, o.customMetadata?.private === "1" ? 1 : 0);
    });
    if (rows.length) {
      const out = await env.DB.batch(rows);
      added += out.reduce((n, r) => n + (r.meta.changes || 0), 0);
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return added;
}

/** Cursor for newest-first paging: "<uploaded_at>.<key>". */
const encCursor = (r) => `${r.uploaded_at}.${r.key}`;
function decCursor(c) {
  const m = /^(\d{1,16})\.([a-z0-9/.-]{1,200})$/.exec(c || "");
  return m ? { at: Number(m[1]), key: m[2] } : null;
}

const UNSORTED = -1;       // the f for photos outside every function's window

async function queryPhotos(db, event, { fns, fn, cursor, guest, since }) {
  const where = ["event = ?1"], params = [event];
  const add = (sql, ...v) => { where.push(sql.replace(/\?(\d)/g, (_, i) => `?${params.length + Number(i)}`)); params.push(...v); };
  if (guest) where.push("private = 0 AND hidden = 0");
  if (fn === UNSORTED) {
    // not filed by hand (or filed under a function since deleted), and taken outside every window
    const ids = fns.map((f) => f.id);
    add(ids.length ? `(function_id IS NULL OR function_id NOT IN (${ids.map((_, i) => `?${i + 1}`).join(",")}))` : "1 = 1", ...ids);
    fns.forEach((_, i) => { const w = functionWindow(fns, i); add("NOT (taken_at >= ?1 AND taken_at < ?2)", w.from, w.to); });
  } else if (fn) {
    const range = functionRange(fns, fn);
    if (!range) return { photos: [], cursor: null };
    // filed under this function by hand, or not filed and taken while it was on
    add("(function_id = ?1 OR (function_id IS NULL AND taken_at >= ?2 AND taken_at < ?3))", fn, range.from, range.to);
  }
  if (since) add("uploaded_at > ?1", since);
  const c = decCursor(cursor);
  if (c) add("(uploaded_at < ?1 OR (uploaded_at = ?1 AND key < ?2))", c.at, c.key);
  const { results } = await db
    .prepare(`SELECT * FROM photos WHERE ${where.join(" AND ")} ORDER BY uploaded_at DESC, key DESC LIMIT ${PHOTO_PAGE_SIZE + 1}`)
    .bind(...params).all();
  const more = results.length > PHOTO_PAGE_SIZE;
  const rows = results.slice(0, PHOTO_PAGE_SIZE);
  return { rows, cursor: more ? encCursor(rows[rows.length - 1]) : null };
}

const fnAt = (fns, t) => functionTaken(fns, t)?.id ?? null;
/** The album a photo is in: the function it was filed under, else the one running when it was taken
 *  (null: Unsorted, taken outside every function's window). */
const fnOf = (fns, r) => (r.function_id && fns.some((f) => f.id === r.function_id) ? r.function_id : fnAt(fns, r.taken_at));

async function adminPhotos(env, event, url) {
  const db = env.DB;
  // Opening the panel picks up any photo in R2 without an index row (e.g. sent before the
  // index existed). INSERT OR IGNORE, so photos already indexed are untouched.
  if (!url.searchParams.get("cursor")) await reindexPhotos(env, event);
  const fns = await listFunctions(db, event);
  const { rows, cursor } = await queryPhotos(db, event, {
    fns, fn: url.searchParams.get("f") === "none" ? UNSORTED : intParam(url.searchParams.get("f")),
    cursor: url.searchParams.get("cursor"),
  });
  return {
    photos: rows.map((r) => ({
      key: r.key,
      bytes: r.bytes,
      uploaded: new Date(r.uploaded_at).toISOString(),
      takenAt: new Date(r.taken_at).toISOString(),
      uploader: r.uploader || null,
      source: r.source || null,
      private: !!r.private,
      hidden: !!r.hidden,
      thumb: !!r.thumb_key,
      function: fnOf(fns, r),
      filed: !!r.function_id,
    })),
    cursor,
  };
}

async function guestGallery(db, event, url) {
  const fns = await listFunctions(db, event);
  if (!galleryOpen(fns)) return json({ error: "the gallery has closed" }, 410);
  const since = intParam(url.searchParams.get("since"), 0) || Number(url.searchParams.get("since")) || 0;
  const { rows, cursor } = await queryPhotos(db, event, {
    fns, fn: intParam(url.searchParams.get("f")), cursor: url.searchParams.get("cursor"), guest: true, since,
  });
  // No names or times: just enough to show the picture and group it by function
  return json({
    photos: rows.map((r) => ({ id: r.key.split("/").pop().replace(".jpg", ""), at: r.uploaded_at, f: fnOf(fns, r), thumb: !!r.thumb_key })),
    cursor,
  });
}

async function guestImage(env, event, url) {
  const id = url.searchParams.get("id") || "";
  if (!/^\d{13}-[a-z0-9]{6}$/.test(id)) return json({ error: "bad photo id" }, 400);
  const fns = await listFunctions(env.DB, event);
  if (!galleryOpen(fns)) return json({ error: "the gallery has closed" }, 410);
  const row = await env.DB.prepare("SELECT key, thumb_key, private, hidden FROM photos WHERE key = ?1")
    .bind(`${event}/p/${id}.jpg`).first();
  if (!row || row.private || row.hidden) return json({ error: "photo not found" }, 404);
  const key = url.searchParams.get("size") === "t" && row.thumb_key ? row.thumb_key : row.key;
  const obj = await env.PHOTOS.get(key);
  if (!obj) return json({ error: "photo not found" }, 404);
  return new Response(obj.body, {
    headers: {
      "content-type": "image/jpeg",
      // photos never change; a hidden one stops being listed at once and expires from caches within the hour
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}

async function getPhoto(env, key, thumb) {
  const obj = (thumb && (await env.PHOTOS.get(thumbKeyFor(key)))) || (await env.PHOTOS.get(key));
  if (!obj) return json({ error: "photo not found" }, 404);
  const name = key.split("/").pop();
  return new Response(obj.body, {
    headers: {
      "content-type": "image/jpeg",
      "cache-control": "private, max-age=3600",
      "content-disposition": `inline; filename="${name}"`,
    },
  });
}

async function deletePhotos(env, event, keys) {
  await env.PHOTOS.delete([...keys, ...keys.map(thumbKeyFor)]);
  await env.DB.batch(keys.map((k) => env.DB.prepare("DELETE FROM photos WHERE event = ?1 AND key = ?2").bind(event, k)));
}

async function readKeys(request, event) {
  const body = await request.json().catch(() => null);
  const keys = Array.isArray(body?.keys) ? body.keys : null;
  if (!keys || !keys.length || keys.length > 500) return { error: json({ error: "send 1 to 500 keys" }, 400) };
  if (!keys.every((k) => isEventPhotoKey(event, k))) return { error: json({ error: "bad photo key" }, 400) };
  return { keys, body };
}

// --------------------------------------------------------------------------- //
// Phone-side error reports (guest token required; see the router)
// --------------------------------------------------------------------------- //

const LOG_MAX_BYTES = 2000, LOG_PER_MINUTE = 30, LOG_KEEP = 500;

async function clientLog(request, db, event) {
  // Size: refuse big bodies before reading them, and never read past the limit
  if (Number(request.headers.get("content-length") || 0) > LOG_MAX_BYTES) return json({ error: "too large" }, 413);
  const reader = request.body?.getReader();
  const chunks = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > LOG_MAX_BYTES) { reader.cancel().catch(() => {}); return json({ error: "too large" }, 413); }
    chunks.push(value);
  }
  const text = new TextDecoder().decode(await new Blob(chunks).arrayBuffer())
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim();
  if (!text) return new Response(null, { status: 204 });

  // Rate: a looping phone (or anyone with the QR link) can't flood the table or the logs
  const now = Date.now();
  const recent = await db.prepare("SELECT COUNT(*) AS n FROM client_errors WHERE event = ?1 AND at > ?2")
    .bind(event, now - 60e3).first().catch(() => null);
  if ((recent?.n ?? 0) >= LOG_PER_MINUTE) return json({ error: "slow down" }, 429);

  const ua = (request.headers.get("user-agent") || "").slice(0, 300);
  console.warn(JSON.stringify({ clientError: text, event, ua }));
  await db.batch([
    db.prepare("INSERT INTO client_errors (event, at, message, ua) VALUES (?1, ?2, ?3, ?4)").bind(event, now, text, ua),
    db.prepare(`DELETE FROM client_errors WHERE event = ?1 AND id NOT IN (SELECT id FROM client_errors WHERE event = ?1 ORDER BY id DESC LIMIT ${LOG_KEEP})`).bind(event),
  ]).catch((err) => console.error("client_errors insert", err));
  return new Response(null, { status: 204 });
}

// --------------------------------------------------------------------------- //
// Router
// --------------------------------------------------------------------------- //

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const method = request.method.toUpperCase();
      const db = env.DB;

      if (!path.startsWith("/api/")) return json({ error: "not found" }, 404);

      // ---- admin sign-in (no event needed) ----
      if (path.startsWith("/api/auth/")) return (await handleAuth(request, env, url, json)) ?? json({ error: "not found" }, 404);

      const event = normalizeEvent(url.searchParams.get("e") || env.DEFAULT_EVENT);
      if (!event) return json({ error: "missing or invalid event (?e=)" }, 400);

      // ---- PWA manifest with the event + token baked into start_url ----
      if (path === "/api/manifest" && method === "GET") {
        const tok = url.searchParams.get("token") || "";
        return new Response(JSON.stringify(buildManifest(event, /^[a-z0-9]{20}$/i.test(tok) ? tok.toLowerCase() : "")), {
          headers: { "content-type": "application/manifest+json", "cache-control": "no-store" },
        });
      }

      // ---- guest routes (token-gated) ----
      const guestMatch = method === "GET" ? GUEST_PATH_RE.exec(path) : null;
      const route = `${method} ${path}`;
      const guestRoutes = ["GET /api/event", "GET /api/search", "GET /api/names", "POST /api/photos", "POST /api/log", "GET /api/gallery", "GET /api/img"];
      if (guestMatch || guestRoutes.includes(route)) {
        const supplied = request.headers.get("x-guest-token") || url.searchParams.get("token");
        if (!(await checkGuest(db, event, supplied))) {
          return json({ error: "invalid or missing guest token" }, 403);
        }
        switch (route) {
          case "GET /api/event": {
            const fns = await listFunctions(db, event);
            return json({ functions: fns, galleryOpen: galleryOpen(fns), now: Date.now(), tz: await getTimeZone(db, event) });
          }
          case "GET /api/search":
            return json({ results: await search(db, event, intParam(url.searchParams.get("f")), url.searchParams.get("q") ?? "") });
          case "GET /api/names":
            return json({ names: await names(db, event, url.searchParams.get("q") ?? "") });
          case "POST /api/photos":
            return uploadPhoto(request, env, event);
          case "POST /api/log":
            return clientLog(request, db, event);
          case "GET /api/gallery":
            return guestGallery(db, event, url);
          case "GET /api/img":
            return guestImage(env, event, url);
        }
        const guest = await getGuest(db, event, Number(guestMatch[1]));
        return guest ? json(guest) : json({ error: "guest not found" }, 404);
      }

      // ---- admin routes ----
      if (path.startsWith("/api/admin/")) {
        const who = await adminAccess(request, env, event);
        if (!who) return json({ error: "unauthorized" }, 401);
        // Signed-in browsers: changes must come from this site (SameSite=Strict cookie, plus this)
        if (who.role !== "master" && method !== "GET" && !sameOrigin(request)) return json({ error: "bad origin" }, 403);
        const fn = intParam(url.searchParams.get("f"));
        const canManageTeam = who.role === "master" || who.role === "owner";
        switch (route) {
          case "GET /api/admin/whoami": return json({ event, role: who.role, login: who.login });
          case "GET /api/admin/team": return json({ team: await team(db, event), you: who.login, canManage: canManageTeam });
          case "POST /api/admin/team": {
            if (!canManageTeam) return json({ error: "only an owner can add people" }, 403);
            const body = await request.json().catch(() => null);
            const login = normalizeLogin(body?.login);
            const role = ROLES.includes(body?.role) ? body.role : "admin";
            if (!login) return json({ error: "Enter a mobile number. Numbers outside the US start with + and the country code." }, 400);
            const n = (await db.prepare("SELECT COUNT(*) AS n FROM admins WHERE event = ?1").bind(event).first()).n;
            if (n >= 20) return json({ error: "at most 20 people per event" }, 400);
            await db.batch([
              db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()),
              db.prepare("INSERT INTO admins (event, login, role, added_at, added_by) VALUES (?1, ?2, ?3, ?4, ?5) " +
                         "ON CONFLICT(event, login) DO UPDATE SET role = excluded.role")
                .bind(event, login, role, Date.now(), who.login || "admin token"),
            ]);
            return json({ ok: true, team: await team(db, event) });
          }
          case "DELETE /api/admin/team": {
            if (!canManageTeam) return json({ error: "only an owner can remove people" }, 403);
            const login = normalizeLogin(url.searchParams.get("login"));
            if (!login) return json({ error: "bad login" }, 400);
            const owners = (await team(db, event)).filter((t) => t.role === "owner");
            if (who.role !== "master" && owners.length === 1 && owners[0].login === login) {
              return json({ error: "An event needs at least one owner. Add another owner first." }, 400);
            }
            await db.prepare("DELETE FROM admins WHERE event = ?1 AND login = ?2").bind(event, login).run();
            return json({ ok: true, team: await team(db, event) });
          }
          case "POST /api/admin/upload": return uploadList(request, db, event, url.origin);
          case "GET /api/admin/lists": return json({ lists: await adminLists(db, event) });
          case "DELETE /api/admin/list": {
            const id = intParam(url.searchParams.get("id"));
            return id ? deleteList(db, event, id) : json({ error: "missing id" }, 400);
          }
          case "PUT /api/admin/main-list": return setMainList(request, db, event);
          case "GET /api/admin/export":
          case "GET /api/admin/guests":
          case "PUT /api/admin/guests": {
            const list = intParam(url.searchParams.get("list"));
            if (!list || !(await db.prepare("SELECT 1 FROM guest_lists WHERE event = ?1 AND id = ?2").bind(event, list).first())) {
              return json({ error: "list not found" }, 404);
            }
            if (url.pathname === "/api/admin/export") return exportList(db, event, list);
            return method === "GET" ? json({ guests: await guestRows(db, event, list) }) : saveGuests(request, db, event, list);
          }
          case "GET /api/admin/stats": return json(await stats(db, event, fn, url.origin));
          case "GET /api/admin/functions": return json({ functions: await adminFunctions(db, event), tz: await getTimeZone(db, event) });
          case "PUT /api/admin/timezone": return setTimeZone(request, db, event);
          case "POST /api/admin/functions": return saveFunction(request, db, event, 0);
          case "PUT /api/admin/function": {
            const id = intParam(url.searchParams.get("id"));
            return id ? saveFunction(request, db, event, id) : json({ error: "missing id" }, 400);
          }
          case "DELETE /api/admin/function": {
            const id = intParam(url.searchParams.get("id"));
            if (!id) return json({ error: "missing id" }, 400);
            await db.batch([
              db.prepare("DELETE FROM functions WHERE event = ?1 AND id = ?2").bind(event, id),
              // its photos go back to following the time they were taken
              db.prepare("UPDATE photos SET function_id = NULL WHERE event = ?1 AND function_id = ?2").bind(event, id),
            ]);
            return json({ ok: true, functions: await adminFunctions(db, event) });
          }
          case "GET /api/admin/photos": return json(await adminPhotos(env, event, url));
          case "POST /api/admin/photos/delete": {
            const { keys, error } = await readKeys(request, event);
            if (error) return error;
            await deletePhotos(env, event, keys);
            return json({ ok: true, deleted: keys.length });
          }
          case "POST /api/admin/photos/hide": {
            const { keys, body, error } = await readKeys(request, event);
            if (error) return error;
            const hidden = body.hidden ? 1 : 0;
            await db.batch(keys.map((k) => db.prepare("UPDATE photos SET hidden = ?3 WHERE event = ?1 AND key = ?2").bind(event, k, hidden)));
            return json({ ok: true, hidden: !!hidden, count: keys.length });
          }
          case "POST /api/admin/photos/album": {
            const { keys, body, error } = await readKeys(request, event);
            if (error) return error;
            const f = Number(body.f) || 0;
            if (!Number.isInteger(f) || f < 0) return json({ error: "bad function" }, 400);
            if (f && !(await db.prepare("SELECT 1 FROM functions WHERE event = ?1 AND id = ?2").bind(event, f).first()))
              return json({ error: "function not found" }, 404);
            await db.batch(keys.map((k) =>
              db.prepare("UPDATE photos SET function_id = ?3 WHERE event = ?1 AND key = ?2").bind(event, k, f || null)));
            const fns = await listFunctions(db, event);
            const results = [];
            for (let i = 0; i < keys.length; i += 90) {      // D1 allows 100 bound values per query
              const part = keys.slice(i, i + 90);
              results.push(...(await db.prepare(
                `SELECT key, taken_at, function_id FROM photos WHERE event = ?1 AND key IN (${part.map((_, j) => `?${j + 2}`).join(",")})`,
              ).bind(event, ...part).all()).results);
            }
            return json({ ok: true, count: keys.length, photos: results.map((r) => ({ key: r.key, function: fnOf(fns, r), filed: !!r.function_id })) });
          }
          case "GET /api/admin/errors": {
            const { results } = await db.prepare("SELECT at, message, ua FROM client_errors WHERE event = ?1 ORDER BY id DESC LIMIT 100").bind(event).all();
            return json({ errors: results.map((r) => ({ ...r, at: new Date(r.at).toISOString() })) });
          }
          case "POST /api/admin/rotate-token": {
            const token = await rotateToken(db, event);
            return json({ event, guest_url: guestUrl(url.origin, event, token) });
          }
        }
        if (path === "/api/admin/photo" && (method === "GET" || method === "DELETE")) {
          const key = url.searchParams.get("key");
          if (!isEventPhotoKey(event, key)) return json({ error: "bad photo key" }, 400);
          if (method === "DELETE") { await deletePhotos(env, event, [key]); return json({ ok: true }); }
          return getPhoto(env, key, url.searchParams.get("size") === "t");
        }
      }

      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error("unhandled error", err); // never leak details to guests
      return json({ error: "server error" }, 500);
    }
  },
};
