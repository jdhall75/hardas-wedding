/**
 * The invite list: pure helpers (no bindings; unit-tested in tests/helpers.test.js).
 *
 *   cleanHousehold(body)    one household from the admin form -> { household } or { error }
 *   parseInviteCsv(text)    an uploaded invite list -> { households, errors }
 *   householdsCsv(rows)     households -> a CSV for printers, label makers and mail merge
 *
 * A household is who one invitation is addressed to: a name ("The Rao Family"),
 * the people in it, and how to reach them (email, phone, mailing address).
 */
import { normalizeName, parseCsv } from "./util.js";

/** Longest value each field may hold. */
export const HOUSEHOLD_LIMITS = {
  name: 120, person: 120, email: 254, phone: 30,
  address1: 100, address2: 100, city: 60, region: 60, postal: 20, country: 60,
};
export const MAX_PEOPLE_PER_HOUSEHOLD = 20;
export const MAX_PLUS_ONES = 10;
export const MAX_HOUSEHOLDS = 2000;
/** The contact fields, in the order forms and exports show them. */
export const CONTACT_FIELDS = ["email", "phone", "address1", "address2", "city", "region", "postal", "country"];

const squash = (v) => String(v ?? "").trim().split(/\s+/).join(" ");   // trim, single spaces
// Deliberately loose: something@something.something, no spaces. The real check is whether mail arrives.
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9+().\- ]*$/;

/**
 * Check and tidy one household. `people` is a list of names (strings), in order.
 * Empty contact fields become "" (stored as NULL by the caller if it likes).
 * @returns {{household: object} | {error: string}}
 */
export function cleanHousehold(body = {}) {
  const h = { name: squash(body.name) };
  for (const f of CONTACT_FIELDS) h[f] = squash(body[f]);
  h.email = h.email.toLowerCase();

  const names = (Array.isArray(body.people) ? body.people : []).map(squash).filter(Boolean);
  if (!names.length) return { error: "add at least one guest's name" };
  if (names.length > MAX_PEOPLE_PER_HOUSEHOLD) return { error: `at most ${MAX_PEOPLE_PER_HOUSEHOLD} guests per household` };
  if (!h.name) h.name = names.join(" & ");   // "Asha Rao & Vikram Rao" when no household name is given
  h.nameKey = normalizeName(h.name);
  if (!h.nameKey) return { error: `household name '${h.name}' has no letters or digits` };

  const seen = new Set();
  h.people = [];
  for (const name of names) {
    const key = normalizeName(name);
    if (!key) return { error: `name '${name}' has no letters or digits` };
    if (name.length > HOUSEHOLD_LIMITS.person) return { error: `name '${name.slice(0, 40)}…' is too long` };
    if (seen.has(key)) return { error: `'${name}' is listed twice` };
    seen.add(key);
    h.people.push({ name, searchKey: key });
  }

  for (const f of ["name", ...CONTACT_FIELDS]) {
    if (h[f].length > HOUSEHOLD_LIMITS[f]) return { error: `${label(f)} is too long (${HOUSEHOLD_LIMITS[f]} characters max)` };
  }
  if (h.email && !EMAIL_RE.test(h.email)) return { error: `'${h.email}' doesn't look like an email address` };
  if (!PHONE_RE.test(h.phone)) return { error: "phone can only have digits, spaces and + ( ) - ." };

  const plus = body.plusOnes === undefined || body.plusOnes === "" ? 0 : Number(body.plusOnes);
  if (!Number.isInteger(plus) || plus < 0 || plus > MAX_PLUS_ONES) return { error: `plus-ones must be a whole number from 0 to ${MAX_PLUS_ONES}` };
  h.plusOnes = plus;
  return { household: h };
}

const LABELS = { address1: "address line 1", address2: "address line 2", region: "state / province", postal: "ZIP / postal code" };
const label = (f) => LABELS[f] ?? f;

// ---- CSV import ---------------------------------------------------------------------

/** Header names recognised for each invite-list column (folded: lower case, single spaces). */
export const INVITE_COLUMNS = {
  guest: ["guest", "name", "guest name", "full name", "guests"],
  first: ["first name", "first", "given name"],
  last: ["last name", "last", "surname", "family name"],
  household: ["household", "party", "party name", "family", "group", "household name", "invitation", "addressed to", "envelope name"],
  email: ["email", "e mail", "email address", "e mail address"],
  phone: ["phone", "phone number", "mobile", "cell", "telephone"],
  address1: ["address", "address 1", "address line 1", "street", "street address", "address1", "mailing address"],
  address2: ["address 2", "address line 2", "apt", "suite", "unit", "address2", "apt suite"],
  city: ["city", "town", "city town"],
  region: ["state", "province", "region", "county", "state province", "st"],
  postal: ["zip", "zip code", "postal code", "postcode", "post code", "zipcode"],
  country: ["country"],
  plusOnes: ["plus ones", "plus one", "plus 1", "+1", "+1s", "guests allowed extra", "extra guests"],
  invitedTo: ["invited to", "also invited to", "functions", "events", "invite only"],
};
const fold = (h) => String(h).trim().toLowerCase().replace(/[_#.\-/]+/g, " ").replace(/\s+/g, " ").trim();
const columnOf = (h) => Object.keys(INVITE_COLUMNS).find((k) => INVITE_COLUMNS[k].includes(fold(h)));

/**
 * Parse an invite list. One row per guest; rows with the same Household are one
 * household. A guest with no Household is a household of one. Contact details can be
 * on any of a household's rows: the first non-empty value wins. "Invited to" lists
 * invite-only functions by name ("Mehndi; Haldi"), returned as names in invitedTo.
 * @returns {{households: object[], errors: string[]}}  households as cleanHousehold() returns them
 */
export function parseInviteCsv(text) {
  const all = parseCsv(String(text).replace(/^﻿/, ""));
  if (!all.length || all[0].every((c) => !c.trim())) return { households: [], errors: ["file is empty"] };

  const at = {};
  all[0].forEach((h, i) => { const k = columnOf(h); if (k && at[k] === undefined) at[k] = i; });
  const hasName = at.guest !== undefined || (at.first !== undefined && at.last !== undefined);
  if (!hasName) {
    return { households: [], errors: [
      `can't find a name column (found: ${all[0].map((h) => h.trim()).join(", ")}). ` +
      "Use Guest (or First Name and Last Name), plus Household, Email and address columns."] };
  }

  const groups = new Map(), errors = [];
  all.slice(1).forEach((rec, idx) => {
    const line = idx + 2;
    const get = (k) => (at[k] === undefined ? "" : squash(rec[at[k]]));
    const name = at.guest !== undefined ? get("guest") : [get("first"), get("last")].filter(Boolean).join(" ");
    if (!name) {
      if (rec.some((c) => c.trim())) errors.push(`line ${line}: missing name`);
      return;
    }
    const hhName = get("household") || name;
    const key = normalizeName(hhName);
    if (!key) return errors.push(`line ${line}: household '${hhName}' has no letters or digits`);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { name: hhName, people: [], lines: [], plusOnes: "", invitedTo: new Set() }));
    g.people.push(name); g.lines.push(line);
    // "Invited to": invite-only function names, separated by ; or , (any row of the household counts)
    for (const f of get("invitedTo").split(/[;,]/).map(squash).filter(Boolean)) g.invitedTo.add(f);
    for (const f of [...CONTACT_FIELDS, "plusOnes"]) if (!g[f] && get(f)) g[f] = get(f);
  });

  const households = [], seen = new Map();
  for (const g of groups.values()) {
    const { household, error } = cleanHousehold(g);
    if (error) { errors.push(`line ${g.lines[0]} (${g.name}): ${error}`); continue; }
    household.invitedTo = [...g.invitedTo];   // function names; the import matches them to the schedule
    for (const [i, p] of household.people.entries()) {
      if (seen.has(p.searchKey)) {
        errors.push(`line ${g.lines[i]}: '${p.name}' is already in ${seen.get(p.searchKey)}; add a middle initial or suffix to tell them apart`);
      }
      seen.set(p.searchKey, household.name);
    }
    households.push(household);
  }
  if (households.length > MAX_HOUSEHOLDS) errors.push(`at most ${MAX_HOUSEHOLDS} households per event`);
  if (!households.length && !errors.length) errors.push("no guests found");
  return { households, errors };
}

// ---- CSV export ---------------------------------------------------------------------

/**
 * Quote one CSV cell. Spreadsheet apps run a cell starting with = + - @ as a formula,
 * so such cells get a leading apostrophe (a guest list is not a place for code to run).
 */
export function csvCell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One row per household, with headers that label makers and printers recognise. */
export function householdsCsv(households, origin = "") {
  const head = ["Household", "Guests", "Email", "Phone", "Address 1", "Address 2", "City", "State", "ZIP", "Country", "Plus-ones", "RSVP link"];
  const rows = households.map((h) => [
    h.name, h.people.map((p) => p.name).join(" & "),
    h.email, h.phone, h.address1, h.address2, h.city, h.region, h.postal, h.country, h.plusOnes,
    origin && h.rsvpToken ? `${origin}/r/${h.rsvpToken}` : "",   // for printed cards: a mail merge or printer can turn it into a QR code
  ]);
  return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
