// Invitation and reminder emails: the settings and the message itself. Pure: no D1, no
// sending (mailer.js does that), so the wording is easy to test.
import { EMAIL_RE } from "./invites.js";

export const EMAIL_LIMITS = { subject: 150, message: 2000 };
export const KINDS = ["invite", "reminder"];

/** Hostlane's wording when the hosts haven't written their own. */
export function defaultSubject(kind, title) {
  const name = title || "our celebration";
  return kind === "reminder" ? `Reminder: please reply for ${name}` : `You're invited: ${name}`;
}

/**
 * The hosts' email settings from the admin form: {subject, message, replyTo}, all optional.
 * @returns {{settings: {subject: string|null, message: string|null, replyTo: string|null}} | {error: string}}
 */
export function cleanEmailSettings(body) {
  const text = (v) => String(v ?? "").replace(/\r\n?/g, "\n").trim();
  const subject = text(body?.subject).replace(/\s+/g, " ");
  const message = text(body?.message).replace(/\n{3,}/g, "\n\n");
  const replyTo = text(body?.replyTo).toLowerCase();
  if (subject.length > EMAIL_LIMITS.subject) return { error: `Keep the subject under ${EMAIL_LIMITS.subject} characters.` };
  if (message.length > EMAIL_LIMITS.message) return { error: `Keep the message under ${EMAIL_LIMITS.message} characters.` };
  if (replyTo && !EMAIL_RE.test(replyTo)) return { error: `'${replyTo}' doesn't look like an email address.` };
  return { settings: { subject: subject || null, message: message || null, replyTo: replyTo || null } };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * One household's email.
 * @param {object} o
 * @param {"invite"|"reminder"} o.kind
 * @param {{title?: string|null, hosts?: string|null}} o.event
 * @param {string} o.household     the household's name ("The Rao Family")
 * @param {{subject?: string|null, message?: string|null}} o.settings
 * @param {string} o.rsvpUrl       their personal link
 * @param {string|null} o.when     "Sat, Jun 5, 6:00 PM" (first function), or null
 * @param {string|null} o.replyBy  "June 1" (reply-by day), or null
 * @returns {{subject: string, text: string, html: string}}
 */
export function composeEmail({ kind, event, household, settings, rsvpUrl, when, replyBy }) {
  const title = event.title || "Our celebration";
  const subject = kind === "invite" && settings.subject ? settings.subject : defaultSubject(kind, event.title);
  const lead = kind === "reminder"
    ? `We haven't had your reply yet for ${title}. It only takes a minute.`
    : `You're invited to ${title}.`;
  const note = kind === "invite" && settings.message ? settings.message.split("\n\n") : [];
  const details = [when && `When: ${when}`, replyBy && `Please reply by ${replyBy}.`].filter(Boolean);
  const signoff = event.hosts ? `With love,\n${event.hosts}` : "";

  const text = [
    `Dear ${household},`, lead, ...note, ...details,
    `Reply here (this link is just for your household):\n${rsvpUrl}`,
    signoff,
  ].filter(Boolean).join("\n\n") + "\n";

  const p = (s, style = "") => `<p style="margin:0 0 16px;${style}">${esc(s).replace(/\n/g, "<br>")}</p>`;
  const html = `<!doctype html><html><body style="margin:0;background:#faf7f0;">
<div style="max-width:520px;margin:0 auto;padding:32px 24px;font-family:Georgia,'Times New Roman',serif;font-size:17px;line-height:1.5;color:#2b2b2b;">
${p(`Dear ${household},`)}
${p(lead)}
${note.map((n) => p(n)).join("\n")}
${details.map((d) => p(d)).join("\n")}
<p style="margin:24px 0;"><a href="${esc(rsvpUrl)}" style="display:inline-block;padding:12px 24px;background:#2f4a36;color:#ffffff;text-decoration:none;font-family:Arial,sans-serif;font-size:16px;">${kind === "reminder" ? "Reply now" : "RSVP"}</a></p>
${p("Or open this link (it's just for your household):", "font-size:14px;color:#555;")}
${p(rsvpUrl, "font-size:14px;word-break:break-all;")}
${signoff ? p(signoff, "margin-top:24px;") : ""}
</div></body></html>`;
  return { subject, text, html };
}

/** What a Cloudflare error code means for the hosts, and whether to stop the whole run. */
export function sendError(code) {
  const stop = { stop: true };
  switch (code) {
    case "E_DAILY_LIMIT_EXCEEDED": return { ...stop, text: "Cloudflare's daily sending limit is reached. Send the rest tomorrow: the ones already sent won't go twice." };
    case "E_RATE_LIMIT_EXCEEDED": return { ...stop, text: "Sending too fast for Cloudflare. Wait a minute and send again: the ones already sent won't go twice." };
    case "E_SENDER_DOMAIN_NOT_CONFIGURED":
    case "E_SENDER_DOMAIN_NOT_AVAILABLE":
    case "E_SENDER_NOT_VERIFIED":
    case "E_NOT_CONFIGURED": return { ...stop, text: "Email sending isn't set up yet. In Cloudflare: Email Service → Email Sending → Onboard Domain." };
    case "E_EMAIL_SENDING_NOT_READY": return { ...stop, text: "Cloudflare isn't ready to send from this domain yet (DNS can take up to a day). Try again later." };
    case "E_ACCOUNT_SUSPENDED": return { ...stop, text: "Cloudflare has paused sending for this account. Check the Cloudflare dashboard." };
    case "E_RECIPIENT_SUPPRESSED": return { stop: false, text: "This address bounced or marked mail as spam before. Check it with the guest." };
    case "E_RECIPIENT_NOT_ALLOWED":
    case "E_VALIDATION_ERROR": return { stop: false, text: "Cloudflare refused this address. Check it for typos." };
    default: return { stop: false, text: "The email couldn't be sent. Try again later." };
  }
}
