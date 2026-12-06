/**
 * Admin sign-in. A "login" is either
 *   - an email address with a password (self-serve hosts: anyone can make an account), or
 *   - a mobile number in E.164 form (+15405551234) with a one-time code by text (invite-only).
 *
 *   POST /api/auth/signup  {email, password} -> makes an account and signs in (no events yet)
 *   POST /api/auth/login   {email, password} -> signs in; returns the user's events
 *
 *   POST /api/auth/start   {login}        -> texts a 6-digit code if the number is on any event's admin
 *                                           list. Same answer either way (no probing who's listed).
 *   POST /api/auth/verify  {login, code}  -> sets the session cookie; returns the user's events
 *   GET  /api/auth/me                     -> who's signed in, and their events
 *   POST /api/auth/logout                 -> ends this browser's session
 *   GET  /api/auth/account                -> what deleting this account would do to each event (see account.js)
 *   POST /api/auth/delete-account {password, confirm} -> deletes the account (email accounts: needs the password)
 *
 * Texts go through Twilio Verify, which makes, sends and checks the code itself; we only call it for
 * listed numbers, so strangers can't run up the bill. Secrets: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,
 * TWILIO_VERIFY_SID.
 *
 * The ADMIN_TOKEN secret (Authorization: Bearer) still works everywhere as the master key.
 */

import * as Account from "./account.js";

export const CODE_TTL_MS = 10 * 60e3;        // Twilio Verify's default code lifetime is also 10 minutes
export const CODE_MAX_ATTEMPTS = 5;
export const CODES_PER_LOGIN = 3;          // per 15 minutes
export const CODES_PER_IP = 10;            // per hour
export const SESSION_TTL_MS = 30 * 86400e3;
export const COOKIE = "admin_session";
export const PW_MIN = 10, PW_MAX = 200;
export const PW_ITER = 100_000;            // the most PBKDF2 iterations Workers allow
export const SIGNUPS_PER_IP = 5;           // per hour
export const FAILS_PER_LOGIN = 10;         // per 15 minutes
export const FAILS_PER_IP = 30;            // per hour
const TWILIO_LIVE = "twilio";              // login_codes.code_hash while Twilio holds a live code

/**
 * A mobile number in E.164 form, else null:
 * "+<country><number>", or a 10-digit US number (with or without a leading 1).
 */
export function normalizeLogin(value) {
  const p = String(value ?? "").trim().replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(p)) return p;
  if (/^[2-9]\d{9}$/.test(p)) return `+1${p}`;
  if (/^1[2-9]\d{9}$/.test(p)) return `+${p}`;
  return null;
}

/** A lowercased email address, else null. Deliberately loose: one @, a dot in the domain, no spaces. */
export function normalizeEmail(value) {
  const e = String(value ?? "").trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** Anyone who can be on an event's list: an email address or a mobile number. */
export const normalizeAccount = (value) => normalizeEmail(value) ?? normalizeLogin(value);

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

/** Keyed hash of a locally made code (local dev without Twilio only): a leaked table doesn't reveal codes (the key is the ADMIN_TOKEN secret). */
async function codeHash(env, login, code) {
  const key = await crypto.subtle.importKey("raw", enc.encode(`login-code:${env.ADMIN_TOKEN || ""}`),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${login}:${code}`)));
}

function sixDigits() {
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= 4_294_000_000);   // unbiased mod 1e6
  return String(buf[0] % 1_000_000).padStart(6, "0");
}

async function pbkdf2(password, saltHex, iterations) {
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

/** Constant-time compare of two equal-length hex strings. */
function sameHex(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const DUMMY_SALT = "00".repeat(16);

function newSessionToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function cookieValue(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

export const isLocal = (url) => ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
function sessionCookie(url, token, maxAgeSec) {
  const secure = isLocal(url) ? "" : "; Secure";   // wrangler dev is plain http
  return `${COOKIE}=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

/**
 * Is this the account's password? "ok", "wrong", or "limited" (too many wrong tries from this login or address).
 * Wrong tries are counted; the same work is done whether or not the account exists, so timing doesn't reveal it.
 */
async function checkPassword(db, login, password, ip, now) {
  const fails = await db.prepare(
    "SELECT (SELECT COUNT(*) FROM login_attempts WHERE login = ?1 AND at > ?2) AS byLogin, " +
    "(SELECT COUNT(*) FROM login_attempts WHERE ip = ?3 AND at > ?4) AS byIp",
  ).bind(login, now - 15 * 60e3, ip, now - 3600e3).first();
  if (fails.byLogin >= FAILS_PER_LOGIN || fails.byIp >= FAILS_PER_IP) return "limited";
  const acct = await db.prepare("SELECT pw_hash, pw_salt, pw_iter FROM accounts WHERE login = ?1").bind(login).first();
  const got = await pbkdf2(password, acct?.pw_salt ?? DUMMY_SALT, acct?.pw_iter ?? PW_ITER);
  if (acct && sameHex(got, acct.pw_hash)) return "ok";
  await db.batch([
    db.prepare("INSERT INTO login_attempts (login, ip, at) VALUES (?1, ?2, ?3)").bind(login, ip, now),
    db.prepare("DELETE FROM login_attempts WHERE at < ?1").bind(now - 86400e3),
  ]);
  return "wrong";
}

/** Start a session for login: a Response with the cookie set. */
async function signedIn(db, request, login, json, extra = {}) {
  const now = Date.now(), token = newSessionToken();
  await db.batch([
    db.prepare("INSERT INTO sessions (token_hash, login, created_at, expires_at, ua) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind(await sha256(token), login, now, now + SESSION_TTL_MS, (request.headers.get("user-agent") || "").slice(0, 200)),
    db.prepare("DELETE FROM sessions WHERE expires_at < ?1").bind(now),
  ]);
  const res = json({ ok: true, login, events: await eventsFor(db, login), ...extra });
  res.headers.append("set-cookie", sessionCookie(request.url, token, SESSION_TTL_MS / 1000));
  return res;
}

/** The signed-in login (email or mobile number) for this request, or null. */
export async function sessionLogin(request, db) {
  const token = cookieValue(request, COOKIE);
  if (!token || !/^[A-Za-z0-9_-]{40,64}$/.test(token)) return null;
  const row = await db.prepare("SELECT login, expires_at FROM sessions WHERE token_hash = ?1")
    .bind(await sha256(token)).first();
  return row && row.expires_at > Date.now() ? row.login : null;
}

/** Cookie-authenticated changes must come from this site (belt and braces on top of SameSite=Strict). */
export function sameOrigin(request) {
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin;
}

export async function eventsFor(db, login) {
  const { results } = await db.prepare(
    "SELECT a.event, a.role, e.title FROM admins a LEFT JOIN events e ON e.event = a.event WHERE a.login = ?1 ORDER BY a.event",
  ).bind(login).all();
  return results;
}

export async function roleFor(db, login, event) {
  const row = await db.prepare("SELECT role FROM admins WHERE login = ?1 AND event = ?2").bind(login, event).first();
  return row?.role ?? null;
}

// ---- Twilio Verify ----------------------------------------------------------------------------
const twilioReady = (env) => !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_VERIFY_SID);

/** POST to the Verify service. TWILIO_BASE (a stand-in server) is honoured only for local tests. */
async function twilio(env, request, path, form) {
  const base = env.TWILIO_BASE && isLocal(request.url) ? env.TWILIO_BASE : "https://verify.twilio.com";
  const r = await fetch(`${base}/v2/Services/${encodeURIComponent(env.TWILIO_VERIFY_SID)}/${path}`, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(form),
  });
  return { ok: r.ok, status: r.status, j: await r.json().catch(() => ({})) };
}

/**
 * Handle /api/auth/*. Returns a Response, or null if the path isn't an auth route.
 * json(payload, status) is the router's JSON helper.
 */
export async function handleAuth(request, env, url, json) {
  const db = env.DB;
  const route = `${request.method.toUpperCase()} ${url.pathname.replace(/\/+$/, "")}`;
  const now = Date.now();
  const ip = request.headers.get("cf-connecting-ip") || "local";
  const devEcho = env.DEV_CODE_ECHO === "1" && isLocal(request.url);

  switch (route) {
    case "POST /api/auth/start": {
      if (!sameOrigin(request)) return json({ error: "bad origin" }, 403);
      const body = await request.json().catch(() => null);
      const login = normalizeLogin(body?.login);
      if (!login) return json({ error: "Enter a mobile number. Numbers outside the US start with + and the country code." }, 400);
      const sent = { ok: true, message: "If that number can manage an event, a code is on its way by text." };

      // Rate limits (counted on every request, listed or not, so they reveal nothing)
      const perLogin = await db.prepare("SELECT COUNT(*) AS n FROM login_codes WHERE login = ?1 AND created_at > ?2")
        .bind(login, now - 15 * 60e3).first();
      const perIp = await db.prepare("SELECT COUNT(*) AS n FROM login_codes WHERE ip = ?1 AND created_at > ?2")
        .bind(ip, now - 3600e3).first();
      if (perLogin.n >= CODES_PER_LOGIN || perIp.n >= CODES_PER_IP) {
        return json({ error: "Too many codes requested. Wait a few minutes and try again." }, 429);
      }

      const listed = (await eventsFor(db, login)).length > 0;
      const viaTwilio = listed && twilioReady(env);
      if (listed && !viaTwilio && !devEcho) {
        console.error("auth: TWILIO_* secrets not configured");
        return json({ error: "Sign-in by text isn't set up yet. Use the admin token." }, 503);
      }
      // Local dev without Twilio: make our own code and hand it back (localhost only)
      const code = listed && !viaTwilio ? sixDigits() : null;
      const stored = !listed ? null : viaTwilio ? TWILIO_LIVE : await codeHash(env, login, code);
      // Older codes for this number stop working when a new one is sent
      await db.batch([
        db.prepare("UPDATE login_codes SET code_hash = NULL WHERE login = ?1").bind(login),
        db.prepare("INSERT INTO login_codes (login, channel, code_hash, created_at, expires_at, ip) VALUES (?1, 'sms', ?2, ?3, ?4, ?5)")
          .bind(login, stored, now, now + CODE_TTL_MS, ip),
      ]);
      if (!listed) return json(sent);
      if (!viaTwilio) return json({ ...sent, devCode: code });

      const r = await twilio(env, request, "Verifications", { To: login, Channel: "sms" });
      if (!r.ok) {
        // 60200 invalid number, 60203 too many sends to this number, 60410 number blocked for fraud
        console.error(JSON.stringify({ authSmsError: r.j?.code || r.status, to: login.slice(0, -4) + "****" }));
        return json({ error: "We couldn't text that number. Check it, or use the admin token." }, 502);
      }
      return json(sent);
    }

    case "POST /api/auth/verify": {
      if (!sameOrigin(request)) return json({ error: "bad origin" }, 403);
      const body = await request.json().catch(() => null);
      const login = normalizeLogin(body?.login);
      const code = String(body?.code ?? "").replace(/\D/g, "");
      const wrong = () => json({ error: "That code isn't right, or it has expired. Request a new one." }, 401);
      if (!login || code.length !== 6) return wrong();

      const row = await db.prepare("SELECT id, code_hash, expires_at, attempts FROM login_codes WHERE login = ?1 ORDER BY id DESC LIMIT 1")
        .bind(login).first();
      if (!row?.code_hash || row.expires_at < now || row.attempts >= CODE_MAX_ATTEMPTS) return wrong();

      let good;
      if (row.code_hash === TWILIO_LIVE) {
        if (!twilioReady(env)) return wrong();
        const r = await twilio(env, request, "VerificationCheck", { To: login, Code: code });
        // 404: Twilio has no pending code (expired, used, or too many tries)
        good = r.ok && r.j?.status === "approved";
        if (!r.ok && r.status !== 404) console.error(JSON.stringify({ authSmsCheckError: r.j?.code || r.status }));
      } else {
        good = row.code_hash === (await codeHash(env, login, code));
      }
      if (!good) {
        await db.prepare("UPDATE login_codes SET attempts = attempts + 1, code_hash = CASE WHEN attempts + 1 >= ?2 THEN NULL ELSE code_hash END WHERE id = ?1")
          .bind(row.id, CODE_MAX_ATTEMPTS).run();
        return wrong();
      }
      const events = await eventsFor(db, login);
      if (!events.length) return wrong();          // removed since the code was sent

      await db.batch([
        db.prepare("UPDATE login_codes SET code_hash = NULL WHERE id = ?1").bind(row.id),        // one use
        db.prepare("DELETE FROM login_codes WHERE created_at < ?1").bind(now - 7 * 86400e3),
      ]);
      return signedIn(db, request, login, json);
    }

    case "POST /api/auth/signup": {
      if (!sameOrigin(request)) return json({ error: "bad origin" }, 403);
      const body = await request.json().catch(() => null);
      const login = normalizeEmail(body?.email);
      const password = String(body?.password ?? "");
      if (!login) return json({ error: "Enter your email address." }, 400);
      if (password.length < PW_MIN || password.length > PW_MAX) return json({ error: `Use a password of at least ${PW_MIN} characters.` }, 400);
      const recent = await db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE ip = ?1 AND created_at > ?2").bind(ip, now - 3600e3).first();
      if (recent.n >= SIGNUPS_PER_IP) return json({ error: "Too many new accounts from here. Try again in an hour." }, 429);
      const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      const r = await db.prepare("INSERT OR IGNORE INTO accounts (login, pw_hash, pw_salt, pw_iter, created_at, ip) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .bind(login, await pbkdf2(password, salt, PW_ITER), salt, PW_ITER, now, ip).run();
      if (!r.meta.changes) return json({ error: "There's already an account for that email. Sign in instead." }, 409);
      return signedIn(db, request, login, json);
    }

    case "POST /api/auth/login": {
      if (!sameOrigin(request)) return json({ error: "bad origin" }, 403);
      const body = await request.json().catch(() => null);
      const login = normalizeEmail(body?.email);
      const password = String(body?.password ?? "");
      const wrong = () => json({ error: "That email and password don't match." }, 401);
      if (!login || !password || password.length > PW_MAX) return wrong();
      const check = await checkPassword(db, login, password, ip, now);
      if (check === "limited") return json({ error: "Too many tries. Wait a few minutes and try again." }, 429);
      if (check !== "ok") return wrong();
      return signedIn(db, request, login, json);
    }

    case "GET /api/auth/me": {
      const login = await sessionLogin(request, db);
      if (!login) return json({ signedIn: false }, 401);
      return json({ signedIn: true, login, events: await eventsFor(db, login) });
    }

    case "GET /api/auth/account": {
      const login = await sessionLogin(request, db);
      if (!login) return json({ error: "sign in first" }, 401);
      const mine = await db.prepare("SELECT 1 FROM accounts WHERE login = ?1").bind(login).first();
      // Only email accounts can be deleted here: mobile-number logins are added by an event's owner, who can remove them
      return json({ login, canDelete: !!mine, events: await Account.summary(db, login) });
    }

    case "POST /api/auth/delete-account": {
      if (!sameOrigin(request)) return json({ error: "bad origin" }, 403);
      const login = await sessionLogin(request, db);
      if (!login) return json({ error: "sign in first" }, 401);
      const body = await request.json().catch(() => null);
      if (!(await db.prepare("SELECT 1 FROM accounts WHERE login = ?1").bind(login).first())) {
        return json({ error: "This sign-in has no password to confirm with. Ask an event owner to remove you from their events." }, 400);
      }
      if (String(body?.confirm ?? "").trim().toLowerCase() !== login) return json({ error: "Type your email address to confirm." }, 400);
      const password = String(body?.password ?? "");
      if (!password || password.length > PW_MAX) return json({ error: "Enter your password." }, 401);
      const check = await checkPassword(db, login, password, ip, now);
      if (check === "limited") return json({ error: "Too many tries. Wait a few minutes and try again." }, 429);
      if (check !== "ok") return json({ error: "That password isn't right." }, 401);
      const res = await Account.remove(env, db, login);
      if (res.status === 200) res.headers.append("set-cookie", sessionCookie(request.url, "", 0));
      return res;
    }

    case "POST /api/auth/logout": {
      if (!sameOrigin(request)) return json({ error: "bad origin" }, 403);
      const token = cookieValue(request, COOKIE);
      if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(await sha256(token)).run();
      const res = json({ ok: true });
      res.headers.append("set-cookie", sessionCookie(request.url, "", 0));
      return res;
    }
  }
  return null;
}
