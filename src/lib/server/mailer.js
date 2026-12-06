// Sending invitations and reminders by email, and the log of what went out.
// The message wording is in email.js; this file talks to D1 and the send_email binding.
//
//   GET/PUT /api/admin/email-settings?e=     -> {subject, message, replyTo, from, ready}
//   POST    /api/admin/emails/preview?e=     {kind, id?}   -> {to, subject, text, html} (nothing sent)
//   POST    /api/admin/emails/test?e=        {kind, to}    -> send one sample to the hosts themselves
//   POST    /api/admin/emails/send?e=        {kind, ids, resend?} -> send to up to SEND_BATCH households
//
// The admin page sends in batches of SEND_BATCH and loops, so a big list shows progress and
// a Cloudflare limit stops the run cleanly. Each household's attempts are in email_log;
// an invitation already sent isn't sent again unless the hosts ask (resend).
import { json } from "./util.js";
import { isLocal } from "./auth.js";
import { EMAIL_RE } from "./invites.js";
import { rsvpClosed } from "./rsvp.js";
import { KINDS, cleanEmailSettings, composeEmail, defaultSubject, sendError } from "./email.js";
import { whenText, dayText } from "#shared/event-text.js";
import { resolveTheme } from "#shared/themes.js";
import { themeOf } from "./theme.js";

export const SEND_BATCH = 25;
const FROM_DEFAULT = "invites@hostlane.app";

/** The address invitations come from: EMAIL_FROM (wrangler var) or invites@hostlane.app. */
const fromAddress = (env) => env.EMAIL_FROM || FROM_DEFAULT;

async function eventRow(db, event) {
  const [e, f] = await Promise.all([
    db.prepare("SELECT title, hosts, tz, rsvp_deadline, email_subject, email_message, reply_to, theme, theme_accent FROM events WHERE event = ?1").bind(event).first(),
    db.prepare("SELECT MIN(starts_at) AS first FROM functions WHERE event = ?1").bind(event).first(),
  ]);
  return { ...(e ?? {}), first: f?.first ?? null };
}

const settingsOf = (e) => ({ subject: e.email_subject ?? null, message: e.email_message ?? null, replyTo: e.reply_to ?? null });

export async function getSettings(db, env, event) {
  const e = await eventRow(db, event);
  return {
    ...settingsOf(e),
    defaultSubject: defaultSubject("invite", e.title),
    from: fromAddress(env),
    ready: !!(env.EMAIL || env.EMAIL_SINK),   // false: the Worker has no send_email binding
  };
}

export async function putSettings(request, db, env, event) {
  const { settings, error } = cleanEmailSettings(await request.json().catch(() => null) ?? {});
  if (error) return json({ error }, 400);
  const r = await db.prepare("UPDATE events SET email_subject = ?2, email_message = ?3, reply_to = ?4 WHERE event = ?1")
    .bind(event, settings.subject, settings.message, settings.replyTo).run();
  if (!r.meta.changes) return json({ error: "Name the event first (Event details)." }, 400);
  return json(await getSettings(db, env, event));
}

/** One household's email (or a sample one when h is null). */
function build(kind, e, h, origin) {
  return composeEmail({
    kind,
    event: { title: e.title, hosts: e.hosts },
    theme: resolveTheme(themeOf(e).theme, e.theme_accent),   // the event's look, in email form
    household: h?.name ?? "Sample Household",
    settings: settingsOf(e),
    rsvpUrl: `${origin}/r/${h?.rsvp_token ?? "sample-link"}`,
    when: e.first ? whenText(e.first, e.tz) : null,
    replyBy: e.rsvp_deadline ? dayText(e.rsvp_deadline) : null,
  });
}

/**
 * Hand one message to Cloudflare. EMAIL_SINK (a stand-in server) is used only by the local
 * tests. Returns {messageId} or {code, message}: it never throws.
 */
async function deliver(request, env, e, to, msg) {
  const message = {
    to, subject: msg.subject, text: msg.text, html: msg.html,
    from: { email: fromAddress(env), name: (e.hosts || e.title || "Hostlane").slice(0, 80) },
    ...(e.reply_to ? { replyTo: e.reply_to } : {}),
  };
  try {
    if (env.EMAIL_SINK && isLocal(request.url)) {
      const r = await fetch(env.EMAIL_SINK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message) });
      const j = await r.json();
      return r.ok ? { messageId: j.messageId } : { code: j.code, message: j.message };
    }
    if (!env.EMAIL) return { code: "E_NOT_CONFIGURED", message: "no send_email binding" };
    const res = await env.EMAIL.send(message);
    return { messageId: res.messageId };
  } catch (err) {
    console.log("email send failed", err?.code, err?.message);
    return { code: err?.code ?? "E_UNKNOWN", message: String(err?.message ?? err) };
  }
}

const kindOf = (body) => (KINDS.includes(body?.kind) ? body.kind : null);

export async function preview(request, db, event, origin) {
  const body = await request.json().catch(() => null);
  const kind = kindOf(body);
  if (!kind) return json({ error: "kind must be invite or reminder" }, 400);
  const e = await eventRow(db, event);
  const h = body?.id
    ? await db.prepare("SELECT id, name, email, rsvp_token FROM households WHERE event = ?1 AND id = ?2").bind(event, body.id).first()
    : await db.prepare("SELECT id, name, email, rsvp_token FROM households WHERE event = ?1 AND email IS NOT NULL ORDER BY name LIMIT 1").bind(event).first();
  return json({ to: h?.email ?? null, ...build(kind, e, h, origin) });
}

/** A sample to the hosts' own address, so they see it in a real inbox first. Not logged. */
export async function test(request, db, env, event, origin) {
  const body = await request.json().catch(() => null);
  const kind = kindOf(body);
  const to = String(body?.to ?? "").trim().toLowerCase();
  if (!kind) return json({ error: "kind must be invite or reminder" }, 400);
  if (!EMAIL_RE.test(to)) return json({ error: "Enter the address to send the test to." }, 400);
  const e = await eventRow(db, event);
  const r = await deliver(request, env, e, to, build(kind, e, null, origin));
  if (r.code) return json({ error: sendError(r.code).text, code: r.code }, 502);
  return json({ ok: true, to });
}

/**
 * Send to some households (ids, at most SEND_BATCH). Each is checked again here:
 * it needs an email; an invite goes once (unless resend); a reminder only to households
 * that haven't replied, while replies are open. Stops at the first error that would hit
 * every message (a Cloudflare limit, sending not set up).
 * @returns {{results: {id, status: "sent"|"failed"|"skipped", reason?}[], stopped: string|null, households?}}
 */
export async function send(request, db, env, event, origin) {
  const body = await request.json().catch(() => null);
  const kind = kindOf(body);
  if (!kind) return json({ error: "kind must be invite or reminder" }, 400);
  const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.map(Number).filter(Number.isInteger))] : [];
  if (!ids.length) return json({ error: "no households chosen" }, 400);
  if (ids.length > SEND_BATCH) return json({ error: `send at most ${SEND_BATCH} at a time` }, 400);

  const e = await eventRow(db, event);
  if (kind === "reminder" && rsvpClosed(e.rsvp_deadline, e.tz)) return json({ error: "Replies are closed, so there's nothing to remind people about." }, 400);
  const { results: hs } = await db.prepare(
    `SELECT h.id, h.name, h.email, h.rsvp_token, h.rsvp_at,
            EXISTS (SELECT 1 FROM email_log l WHERE l.household_id = h.id AND l.kind = 'invite' AND l.status = 'sent') AS invited
     FROM households h WHERE h.event = ?1 AND h.id IN (${ids.map(() => "?").join(",")})`,
  ).bind(event, ...ids).all();
  const byId = new Map(hs.map((h) => [h.id, h]));

  const results = [];
  let stopped = null;
  for (const id of ids) {
    const h = byId.get(id);
    const skip = (reason) => results.push({ id, status: "skipped", reason });
    if (stopped) { skip("not sent: stopped"); continue; }
    if (!h) { skip("not on this event's list"); continue; }
    if (!h.email) { skip("no email address"); continue; }
    if (kind === "invite" && h.invited && !body.resend) { skip("already invited"); continue; }
    if (kind === "reminder" && h.rsvp_at) { skip("already replied"); continue; }

    const r = await deliver(request, env, e, h.email, build(kind, e, h, origin));
    await db.prepare("INSERT INTO email_log (event, household_id, kind, to_email, status, error, message_id, sent_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
      .bind(event, id, kind, h.email, r.code ? "failed" : "sent", r.code ?? null, r.messageId ?? null, Date.now()).run();
    if (!r.code) { results.push({ id, status: "sent" }); continue; }
    const why = sendError(r.code);
    results.push({ id, status: "failed", reason: why.text });
    if (why.stop) stopped = why.text;
  }
  return json({ results, stopped });
}

/** Per household: when the last invite and reminder went, and the last failure since then. */
export async function summaries(db, event) {
  const { results } = await db.prepare(
    "SELECT household_id, kind, status, error, sent_at FROM email_log WHERE event = ?1 ORDER BY sent_at",
  ).bind(event).all();
  const out = new Map();
  for (const r of results) {
    const s = out.get(r.household_id) ?? { invite: null, reminder: null, failed: null };
    if (r.status === "sent") { s[r.kind] = r.sent_at; s.failed = null; }
    else s.failed = { kind: r.kind, at: r.sent_at, reason: sendError(r.error).text };
    out.set(r.household_id, s);
  }
  return out;
}
