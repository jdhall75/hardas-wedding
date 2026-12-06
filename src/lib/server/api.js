/**
 * Wedding seating finder + event photos — Cloudflare Worker (JavaScript, ES modules).
 *
 * Guest routes need the event's guest token (from the QR URL), sent as the
 * X-Guest-Token header or ?token= query param:
 *
 *   GET  /api/event?e=                      -> the schedule of functions + whether the gallery is open
 *   GET  /api/search?e=&q=&f=<function>     -> autocomplete suggestions (f: function id; 0 = the single list)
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
 * Signed-in hosts (session cookie, no event yet):
 *   GET  /api/events/available?e=           -> {event, available, reason?}
 *   POST /api/events                        -> create {title, event, hosts?, tz?}; you become its owner
 *
 *   GET  /api/admin/whoami?e=               -> your role for this event (master | owner | admin)
 *   GET  /api/admin/team?e=                 -> who can manage this event
 *   POST /api/admin/team?e=                 -> owners: add {login: mobile number, role: owner|admin}
 *   DELETE /api/admin/team?e=&login=        -> owners: remove (an event keeps at least one owner)
 *
 *   POST /api/admin/upload?e=&f=[&headers=0] -> replace one function's guest list from CSV (Guest, Table[, Seat][, Party])
 *                                              (f=0, the main list, is used by seated functions without their own)
 *   GET  /api/admin/stats?e=&f=             -> counts + current guest_url
 *   GET  /api/admin/guests?e=&f=            -> one function's list, sorted by table then name
 *   POST /api/admin/guests?e=&f=            -> add one guest {name, table, seat?, party?}
 *   PUT  /api/admin/guest?e=&id=            -> edit one guest (same body)
 *   DELETE /api/admin/guest?e=&id=          -> remove one guest
 *   Invite list (households with email and mailing address; see households.js):
 *   GET  /api/admin/households?e=           -> every household and its people
 *   POST /api/admin/households/import?e=    -> merge an invite-list CSV in
 *   POST /api/admin/households?e=           -> add one; PUT /api/admin/household?e=&id= edits; DELETE removes
 *   GET  /api/admin/households.csv?e=       -> download the list for printers and address labels
 *   PUT  /api/admin/household-invite?e=&id=&f= -> {invited}: invite a household to an invite-only function, or not
 *   RSVPs (see rsvps.js): GET/POST /api/rsvp/<token> for the household's own link;
 *   GET/PUT /api/admin/rsvp-settings?e= (reply-by day, meals); GET /api/admin/rsvps.csv?e=
 *   GET/PUT /api/admin/seating?e=&f=         -> the seating plan: seat the people who said yes (see plan.js)
 *   GET  /api/timeline-config               -> the planning timeline's settings, without printers (public); the owner edits them under /api/super/ (see timeline-config.js)
 *   GET/PUT /api/admin/theme?e=              -> {theme, accent}: the look of guest pages, email and print
 *   GET/PUT /api/admin/email-settings?e=; POST /api/admin/emails/{preview,test,send}?e= (see mailer.js)
 *   POST /api/admin/rotate-token?e=         -> new guest token (old QR codes stop working)
 *   GET  /api/admin/errors?e=               -> the latest 100 phone-side error reports
 *   GET  /api/admin/functions?e=            -> schedule (+ guest counts) and the event's time zone
 *   GET/PUT /api/admin/details?e=           -> {title, hosts}: the event's name and who guests share with
 *   PUT  /api/admin/timezone?e=             -> {tz: IANA name, or null for "each device's own"}
 *   POST /api/admin/functions?e=            -> add {name, startsAt, endsAt?, seating}
 *   PUT  /api/admin/function?e=&id=         -> edit
 *   DELETE /api/admin/function?e=&id=       -> remove (and its seating list)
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
  normalizeName, normalizeEvent, parseGuestCsv, guestRow, buildSearchSql,
  newGuestToken, safeEqual, guestUrl,
  MAX_PHOTO_BYTES, PHOTO_PAGE_SIZE, isJpeg, photoKey, cleanUploader, isEventPhotoKey, buildManifest,
  MAX_FUNCTIONS, GALLERY_OPEN_DAYS, parseFunctionInput, functionRange, functionWindow, functionTaken, thumbKeyFor,
  cleanTimeZone, json,
} from "./util.js";
import * as Households from "./households.js";
import * as Rsvps from "./rsvps.js";
import * as Mailer from "./mailer.js";
import * as Theme from "./theme.js";
import * as Plan from "./plan.js";
import * as TimelineConfig from "./timeline-config.js";
import { handleAuth, sessionLogin, sameOrigin, roleFor, normalizeAccount, eventsFor } from "./auth.js";

// Only the default export may live in this file: Workers treat named
// exports of the entry module as additional entrypoints.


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
    .prepare("SELECT id, name, starts_at, ends_at, seating, invite_only FROM functions WHERE event = ?1 ORDER BY starts_at, id")
    .bind(event).all();
  return results.map((r) => ({
    id: r.id, name: r.name, startsAt: r.starts_at, endsAt: r.ends_at ?? null, seating: !!r.seating,
    inviteOnly: !!r.invite_only,   // only households invited to it are asked about it on their RSVP
  }));
}

/** Guest gallery closes this many days after the last function starts (open if no schedule). */
function galleryOpen(fns, now = Date.now()) {
  if (!fns.length) return true;
  return now < fns[fns.length - 1].startsAt + GALLERY_OPEN_DAYS * 86400e3;
}

async function saveFunction(request, db, event, id) {
  const { errors, value } = parseFunctionInput(await request.json().catch(() => null));
  if (errors.length) return json({ error: errors.join("; ") }, 400);
  if (id) {
    const r = await db.prepare("UPDATE functions SET name = ?3, starts_at = ?4, seating = ?5, ends_at = ?6, invite_only = ?7 WHERE event = ?1 AND id = ?2")
      .bind(event, id, value.name, value.startsAt, value.seating, value.endsAt, value.inviteOnly).run();
    if (!r.meta.changes) return json({ error: "function not found" }, 404);
  } else {
    const n = (await db.prepare("SELECT COUNT(*) AS n FROM functions WHERE event = ?1").bind(event).first()).n;
    if (n >= MAX_FUNCTIONS) return json({ error: `at most ${MAX_FUNCTIONS} functions` }, 400);
    await db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()).run();
    const r = await db.prepare("INSERT INTO functions (event, name, starts_at, seating, ends_at, invite_only) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(event, value.name, value.startsAt, value.seating, value.endsAt, value.inviteOnly).run();
    id = r.meta.last_row_id;
  }
  return json({ ok: true, id, functions: await adminFunctions(db, event) });
}

// --------------------------------------------------------------------------- //
// Self-serve events
// --------------------------------------------------------------------------- //

const EVENTS_PER_HOST = 10;
const RESERVED_EVENTS = new Set(["admin", "api", "app", "camera", "gallery", "share", "slideshow", "start", "help", "www", "hostlane"]);

/** Is this web address free? {event: the cleaned name or null, available, reason?} */
async function eventFree(db, raw) {
  const event = normalizeEvent(raw);
  if (!event || event.length < 3) return { event, available: false, reason: "Use 3 or more letters, numbers or dashes." };
  if (RESERVED_EVENTS.has(event)) return { event, available: false, reason: "That one's reserved. Try another." };
  const used = await db.prepare(
    "SELECT 1 FROM events WHERE event = ?1 UNION SELECT 1 FROM admins WHERE event = ?1 UNION SELECT 1 FROM guests WHERE event = ?1 LIMIT 1",
  ).bind(event).first();
  return used ? { event, available: false, reason: "That web address is taken." } : { event, available: true };
}

async function eventAvailable(request, db, url) {
  if (!(await sessionLogin(request, db))) return json({ error: "sign in first" }, 401);
  return json(await eventFree(db, url.searchParams.get("e")));
}

async function createEvent(request, db) {
  if (!sameOrigin(request)) return json({ error: "bad origin" }, 403);
  const login = await sessionLogin(request, db);
  if (!login) return json({ error: "sign in first" }, 401);
  const body = await request.json().catch(() => null);
  const title = String(body?.title ?? "").trim().replace(/\s+/g, " ");
  if (!title || title.length > 80) return json({ error: "Give the event a name (up to 80 characters)." }, 400);
  const tz = body?.tz ? cleanTimeZone(body.tz) : null;
  if (body?.tz && !tz) return json({ error: "unknown time zone" }, 400);
  const hosts = cleanHosts(body?.hosts);
  if (hosts === false) return json({ error: "Keep the hosts' names under 60 characters." }, 400);
  const owned = await db.prepare("SELECT COUNT(*) AS n FROM admins WHERE login = ?1 AND role = 'owner'").bind(login).first();
  if (owned.n >= EVENTS_PER_HOST) return json({ error: `You can run up to ${EVENTS_PER_HOST} events.` }, 429);
  const free = await eventFree(db, body?.event);
  if (!free.available) return json({ error: free.reason }, free.event ? 409 : 400);
  const now = Date.now();
  try {
    await db.batch([
      db.prepare("INSERT INTO events (event, guest_token, title, hosts, tz, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .bind(free.event, newGuestToken(), title, hosts, tz, login),
      db.prepare("INSERT INTO admins (event, login, role, added_at, added_by) VALUES (?1, ?2, 'owner', ?3, ?2)")
        .bind(free.event, login, now),
    ]);
  } catch {
    return json({ error: "That web address was just taken." }, 409);    // lost a race for the same name
  }
  return json({ ok: true, event: free.event, events: await eventsFor(db, login) }, 201);
}

/** Hosts' names: trimmed, null when blank, false when too long. */
function cleanHosts(v) {
  const h = String(v ?? "").trim().replace(/\s+/g, " ");
  return !h ? null : h.length > 60 ? false : h;
}

/** What guest pages show: {title, hosts, tz, theme: {theme, accent}}. */
async function eventDetails(db, event) {
  const r = await db.prepare("SELECT title, hosts, tz, theme, theme_accent FROM events WHERE event = ?1").bind(event).first();
  return { title: r?.title ?? null, hosts: r?.hosts ?? null, tz: r?.tz ?? null, theme: Theme.themeOf(r) };
}

/** Owners and admins rename the event or change who guests share with. */
async function saveDetails(request, db, event) {
  const body = await request.json().catch(() => null);
  const title = String(body?.title ?? "").trim().replace(/\s+/g, " ");
  if (!title || title.length > 80) return json({ error: "Give the event a name (up to 80 characters)." }, 400);
  const hosts = cleanHosts(body?.hosts);
  if (hosts === false) return json({ error: "Keep the hosts' names under 60 characters." }, 400);
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()),
    db.prepare("UPDATE events SET title = ?2, hosts = ?3 WHERE event = ?1").bind(event, title, hosts),
  ]);
  return json(await eventDetails(db, event));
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
  const { results } = await db
    .prepare("SELECT function_id, COUNT(*) AS n, COUNT(DISTINCT table_name) AS t FROM guests WHERE event = ?1 GROUP BY function_id")
    .bind(event).all();
  const counts = new Map(results.map((r) => [r.function_id, r]));
  // how many households are invited to each invite-only function
  const { results: inv } = await db
    .prepare("SELECT hf.function_id, COUNT(*) AS n FROM household_functions hf JOIN households h ON h.id = hf.household_id " +
             "WHERE h.event = ?1 GROUP BY hf.function_id").bind(event).all();
  const invited = new Map(inv.map((r) => [r.function_id, r.n]));
  return fns.map((f) => ({ ...f, guests: counts.get(f.id)?.n ?? 0, tables: counts.get(f.id)?.t ?? 0, invitedHouseholds: invited.get(f.id) ?? 0 }));
}

// --------------------------------------------------------------------------- //
// Seating
// --------------------------------------------------------------------------- //

async function search(db, event, fn, query) {
  const q = normalizeName(query);
  if (q.replaceAll(" ", "").length < MIN_QUERY_LEN) return [];
  // A seated function without its own chart uses the main list (function 0)
  if (fn && !(await db.prepare("SELECT 1 FROM guests WHERE event = ?1 AND function_id = ?2 LIMIT 1").bind(event, fn).first())) fn = 0;
  const { sql, params } = buildSearchSql(q.split(" ").slice(0, MAX_QUERY_TOKENS));
  const { results } = await db.prepare(sql).bind(event, fn, ...params).all();
  return results.map((r) => ({ id: r.id, name: r.display_name, table: r.table_name }));
}

/** Names only, from every seating list (for "who took this photo"), each person once. */
async function names(db, event, query) {
  const q = normalizeName(query);
  if (q.replaceAll(" ", "").length < MIN_QUERY_LEN) return [];
  const { sql, params } = buildSearchSql(q.split(" ").slice(0, MAX_QUERY_TOKENS), { allLists: true, limit: 40 });
  const { results } = await db.prepare(sql).bind(event, 0, ...params).all();
  return [...new Set(results.map((r) => r.display_name))].slice(0, 8);
}

async function getGuest(db, event, id) {
  const row = await db
    .prepare("SELECT id, function_id, display_name, table_name, seat, party FROM guests WHERE event = ?1 AND id = ?2")
    .bind(event, id).first();
  if (!row) return null;
  const { results: mates } = await db
    .prepare("SELECT display_name FROM guests WHERE event = ?1 AND function_id = ?2 AND table_name = ?3 AND id != ?4 ORDER BY display_name")
    .bind(event, row.function_id, row.table_name, id).all();
  return {
    id: row.id,
    name: row.display_name,
    table: row.table_name,
    seat: row.seat || null,
    party: row.party || null,
    tablemates: mates.map((m) => m.display_name),
  };
}

async function upload(request, db, event, fn, origin) {
  if (fn) {
    const f = await db.prepare("SELECT id FROM functions WHERE event = ?1 AND id = ?2").bind(event, fn).first();
    if (!f) return json({ error: "function not found" }, 404);
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_UPLOAD_BYTES) {
    return json({ error: "file too large (1 MB max)" }, 413);
  }
  // ?headers=0: the file has no header row; columns are Guest, Table, Seat, Party in that order
  const hasHeader = new URL(request.url).searchParams.get("headers") !== "0";
  const { rows, errors } = parseGuestCsv(text, { hasHeader });
  if (errors.length) return json({ error: "validation failed", details: errors }, 400);

  const insert = db.prepare(
    "INSERT INTO guests (event, function_id, display_name, search_key, table_name, seat, party) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)");
  // One D1 batch = one transaction: a failed upload leaves the old list intact.
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()),
    db.prepare("DELETE FROM guests WHERE event = ?1 AND function_id = ?2").bind(event, fn),
    ...rows.map((r) => insert.bind(event, fn, r.displayName, r.searchKey, r.tableName, r.seat, r.party)),
  ]);

  return json({
    event,
    function: fn,
    count: rows.length,
    tables: new Set(rows.map((r) => r.tableName)).size,
    guest_url: guestUrl(origin, event, await getToken(db, event)),
  });
}

// ---- One guest at a time (admin "Manage guests") ---------------------------------

/** Every guest on one list, for the admin editor. Tables sort naturally: "Table 2" before "Table 10". */
async function listGuests(db, event, fn) {
  const { results } = await db
    .prepare("SELECT id, display_name, table_name, seat, party FROM guests WHERE event = ?1 AND function_id = ?2")
    .bind(event, fn).all();
  const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  return results
    .map((r) => ({ id: r.id, name: r.display_name, table: r.table_name, seat: r.seat || "", party: r.party || "" }))
    .sort((a, b) => order.compare(a.table, b.table) || order.compare(a.name, b.name));
}

/** D1 reports a broken UNIQUE (event, function_id, search_key) as an error message, not a code. */
const isDuplicate = (err) => /UNIQUE constraint failed/i.test(String(err?.message ?? err));

/**
 * Add a guest to a list (id = 0) or change one (id > 0). Uses guestRow(), the same
 * checks as a CSV upload. A name already on that list is refused with 409.
 */
async function saveGuest(request, db, event, fn, id) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "send {name, table, seat, party}" }, 400);
  const { row, error } = guestRow(body);
  if (error) return json({ error }, 400);

  if (id) {
    // Editing: the guest keeps its list, so look up which one it's on
    const old = await db.prepare("SELECT function_id FROM guests WHERE event = ?1 AND id = ?2").bind(event, id).first();
    if (!old) return json({ error: "guest not found (the list may have been replaced)" }, 404);
    fn = old.function_id;
  } else if (fn) {
    const f = await db.prepare("SELECT id FROM functions WHERE event = ?1 AND id = ?2").bind(event, fn).first();
    if (!f) return json({ error: "function not found" }, 404);
  }

  try {
    if (id) {
      await db.prepare("UPDATE guests SET display_name = ?3, search_key = ?4, table_name = ?5, seat = ?6, party = ?7 " +
                       "WHERE event = ?1 AND id = ?2")
        .bind(event, id, row.displayName, row.searchKey, row.tableName, row.seat, row.party).run();
    } else {
      const [, ins] = await db.batch([
        // the first guest added by hand also creates the event's guest link, as an upload does
        db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()),
        db.prepare("INSERT INTO guests (event, function_id, display_name, search_key, table_name, seat, party) " +
                   "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
          .bind(event, fn, row.displayName, row.searchKey, row.tableName, row.seat, row.party),
      ]);
      id = ins.meta.last_row_id;
    }
  } catch (err) {
    if (isDuplicate(err)) {
      return json({ error: `'${row.displayName}' is already on this list. Add a middle initial or suffix to tell them apart.` }, 409);
    }
    throw err;
  }
  return json({ ok: true, id, guests: await listGuests(db, event, fn) });
}

async function stats(db, event, fn, origin) {
  const row = await db
    .prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT table_name) AS t FROM guests WHERE event = ?1 AND function_id = ?2")
    .bind(event, fn).first();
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

      // ---- self-serve: a signed-in host creates an event ----
      if (path === "/api/events/available" && method === "GET") return eventAvailable(request, db, url);
      if (path === "/api/events" && method === "POST") return createEvent(request, db);

      // ---- timeline settings: read by hosts' screens, edited by the owner (SUPER_ADMIN_TOKEN) ----
      const timelineRes = await TimelineConfig.handle(request, db, env, method, path);
      if (timelineRes) return timelineRes;

      // ---- a household's RSVP: its own link's token is the key (no event slug, no sign-in) ----
      const rsvpMatch = /^\/api\/rsvp\/([^/]+)$/.exec(path);
      if (rsvpMatch) return Rsvps.handle(request, db, method, rsvpMatch[1].toLowerCase());

      const event = normalizeEvent(url.searchParams.get("e") || env.DEFAULT_EVENT);
      if (!event) return json({ error: "missing or invalid event (?e=)" }, 400);

      // ---- PWA manifest with the event + token baked into start_url ----
      if (path === "/api/manifest" && method === "GET") {
        const tok = url.searchParams.get("token") || "";
        return new Response(JSON.stringify(buildManifest(event, /^[a-z0-9]{20}$/i.test(tok) ? tok.toLowerCase() : "", await eventDetails(db, event))), {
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
            const info = await eventDetails(db, event);
            return json({ functions: fns, galleryOpen: galleryOpen(fns), now: Date.now(), ...info });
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
            const login = normalizeAccount(body?.login);
            const role = ROLES.includes(body?.role) ? body.role : "admin";
            if (!login) return json({ error: "Enter their email address, or a mobile number (outside the US, start with + and the country code)." }, 400);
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
            const login = normalizeAccount(url.searchParams.get("login"));
            if (!login) return json({ error: "bad login" }, 400);
            const owners = (await team(db, event)).filter((t) => t.role === "owner");
            if (who.role !== "master" && owners.length === 1 && owners[0].login === login) {
              return json({ error: "An event needs at least one owner. Add another owner first." }, 400);
            }
            await db.prepare("DELETE FROM admins WHERE event = ?1 AND login = ?2").bind(event, login).run();
            return json({ ok: true, team: await team(db, event) });
          }
          case "POST /api/admin/upload": return upload(request, db, event, fn, url.origin);
          case "GET /api/admin/stats": return json(await stats(db, event, fn, url.origin));
          case "GET /api/admin/households": return json({ households: await Households.list(db, event) });
          case "GET /api/admin/rsvp-settings": return json(await Rsvps.getSettings(db, event));
          case "PUT /api/admin/rsvp-settings": return Rsvps.putSettings(request, db, event);
          case "GET /api/admin/rsvps.csv": return Rsvps.exportCsv(db, event);
          case "GET /api/admin/seating": return Plan.get(db, event, fn);
          case "PUT /api/admin/seating": return Plan.put(request, db, event, fn);
          case "GET /api/admin/theme": return json(await Theme.getTheme(db, event));
          case "PUT /api/admin/theme": return Theme.putTheme(request, db, event);
          case "GET /api/admin/email-settings": return json(await Mailer.getSettings(db, env, event));
          case "PUT /api/admin/email-settings": return Mailer.putSettings(request, db, env, event);
          case "POST /api/admin/emails/preview": return Mailer.preview(request, db, event, url.origin);
          case "POST /api/admin/emails/test": return Mailer.test(request, db, env, event, url.origin);
          case "POST /api/admin/emails/send": return Mailer.send(request, db, env, event, url.origin);
          case "GET /api/admin/households.csv": return Households.exportCsv(db, event, url.origin);
          case "POST /api/admin/households/import": return Households.importCsv(request, db, event, await listFunctions(db, event));
          case "POST /api/admin/households": return Households.save(request, db, event, 0);
          case "PUT /api/admin/household-invite": return Households.setInvite(request, db, event, intParam(url.searchParams.get("id")), fn);
          case "PUT /api/admin/household":
          case "DELETE /api/admin/household": {
            const id = intParam(url.searchParams.get("id"));
            if (!id) return json({ error: "missing id" }, 400);
            return method === "PUT" ? Households.save(request, db, event, id) : Households.remove(db, event, id);
          }
          case "GET /api/admin/guests": return json({ guests: await listGuests(db, event, fn) });
          case "POST /api/admin/guests": return saveGuest(request, db, event, fn, 0);
          case "PUT /api/admin/guest":
          case "DELETE /api/admin/guest": {
            const id = intParam(url.searchParams.get("id"));
            if (!id) return json({ error: "missing id" }, 400);
            if (method === "PUT") return saveGuest(request, db, event, fn, id);
            const gone = await db.prepare("DELETE FROM guests WHERE event = ?1 AND id = ?2 RETURNING function_id")
              .bind(event, id).first();
            if (!gone) return json({ error: "guest not found (the list may have been replaced)" }, 404);
            return json({ ok: true, guests: await listGuests(db, event, gone.function_id) });
          }
          case "GET /api/admin/functions": return json({ functions: await adminFunctions(db, event), tz: await getTimeZone(db, event) });
          case "PUT /api/admin/timezone": return setTimeZone(request, db, event);
          case "GET /api/admin/details": return json(await eventDetails(db, event));
          case "PUT /api/admin/details": return saveDetails(request, db, event);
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
              db.prepare("DELETE FROM guests WHERE event = ?1 AND function_id = ?2").bind(event, id),
              db.prepare("DELETE FROM seating_tables WHERE event = ?1 AND function_id = ?2").bind(event, id),
              // and the RSVP answers and invitations for it
              db.prepare("DELETE FROM rsvps WHERE function_id = ?2 AND person_id IN (SELECT id FROM people WHERE event = ?1)").bind(event, id),
              db.prepare("DELETE FROM household_functions WHERE function_id = ?2 AND household_id IN (SELECT id FROM households WHERE event = ?1)").bind(event, id),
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
