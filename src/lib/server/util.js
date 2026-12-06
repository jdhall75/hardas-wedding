/** Pure helpers for the seating finder Worker (no runtime bindings; unit-tested). */

/** A JSON response that is never cached and never sniffed as another type. */
export function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export const MIN_QUERY_LEN = 2;
export const MAX_SUGGESTIONS = 8;
export const MAX_QUERY_TOKENS = 4;
export const MAX_UPLOAD_BYTES = 1_000_000;
export const TOKEN_LEN = 20; // ~103 bits from [a-z0-9]: not guessable
export const TOKEN_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
export const EVENT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const GUEST_PATH_RE = /^\/api\/guest\/(\d+)$/;

/**
 * Fold a name into its searchable form.
 *   "  Mary-Kate  O'Brien " -> "mary kate obrien"
 *   "José Núñez"            -> "jose nunez"
 * Only letters, digits and single spaces survive, so the result is also safe
 * inside a LIKE pattern (no % or _).
 */
export function normalizeName(raw) {
  return String(raw ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")          // strip accents
    .toLowerCase()
    .replace(/[-_/]/g, " ")          // word separators -> space
    .replace(/[^\p{L}\p{N}\s]/gu, "") // drop apostrophes, periods, %, etc.
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
}

/** Validate an event slug; null if invalid. */
export function normalizeEvent(raw) {
  if (!raw) return null;
  const slug = String(raw).trim().toLowerCase();
  return EVENT_RE.test(slug) ? slug : null;
}

/** Minimal RFC 4180 CSV parser: quoted fields, "" escapes, CRLF/LF, embedded newlines. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** Header names we recognise for each column (lowercased, spaces/underscores/# folded). */
export const GUEST_COLUMNS = {
  guest: ["guest", "name", "guest name", "full name", "guests"],
  table: ["table", "table name", "table number", "table no", "tables"],
  seat: ["seat", "seat number", "seat no", "seats"],
  party: ["party", "party name", "group", "household", "family"],
};
/** Column order assumed when the file has no header row. */
export const GUEST_COLUMN_ORDER = ["guest", "table", "seat", "party"];

const foldHeader = (h) => h.trim().toLowerCase().replace(/[_#.]+/g, " ").replace(/\s+/g, " ").trim();
const columnFor = (h) => Object.keys(GUEST_COLUMNS).find((k) => GUEST_COLUMNS[k].includes(foldHeader(h)));

/**
 * Parse an uploaded guest CSV into rows plus human-readable errors.
 * With a header row (default), columns are found by name, in any order:
 *   Guest (or Name, or First Name + Last Name), Table, and optional Seat and Party.
 * Without one (hasHeader: false), columns are taken in order: Guest, Table, Seat, Party.
 * Extra columns are ignored.
 * @param {string} text
 * @param {{hasHeader?: boolean}} [opts]
 * @returns {{rows: Array<{displayName,searchKey,tableName,seat,party}>, errors: string[]}}
 */
/** Longest values a guest row may hold (a CSV cell or a field typed in the admin). */
export const GUEST_LIMITS = { name: 120, table: 80, seat: 20, party: 80 };

/**
 * Check and tidy one guest, the same way for a CSV line and for the admin's
 * add/edit form, so both follow one set of rules.
 * Returns { row } ready for the guests table, or { error } in plain words.
 */
export function guestRow({ name, table, seat, party } = {}) {
  const clean = (v) => String(v ?? "").trim().split(/\s+/).join(" ");   // trim and squash inner spaces
  name = clean(name); table = clean(table); seat = clean(seat); party = clean(party);
  if (!name) return { error: "missing name" };
  if (!table) return { error: `missing table for '${name}'` };
  for (const [field, value] of Object.entries({ name, table, seat, party })) {
    if (value.length > GUEST_LIMITS[field]) {
      return { error: `${field} for '${name.slice(0, 40)}' is too long (${GUEST_LIMITS[field]} characters max)` };
    }
  }
  const searchKey = normalizeName(name);
  if (!searchKey) return { error: `name '${name}' has no searchable characters` };
  return { row: { displayName: name, searchKey, tableName: table, seat, party } };
}

export function parseGuestCsv(text, { hasHeader = true } = {}) {
  const all = parseCsv(String(text).replace(/^\uFEFF/, "")); // strip Excel BOM
  if (!all.length || all[0].every((h) => !h.trim())) {
    return { rows: [], errors: [hasHeader ? "file is empty or has no header row" : "file is empty"] };
  }

  // Column index for each field; first/last name only arrive by header
  const at = {};
  let first = -1, last = -1, body;
  if (hasHeader) {
    all[0].forEach((h, i) => {
      const k = columnFor(h);
      if (k && at[k] === undefined) at[k] = i;
      if (foldHeader(h) === "first name") first = i;
      if (foldHeader(h) === "last name") last = i;
    });
    const splitNames = at.guest === undefined && first >= 0 && last >= 0;
    const missing = ["guest", "table"].filter((c) => at[c] === undefined && !(c === "guest" && splitNames));
    if (missing.length) {
      return { rows: [], errors: [
        `missing column(s): ${missing.join(", ")} (found: ${all[0].map((h) => h.trim()).join(", ")}). ` +
        "Name them Guest, Table, Seat, Party, or untick \"My file has a header row\" if the first row is a guest."] };
    }
    if (!splitNames) first = last = -1;
    body = all.slice(1);
  } else {
    // A first row of column names is easy to miss: say so rather than loading "Guest" as a guest
    if (all[0].some((h) => columnFor(h))) {
      return { rows: [], errors: [
        `the first row looks like column names (${all[0].map((h) => h.trim()).join(", ")}). ` +
        "Tick \"My file has a header row\" and upload again."] };
    }
    GUEST_COLUMN_ORDER.forEach((k, i) => { at[k] = i; });
    body = all;
  }
  const lineOffset = hasHeader ? 2 : 1;

  const rows = [], errors = [], seen = new Map();
  body.forEach((rec, idx) => {
    const lineNo = idx + lineOffset;
    const cell = (i) => (i >= 0 && i !== undefined ? (rec[i] ?? "").trim() : "");
    const get = (k) => cell(at[k]);

    const name = first >= 0 ? [cell(first), cell(last)].filter(Boolean).join(" ") : get("guest");
    const table = get("table");

    if (!name && !table) return; // blank line
    const { row, error } = guestRow({ name, table, seat: get("seat"), party: get("party") });
    if (error) return errors.push(`line ${lineNo}: ${error}`);
    if (seen.has(row.searchKey)) {
      return errors.push(
        `line ${lineNo}: duplicate name '${name}' (first seen on line ${seen.get(row.searchKey)}); ` +
        "add a middle initial or suffix to tell them apart");
    }
    seen.set(row.searchKey, lineNo);
    rows.push(row);
  });

  if (!rows.length && !errors.length) errors.push("no guest rows found");
  return { rows, errors };
}

/**
 * Query where every typed word prefix-matches some word of the name, any order:
 * "jo sm" matches "John Smith". ?1 is the event.
 */
export function buildSearchSql(tokens, { allLists = false, limit = MAX_SUGGESTIONS } = {}) {
  // ?1 = event, ?2 = function id (ignored with allLists), ?3.. = name tokens
  const clauses = [], params = [];
  for (const tok of tokens) {
    const a = params.length + 3;
    clauses.push(`(p.search_key LIKE ?${a} OR p.search_key LIKE ?${a + 1})`);
    params.push(`${tok}%`, `% ${tok}%`);
  }
  const sql =
    "SELECT p.id, p.name AS display_name, t.name AS table_name FROM seats s JOIN people p ON p.id = s.person_id " +
    "JOIN seating_tables t ON t.id = s.table_id " +
    `WHERE s.event = ?1 AND ${allLists ? "?2 = ?2" : "s.function_id = ?2"} AND ${clauses.join(" AND ")} ` +
    "ORDER BY (p.search_key LIKE ?3) DESC, p.name " + // names *starting* with first word rank first
    `LIMIT ${limit}`;
  return { sql, params };
}

/** Random lowercase-alphanumeric token, unbiased (rejection sampling). */
export function newGuestToken() {
  const out = [];
  const buf = new Uint8Array(64);
  while (out.length < TOKEN_LEN) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 252 && out.length < TOKEN_LEN) out.push(TOKEN_ALPHABET[b % 36]); // 252 = 7*36
    }
  }
  return out.join("");
}

/** Constant-time string compare. */
export function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export const guestUrl = (origin, event, token) => `${origin}/?e=${event}&token=${token}`;


// ---- photos ------------------------------------------------------------------

export const MAX_PHOTO_BYTES = 20 * 1024 * 1024;   // a 12 MP JPEG is ~3-6 MB
export const PHOTO_PAGE_SIZE = 60;
const REV_BASE = 9_999_999_999_999;                  // ms; keys sort newest-first

/** True if the bytes start with a JPEG SOI marker (FF D8 FF). */
export function isJpeg(bytes) {
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * R2 key for a new photo. Reverse timestamp so a plain prefix listing returns
 * newest first:  <event>/p/<13-digit reverse ms>-<rand>.jpg
 */
export function photoKey(event, now = Date.now(), rand = newGuestToken().slice(0, 6)) {
  return `${event}/p/${String(REV_BASE - now).padStart(13, "0")}-${rand}.jpg`;
}

/** Photographer name from the guest (optional): plain text, 40 chars max. */
export function cleanUploader(raw) {
  return String(raw ?? "").replace(/[^\p{L}\p{N} .'\-&]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40);
}

/** A key the admin asked for must belong to that event's photo prefix. */
export function isEventPhotoKey(event, key) {
  return typeof key === "string" && key.startsWith(`${event}/p/`) && /^[a-z0-9-]+\/p\/\d{13}-[a-z0-9]{6}\.jpg$/.test(key);
}

/** PWA manifest whose start_url carries the event + token (iOS home-screen apps have their own storage). */
export function buildManifest(event, token, { title, hosts } = {}) {
  const q = `?e=${encodeURIComponent(event)}` + (token ? `&token=${encodeURIComponent(token)}` : "");
  const who = hosts || title;
  return {
    name: `${title || who || "Event"} · Camera`,
    short_name: who && who.length <= 12 ? who : "Event Camera",
    description: `Take photos at the event and share them with ${who || "the hosts"}.`,
    id: "/camera",
    start_url: `/camera${q}`,
    scope: "/",
    display: "fullscreen",
    display_override: ["fullscreen", "standalone"],
    orientation: "portrait",
    background_color: "#000000",
    theme_color: "#2f4a34",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}

// ---- functions (the days/events of a multi-day wedding) -------------------------

export const MAX_FUNCTIONS = 20;
export const GALLERY_OPEN_DAYS = 30;          // guest gallery stays up this long after the last function

/** Validate an admin's {name, startsAt, seating}. startsAt: ms or an ISO string with a zone. */
export function parseFunctionInput(body) {
  const name = String(body?.name ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 60);
  const t = typeof body?.startsAt === "number" ? body.startsAt : Date.parse(body?.startsAt ?? "");
  const errors = [];
  if (!name) errors.push("name is required");
  if (!Number.isFinite(t) || t < Date.UTC(2020, 0) || t > Date.UTC(2100, 0)) errors.push("a valid start date and time is required");
  // Optional end: blank means the default window (DEFAULT_FUNCTION_HOURS)
  let endsAt = null;
  const e = body?.endsAt;
  if (e !== undefined && e !== null && e !== "") {
    endsAt = typeof e === "number" ? e : Date.parse(e);
    if (!Number.isFinite(endsAt) || endsAt <= t) errors.push("the end must be after the start");
    else if (endsAt - t > 48 * 3600e3) errors.push("a function can run at most 48 hours");
  }
  return { errors, value: { name, startsAt: t, endsAt, seating: body?.seating ? 1 : 0, inviteOnly: body?.inviteOnly ? 1 : 0 } };
}

/** How long a function's photo window lasts when no end time is set. */
export const DEFAULT_FUNCTION_HOURS = 6;

/** [from, to) in ms: a function's photo window. From its start to its end (default
 *  DEFAULT_FUNCTION_HOURS later), cut short if the next function starts first. fns sorted by startsAt. */
export function functionWindow(fns, i) {
  const f = fns[i];
  const end = f.endsAt ?? f.startsAt + DEFAULT_FUNCTION_HOURS * 3600e3;
  return { from: f.startsAt, to: i + 1 < fns.length ? Math.min(end, fns[i + 1].startsAt) : end };
}

/** The function whose photo window holds moment t, or null (an Unsorted photo). */
export function functionTaken(fns, t) {
  for (let i = fns.length - 1; i >= 0; i--) {
    const w = functionWindow(fns, i);
    if (t >= w.from && t < w.to) return fns[i];
  }
  return null;
}

/** Which function a moment belongs to: the last one that started at or before it
 *  (anything before the first function counts as the first). fns sorted by startsAt. */
export function functionAt(fns, t) {
  if (!fns.length) return null;
  let cur = fns[0];
  for (const f of fns) if (f.startsAt <= t) cur = f;
  return cur;
}

/** [from, to) in ms for one function's photos (see functionWindow), or null if unknown. */
export function functionRange(fns, id) {
  const i = fns.findIndex((f) => f.id === id);
  return i < 0 ? null : functionWindow(fns, i);
}

/** Small preview stored next to each photo: <event>/t/<same name>. */
export const thumbKeyFor = (key) => key.replace("/p/", "/t/");

/** An IANA time zone name the runtime knows (e.g. "America/Los_Angeles"), or null. */
export function cleanTimeZone(tz) {
  if (typeof tz !== "string" || !tz || tz.length > 64) return null;
  try { return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone; }
  catch { return null; }
}
