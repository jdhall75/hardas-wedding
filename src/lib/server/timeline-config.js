// The timeline settings the owner of Hostlane can tune (the "super admin"), and the read-only copy
// hosts' screens use to build their plan.
//
//   GET    /api/timeline-config     -> {config, custom}              public, for hosts' plans: the timing rules and invitation
//                                                                    styles (with days each takes), but NOT the printers: hosts never see who prints
//   GET    /api/super/whoami        -> {ok: true}                    checks the owner's token
//   GET    /api/super/timeline      -> {config, defaults, custom, updatedAt}
//   PUT    /api/super/timeline      -> body: the config; checked by cleanTimelineConfig(), then saved
//   DELETE /api/super/timeline      -> back to the built-in defaults
//
// /api/super/* needs  Authorization: Bearer <SUPER_ADMIN_TOKEN>. That secret is set in the
// Cloudflare dashboard (never in git or chat) and is separate from ADMIN_TOKEN, so the owner's
// settings are out of reach of every host. If it isn't set, the routes refuse everyone.
// Wrong guesses are counted per IP (the same table the sign-in uses) and slow down after 10.
import { json, safeEqual } from "./util.js";
import { DEFAULT_CONFIG, cleanTimelineConfig, resolveConfig, publicConfig } from "#shared/timeline.js";

const MAX_BODY = 64 * 1024;
const FAILS_PER_IP = 10;            // wrong tokens per 15 minutes

/** The saved config (filled in from the defaults), or the defaults when nothing's saved. */
export async function load(db) {
  const row = await db.prepare("SELECT json, updated_at FROM timeline_config WHERE id = 1").first();
  if (!row) return { config: resolveConfig(undefined), custom: false, updatedAt: null };
  let saved = null;
  try { saved = JSON.parse(row.json); } catch { /* a damaged row falls back to the defaults */ }
  return { config: resolveConfig(saved), custom: true, updatedAt: row.updated_at };
}

/** Null if the request carries the owner's token, else the Response to send back. */
async function checkSuper(request, db, env) {
  const expected = env.SUPER_ADMIN_TOKEN;
  if (!expected) return json({ error: "The super admin isn't set up on this server." }, 503);   // fail closed
  const ip = request.headers.get("cf-connecting-ip") || "local";
  const now = Date.now();
  const header = request.headers.get("authorization") ?? "";
  const supplied = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  const fails = await db.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE login = 'super' AND ip = ?1 AND at > ?2").bind(ip, now - 15 * 60e3).first();
  if (fails.n >= FAILS_PER_IP) return json({ error: "Too many tries. Wait a few minutes and try again." }, 429);
  if (supplied && safeEqual(supplied, expected)) return null;
  await db.batch([
    db.prepare("INSERT INTO login_attempts (login, ip, at) VALUES ('super', ?1, ?2)").bind(ip, now),
    db.prepare("DELETE FROM login_attempts WHERE at < ?1").bind(now - 86400e3),
  ]);
  return json({ error: "unauthorized" }, 401);
}

/** Handles the timeline routes; returns null for any other path. */
export async function handle(request, db, env, method, path) {
  if (method === "GET" && path === "/api/timeline-config") {
    const { config, custom } = await load(db);
    return json({ config: publicConfig(config), custom });
  }
  if (!path.startsWith("/api/super/")) return null;

  const denied = await checkSuper(request, db, env);
  if (denied) return denied;

  switch (`${method} ${path}`) {
    case "GET /api/super/whoami": return json({ ok: true });
    case "GET /api/super/timeline": {
      const cur = await load(db);
      return json({ ...cur, defaults: DEFAULT_CONFIG });
    }
    case "PUT /api/super/timeline": {
      const text = await request.text();
      if (text.length > MAX_BODY) return json({ error: "That's too big." }, 413);
      let raw = null;
      try { raw = JSON.parse(text); } catch { /* handled below */ }
      const { config, error } = cleanTimelineConfig(raw);
      if (error) return json({ error }, 400);
      const now = Date.now();
      await db.prepare(
        "INSERT INTO timeline_config (id, json, updated_at) VALUES (1, ?1, ?2) ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
      ).bind(JSON.stringify(config), now).run();
      return json({ config, custom: true, updatedAt: now, defaults: DEFAULT_CONFIG });
    }
    case "DELETE /api/super/timeline": {
      await db.prepare("DELETE FROM timeline_config WHERE id = 1").run();
      return json({ config: resolveConfig(undefined), custom: false, updatedAt: null, defaults: DEFAULT_CONFIG });
    }
  }
  return json({ error: "not found" }, 404);
}
