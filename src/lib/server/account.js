// Deleting an account: what it would do, and doing it.
//
//   GET  /api/auth/account         -> {login, canDelete, events: [{event, title, role, outcome, ...}]}
//   POST /api/auth/delete-account  {password, confirm: <your email>} -> deletes the account
//
// (both routes live in auth.js, which checks the password; this file holds the rules and the deleting.)
//
// For each event the account belongs to, one of three things happens:
//   leave   the account is removed from the event's team; the event carries on (the account was only an
//           admin, or another owner remains)
//   delete  the account is the event's only member, so the event goes too: its guests, RSVPs, seats,
//           tables, schedule, email history and every photo in storage
//   blocked the account is the only owner but others are on the team. Deleting would take the event away
//           from them, so it's refused until someone else is made an owner (or the others are removed).
// Nothing is deleted at all if any event is blocked.
import { json } from "./util.js";

/** What deleting this login would do to each of its events. */
export async function summary(db, login) {
  const { results } = await db.prepare(
    "SELECT a.event, a.role, e.title, " +
    "(SELECT COUNT(*) FROM admins o WHERE o.event = a.event AND o.role = 'owner' AND o.login != ?1) AS otherOwners, " +
    "(SELECT COUNT(*) FROM admins o WHERE o.event = a.event AND o.login != ?1) AS others, " +
    "(SELECT COUNT(*) FROM households h WHERE h.event = a.event) AS households, " +
    "(SELECT COUNT(*) FROM people p WHERE p.event = a.event) AS people, " +
    "(SELECT COUNT(*) FROM photos p WHERE p.event = a.event) AS photos " +
    "FROM admins a LEFT JOIN events e ON e.event = a.event WHERE a.login = ?1 ORDER BY a.event",
  ).bind(login).all();
  return results.map((r) => ({
    event: r.event, title: r.title ?? null, role: r.role,
    outcome: r.role !== "owner" || r.otherOwners > 0 ? "leave" : r.others > 0 ? "blocked" : "delete",
    households: r.households, people: r.people, photos: r.photos,
  }));
}

/** Every object stored for an event (photos and their thumbnails live under "<event>/"). */
async function deleteStoredPhotos(env, event) {
  let cursor;
  for (let page = 0; page < 200; page++) {      // 200 pages of 1000: far more than an event holds
    const list = await env.PHOTOS.list({ prefix: `${event}/`, limit: 1000, cursor });
    if (list.objects.length) await env.PHOTOS.delete(list.objects.map((o) => o.key));
    if (!list.truncated) return;
    cursor = list.cursor;
  }
  throw new Error(`too many stored files to delete for ${event}`);
}

/** The statements that remove one event and everything in it. Order matters: seats point at tables. */
const eventStatements = (db, event) => [
  db.prepare("DELETE FROM email_log WHERE event = ?1").bind(event),
  db.prepare("DELETE FROM households WHERE event = ?1").bind(event),     // their people, answers and seats follow
  db.prepare("DELETE FROM seats WHERE event = ?1").bind(event),
  db.prepare("DELETE FROM seating_tables WHERE event = ?1").bind(event),
  db.prepare("DELETE FROM functions WHERE event = ?1").bind(event),
  db.prepare("DELETE FROM photos WHERE event = ?1").bind(event),
  db.prepare("DELETE FROM client_errors WHERE event = ?1").bind(event),
  db.prepare("DELETE FROM admins WHERE event = ?1").bind(event),
  db.prepare("DELETE FROM events WHERE event = ?1").bind(event),
];

/**
 * Delete the account `login`. The caller has already checked who is asking (their password).
 * Returns a Response: 409 with the blocking events, or {ok, deleted, left} once it's done.
 */
export async function remove(env, db, login) {
  const events = await summary(db, login);
  const blocked = events.filter((e) => e.outcome === "blocked");
  if (blocked.length) {
    return json({
      error: `You're the only owner of ${blocked.map((e) => e.title || e.event).join(", ")}, and other people are on ${blocked.length === 1 ? "its" : "their"} team. ` +
             "Make someone else an owner, or remove them, then try again.",
      blocked: blocked.map((e) => ({ event: e.event, title: e.title })),
    }, 409);
  }
  const doomed = events.filter((e) => e.outcome === "delete");
  // Stored photos first: if that fails nothing else has changed, and the person can try again
  for (const e of doomed) await deleteStoredPhotos(env, e.event);
  await db.batch([
    ...doomed.flatMap((e) => eventStatements(db, e.event)),
    db.prepare("DELETE FROM admins WHERE login = ?1").bind(login),
    db.prepare("DELETE FROM sessions WHERE login = ?1").bind(login),
    db.prepare("DELETE FROM login_attempts WHERE login = ?1").bind(login),
    db.prepare("DELETE FROM accounts WHERE login = ?1").bind(login),
  ]);
  return json({
    ok: true,
    deleted: doomed.map((e) => ({ event: e.event, title: e.title })),
    left: events.filter((e) => e.outcome === "leave").map((e) => ({ event: e.event, title: e.title })),
  });
}
