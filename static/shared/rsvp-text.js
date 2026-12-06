// How an RSVP answer reads, for the household's confirmation and the hosts' list.
// The one copy of this logic: the Svelte RSVP page imports it as "#shared/rsvp-text.js",
// the admin page with import("/shared/rsvp-text.js").
//
// attending: {<functionId>: true|false|1|0}; functions: [{id, name}] in schedule order
// (an event with no schedule has one, id 0).

/** "A, B and C" */
export function andList(items) {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * One person's answer in words:
 *   "Coming" / "Can't make it"                       (one question)
 *   "Coming to everything" / "Coming to Sangeet and Wedding" / "Can't make it"
 *   "No answer yet"                                   (nothing recorded)
 */
export function answerText(attending, functions) {
  const a = attending ?? {};
  if (!functions.some((f) => a[f.id] !== undefined)) return "No answer yet";
  const yes = functions.filter((f) => a[f.id] === true || a[f.id] === 1);
  if (!yes.length) return "Can't make it";
  if (functions.length === 1) return "Coming";
  if (yes.length === functions.length) return "Coming to everything";
  return `Coming to ${andList(yes.map((f) => f.name))}`;
}

/** Is this person coming to anything? (meals and dietary needs only matter then) */
export const isComing = (attending) => Object.values(attending ?? {}).some((v) => v === true || v === 1);

/**
 * The functions one household is asked about on its RSVP: every function open to all,
 * plus the invite-only ones it's invited to. With no schedule at all, the one stand-in
 * question {id: 0, name: "the event"}. The server (rsvps.js) and the admin use this same rule.
 * functions: [{id, name, inviteOnly}], invitedTo: [functionId, …]
 */
export function askedFor(functions, invitedTo = []) {
  if (!functions.length) return [{ id: 0, name: "the event", startsAt: null, endsAt: null }];
  return functions.filter((f) => !f.inviteOnly || invitedTo.includes(f.id));
}
