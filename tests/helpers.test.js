// Unit tests for pure helpers.  Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeName, normalizeEvent, parseCsv, parseGuestCsv, newGuestToken, safeEqual, TOKEN_LEN,
  parseFunctionInput, functionWindow, functionTaken, cleanTimeZone,
} from "../src/lib/server/util.js";
// public/exif.js is a classic browser script: run it and take the global it defines
const EventTime = new Function(`${readFileSync(new URL("../static/event-time.js", import.meta.url), "utf8")}; return EventTime;`)();
const Exif = new Function(`${readFileSync(new URL("../static/exif.js", import.meta.url), "utf8")}; return Exif;`)();

test("normalizeName", () => {
  const cases = [
    ["  Mary-Kate  O'Brien ", "mary kate obrien"],
    ["José Núñez", "jose nunez"],
    ["Dr. J.R. Smith Jr.", "dr jr smith jr"],
    ["100%_evil", "100 evil"],
    ["Zoë", "zoe"],
    ["王小明", "王小明"],
    ["", ""],
  ];
  for (const [raw, want] of cases) assert.equal(normalizeName(raw), want, raw);
});

test("normalizeEvent", () => {
  assert.equal(normalizeEvent("Deanna-Rohan"), "deanna-rohan");
  assert.equal(normalizeEvent("bad slug"), null);
  assert.equal(normalizeEvent(""), null);
  assert.equal(normalizeEvent("-leading"), null);
});

test("parseCsv handles quotes, commas, CRLF", () => {
  assert.deepEqual(parseCsv('a,b\r\n"Smith, Jr.","say ""hi"""\n'), [["a", "b"], ["Smith, Jr.", 'say "hi"']]);
});

test("parseGuestCsv reports row errors", () => {
  const { rows, errors } = parseGuestCsv("name,table\nA B,1\n,2\nC D,\na b,3\n");
  assert.equal(rows.length, 1);
  assert.ok(errors.some((e) => e.includes("missing name")));
  assert.ok(errors.some((e) => e.includes("missing table")));
  assert.ok(errors.some((e) => e.includes("duplicate")));
});

test("parseGuestCsv bad header", () => {
  assert.match(parseGuestCsv("guest,seat\nA,1\n").errors[0], /missing column\(s\): table/);
});

test("parseGuestCsv first/last columns + BOM", () => {
  const { rows, errors } = parseGuestCsv("﻿First Name,Last Name,Table\nJane,Doe,5\n");
  assert.deepEqual(errors, []);
  assert.equal(rows[0].displayName, "Jane Doe");
  assert.equal(rows[0].tableName, "5");
});

test("newGuestToken", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const t = newGuestToken();
    assert.equal(t.length, TOKEN_LEN);
    assert.match(t, /^[a-z0-9]+$/);
    seen.add(t);
  }
  assert.equal(seen.size, 200);
});

test("safeEqual", () => {
  assert.ok(safeEqual("abc", "abc"));
  assert.ok(!safeEqual("abc", "abd"));
  assert.ok(!safeEqual("abc", "abcd"));
  assert.ok(!safeEqual("", "a"));
});

test("parseGuestCsv: Guest/Table/Seat/Party headers in any order, with common variants", () => {
  const a = parseGuestCsv("Party,Guest,Table,Seat\nPatel family,Asha Patel,Table 3,4\n");
  assert.deepEqual(a.errors, []);
  assert.deepEqual(a.rows[0], { displayName: "Asha Patel", searchKey: "asha patel", tableName: "Table 3", seat: "4", party: "Patel family" });
  const b = parseGuestCsv("Guest Name,Table #,Seat_No,Household,Notes\nBo Lee,7,,Lees,vegetarian\n");
  assert.deepEqual([b.rows[0].tableName, b.rows[0].seat, b.rows[0].party], ["7", "", "Lees"]);
  assert.deepEqual(parseGuestCsv("Name,Table\nAl Day,1\n").rows.map((r) => r.displayName), ["Al Day"]);   // old header still works
});

test("parseGuestCsv: no header row means Guest, Table, Seat, Party in order", () => {
  const { rows, errors } = parseGuestCsv("Asha Patel,3,,Patel family\nBo Lee,7\n", { hasHeader: false });
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.map((r) => [r.displayName, r.tableName, r.seat, r.party]), [["Asha Patel", "3", "", "Patel family"], ["Bo Lee", "7", "", ""]]);
  assert.match(parseGuestCsv("A B,\n", { hasHeader: false }).errors[0], /line 1: missing table/);
  // Header row left in by mistake: refuse rather than load a guest called "Guest"
  assert.match(parseGuestCsv("Guest,Table\nA B,1\n", { hasHeader: false }).errors[0], /looks like column names/);
  // Header box ticked but the first row is a guest: say how to fix it
  assert.match(parseGuestCsv("A B,1\n").errors[0], /untick/);
});

test("function photo windows: end time, 6-hour default, cut short by the next function", () => {
  const H = 3600e3, t = Date.UTC(2026, 11, 11, 18);
  const fns = [
    { id: 1, startsAt: t, endsAt: t + 3 * H },
    { id: 2, startsAt: t + 4 * H, endsAt: null },     // next starts at +8h, sooner than 6h? no: 4+6=10 > 8
    { id: 3, startsAt: t + 8 * H, endsAt: null },
  ];
  assert.deepEqual(functionWindow(fns, 0), { from: t, to: t + 3 * H });
  assert.deepEqual(functionWindow(fns, 1), { from: t + 4 * H, to: t + 8 * H });
  assert.deepEqual(functionWindow(fns, 2), { from: t + 8 * H, to: t + 14 * H });
  assert.equal(functionTaken(fns, t - 1), null);
  assert.equal(functionTaken(fns, t)?.id, 1);
  assert.equal(functionTaken(fns, t + 3.5 * H), null);
  assert.equal(functionTaken(fns, t + 7.9 * H)?.id, 2);
  assert.equal(functionTaken(fns, t + 13 * H)?.id, 3);
  assert.equal(functionTaken(fns, t + 14 * H), null);
  assert.equal(functionTaken([], t), null);
});

test("parseFunctionInput: optional end, after the start, at most 48 hours", () => {
  const t = Date.UTC(2026, 11, 11, 18);
  assert.equal(parseFunctionInput({ name: "A", startsAt: t }).value.endsAt, null);
  assert.equal(parseFunctionInput({ name: "A", startsAt: t, endsAt: "" }).value.endsAt, null);
  assert.equal(parseFunctionInput({ name: "A", startsAt: t, endsAt: t + 1 }).value.endsAt, t + 1);
  assert.match(parseFunctionInput({ name: "A", startsAt: t, endsAt: t }).errors.join(), /after the start/);
  assert.match(parseFunctionInput({ name: "A", startsAt: t, endsAt: t + 49 * 3600e3 }).errors.join(), /48 hours/);
});

/** A minimal JPEG with an EXIF block holding DateTimeOriginal (+ optional offset). */
function exifJpeg(date, offset, le = true) {
  const entries = [[0x9003, date], ...(offset ? [[0x9011, offset]] : [])];
  const tiff = [], u16 = (n) => (le ? [n & 255, n >> 8] : [n >> 8, n & 255]);
  const u32 = (n) => (le ? [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24] : [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  // header, IFD0 at 8 with one entry (ExifIFD pointer), Exif IFD after it, strings after that
  const exifIfd = 8 + 2 + 12 + 4;
  let strAt = exifIfd + 2 + entries.length * 12 + 4;
  tiff.push(...(le ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8));
  tiff.push(...u16(1), ...u16(0x8769), ...u16(4), ...u32(1), ...u32(exifIfd), ...u32(0));
  tiff.push(...u16(entries.length));
  const strings = [];
  for (const [tag, text] of entries) {
    const bytes = [...Buffer.from(text + "\0", "latin1")];
    tiff.push(...u16(tag), ...u16(2), ...u32(bytes.length), ...u32(strAt));
    strings.push(...bytes); strAt += bytes.length;
  }
  tiff.push(...u32(0), ...strings);
  const app1 = [...Buffer.from("Exif\0\0", "latin1"), ...tiff];
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, (app1.length + 2) >> 8, (app1.length + 2) & 255, ...app1, 0xff, 0xda, 0, 2]);
}

test("EXIF capture date for library photos", () => {
  assert.equal(Exif.takenAt(exifJpeg("2026:12:12 19:30:05", "-05:00")), Date.UTC(2026, 11, 13, 0, 30, 5));
  assert.equal(Exif.takenAt(exifJpeg("2026:12:12 19:30:05", "+05:30", false)), Date.UTC(2026, 11, 12, 14, 0, 5));
  assert.equal(Exif.takenAt(exifJpeg("2026:12:12 19:30:05")), new Date(2026, 11, 12, 19, 30, 5).getTime());
  assert.equal(Exif.takenAt(exifJpeg("0000:00:00 00:00:00")), null);
  assert.equal(Exif.takenAt(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2])), null);   // no EXIF
  assert.equal(Exif.takenAt(new Uint8Array([1, 2, 3, 4])), null);                       // not a JPEG
  assert.equal(Exif.takenAt(exifJpeg("2026:12:12 19:30:05").slice(0, 40)), null);      // cut short
});

test("event time zone: valid names only; times shown and typed in the event's zone", () => {
  assert.equal(cleanTimeZone("America/Los_Angeles"), "America/Los_Angeles");
  assert.equal(cleanTimeZone("Mars/Olympus"), null);
  assert.equal(cleanTimeZone(""), null);
  const LA = "America/Los_Angeles", NY = "America/New_York";
  const mehndi = Date.UTC(2026, 11, 10, 15, 0);                 // 7:00am Pacific, 10:00am Eastern
  assert.equal(EventTime.toInput(mehndi, LA), "2026-12-10T07:00");
  assert.equal(EventTime.toInput(mehndi, NY), "2026-12-10T10:00");
  assert.equal(EventTime.fromInput("2026-12-10T07:00", LA), mehndi);
  assert.equal(EventTime.fromInput("2026-12-10T10:00", NY), mehndi);
  assert.ok(Number.isNaN(EventTime.fromInput("", LA)));
  assert.match(EventTime.format(mehndi, LA, { hour: "numeric", minute: "2-digit" }), /7:00/);
  // late evening Pacific is already the next day in UTC
  assert.ok(EventTime.sameDay(Date.UTC(2026, 11, 13, 19, 30), Date.UTC(2026, 11, 14, 5, 30), LA));
  assert.ok(!EventTime.sameDay(Date.UTC(2026, 11, 13, 19, 30), Date.UTC(2026, 11, 14, 5, 30), NY));
  // across the March DST change
  assert.equal(EventTime.fromInput("2027-03-14T12:00", LA), Date.UTC(2027, 2, 14, 19, 0));
  assert.equal(EventTime.zoneName(LA), "Pacific Time");
});

test("every browser script parses", async () => {
  const { readdirSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  for (const f of readdirSync("static").filter((f) => f.endsWith(".js")))
    execFileSync(process.execPath, ["--check", `static/${f}`]);
});

// ---- invite list (src/lib/server/invites.js) ----
import { cleanHousehold, parseInviteCsv, householdsCsv, csvCell } from "../src/lib/server/invites.js";

test("cleanHousehold: tidies, names the household from its people, checks email/phone/plus-ones", () => {
  const { household: h } = cleanHousehold({ people: [" Asha  Rao ", "", "Vikram Rao"], email: " Asha@Example.COM ", city: " Marshall " });
  assert.equal(h.name, "Asha Rao & Vikram Rao");
  assert.deepEqual(h.people.map((p) => p.name), ["Asha Rao", "Vikram Rao"]);
  assert.equal(h.email, "asha@example.com");
  assert.equal(h.city, "Marshall");
  assert.equal(h.plusOnes, 0);
  assert.match(cleanHousehold({ people: [] }).error, /at least one/);
  assert.match(cleanHousehold({ people: ["A B", "a  b"] }).error, /listed twice/);
  assert.match(cleanHousehold({ people: ["A B"], email: "not-an-email" }).error, /email/);
  assert.match(cleanHousehold({ people: ["A B"], phone: "call me" }).error, /phone/);
  assert.match(cleanHousehold({ people: ["A B"], plusOnes: 11 }).error, /plus-ones/);
  assert.match(cleanHousehold({ people: ["A B"], postal: "1".repeat(21) }).error, /ZIP/);
  assert.equal(cleanHousehold({ people: ["A B"], plusOnes: "2" }).household.plusOnes, 2);
});

test("parseInviteCsv: groups by household, first non-empty contact wins, header variants", () => {
  const csv = "﻿First Name,Last Name,Household,E-mail,Street Address,Apt,City,State,ZIP Code,+1\n" +
    "Asha,Rao,The Rao Family,asha@example.com,12 Elm St,,Marshall,VA,20115,1\n" +
    "Vikram,Rao,The Rao Family,,,Apt 2,,,,\n" +
    "Jen,Park,,jen@example.com,\"1 Main St, Unit 4\",,Austin,TX,78701,\n\n";
  const { households, errors } = parseInviteCsv(csv);
  assert.deepEqual(errors, []);
  assert.deepEqual(households.map((h) => [h.name, h.people.map((p) => p.name)]),
    [["The Rao Family", ["Asha Rao", "Vikram Rao"]], ["Jen Park", ["Jen Park"]]]);
  const rao = households[0];
  assert.deepEqual([rao.email, rao.address1, rao.address2, rao.city, rao.region, rao.postal, rao.plusOnes],
    ["asha@example.com", "12 Elm St", "Apt 2", "Marshall", "VA", "20115", 1]);
  assert.equal(households[1].address1, "1 Main St, Unit 4");
});

test("parseInviteCsv: reports missing names, bad emails and the same person twice", () => {
  assert.match(parseInviteCsv("Table,Seat\n1,2\n").errors[0], /name column/);
  const { errors } = parseInviteCsv("Guest,Household,Email\nA B,X,a@b.co\n,X,\nA B,Y,\nC D,Z,nope\n");
  assert.ok(errors.some((e) => /line 3: missing name/.test(e)), errors.join("; "));
  assert.ok(errors.some((e) => /'A B' is already in X/.test(e)), errors.join("; "));
  assert.ok(errors.some((e) => /line 5 \(Z\).*email/.test(e)), errors.join("; "));
});

test("householdsCsv: one row per household; formula-looking cells are defused", () => {
  assert.equal(csvCell("=HYPERLINK(\"x\")"), "\"'=HYPERLINK(\"\"x\"\")\"");
  assert.equal(csvCell("+1 555"), "'+1 555");
  assert.equal(csvCell("a,b"), "\"a,b\"");
  const out = householdsCsv([{ name: "The Raos", people: [{ name: "Asha Rao" }, { name: "Vikram Rao" }], email: "a@b.co",
    phone: "", address1: "12 Elm St", address2: "", city: "Marshall", region: "VA", postal: "20115", country: "", plusOnes: 1 }]);
  assert.equal(out, "Household,Guests,Email,Phone,Address 1,Address 2,City,State,ZIP,Country,Plus-ones,RSVP link\r\n" +
    "The Raos,Asha Rao & Vikram Rao,a@b.co,,12 Elm St,,Marshall,VA,20115,,1,\r\n");
});

// ---- RSVPs (src/lib/server/rsvp.js) ----
import { cleanRsvpSettings, todayIn, rsvpClosed, cleanRsvp, rsvpCsv } from "../src/lib/server/rsvp.js";

test("cleanRsvpSettings: date format, meal list from lines, limits", () => {
  assert.deepEqual(cleanRsvpSettings({ deadline: "2026-11-15", meals: "Chicken\n  Fish \n\nChicken" }).settings,
    { deadline: "2026-11-15", meals: ["Chicken", "Fish"] });
  assert.deepEqual(cleanRsvpSettings({}).settings, { deadline: null, meals: [] });
  assert.match(cleanRsvpSettings({ deadline: "11/15/2026" }).error, /2026-11-15/);
  assert.match(cleanRsvpSettings({ meals: Array.from({ length: 9 }, (_, i) => `M${i}`) }).error, /at most 8/);
});

test("rsvpClosed: the reply-by day ends at midnight in the event's zone (or everywhere, with none)", () => {
  // 2026-11-16 03:00 UTC = Nov 15, 10pm in New York; already Nov 16 in London
  const t = Date.UTC(2026, 10, 16, 3, 0);
  assert.equal(todayIn("America/New_York", t), "2026-11-15");
  assert.equal(rsvpClosed("2026-11-15", "America/New_York", t), false);
  assert.equal(rsvpClosed("2026-11-15", "Europe/London", t), true);
  assert.equal(rsvpClosed("2026-11-15", null, t), false);              // still Nov 15 somewhere (UTC-12)
  assert.equal(rsvpClosed("2026-11-15", null, Date.UTC(2026, 10, 16, 12, 1)), true);
  assert.equal(rsvpClosed(null, "America/New_York", t), false);
});

test("cleanRsvp: every person answers every function; meals for those coming; plus-ones limited", () => {
  const ctx = { people: [{ id: 1, name: "Asha Rao" }, { id: 2, name: "Vikram Rao" }],
    functions: [{ id: 10, name: "Sangeet" }, { id: 11, name: "Wedding" }], meals: ["Chicken", "Veg"], plusOnes: 1, plusOneIds: [7] };
  const ok = cleanRsvp({
    people: [{ id: 1, attending: { 10: true, 11: true }, meal: "Veg", dietary: " no nuts " }, { id: 2, attending: { 10: false, 11: false }, meal: "Chicken" }],
    plusOnes: [{ id: 7, name: "Sam  Lee", attending: { 10: false, 11: true }, meal: "Chicken" }], note: "  Can't wait ",
  }, ctx).answer;
  assert.deepEqual(ok.people, [{ id: 1, attending: { 10: 1, 11: 1 }, meal: "Veg", dietary: "no nuts" },
                               { id: 2, attending: { 10: 0, 11: 0 }, meal: "", dietary: "" }]);   // not coming: no meal kept
  assert.deepEqual(ok.plusOnes[0], { id: 7, name: "Sam Lee", searchKey: "sam lee", attending: { 10: 0, 11: 1 }, meal: "Chicken", dietary: "" });
  assert.equal(ok.note, "Can't wait");

  const base = { people: [{ id: 1, attending: { 10: true, 11: true }, meal: "Veg" }, { id: 2, attending: { 10: false, 11: false } }] };
  assert.match(cleanRsvp({ people: [{ id: 1, attending: { 10: true } }] }, ctx).error, /Asha Rao at Wedding/);
  assert.match(cleanRsvp({ people: [{ id: 1, attending: { 10: true, 11: false } }, base.people[1]] }, ctx).error, /meal for Asha Rao/);
  assert.match(cleanRsvp({ ...base, plusOnes: [{ name: "A" , attending: { 10: false, 11: false } }, { name: "B", attending: { 10: false, 11: false } }] }, ctx).error, /up to 1 guest/);
  assert.match(cleanRsvp({ ...base, plusOnes: [{ name: "", attending: {} }] }, ctx).error, /name for guest 1/);
  assert.match(cleanRsvp({ ...base, plusOnes: [{ name: "asha rao", attending: {} }] }, ctx).error, /already on this reply/);
  assert.equal(cleanRsvp({ ...base, plusOnes: [{ id: 99, name: "New", attending: { 10: false, 11: false } }] }, ctx).answer.plusOnes[0].id, null);
  assert.match(cleanRsvp({ ...base, plusOnes: [{ name: "X" }] }, { ...ctx, plusOnes: 0 }).error, /doesn't include extra guests/);
  // no schedule: one question, no meals asked
  const one = cleanRsvp({ people: [{ id: 1, attending: { 0: true }, meal: "anything" }] },
    { people: [{ id: 1, name: "A B" }], functions: [{ id: 0, name: "the event" }], meals: [], plusOnes: 0, plusOneIds: [] });
  assert.deepEqual(one.answer.people[0], { id: 1, attending: { 0: 1 }, meal: "", dietary: "" });
});

test("rsvpCsv: a row per person with an answer column per function", () => {
  const out = rsvpCsv([{ name: "The Raos", rsvpNote: "See you!", rsvpAt: Date.UTC(2026, 10, 1),
    people: [{ name: "Asha Rao", kind: "invited", answers: { 10: 1, 11: 0 }, meal: "Veg", dietary: "" },
             { name: "Sam Lee", kind: "plus_one", answers: {}, meal: "", dietary: "" }] }],
    [{ id: 10, name: "Sangeet" }, { id: 11, name: "Wedding" }]);
  assert.equal(out, "Household,Guest,Plus-one,Sangeet,Wedding,Meal,Dietary,Note,Replied\r\n" +
    "The Raos,Asha Rao,,Yes,No,Veg,,See you!,2026-11-01T00:00:00.000Z\r\n" +
    "The Raos,Sam Lee,Yes,,,,,See you!,2026-11-01T00:00:00.000Z\r\n");
});

test("askedFor: open functions for everyone, invite-only ones for invited households, a stand-in with no schedule", async () => {
  const { askedFor } = await import("../static/shared/rsvp-text.js");
  const fns = [{ id: 1, name: "Mehndi", inviteOnly: true }, { id: 2, name: "Wedding", inviteOnly: false }];
  assert.deepEqual(askedFor(fns, []).map((f) => f.id), [2]);
  assert.deepEqual(askedFor(fns, [1]).map((f) => f.id), [1, 2]);
  assert.deepEqual(askedFor([], []).map((f) => f.id), [0]);
});

// ---- Emails (src/lib/server/email.js) ----
import { cleanEmailSettings, composeEmail, sendError } from "../src/lib/server/email.js";

test("cleanEmailSettings: trims, blank means default, checks reply-to and lengths", () => {
  assert.deepEqual(cleanEmailSettings({ subject: "  Hi  there ", message: "a\r\n\r\n\r\nb ", replyTo: " X@Y.co " }).settings,
    { subject: "Hi there", message: "a\n\nb", replyTo: "x@y.co" });
  assert.deepEqual(cleanEmailSettings({}).settings, { subject: null, message: null, replyTo: null });
  assert.match(cleanEmailSettings({ replyTo: "nope" }).error, /doesn't look like an email/);
  assert.match(cleanEmailSettings({ subject: "x".repeat(151) }).error, /subject/);
});

test("composeEmail: greeting, the hosts' note, details, the link; reminders keep it short", () => {
  const o = { event: { title: "A & B", hosts: "A & B" }, household: "The <Raos>", settings: { subject: "Hello", message: "Line one\n\nLine two" },
    rsvpUrl: "https://hostlane.app/r/abc", when: "Sat, Jun 5", replyBy: "June 1" };
  const inv = composeEmail({ ...o, kind: "invite" });
  assert.equal(inv.subject, "Hello");
  assert.ok(inv.text.startsWith("Dear The <Raos>,\n\nYou're invited to A & B.\n\nLine one\n\nLine two\n\nWhen: Sat, Jun 5\n\nPlease reply by June 1."), inv.text);
  assert.ok(inv.text.includes("https://hostlane.app/r/abc") && inv.text.trim().endsWith("With love,\nA & B"));
  assert.ok(inv.html.includes("Dear The &lt;Raos&gt;,") && inv.html.includes('href="https://hostlane.app/r/abc"'));
  const rem = composeEmail({ ...o, kind: "reminder" });
  assert.equal(rem.subject, "Reminder: please reply for A & B");
  assert.ok(!rem.text.includes("Line one"), "the invitation note isn't repeated in a reminder");
});

test("sendError: account-wide problems stop the run, address problems don't", () => {
  assert.equal(sendError("E_DAILY_LIMIT_EXCEEDED").stop, true);
  assert.equal(sendError("E_SENDER_DOMAIN_NOT_CONFIGURED").stop, true);
  assert.equal(sendError("E_RECIPIENT_SUPPRESSED").stop, false);
  assert.equal(sendError("E_SOMETHING_NEW").stop, false);
});

// ---- Themes (static/shared/themes.js) ----
import { THEMES, DEFAULT_THEME, COLOR_TOKENS, contrast, cleanThemeChoice, resolveTheme, themeVars, emailStyle } from "../static/shared/themes.js";

test("themes: every pack defines every token, and the default pack matches styles.css", () => {
  for (const [id, p] of Object.entries(THEMES)) {
    for (const k of COLOR_TOKENS) assert.match(p.colors[k], /^#[0-9a-f]{6}$/, `${id}.${k}`);
    for (const k of ["script", "serif", "emailDisplay", "emailBody"]) assert.ok(p.fonts[k], `${id}.${k}`);
    assert.ok(contrast(p.colors.ink, p.colors.paper) >= 7, `${id}: body text readable`);
    assert.ok(contrast(p.colors.accent, p.colors.paper) >= 4.5 && contrast(p.colors.accent, "#ffffff") >= 4.5, `${id}: accent readable`);
  }
  // styles.css holds the default look so the page never flashes: it must not drift from the pack
  const css = readFileSync(new URL("../static/styles.css", import.meta.url), "utf8");
  const root = css.slice(css.indexOf(":root"), css.indexOf("}", css.indexOf(":root")));
  const vars = themeVars(resolveTheme(DEFAULT_THEME));
  for (const [name, value] of Object.entries(vars)) {
    const m = new RegExp(`${name}:\\s*([^;]+);`).exec(root);
    assert.ok(m, `${name} in styles.css`);
    assert.equal(m[1].trim(), value, `${name} matches the ${DEFAULT_THEME} pack`);
  }
});

test("themes: resolveTheme falls back, applies the accent; themeVars and emailStyle follow", () => {
  assert.equal(resolveTheme("gone").id, DEFAULT_THEME);
  assert.equal(resolveTheme(null).colors.accent, THEMES.forest.colors.accent);
  assert.equal(resolveTheme("blush", "#123456").colors.accent, "#123456");
  assert.equal(resolveTheme("blush", "red").colors.accent, THEMES.blush.colors.accent, "a non-hex accent is ignored");
  assert.equal(themeVars(resolveTheme("modern"))["--forest"], THEMES.modern.colors.accent);
  const e = emailStyle(resolveTheme("modern"));
  assert.match(e.body, /Helvetica/);
  assert.equal(e.accent, THEMES.modern.colors.accent);
});

test("cleanThemeChoice: default id, normalised accent, unreadable accents refused", () => {
  assert.deepEqual(cleanThemeChoice({}).choice, { theme: "forest", accent: null });
  assert.deepEqual(cleanThemeChoice({ theme: "blush", accent: " #8A3B4A " }).choice, { theme: "blush", accent: "#8a3b4a" });
  assert.match(cleanThemeChoice({ theme: "nope" }).error, /listed themes/);
  assert.match(cleanThemeChoice({ accent: "green" }).error, /#2f4a34/);
  assert.match(cleanThemeChoice({ accent: "#ffd54a" }).error, /too light/);
  assert.ok(contrast("#000000", "#ffffff") > 20.9);
});

test("composeEmail: the theme's colors and fonts, and the default look without one", () => {
  const o = { kind: "invite", event: { title: "T", hosts: "H" }, household: "The Raos", settings: {}, rsvpUrl: "https://x.co/r/a", when: null, replyBy: null };
  const dflt = composeEmail(o).html;
  assert.ok(dflt.includes(THEMES.forest.colors.accent) && dflt.includes(THEMES.forest.colors.paper) && dflt.includes("Georgia"));
  const modern = composeEmail({ ...o, theme: resolveTheme("modern", "#123456") }).html;
  assert.ok(modern.includes("#123456") && modern.includes(THEMES.modern.colors.paper) && modern.includes("Helvetica"));
  assert.ok(!modern.includes(THEMES.forest.colors.accent) && !modern.includes("Georgia"));
});

// ---- the planning timeline (static/shared/timeline.js) ----
import { timelineFor, EVENT_TYPES, SHORT_NOTICE_DAYS, nextStep } from "../static/shared/timeline.js";
const addDays = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const ids = (p) => p.steps.map((s) => s.id);

test("timeline: plenty of time puts every step on its ideal day", () => {
  const p = timelineFor("wedding", "2027-06-12", "2026-01-01");
  assert.equal(p.mode, "full");
  const at = Object.fromEntries(p.steps.map((s) => [s.id, s.daysBefore]));
  assert.deepEqual([at.std, at.invite, at.rsvp, at.headcount], [210, 56, 25, 14]);
  assert.equal(p.steps.find((s) => s.id === "invite").date, "2027-04-17");     // 8 weeks before
  assert.equal(p.steps.find((s) => s.id === "thanks").daysBefore, -21);
});

test("timeline: 14 days or fewer is short notice, with no reply-by day and no reminders", () => {
  for (const type of Object.keys(EVENT_TYPES)) {
    const p = timelineFor(type, addDays("2026-12-06", SHORT_NOTICE_DAYS), "2026-12-06");
    assert.equal(p.mode, "short", type);
    assert.ok(!ids(p).some((i) => ["std", "remind1", "rsvp", "remind2", "headcount"].includes(i)), type);
    assert.equal(p.steps[0].id, "invite");
    assert.equal(p.steps[0].date, "2026-12-06", "invitations go out today");
    assert.ok(p.notes.some((n) => /skip the formal reply-by/i.test(n)));
  }
  assert.equal(timelineFor("wedding", addDays("2026-12-06", 15), "2026-12-06").mode, "squeezed", "15 days is the first with a reply-by day");
});

test("timeline: a squeeze sends the invitation today and moves the rest in proportion", () => {
  const p = timelineFor("wedding", "2027-01-20", "2026-12-06");           // 45 days out, ideal is 56
  assert.equal(p.mode, "squeezed");
  assert.equal(p.steps[0].id, "invite");
  assert.equal(p.steps[0].date, "2026-12-06");
  const rsvp = p.steps.find((s) => s.id === "rsvp");
  assert.equal(rsvp.daysBefore, Math.round(25 * 45 / 56));                  // scaled by lead / ideal lead
  assert.ok(p.dropped.some((d) => d.id === "std"), "no save-the-date this late");
  assert.ok(rsvp.daysBefore >= EVENT_TYPES.wedding.rsvp.min);
});

test("timeline: steps are always in a sensible order, for every type and lead time", () => {
  for (const type of Object.keys(EVENT_TYPES)) {
    for (let lead = 0; lead <= 400; lead++) {
      const p = timelineFor(type, addDays("2026-12-06", lead), "2026-12-06");
      const dates = p.steps.map((s) => s.date);
      assert.deepEqual(dates, [...dates].sort(), `${type} ${lead}: date order`);
      assert.ok(p.steps.every((s) => s.date >= "2026-12-06"), `${type} ${lead}: nothing in the past`);
      // before the event: invite, then reminder, reply-by, last reminder, headcount, never crossing
      const day = (id) => p.steps.find((s) => s.id === id)?.date;
      const chain = ["invite", "remind1", "rsvp", "remind2", "headcount"].map(day).filter(Boolean);
      assert.deepEqual(chain, [...chain].sort(), `${type} ${lead}: invite -> reminders -> headcount`);
      assert.ok(chain.every((d) => d < addDays("2026-12-06", lead) || lead === 0), `${type} ${lead}: all before the event`);
      const thanks = p.steps.find((s) => s.id === "thanks");
      assert.ok(thanks && thanks.date > addDays("2026-12-06", lead - 1), `${type} ${lead}: thank-yous come after the event`);
    }
  }
});

test("timeline: seating only for events that seat people, and can be turned off", () => {
  assert.ok(ids(timelineFor("wedding", "2027-06-12", "2026-12-06")).includes("seating"));
  assert.ok(!ids(timelineFor("shower", "2027-02-12", "2026-12-06")).includes("seating"));
  assert.ok(!ids(timelineFor("wedding", "2027-06-12", "2026-12-06", { seating: false })).includes("seating"));
});

test("timeline: after the event only thank-yous are left; bad input is refused", () => {
  const p = timelineFor("wedding", "2026-12-01", "2026-12-06");
  assert.equal(p.mode, "past");
  assert.deepEqual(ids(p), ["thanks"]);
  assert.throws(() => timelineFor("picnic", "2027-01-01", "2026-12-06"), /Unknown event type/);
  assert.throws(() => timelineFor("wedding", "2027-02-31", "2026-12-06"), /YYYY-MM-DD/);
  assert.throws(() => timelineFor("wedding", "June 12", "2026-12-06"), /YYYY-MM-DD/);
});

test("timeline: what's next is the first step dated today or later", () => {
  const p = timelineFor("wedding", "2027-06-12", "2026-12-06");
  assert.equal(nextStep(p, "2026-12-06").id, "std");
  assert.equal(nextStep(p, "2027-04-18").id, "remind1");
  assert.equal(nextStep(p, "2030-01-01"), null);
});

// ---- timeline: printed invitations, vendors and the owner's config ----
import { DEFAULT_CONFIG, cleanTimelineConfig, resolveConfig, vendorDays, styleDays, publicConfig } from "../static/shared/timeline.js";
const clone = (o) => JSON.parse(JSON.stringify(o));
const byId = (p) => Object.fromEntries(p.steps.map((s) => [s.id, s]));

test("timeline config: the built-in settings are valid, and a bad one says why in plain words", () => {
  assert.ok(cleanTimelineConfig(clone(DEFAULT_CONFIG)).config);
  const c = clone(DEFAULT_CONFIG);
  c.types.wedding.rsvp.before = 40;                    // reply-by day before the first reminder
  assert.match(cleanTimelineConfig(c).error, /Wedding.*first reminder.*before or on the same day/i);
  const d = clone(DEFAULT_CONFIG); d.types.shower.rsvp.min = 99;
  assert.match(cleanTimelineConfig(d).error, /closest day can't be later/i);
  const e = clone(DEFAULT_CONFIG); e.vendors.push({ ...e.vendors[0] });
  assert.match(cleanTimelineConfig(e).error, /share the id/);
  const f = clone(DEFAULT_CONFIG); f.defaultStyle = "nope";
  assert.match(cleanTimelineConfig(f).error, /which style is the default/);
  const f2 = clone(DEFAULT_CONFIG); f2.styles[0].vendor = "ghost";
  assert.match(cleanTimelineConfig(f2).error, /pick a printer/);
  const f3 = clone(DEFAULT_CONFIG); f3.styles.push({ ...f3.styles[0] });
  assert.match(cleanTimelineConfig(f3).error, /Two styles share the id/);
  const f4 = clone(DEFAULT_CONFIG); f4.styles[0].extraDays = -1;
  assert.match(cleanTimelineConfig(f4).error, /extra days/i);
  const g = clone(DEFAULT_CONFIG); g.minPrintedMailDays = g.shortNoticeDays;
  assert.match(cleanTimelineConfig(g).error, /later than the short-notice/);
  assert.match(cleanTimelineConfig(null).error, /Send/);
  const h = clone(DEFAULT_CONFIG); h.types.wedding.invite.before = "56";
  assert.match(cleanTimelineConfig(h).error, /whole number/);
  const i = clone(DEFAULT_CONFIG); i.types.wedding.thanks.target = 200;
  assert.match(cleanTimelineConfig(i).error, /thank-you target/);
});

test("timeline config: missing or odd saved values fall back to the defaults; names can't be changed", () => {
  const r = resolveConfig({ types: { wedding: { name: "Hacked", invite: { before: 70 }, rsvp: { before: "x" } } } });
  assert.equal(r.types.wedding.name, "Wedding");
  assert.equal(r.types.wedding.invite.before, 70);
  assert.equal(r.types.wedding.rsvp.before, DEFAULT_CONFIG.types.wedding.rsvp.before);
  assert.equal(r.vendors[0].id, "standard");
  assert.equal(r.styles[0].id, "classic");
  assert.equal(resolveConfig(undefined).shortNoticeDays, 14);
  // a style that names a printer we don't have is dropped, and there is always a style
  const orphan = resolveConfig({ styles: [{ id: "x", name: "X", vendor: "ghost", extraDays: 0 }] });
  assert.deepEqual(orphan.styles.map((x) => x.id), ["classic"]);
});

test("timeline: a changed number in the config moves the plan", () => {
  const c = clone(DEFAULT_CONFIG); c.types.wedding.invite.before = 70;
  const p = timelineFor("wedding", "2027-09-01", "2026-12-06", { config: resolveConfig(c) });
  assert.equal(byId(p).invite.daysBefore, 70);
  const q = timelineFor("wedding", "2027-09-01", "2026-12-06", { config: resolveConfig({ ...c, shortNoticeDays: 30 }) });
  assert.equal(q.mode, "full");
  assert.equal(timelineFor("wedding", "2027-01-01", "2026-12-06", { config: resolveConfig({ shortNoticeDays: 30 }) }).mode, "short", "26 days is short notice when the cutoff is 30");
});

test("timeline: printed invitations add address and order steps ahead of the mailing day", () => {
  const p = timelineFor("wedding", "2027-09-01", "2026-12-06", { medium: "physical" });
  const at = byId(p), v = vendorDays(DEFAULT_CONFIG.vendors[0]);
  assert.equal(p.mode, "full");
  assert.equal(p.medium, "physical");
  assert.equal(p.vendor, "Standard printer");
  assert.equal(at.invite.daysBefore, 56, "the mailing day doesn't move");
  assert.equal(at.order.daysBefore, 56 + v);
  assert.equal(at.address.daysBefore, 56 + v + DEFAULT_CONFIG.addressDays);
  assert.match(at.invite.label, /Mail the printed invitations/);
  assert.ok(p.steps.findIndex((s) => s.id === "address") < p.steps.findIndex((s) => s.id === "order"));
  assert.ok(p.steps.findIndex((s) => s.id === "order") < p.steps.findIndex((s) => s.id === "invite"));
  assert.match(timelineFor("wedding", "2027-09-01", "2026-12-06", { medium: "both" }).steps.find((s) => s.id === "invite").label, /and send the e-invitations/);
  assert.ok(!ids(timelineFor("wedding", "2027-09-01", "2026-12-06")).includes("order"), "electronic has no order step");
});

test("timeline: the style chosen decides the order date, through its printer and its own extra days", () => {
  const c = clone(DEFAULT_CONFIG);
  c.vendors.push({ id: "slow", name: "Slow Press", proofDays: 14, productionDays: 21, shippingDays: 10 });
  c.styles.push({ id: "foil", name: "Gold foil", vendor: "slow", extraDays: 7 });
  const cfg = resolveConfig(c);
  const classic = timelineFor("wedding", "2027-09-01", "2026-12-06", { config: cfg, medium: "physical", style: "classic" });
  const foil = timelineFor("wedding", "2027-09-01", "2026-12-06", { config: cfg, medium: "physical", style: "foil" });
  assert.equal(foil.steps.find((s) => s.id === "order").daysBefore - classic.steps.find((s) => s.id === "order").daysBefore, 52 - 24);
  assert.equal(foil.steps.find((s) => s.id === "invite").daysBefore, classic.steps.find((s) => s.id === "invite").daysBefore);
  assert.equal(foil.style, "Gold foil");
  assert.equal(foil.vendor, "Slow Press", "the owner's view names the printer");
  assert.equal(styleDays(cfg, cfg.styles[1]), 52);
  // an unknown style falls back to the default one
  assert.equal(timelineFor("wedding", "2027-09-01", "2026-12-06", { config: cfg, medium: "physical", style: "nope" }).style, "Classic");
});

test("timeline: hosts never see a printer: not in the settings they read, nor in any plan they get", () => {
  const c = clone(DEFAULT_CONFIG);
  c.vendors.push({ id: "slow", name: "Slow Press", proofDays: 14, productionDays: 21, shippingDays: 10 });
  c.styles.push({ id: "foil", name: "Gold foil", vendor: "slow", extraDays: 7 });
  const cfg = resolveConfig(c), pub = publicConfig(cfg);
  assert.equal(pub.vendors, undefined);
  assert.deepEqual(pub.styles, [{ id: "classic", name: "Classic", days: 24 }, { id: "foil", name: "Gold foil", days: 52 }]);
  const text = JSON.stringify(pub);
  for (const secret of ["Slow Press", "Standard printer", "slow", "standard", "proofDays", "vendor"]) assert.ok(!text.includes(secret), `public settings leak "${secret}"`);
  // a plan from the public settings equals the owner's plan, step for step, and carries no printer
  for (const [date, style] of [["2027-09-01", "foil"], ["2027-02-14", "classic"], ["2027-01-15", "foil"], ["2026-12-16", "foil"]]) {
    const owner = timelineFor("wedding", date, "2026-12-06", { config: cfg, medium: "both", style });
    const host = timelineFor("wedding", date, "2026-12-06", { config: pub, medium: "both", style });
    assert.deepEqual(host.steps, owner.steps, `${date} ${style}`);
    assert.deepEqual(host.notes, owner.notes);
    assert.equal(host.vendor, null);
    const hostText = JSON.stringify(host);
    for (const secret of ["Slow Press", "Standard printer", "printer"]) assert.ok(!hostText.includes(secret), `a host's plan leaks "${secret}"`);
  }
});

test("timeline: not enough time to print mails later, then falls back to digital", () => {
  const V = vendorDays(DEFAULT_CONFIG.vendors[0]);                     // 24
  // 70 days: ideal mailing (56) + 24 doesn't fit, but order today and mail at 46 does
  let p = timelineFor("wedding", "2027-02-14", "2026-12-06", { medium: "physical" });
  assert.equal(p.leadDays, 70);
  assert.equal(p.mode, "squeezed");
  assert.equal(byId(p).order.daysBefore, 70, "order today");
  assert.equal(byId(p).invite.daysBefore, 70 - V);
  assert.ok(byId(p).rsvp.daysBefore < 25, "the rest moves in proportion to the later mailing day");
  // 40 days: 40 - 24 = 16 < 21, so no printing
  p = timelineFor("wedding", "2027-01-15", "2026-12-06", { medium: "physical" });
  assert.equal(p.medium, "electronic");
  assert.equal(p.vendor, null);
  assert.ok(!ids(p).includes("order"));
  assert.ok(p.notes.some((n) => /There isn't time to print/.test(n)));
  // short notice: always digital
  p = timelineFor("wedding", "2026-12-16", "2026-12-06", { medium: "physical" });
  assert.equal(p.mode, "short");
  assert.equal(p.medium, "electronic");
});

test("timeline: with printed invitations the order still holds for every lead time and type", () => {
  for (const type of Object.keys(EVENT_TYPES)) {
    for (const medium of ["electronic", "physical", "both"]) {
      for (let lead = 0; lead <= 400; lead += 1) {
        const p = timelineFor(type, addDays("2026-12-06", lead), "2026-12-06", { medium });
        const dates = p.steps.map((s) => s.date);
        assert.deepEqual(dates, [...dates].sort(), `${type} ${medium} ${lead}`);
        assert.ok(dates.every((d) => d >= "2026-12-06"), `${type} ${medium} ${lead}: none in the past`);
        const day = (id) => p.steps.find((s) => s.id === id)?.date;
        const chain = ["address", "order", "invite", "remind1", "rsvp", "remind2", "headcount"].map(day).filter(Boolean);
        assert.deepEqual(chain, [...chain].sort(), `${type} ${medium} ${lead}: chain`);
      }
    }
  }
});

import { planRows, planNotes, planHead, modeText, whenText, formatDay, MEDIUM_CHOICES } from "../static/shared/timeline-text.js";
import { MEDIA } from "../static/shared/timeline.js";

test("timeline wording: one place words every plan", () => {
  assert.equal(formatDay("2027-06-12"), "Sat, Jun 12, 2027");
  assert.deepEqual([whenText(56), whenText(0), whenText(-21), whenText(null)], ["56 days before", "event day", "21 days after", ""]);
  assert.deepEqual(MEDIUM_CHOICES.map((c) => c.id), MEDIA, "the host's choices are exactly the rules' media");

  const full = timelineFor("wedding", "2027-06-12", "2026-12-06");
  const rows = planRows(full);
  assert.equal(rows.length, full.steps.length);
  assert.deepEqual(rows.map((r) => r.date), [...rows.map((r) => r.date)].sort());
  assert.equal(planHead(full), `Full plan. ${full.leadDays} days to go.`);
  assert.match(modeText(full), /plenty of time/);

  const short = timelineFor("wedding", "2026-12-12", "2026-12-06");
  assert.match(modeText(short), /little notice/);
  assert.ok(planNotes(short).some((n) => /^Left out: /.test(n)), "what was dropped is said");

  const past = timelineFor("wedding", "2026-01-01", "2026-12-06");
  assert.equal(planHead(past), "Event has passed.");
  assert.match(modeText(past), /thank-yous/);
});
