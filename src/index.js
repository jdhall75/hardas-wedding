/**
 * Wedding seating finder — Cloudflare Worker (JavaScript, ES modules).
 *
 * Guest routes need the event's guest token (from the QR URL), sent as the
 * X-Guest-Token header or ?token= query param:
 *
 *   GET  /api/search?e=<event>&q=<text>     -> autocomplete suggestions
 *   GET  /api/guest/<id>?e=<event>          -> one guest's seating + tablemates
 *   POST /api/photos?e=<event>              -> upload one JPEG (body) to R2
 *
 *   GET  /api/manifest?e=&token=            -> PWA manifest for the event camera (no token check)
 *
 * Admin routes need  Authorization: Bearer <ADMIN_TOKEN>:
 *
 *   POST /api/admin/upload?e=<event>        -> replace guest list from CSV; returns guest_url
 *   GET  /api/admin/stats?e=<event>         -> counts + current guest_url
 *   POST /api/admin/rotate-token?e=<event>  -> new guest token (old QR codes stop working)
 *   GET  /api/admin/photos?e=&cursor=       -> newest-first page of photos
 *   GET or DELETE /api/admin/photo?e=&key=  -> one photo (download / remove)
 *
 * Static files in ./public are served by the assets binding; only /api/* reaches
 * this code (run_worker_first in wrangler.toml).
 */

import {
  MIN_QUERY_LEN, MAX_QUERY_TOKENS, MAX_UPLOAD_BYTES, GUEST_PATH_RE,
  normalizeName, normalizeEvent, parseGuestCsv, buildSearchSql,
  newGuestToken, safeEqual, guestUrl,
  MAX_PHOTO_BYTES, PHOTO_PAGE_SIZE, isJpeg, photoKey, cleanUploader, isEventPhotoKey, buildManifest,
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
// Photos (R2)
// --------------------------------------------------------------------------- //

async function uploadPhoto(request, env, event) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_PHOTO_BYTES) return json({ error: "photo too large (20 MB max)" }, 413);

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_PHOTO_BYTES) return json({ error: "photo too large (20 MB max)" }, 413);
  if (!isJpeg(bytes)) return json({ error: "only JPEG photos are accepted" }, 415);

  const key = photoKey(event);
  const takenAt = Number(request.headers.get("x-taken-at")) || Date.now();
  await env.PHOTOS.put(key, bytes, {
    httpMetadata: { contentType: "image/jpeg" },
    customMetadata: {
      uploader: cleanUploader(request.headers.get("x-uploader")),
      takenAt: new Date(takenAt).toISOString(),
      camera: { user: "front", library: "library" }[request.headers.get("x-camera")] || "back",
    },
  });
  return json({ ok: true, key, bytes: bytes.length }, 201);
}

async function listPhotos(env, event, cursor) {
  const res = await env.PHOTOS.list({
    prefix: `${event}/p/`, limit: PHOTO_PAGE_SIZE, cursor: cursor || undefined, include: ["customMetadata"],
  });
  return {
    photos: res.objects.map((o) => ({
      key: o.key,
      bytes: o.size,
      uploaded: o.uploaded,
      uploader: o.customMetadata?.uploader || null,
      takenAt: o.customMetadata?.takenAt || null,
      source: o.customMetadata?.camera || null,     // front | back | library
    })),
    cursor: res.truncated ? res.cursor : null,
  };
}

async function getPhoto(env, key) {
  const obj = await env.PHOTOS.get(key);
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

      // ---- PWA manifest with the event + token baked into start_url ----
      if (path === "/api/manifest" && method === "GET") {
        const tok = url.searchParams.get("token") || "";
        return new Response(JSON.stringify(buildManifest(event, /^[a-z0-9]{20}$/i.test(tok) ? tok.toLowerCase() : "")), {
          headers: { "content-type": "application/manifest+json", "cache-control": "no-store" },
        });
      }

      // ---- guest routes (token-gated) ----
      const isSearch = path === "/api/search" && method === "GET";
      const guestMatch = method === "GET" ? GUEST_PATH_RE.exec(path) : null;
      const isPhotoUpload = path === "/api/photos" && method === "POST";
      const isClientLog = path === "/api/log" && method === "POST";
      if (isSearch || guestMatch || isPhotoUpload || isClientLog) {
        const supplied = request.headers.get("x-guest-token") || url.searchParams.get("token");
        if (!(await checkGuest(db, event, supplied))) {
          return json({ error: "invalid or missing guest token" }, 403);
        }
        if (isPhotoUpload) return uploadPhoto(request, env, event);
        if (isClientLog) {
          // Phone-side errors (e.g. a photo that couldn't be saved), visible in the Worker's logs
          const text = (await request.text()).slice(0, 2000);
          console.warn(JSON.stringify({ clientError: text, event, ua: request.headers.get("user-agent") }));
          return new Response(null, { status: 204 });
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
        if (path === "/api/admin/photos" && method === "GET") {
          return json(await listPhotos(env, event, url.searchParams.get("cursor")));
        }
        if (path === "/api/admin/photo" && (method === "GET" || method === "DELETE")) {
          const key = url.searchParams.get("key");
          if (!isEventPhotoKey(event, key)) return json({ error: "bad photo key" }, 400);
          if (method === "DELETE") { await env.PHOTOS.delete(key); return json({ ok: true }); }
          return getPhoto(env, key);
        }
        if (path === "/api/admin/photos/delete" && method === "POST") {
          // Bulk delete: {"keys": [...]}, up to 1000 (R2's limit per call); all-or-nothing validation
          const body = await request.json().catch(() => null);
          const keys = Array.isArray(body?.keys) ? body.keys : null;
          if (!keys || !keys.length || keys.length > 1000) return json({ error: "send 1 to 1000 keys" }, 400);
          if (!keys.every((k) => isEventPhotoKey(event, k))) return json({ error: "bad photo key" }, 400);
          await env.PHOTOS.delete(keys);
          return json({ ok: true, deleted: keys.length });
        }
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
