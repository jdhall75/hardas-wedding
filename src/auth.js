/**
 * Admin sign-in (invite-only) with a one-time code sent by email or text message.
 *
 * A "login" is a lowercased email address or an E.164 phone number (+15405551234).
 *
 *   POST /api/auth/start   {login}        -> sends a 6-digit code if the login is on any event's admin
 *                                           list. Same answer either way (no probing who's listed).
 *   POST /api/auth/verify  {login, code}  -> sets the session cookie; returns the user's events
 *   GET  /api/auth/me                     -> who's signed in, and their events
 *   POST /api/auth/logout                 -> ends this browser's session
 *
 * Email goes out through the Cloudflare Email Service binding (env.EMAIL).
 * Texts go through Twilio Verify, which makes, sends and checks the code itself; we only call it for
 * listed numbers, so strangers can't run up the bill. Secrets: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,
 * TWILIO_VERIFY_SID.
 *
 * The ADMIN_TOKEN secret (Authorization: Bearer) still works everywhere as the master key.
 */

export const CODE_TTL_MS = 10 * 60e3;        // Twilio Verify's default code lifetime is also 10 minutes
export const CODE_MAX_ATTEMPTS = 5;
export const CODES_PER_LOGIN = 3;          // per 15 minutes
export const CODES_PER_IP = 10;            // per hour
export const SESSION_TTL_MS = 30 * 86400e3;
export const COOKIE = "admin_session";
const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$/;
const TWILIO_LIVE = "twilio";              // login_codes.code_hash while Twilio holds a live code

/**
 * An email address (lowercased) or a phone number in E.164 form, else null.
 * Phone numbers: "+<country><number>", or a 10-digit US number (with or without a leading 1).
 */
export function normalizeLogin(value) {
  const v = String(value ?? "").trim();
  if (v.includes("@")) {
    const e = v.toLowerCase();
    return EMAIL_RE.test(e) && e.length <= 254 ? e : null;
  }
  const p = v.replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(p)) return p;
  if (/^[2-9]\d{9}$/.test(p)) return `+1${p}`;
  if (/^1[2-9]\d{9}$/.test(p)) return `+${p}`;
  return null;
}
export const isPhone = (login) => typeof login === "string" && login.startsWith("+");

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

/** Keyed hash of an emailed code: a leaked table doesn't reveal codes (the key is the ADMIN_TOKEN secret). */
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

const isLocal = (url) => ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
function sessionCookie(url, token, maxAgeSec) {
  const secure = isLocal(url) ? "" : "; Secure";   // wrangler dev is plain http
  return `${COOKIE}=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

/** The signed-in login (email or phone) for this request, or null. */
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
  const { results } = await db.prepare("SELECT event, role FROM admins WHERE login = ?1 ORDER BY event").bind(login).all();
  return results;
}

export async function roleFor(db, login, event) {
  const row = await db.prepare("SELECT role FROM admins WHERE login = ?1 AND event = ?2").bind(login, event).first();
  return row?.role ?? null;
}

function codeEmail(code, origin) {
  const site = new URL(origin).host;
  return {
    subject: `${code} is your sign-in code`,
    text: `Your sign-in code for the wedding admin page (${site}) is:\n\n    ${code}\n\n` +
          "It works for 10 minutes. If you didn't ask for it, you can ignore this email.\n",
    html: `<div style="font-family:Georgia,serif;color:#1f3324;max-width:28rem">
      <p>Your sign-in code for the wedding admin page (${site}) is:</p>
      <p style="font-size:32px;letter-spacing:6px;font-weight:bold;margin:16px 0">${code}</p>
      <p>It works for 10 minutes. If you didn't ask for it, you can ignore this email.</p></div>`,
  };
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
      if (!login) return json({ error: "Enter an email address or a mobile number." }, 400);
      const sms = isPhone(login);
      const sent = { ok: true, channel: sms ? "sms" : "email",
        message: sms ? "If that number can manage an event, a code is on its way by text."
                     : "If that address can manage an event, a code is on its way." };

      // Rate limits (counted on every request, listed or not, so they reveal nothing)
      const perLogin = await db.prepare("SELECT COUNT(*) AS n FROM login_codes WHERE login = ?1 AND created_at > ?2")
        .bind(login, now - 15 * 60e3).first();
      const perIp = await db.prepare("SELECT COUNT(*) AS n FROM login_codes WHERE ip = ?1 AND created_at > ?2")
        .bind(ip, now - 3600e3).first();
      if (perLogin.n >= CODES_PER_LOGIN || perIp.n >= CODES_PER_IP) {
        return json({ error: "Too many codes requested. Wait a few minutes and try again." }, 429);
      }

      const listed = (await eventsFor(db, login)).length > 0;
      // Texts go through Twilio when it's set up; in local dev without it, fall back to our own code
      const viaTwilio = sms && listed && twilioReady(env);
      const code = viaTwilio ? null : sixDigits();
      const stored = !listed ? null : viaTwilio ? TWILIO_LIVE : await codeHash(env, login, code);
      // Older codes for this login stop working when a new one is sent
      await db.batch([
        db.prepare("UPDATE login_codes SET code_hash = NULL WHERE login = ?1").bind(login),
        db.prepare("INSERT INTO login_codes (login, channel, code_hash, created_at, expires_at, ip) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
          .bind(login, sms ? "sms" : "email", stored, now, now + CODE_TTL_MS, ip),
      ]);
      if (!listed) return json(sent);

      if (viaTwilio) {
        const r = await twilio(env, request, "Verifications", { To: login, Channel: "sms" });
        if (!r.ok) {
          // 60200 invalid number, 60203 too many sends to this number, 60410 number blocked for fraud
          console.error(JSON.stringify({ authSmsError: r.j?.code || r.status, to: login.slice(0, -4) + "****" }));
          return json({ error: "We couldn't text that number. Check it, or use the admin token." }, 502);
        }
        return json(sent);
      }

      // Local testing only: wrangler dev can't deliver mail or texts, so hand the code back
      if (devEcho) return json({ ...sent, devCode: code });

      if (sms) {
        console.error("auth: TWILIO_* secrets not configured");
        return json({ error: "Sign-in by text isn't set up yet. Use your email or the admin token." }, 503);
      }
      if (!env.EMAIL || !env.EMAIL_FROM) {
        console.error("auth: EMAIL binding or EMAIL_FROM not configured");
        return json({ error: "Sign-in by email isn't set up yet. Use the admin token." }, 503);
      }
      try {
        await env.EMAIL.send({ to: login, from: { email: env.EMAIL_FROM, name: "Wedding admin" }, ...codeEmail(code, url.origin) });
      } catch (err) {
        // E_RECIPIENT_PLAN_RESTRICTED: on the free plan the address must be verified in Email Routing
        console.error(JSON.stringify({ authEmailError: err?.code || String(err), to: login }));
        return json({ error: "We couldn't send the email. Ask the event owner to check this address is verified in Cloudflare." }, 502);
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

      const token = newSessionToken();
      await db.batch([
        db.prepare("UPDATE login_codes SET code_hash = NULL WHERE id = ?1").bind(row.id),        // one use
        db.prepare("INSERT INTO sessions (token_hash, login, created_at, expires_at, ua) VALUES (?1, ?2, ?3, ?4, ?5)")
          .bind(await sha256(token), login, now, now + SESSION_TTL_MS, (request.headers.get("user-agent") || "").slice(0, 200)),
        db.prepare("DELETE FROM sessions WHERE expires_at < ?1").bind(now),
        db.prepare("DELETE FROM login_codes WHERE created_at < ?1").bind(now - 7 * 86400e3),
      ]);
      const res = json({ ok: true, login, events });
      res.headers.append("set-cookie", sessionCookie(request.url, token, SESSION_TTL_MS / 1000));
      return res;
    }

    case "GET /api/auth/me": {
      const login = await sessionLogin(request, db);
      if (!login) return json({ signedIn: false }, 401);
      return json({ signedIn: true, login, events: await eventsFor(db, login) });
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
