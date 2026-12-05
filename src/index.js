/**
 * Wedding seating finder — Cloudflare Worker (JavaScript, ES modules).
 *
 * Guest routes need the event's guest token (from the QR URL), sent as the
 * X-Guest-Token header or ?token= query param:
 *
 *   GET  /api/search?e=<event>&q=<text>     -> autocomplete suggestions
 *   GET  /api/guest/<id>?e=<event>          -> one guest's seating + tablemates
 *
 * Admin routes need  Authorization: Bearer <ADMIN_TOKEN>:
 *
 *   POST /api/admin/upload?e=<event>        -> replace guest list from CSV; returns guest_url
 *   GET  /api/admin/stats?e=<event>         -> counts + current guest_url
 *   POST /api/admin/rotate-token?e=<event>  -> new guest token (old QR codes stop working)
 *
 * Static files in ./public are served by the assets binding; only /api/* reaches
 * this code (run_worker_first in wrangler.toml).
 */

import {
  MIN_QUERY_LEN, MAX_QUERY_TOKENS, MAX_UPLOAD_BYTES, GUEST_PATH_RE,
  normalizeName, normalizeEvent, parseGuestCsv, buildSearchSql,
  newGuestToken, safeEqual, guestUrl,
} from "./lib.js";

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

// --------------------------------------------------------------------------- //
// Data access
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

function checkAdmin(request, env) {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return false; // fail closed if the secret was never set
  const header = request.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return false;
  return safeEqual(header.slice(7).trim(), expected);
}

async function search(db, event, query) {
  const q = normalizeName(query);
  if (q.replaceAll(" ", "").length < MIN_QUERY_LEN) return [];
  const { sql, params } = buildSearchSql(q.split(" ").slice(0, MAX_QUERY_TOKENS));
  const { results } = await db.prepare(sql).bind(event, ...params).all();
  return results.map((r) => ({ id: r.id, name: r.display_name, table: r.table_name }));
}

async function getGuest(db, event, id) {
  const row = await db
    .prepare("SELECT id, display_name, table_name, seat, party FROM guests WHERE event = ?1 AND id = ?2")
    .bind(event, id).first();
  if (!row) return null;
  const { results: mates } = await db
    .prepare("SELECT display_name FROM guests WHERE event = ?1 AND table_name = ?2 AND id != ?3 ORDER BY display_name")
    .bind(event, row.table_name, id).all();
  return {
    id: row.id,
    name: row.display_name,
    table: row.table_name,
    seat: row.seat || null,
    party: row.party || null,
    tablemates: mates.map((m) => m.display_name),
  };
}

async function upload(request, db, event, origin) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_UPLOAD_BYTES) {
    return json({ error: "file too large (1 MB max)" }, 413);
  }
  const { rows, errors } = parseGuestCsv(text);
  if (errors.length) return json({ error: "validation failed", details: errors }, 400);

  const insert = db.prepare(
    "INSERT INTO guests (event, display_name, search_key, table_name, seat, party) VALUES (?1, ?2, ?3, ?4, ?5, ?6)");
  // One D1 batch = one transaction: a failed upload leaves the old list intact.
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)").bind(event, newGuestToken()),
    db.prepare("DELETE FROM guests WHERE event = ?1").bind(event),
    ...rows.map((r) => insert.bind(event, r.displayName, r.searchKey, r.tableName, r.seat, r.party)),
  ]);

  return json({
    event,
    count: rows.length,
    tables: new Set(rows.map((r) => r.tableName)).size,
    guest_url: guestUrl(origin, event, await getToken(db, event)),
  });
}

async function stats(db, event, origin) {
  const row = await db
    .prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT table_name) AS t FROM guests WHERE event = ?1")
    .bind(event).first();
  const token = await getToken(db, event);
  return {
    event,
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

      const event = normalizeEvent(url.searchParams.get("e") || env.DEFAULT_EVENT);
      if (!event) return json({ error: "missing or invalid event (?e=)" }, 400);

      // ---- guest routes (token-gated) ----
      const isSearch = path === "/api/search" && method === "GET";
      const guestMatch = method === "GET" ? GUEST_PATH_RE.exec(path) : null;
      if (isSearch || guestMatch) {
        const supplied = request.headers.get("x-guest-token") || url.searchParams.get("token");
        if (!(await checkGuest(db, event, supplied))) {
          return json({ error: "invalid or missing guest token" }, 403);
        }
        if (isSearch) {
          return json({ results: await search(db, event, url.searchParams.get("q") ?? "") });
        }
        const guest = await getGuest(db, event, Number(guestMatch[1]));
        return guest ? json(guest) : json({ error: "guest not found" }, 404);
      }

      // ---- admin routes ----
      if (path.startsWith("/api/admin/")) {
        if (!checkAdmin(request, env)) return json({ error: "unauthorized" }, 401);
        if (path === "/api/admin/upload" && method === "POST") return upload(request, db, event, url.origin);
        if (path === "/api/admin/stats" && method === "GET") return json(await stats(db, event, url.origin));
        if (path === "/api/admin/rotate-token" && method === "POST") {
          const token = await rotateToken(db, event);
          return json({ event, guest_url: guestUrl(url.origin, event, token) });
        }
      }

      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error("unhandled error", err); // never leak details to guests
      return json({ error: "server error" }, 500);
    }
  },
};
