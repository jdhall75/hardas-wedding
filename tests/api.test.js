// End-to-end tests against `wrangler dev` (real Workers runtime + local D1).
// Run: npm test   (first run downloads nothing extra beyond wrangler itself)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "test-admin-token";
const AUTH = { authorization: `Bearer ${ADMIN}` };
const SAMPLE = readFileSync(join(ROOT, "guests.sample.csv"), "utf8");
const persist = mkdtempSync(join(tmpdir(), "seating-d1-"));
let dev;

// Stand-in for Twilio Verify: records requests; the right code is 246810; +15005550001 is "invalid"
const twilioCalls = [];
const TWILIO_PORT = PORT + 200;
const twilioFake = createServer((rq, rs) => {
  let raw = "";
  rq.on("data", (c) => (raw += c));
  rq.on("end", () => {
    const form = Object.fromEntries(new URLSearchParams(raw));
    twilioCalls.push({ path: rq.url, auth: rq.headers.authorization, form });
    const send = (status, body) => { rs.writeHead(status, { "content-type": "application/json" }); rs.end(JSON.stringify(body)); };
    if (rq.url.endsWith("/Verifications")) {
      return form.To === "+15005550001" ? send(400, { code: 60200, message: "Invalid parameter" }) : send(201, { status: "pending" });
    }
    if (rq.url.endsWith("/VerificationCheck")) return send(200, { status: form.Code === "246810" ? "approved" : "pending" });
    send(404, {});
  });
});

// Stand-in for Cloudflare Email Sending (EMAIL_SINK): records messages. An address starting
// "bounce" is refused as suppressed; once `dailyLimitAfter` messages are in, the daily limit hits.
const mails = [];
let dailyLimitAfter = Infinity;
const MAIL_PORT = PORT + 300;
const mailFake = createServer((rq, rs) => {
  let raw = "";
  rq.on("data", (c) => (raw += c));
  rq.on("end", () => {
    const m = JSON.parse(raw);
    const send = (status, body) => { rs.writeHead(status, { "content-type": "application/json" }); rs.end(JSON.stringify(body)); };
    if (m.to.startsWith("bounce")) return send(400, { code: "E_RECIPIENT_SUPPRESSED", message: "suppressed" });
    if (mails.length >= dailyLimitAfter) return send(429, { code: "E_DAILY_LIMIT_EXCEEDED", message: "limit" });
    mails.push(m);
    send(200, { messageId: `m${mails.length}` });
  });
});

before(async () => {
  const wrangler = join(ROOT, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persist],
    { cwd: ROOT, stdio: "ignore", env: { ...process.env, CI: "1" } });
  await new Promise((r) => twilioFake.listen(TWILIO_PORT, "127.0.0.1", r));
  await new Promise((r) => mailFake.listen(MAIL_PORT, "127.0.0.1", r));
  dev = spawn(wrangler, ["dev", "--port", String(PORT), "--local-upstream", `127.0.0.1:${PORT}`, "--persist-to", persist, "--var", `ADMIN_TOKEN:${ADMIN}`, "--var", "SUPER_ADMIN_TOKEN:super-secret", "--var", "DEV_CODE_ECHO:1",
    "--var", `TWILIO_BASE:http://127.0.0.1:${TWILIO_PORT}`, "--var", "TWILIO_ACCOUNT_SID:ACtest", "--var", "TWILIO_AUTH_TOKEN:tw-secret",
    "--var", "TWILIO_VERIFY_SID:VAtest", "--var", `EMAIL_SINK:http://127.0.0.1:${MAIL_PORT}`],
    { cwd: ROOT, stdio: "ignore", env: { ...process.env, CI: "1" } });
  for (let i = 0; i < 60; i++) {
    try { await fetch(BASE + "/"); return; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error("wrangler dev did not start");
});

after(() => { dev?.kill(); twilioFake.close(); mailFake.close(); rmSync(persist, { recursive: true, force: true }); });

// ---- helpers ----------------------------------------------------------------
// Like a browser on the site: POSTs carry this site's Origin unless a test sets its own.
// (SvelteKit refuses cross-site form-style POSTs before they reach the API; see the
// "cross-site form posts are refused" test.)
const req = (path, init = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has("origin")) headers.set("origin", BASE);
  return fetch(BASE + path, { ...init, headers });
};
const load = (csv, event = "test") =>
  req(`/api/admin/upload?e=${event}`, { method: "POST", body: csv, headers: AUTH });
async function tokenFor(event = "test") {
  const j = await (await req(`/api/admin/stats?e=${event}`, { headers: AUTH })).json();
  return j.guest_url ? new URL(j.guest_url).searchParams.get("token") : null;
}
async function guest(path, event = "test") {
  return req(path, { headers: { "x-guest-token": (await tokenFor(event)) ?? "none" } });
}
async function names(q, event = "test") {
  const r = await guest(`/api/search?e=${event}&q=${encodeURIComponent(q)}`, event);
  assert.equal(r.status, 200);
  return (await r.json()).results.map((h) => h.name);
}

// ---- tests ------------------------------------------------------------------
test("pages: Svelte routes and the not-yet-ported static pages", async () => {
  // "/" is a Svelte page rendered in the browser (ssr = false): the server sends the shell
  const home = await req("/");
  assert.equal(home.status, 200);
  assert.match(await home.text(), /_app\/immutable/);
  // old pages still come straight from static/
  const share = await req("/share");
  assert.equal(share.status, 200);
  assert.match(await share.text(), /Share your photos/i);
  assert.equal((await req("/health")).status, 200);
});

test("admin requires auth", async () => {
  assert.equal((await req("/api/admin/upload?e=test", { method: "POST", body: SAMPLE })).status, 401);
  assert.equal((await req("/api/admin/upload?e=test", { method: "POST", body: SAMPLE,
    headers: { authorization: "Bearer nope" } })).status, 401);
});

test("cross-site form posts are refused", async () => {
  const r = await fetch(`${BASE}/api/admin/upload?e=test`, { method: "POST", body: SAMPLE,
    headers: { ...AUTH, origin: "https://evil.example", "content-type": "text/plain" } });
  assert.equal(r.status, 403);
});

test("upload + search", async () => {
  const r = await load(SAMPLE);
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.deepEqual([j.event, j.count, j.tables], ["test", 5, 3]);
  assert.ok(j.guest_url.startsWith(`${BASE}/?e=test&token=`));

  assert.deepEqual(await names("j"), []);                                   // below min length
  assert.deepEqual(new Set(await names("jo")), new Set(["John Smith", "José Núñez", "Robert Jones"]));
  assert.ok(["John Smith", "José Núñez"].includes((await names("jo"))[0])); // starts-with ranked first
  assert.deepEqual(await names("obr"), ["Mary-Kate O'Brien"]);             // punctuation folded
  assert.deepEqual(await names("nunez"), ["José Núñez"]);                  // accents folded
  assert.deepEqual(await names("smith ja"), ["Jane Smith"]);               // any word order
  assert.deepEqual(await names("%"), []);                                  // LIKE wildcard neutralized
});

test("event isolation", async () => {
  await load(SAMPLE);
  await load("name,table\nJoe Other,1\n", "other");
  assert.deepEqual(await names("jo", "other"), ["Joe Other"]);
});

test("guest detail + tablemates", async () => {
  await load(SAMPLE);
  const [hit] = (await (await guest("/api/search?e=test&q=jane")).json()).results;
  const g = await (await guest(`/api/guest/${hit.id}?e=test`)).json();
  assert.deepEqual([g.name, g.table, g.seat], ["Jane Smith", "Table 1", "1"]);
  assert.deepEqual(g.tablemates, ["John Smith"]);
});

test("re-upload replaces atomically; bad file leaves list intact", async () => {
  await load(SAMPLE);
  assert.equal((await (await load("name,table\nOnly Guest,9\n")).json()).count, 1);
  assert.deepEqual(await names("jane"), []);
  const bad = await load("name,table\nX Y,\n");
  assert.equal(bad.status, 400);
  assert.ok((await bad.json()).details.length);
  assert.deepEqual(await names("only"), ["Only Guest"]);
});

test("guest token required", async () => {
  await load(SAMPLE);
  const tok = await tokenFor();
  assert.match(tok, /^[a-z0-9]{20}$/);
  assert.equal((await req("/api/search?e=test&q=jane")).status, 403);
  assert.equal((await req("/api/search?e=test&q=jane", { headers: { "x-guest-token": "x".repeat(20) } })).status, 403);
  assert.equal((await req("/api/guest/1?e=test")).status, 403);
  const viaParam = await req(`/api/search?e=test&q=jane&token=${tok}`);
  assert.equal(viaParam.status, 200);
  const upper = await req("/api/search?e=test&q=jane", { headers: { "x-guest-token": tok.toUpperCase() } });
  assert.equal(upper.status, 200);
});

test("token stable across re-upload; rotation invalidates old", async () => {
  await load(SAMPLE);
  const t1 = await tokenFor();
  await load(SAMPLE);
  assert.equal(await tokenFor(), t1);
  const r = await req("/api/admin/rotate-token?e=test", { method: "POST", headers: AUTH });
  const t2 = await tokenFor();
  assert.equal(r.status, 200);
  assert.notEqual(t2, t1);
  assert.ok((await r.json()).guest_url.endsWith(t2));
  assert.equal((await req("/api/search?e=test&q=jane", { headers: { "x-guest-token": t1 } })).status, 403);
});

test("tokens are per event", async () => {
  await load(SAMPLE); await load(SAMPLE, "other");
  const tTest = await tokenFor();
  assert.notEqual(tTest, await tokenFor("other"));
  assert.equal((await req("/api/search?e=other&q=jane", { headers: { "x-guest-token": tTest } })).status, 403);
});

test("routing + headers", async () => {
  await load(SAMPLE);
  assert.equal((await guest("/api/search?q=jo")).status, 400);              // no event
  assert.equal((await guest("/api/search?e=BAD%20SLUG&q=jo")).status, 400);
  assert.equal((await req("/api/nope?e=test")).status, 404);
  assert.equal((await guest("/api/search?e=test&q=jo")).headers.get("cache-control"), "no-store");
});

test("480 guests stays fast", async () => {
  const first = ["James", "Mary", "John", "Patricia", "Robert", "Jennifer", "Michael", "Linda"];
  const lines = [];
  first.forEach((f) => { for (let i = 0; i < 60; i++) lines.push(`${f} Family${i},Table ${lines.length % 40}`); });
  assert.equal((await (await load("name,table\n" + lines.join("\n"))).json()).count, 480);
  const t = performance.now();
  assert.equal((await names("ja")).length, 8);
  assert.ok(performance.now() - t < 500);
});

// ---- event camera / photos ------------------------------------------------------
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(2000).fill(7), 0xff, 0xd9]);

async function upload(body, { event = "test", token, headers = {} } = {}) {
  const tok = token ?? (await tokenFor(event));
  return req(`/api/photos?e=${event}`, {
    method: "POST", body,
    headers: { "content-type": "image/jpeg", "x-guest-token": tok ?? "none", ...headers },
  });
}

test("photo upload needs the guest token and a JPEG", async () => {
  await load(SAMPLE);
  assert.equal((await upload(JPEG, { token: "x".repeat(20) })).status, 403);
  assert.equal((await upload(new TextEncoder().encode("not a jpeg"))).status, 415);
  const ok = await upload(JPEG, { headers: { "x-uploader": "Aunt <b>Meera</b>", "x-camera": "user" } });
  assert.equal(ok.status, 201);
  assert.match((await ok.json()).key, /^test\/p\/\d{13}-[a-z0-9]{6}\.jpg$/);
});

test("admin lists newest first, downloads and deletes photos", async () => {
  await load(SAMPLE, "photos");
  for (let i = 0; i < 3; i++) { assert.equal((await upload(JPEG, { event: "photos", headers: { "x-uploader": `Guest ${i}` } })).status, 201); await new Promise((r) => setTimeout(r, 5)); }

  assert.equal((await req("/api/admin/photos?e=photos")).status, 401);
  const list = await (await req("/api/admin/photos?e=photos", { headers: AUTH })).json();
  assert.equal(list.photos.length, 3);
  assert.deepEqual(list.photos.map((p) => p.uploader), ["Guest 2", "Guest 1", "Guest 0"]);   // newest first

  const key = list.photos[0].key;
  const img = await req(`/api/admin/photo?e=photos&key=${encodeURIComponent(key)}`, { headers: AUTH });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(new Uint8Array(await img.arrayBuffer()), JPEG);

  // a key from another event is refused
  assert.equal((await req(`/api/admin/photo?e=test&key=${encodeURIComponent(key)}`, { headers: AUTH })).status, 400);

  assert.equal((await req(`/api/admin/photo?e=photos&key=${encodeURIComponent(key)}`, { method: "DELETE", headers: AUTH })).status, 200);
  assert.equal((await (await req("/api/admin/photos?e=photos", { headers: AUTH })).json()).photos.length, 2);
});

test("photos record where they came from (event camera front/back, or the guest's library)", async () => {
  await load(SAMPLE, "sources");
  for (const cam of ["user", "environment", "library", "bogus"]) {
    assert.equal((await upload(JPEG, { event: "sources", headers: { "x-camera": cam } })).status, 201);
    await new Promise((r) => setTimeout(r, 5));
  }
  const list = await (await req("/api/admin/photos?e=sources", { headers: AUTH })).json();
  assert.deepEqual(list.photos.map((p) => p.source), ["back", "library", "back", "front"]);   // newest first
});

test("admin bulk-deletes selected photos, only from its own event", async () => {
  await load(SAMPLE, "bulk");
  for (let i = 0; i < 4; i++) { await upload(JPEG, { event: "bulk" }); await new Promise((r) => setTimeout(r, 5)); }
  const keys = (await (await req("/api/admin/photos?e=bulk", { headers: AUTH })).json()).photos.map((p) => p.key);
  const del = (body, event = "bulk", headers = AUTH) => req(`/api/admin/photos/delete?e=${event}`, {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await del({ keys: keys.slice(0, 2) }, "bulk", {})).status, 401);           // needs admin
  assert.equal((await del({ keys: [] })).status, 400);
  assert.equal((await del({ keys: keys.slice(0, 2) }, "test")).status, 400);                 // other event's keys
  assert.equal((await del({ keys: [keys[0], "bulk/p/../../x.jpg"] })).status, 400);          // one bad key: nothing deleted
  assert.equal((await (await req("/api/admin/photos?e=bulk", { headers: AUTH })).json()).photos.length, 4);
  const ok = await del({ keys: keys.slice(0, 3) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).deleted, 3);
  const left = (await (await req("/api/admin/photos?e=bulk", { headers: AUTH })).json()).photos.map((p) => p.key);
  assert.deepEqual(left, [keys[3]]);
});

// ---- functions (multi-day schedule) and the guest gallery ----------------------
const jsonReq = (path, method, body, headers = AUTH) =>
  req(path, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
const HOUR = 3600e3;

test("admin manages functions; each seated function has its own seating chart", async () => {
  const E = "multi";
  assert.equal((await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Mehndi", startsAt: Date.now() }, {})).status, 401);
  assert.equal((await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "", startsAt: Date.now() })).status, 400);
  assert.equal((await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "X", startsAt: "not a date" })).status, 400);

  const t0 = Date.now() - 5 * HOUR;
  const a = await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Mehndi", startsAt: t0, seating: false })).json();
  const b = await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Reception", startsAt: new Date(t0 + 2 * HOUR).toISOString(), seating: true })).json();
  assert.deepEqual(b.functions.map((f) => f.name), ["Mehndi", "Reception"]);

  // Same guest, different table per function; the original single list (f=0) is untouched
  await load(SAMPLE, E);
  const up = await req(`/api/admin/upload?e=${E}&f=${b.id}`, { method: "POST", headers: AUTH,
    body: "name,table\nJane Smith,Lotus\nRavi Kumar,Lotus\n" });
  assert.equal(up.status, 200);
  assert.equal((await req(`/api/admin/upload?e=${E}&f=999`, { method: "POST", headers: AUTH, body: "name,table\nA B,1\n" })).status, 404);

  const tok = await tokenFor(E);
  const find = async (f) => (await (await req(`/api/search?e=${E}&q=jane&f=${f}`, { headers: { "x-guest-token": tok } })).json()).results;
  assert.equal((await find(b.id))[0].table, "Lotus");
  assert.equal((await find(0))[0].table, "Table 1");
  assert.equal((await find(a.id))[0].table, "Table 1");     // no chart of its own: the main list
  const hit = (await find(b.id))[0];
  const g = await (await req(`/api/guest/${hit.id}?e=${E}&f=${b.id}`, { headers: { "x-guest-token": tok } })).json();
  assert.deepEqual(g.tablemates, ["Ravi Kumar"]);           // only from the same function

  // guests see the schedule
  const ev = await (await req(`/api/event?e=${E}`, { headers: { "x-guest-token": tok } })).json();
  assert.deepEqual(ev.functions.map((f) => [f.name, f.seating]), [["Mehndi", false], ["Reception", true]]);
  assert.equal(ev.galleryOpen, true);
  assert.equal((await req(`/api/event?e=${E}`)).status, 403);

  // edit and delete (deleting drops its seating chart too)
  const ed = await (await jsonReq(`/api/admin/function?e=${E}&id=${a.id}`, "PUT", { name: "Mehndi & Haldi", startsAt: t0, seating: false })).json();
  assert.equal(ed.functions[0].name, "Mehndi & Haldi");
  assert.equal(ed.functions[1].guests, 2);
  assert.equal((await jsonReq(`/api/admin/function?e=other&id=${a.id}`, "PUT", { name: "x", startsAt: t0 })).status, 404);
  const del = await (await req(`/api/admin/function?e=${E}&id=${b.id}`, { method: "DELETE", headers: AUTH })).json();
  assert.deepEqual(del.functions.map((f) => f.id), [a.id]);
  assert.equal((await find(b.id))[0].table, "Table 1");     // deleted function's chart is gone
});

test("name lookup for photo credits spans every seating list, each name once", async () => {
  const E = "credits";
  await load("name,table\nJane Smith,1\nPriya Patel,2\n", E);
  const f = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Reception", startsAt: Date.now(), seating: true })).json()).id;
  await req(`/api/admin/upload?e=${E}&f=${f}`, { method: "POST", headers: AUTH, body: "name,table\nJane Smith,Lotus\nPriyanka Shah,Rose\n" });
  const tok = await tokenFor(E);
  const look = async (q) => (await (await req(`/api/names?e=${E}&q=${q}`, { headers: { "x-guest-token": tok } })).json()).names;
  assert.deepEqual(await look("pri"), ["Priya Patel", "Priyanka Shah"]);
  assert.deepEqual(await look("jane"), ["Jane Smith"]);
  assert.deepEqual(await look("j"), []);
  assert.equal((await req(`/api/names?e=${E}&q=jane`)).status, 403);
});

test("guest gallery: no names or times, private and hidden photos left out, grouped by function", async () => {
  const E = "gal";
  await load(SAMPLE, E);
  const t0 = Date.now() - 10 * HOUR;
  const f1 = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Sangeet", startsAt: t0 })).json()).id;
  const f2 = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Wedding", startsAt: t0 + 5 * HOUR })).json()).id;
  const tok = await tokenFor(E);

  const sent = [];
  const send = async (takenAt, extra = {}) => {
    const r = await upload(JPEG, { event: E, headers: { "x-uploader": "Aunt Meera", "x-taken-at": String(takenAt), ...extra } });
    assert.equal(r.status, 201);
    sent.push((await r.json()).key);
    await new Promise((r) => setTimeout(r, 5));
  };
  await send(t0 + HOUR);                         // Sangeet
  await send(t0 + 6 * HOUR);                     // Wedding
  await send(t0 + 7 * HOUR, { "x-private": "1" });  // just for the couple
  await send(t0 + 8 * HOUR);                     // will be hidden

  // multipart with a thumbnail
  const fd = new FormData();
  fd.append("photo", new Blob([JPEG], { type: "image/jpeg" }), "p.jpg");
  fd.append("thumb", new Blob([JPEG.slice(0, 3), new Uint8Array([1, 2, 3])], { type: "image/jpeg" }), "t.jpg");
  const mp = await req(`/api/photos?e=${E}`, { method: "POST", body: fd, headers: { "x-guest-token": tok, "x-taken-at": String(t0 + 2 * HOUR) } });
  assert.equal(mp.status, 201);
  sent.push((await mp.json()).key);

  assert.equal((await jsonReq(`/api/admin/photos/hide?e=${E}`, "POST", { keys: [sent[3]], hidden: true })).status, 200);

  const gal = async (q = "") => req(`/api/gallery?e=${E}${q}`, { headers: { "x-guest-token": tok } });
  assert.equal((await req(`/api/gallery?e=${E}`)).status, 403);
  const all = await (await gal()).json();
  const id = (k) => k.split("/").pop().replace(".jpg", "");
  assert.deepEqual(all.photos.map((p) => p.id), [sent[4], sent[1], sent[0]].map(id));   // newest upload first
  assert.deepEqual(Object.keys(all.photos[0]).sort(), ["at", "f", "id", "thumb"]);      // nothing about who took it
  assert.equal(all.photos[0].thumb, true);
  assert.deepEqual(all.photos.map((p) => p.f), [f1, f2, f1]);
  assert.deepEqual((await (await gal(`&f=${f1}`)).json()).photos.map((p) => p.id), [sent[4], sent[0]].map(id));
  assert.deepEqual((await (await gal(`&since=${all.photos[1].at}`)).json()).photos.map((p) => p.id), [id(sent[4])]);

  // images: token in the query works (for <img src>); private/hidden are not served
  const img = (k, size = "f", t = tok) => req(`/api/img?e=${E}&id=${id(k)}&size=${size}&token=${t}`);
  const full = await img(sent[0]);
  assert.equal(full.status, 200);
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), JPEG);
  assert.equal((await (await img(sent[4], "t")).arrayBuffer()).byteLength, 6);   // the thumbnail
  assert.equal((await img(sent[2])).status, 404);
  assert.equal((await img(sent[3])).status, 404);
  assert.equal((await img(sent[0], "f", "x".repeat(20))).status, 403);
  assert.equal((await req(`/api/img?e=${E}&id=../x&token=${tok}`)).status, 400);

  // the admin still sees everything, with the markers
  const adm = (await (await req(`/api/admin/photos?e=${E}`, { headers: AUTH })).json()).photos;
  assert.equal(adm.length, 5);
  assert.deepEqual(adm.map((p) => [p.private, p.hidden]), [[false, false], [false, true], [true, false], [false, false], [false, false]]);
  assert.deepEqual((await (await req(`/api/admin/photos?e=${E}&f=${f2}`, { headers: AUTH })).json()).photos.length, 3);

  // unhide; deleting removes the thumbnail too
  await jsonReq(`/api/admin/photos/hide?e=${E}`, "POST", { keys: [sent[3]], hidden: false });
  assert.equal((await img(sent[3])).status, 200);
  await jsonReq(`/api/admin/photos/delete?e=${E}`, "POST", { keys: [sent[4]] });
  assert.equal((await img(sent[4], "t")).status, 404);
});

test("event time zone: set, cleared, shown to admin and guests", async () => {
  const E = "tzone";
  await load(SAMPLE, E);
  const get = async () => (await (await req(`/api/admin/functions?e=${E}`, { headers: AUTH })).json()).tz;
  assert.equal(await get(), null);
  assert.equal((await jsonReq(`/api/admin/timezone?e=${E}`, "PUT", { tz: "Nowhere/Land" })).status, 400);
  assert.equal((await (await jsonReq(`/api/admin/timezone?e=${E}`, "PUT", { tz: "America/Los_Angeles" })).json()).tz, "America/Los_Angeles");
  assert.equal(await get(), "America/Los_Angeles");
  const ev = await (await guest(`/api/event?e=${E}`, E)).json();
  assert.equal(ev.tz, "America/Los_Angeles");
  await jsonReq(`/api/admin/timezone?e=${E}`, "PUT", { tz: null });
  assert.equal(await get(), null);
});

test("photo albums: function windows, Unsorted, moving photos between albums", async () => {
  const E = "albums";
  await load(SAMPLE, E);
  const t0 = Date.now() - 30 * HOUR;
  const fn = async (body) => (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", body)).json());
  const mehndi = (await fn({ name: "Mehndi", startsAt: t0, endsAt: t0 + 3 * HOUR })).id;   // ends at 3h
  const sangeet = (await fn({ name: "Sangeet", startsAt: t0 + 20 * HOUR })).id;            // default 6h
  const bad = await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "X", startsAt: t0, endsAt: t0 - 1 });
  assert.equal(bad.status, 400);
  const fns = (await (await req(`/api/admin/functions?e=${E}`, { headers: AUTH })).json()).functions;
  assert.equal(fns.find((f) => f.id === mehndi).endsAt, t0 + 3 * HOUR);
  assert.equal(fns.find((f) => f.id === sangeet).endsAt, null);

  const key = async (takenAt, headers = {}) => {
    const r = await upload(JPEG, { event: E, headers: { "x-taken-at": String(takenAt), ...headers } });
    assert.equal(r.status, 201);
    await new Promise((r) => setTimeout(r, 5));
    return (await r.json()).key;
  };
  const a = await key(t0 + HOUR);                  // Mehndi
  const gap = await key(t0 + 10 * HOUR);           // overnight: Unsorted
  const early = await key(t0 - HOUR);              // before anything: Unsorted
  const b = await key(t0 + 22 * HOUR);             // Sangeet
  const late = await key(t0 + 27 * HOUR);          // after Sangeet's 6 hours: Unsorted
  const filed = await key(t0 + 10 * HOUR, { "x-function": String(sangeet) });   // guest picked the album
  const junk = await key(t0 + HOUR, { "x-function": "99999" });                // unknown: follows time

  const list = async (f) => (await (await req(`/api/admin/photos?e=${E}${f !== undefined ? `&f=${f}` : ""}`, { headers: AUTH })).json()).photos;
  const keys = async (f) => (await list(f)).map((p) => p.key).sort();
  assert.deepEqual(await keys(mehndi), [a, junk].sort());
  assert.deepEqual(await keys(sangeet), [b, filed].sort());
  assert.deepEqual(await keys("none"), [gap, early, late].sort());
  const all = await list();
  assert.equal(all.length, 7);
  assert.equal(all.find((p) => p.key === gap).function, null);
  assert.equal(all.find((p) => p.key === filed).filed, true);

  // move the unsorted ones into Mehndi
  const mv = await jsonReq(`/api/admin/photos/album?e=${E}`, "POST", { keys: [gap, early], f: mehndi });
  assert.equal(mv.status, 200);
  assert.deepEqual((await mv.json()).photos.map((p) => p.function), [mehndi, mehndi]);
  assert.deepEqual(await keys("none"), [late]);
  assert.deepEqual(await keys(mehndi), [a, junk, gap, early].sort());

  // the guest gallery follows the albums too
  const tok = await tokenFor(E);
  const gal = await (await req(`/api/gallery?e=${E}&f=${mehndi}`, { headers: { "x-guest-token": tok } })).json();
  assert.equal(gal.photos.length, 4);
  assert.ok(gal.photos.every((p) => p.f === mehndi));

  // back to automatic
  await jsonReq(`/api/admin/photos/album?e=${E}`, "POST", { keys: [early], f: 0 });
  assert.deepEqual(await keys("none"), [early, late].sort());

  // bad requests
  assert.equal((await jsonReq(`/api/admin/photos/album?e=${E}`, "POST", { keys: [a], f: 99999 })).status, 404);
  assert.equal((await jsonReq(`/api/admin/photos/album?e=${E}`, "POST", { keys: ["other/p/x.jpg"], f: mehndi })).status, 400);

  // deleting a function sends its hand-filed photos back to following the time taken
  await req(`/api/admin/function?e=${E}&id=${sangeet}`, { method: "DELETE", headers: AUTH });
  assert.deepEqual(await keys("none"), [early, late, b, filed].sort());
});

test("guest gallery pages without gaps", async () => {
  const E = "pages";
  await load(SAMPLE, E);
  const tok = await tokenFor(E);
  for (let i = 0; i < 65; i++) await upload(JPEG, { event: E });
  const seen = [];
  let cursor = "";
  do {
    const j = await (await req(`/api/gallery?e=${E}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: { "x-guest-token": tok } })).json();
    seen.push(...j.photos.map((p) => p.id));
    cursor = j.cursor;
  } while (cursor);
  assert.equal(seen.length, 65);
  assert.equal(new Set(seen).size, 65);
});

test("guest gallery closes 30 days after the last function", async () => {
  const E = "closed";
  await load(SAMPLE, E);
  await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Old wedding", startsAt: Date.UTC(2021, 5, 1) });
  const key = (await (await upload(JPEG, { event: E })).json()).key;
  const tok = await tokenFor(E);
  assert.equal((await req(`/api/gallery?e=${E}`, { headers: { "x-guest-token": tok } })).status, 410);
  assert.equal((await req(`/api/img?e=${E}&id=${key.split("/").pop().replace(".jpg", "")}&token=${tok}`)).status, 410);
  assert.equal((await (await req(`/api/event?e=${E}`, { headers: { "x-guest-token": tok } })).json()).galleryOpen, false);
  assert.equal((await req(`/api/admin/photos?e=${E}`, { headers: AUTH })).status, 200);   // the couple keep access
});

test("phone error reports: guest token, size and rate limits; only admin can read them", async () => {
  const E = "errs";
  await load(SAMPLE, E);
  const tok = await tokenFor(E);
  const log = (body, token = tok) => req(`/api/log?e=${E}`, { method: "POST", body, headers: { "x-guest-token": token, "content-type": "text/plain" } });
  assert.equal((await log("store: UnknownError", "x".repeat(20))).status, 403);
  assert.equal((await req(`/api/log?e=${E}`, { method: "POST", body: "no token" })).status, 403);
  assert.equal((await log("x".repeat(5000))).status, 413);
  assert.equal((await log("store: UnknownError\u0000 Error preparing Blob")).status, 204);

  assert.equal((await req(`/api/admin/errors?e=${E}`)).status, 401);
  const [first] = (await (await req(`/api/admin/errors?e=${E}`, { headers: AUTH })).json()).errors;
  assert.equal(first.message, "store: UnknownError  Error preparing Blob");

  const codes = [];
  for (let i = 0; i < 31; i++) codes.push((await log(`err ${i}`)).status);
  assert.equal(codes.filter((c) => c === 429).length, 2);          // 30 a minute, including the first
  assert.equal((await (await req(`/api/admin/errors?e=${E}`, { headers: AUTH })).json()).errors.length, 30);
});

// ---- admin sign-in (code by text, via the stand-in Twilio above) -------------------
const GOOD = "246810";
const startLogin = (login, headers = {}) => jsonReq("/api/auth/start", "POST", { login }, headers);
const verifyLogin = (login, code, headers = {}) => jsonReq("/api/auth/verify", "POST", { login, code }, headers);
async function signIn(login, headers = {}) {
  assert.equal((await startLogin(login, headers)).status, 200);
  const r = await verifyLogin(login, GOOD, headers);
  assert.equal(r.status, 200);
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith("admin_session="));
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/); assert.match(cookie, /Path=\/api/);
  return { cookie: cookie.split(";")[0], body: await r.json() };
}

test("sign-in: invite-only, one-time codes, sessions scoped to the person's events", async () => {
  const E = "signin";
  const IP = { "cf-connecting-ip": "203.0.113.1" };
  await load(SAMPLE, E);
  await load(SAMPLE, "other-wedding");

  // Not on any list: same answer, and Twilio is never called (no texting strangers)
  twilioCalls.length = 0;
  const stranger = await (await startLogin("+447700900123", IP)).json();
  assert.deepEqual([stranger.ok, stranger.devCode], [true, undefined]);
  assert.equal(twilioCalls.length, 0);
  assert.equal((await startLogin("not a number", IP)).status, 400);
  assert.equal((await startLogin("deanna@example.com", IP)).status, 400);       // no email sign-in

  // The master token adds the first owner; US numbers can be typed any way
  assert.equal((await jsonReq(`/api/admin/team?e=${E}`, "POST", { login: "(540) 555-0101", role: "owner" }, {})).status, 401);
  const added = await (await jsonReq(`/api/admin/team?e=${E}`, "POST", { login: "(540) 555-0101", role: "owner" })).json();
  assert.deepEqual(added.team.map((t) => [t.login, t.role]), [["+15405550101", "owner"]]);
  assert.equal((await jsonReq(`/api/admin/team?e=${E}`, "POST", { login: "555-0123" })).status, 400);
  assert.equal((await jsonReq(`/api/admin/team?e=${E}`, "POST", { login: "x@example" })).status, 400);

  // Listed: Twilio texts the code; nothing comes back to the browser
  twilioCalls.length = 0;
  const sent = await (await startLogin("1-540-555-0101", IP)).json();
  assert.deepEqual([sent.ok, sent.devCode], [true, undefined]);
  assert.equal(twilioCalls.length, 1);
  assert.equal(twilioCalls[0].path, "/v2/Services/VAtest/Verifications");
  assert.deepEqual(twilioCalls[0].form, { To: "+15405550101", Channel: "sms" });
  assert.equal(twilioCalls[0].auth, "Basic " + Buffer.from("ACtest:tw-secret").toString("base64"));

  // Wrong codes are checked with Twilio; five strikes and the code is dead, even the right one
  for (let i = 0; i < 5; i++) assert.equal((await verifyLogin("5405550101", "111111", IP)).status, 401);
  assert.deepEqual(twilioCalls.at(-1).form, { To: "+15405550101", Code: "111111" });
  const calls = twilioCalls.length;
  assert.equal((await verifyLogin("5405550101", GOOD, IP)).status, 401);
  assert.equal(twilioCalls.length, calls);                                            // without asking Twilio

  // A fresh code works once
  const { cookie, body } = await signIn("+1 540 555 0101", IP);
  assert.equal(body.login, "+15405550101");
  assert.deepEqual(body.events, [{ event: E, role: "owner", title: null }]);
  assert.equal((await verifyLogin("+15405550101", GOOD, IP)).status, 401);            // used up
  const H = { cookie };
  assert.equal((await (await req("/api/auth/me", { headers: H })).json()).login, "+15405550101");

  // Her event only
  assert.equal((await req(`/api/admin/stats?e=${E}`, { headers: H })).status, 200);
  assert.equal((await req(`/api/admin/stats?e=other-wedding`, { headers: H })).status, 401);
  assert.equal((await (await req(`/api/admin/whoami?e=${E}`, { headers: H })).json()).role, "owner");

  // Changes from another site are refused
  assert.equal((await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "X", startsAt: Date.now() }, { ...H, origin: "https://evil.example" })).status, 403);
  assert.equal((await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Haldi", startsAt: Date.now() }, H)).status, 200);

  // Owners manage the team; admins can't; the last owner can't remove herself
  assert.equal((await jsonReq(`/api/admin/team?e=${E}`, "POST", { login: "540 555 0102", role: "admin" }, H)).status, 200);
  const planner = await signIn("5405550102", IP);
  assert.equal((await jsonReq(`/api/admin/team?e=${E}`, "POST", { login: "5405550103" }, { cookie: planner.cookie })).status, 403);
  assert.equal((await req(`/api/admin/stats?e=${E}`, { headers: { cookie: planner.cookie } })).status, 200);
  assert.equal((await req(`/api/admin/team?e=${E}&login=%2B15405550101`, { method: "DELETE", headers: H })).status, 400);

  // Removing someone takes effect at once
  assert.equal((await req(`/api/admin/team?e=${E}&login=%2B15405550102`, { method: "DELETE", headers: H })).status, 200);
  assert.equal((await req(`/api/admin/stats?e=${E}`, { headers: { cookie: planner.cookie } })).status, 401);

  // Twilio refuses a number: a clear error, not a hang
  await jsonReq(`/api/admin/team?e=${E}`, "POST", { login: "+15005550001" });
  const bad = await startLogin("+15005550001", IP);
  assert.equal(bad.status, 502);
  assert.match((await bad.json()).error, /couldn't text/);

  // Sign out ends the session
  assert.equal((await jsonReq("/api/auth/logout", "POST", {}, H)).status, 200);
  assert.equal((await req(`/api/admin/stats?e=${E}`, { headers: H })).status, 401);
  assert.equal((await req("/api/auth/me", { headers: H })).status, 401);
  assert.equal((await req(`/api/admin/stats?e=${E}`, { headers: { cookie: "admin_session=" + "a".repeat(43) } })).status, 401);
});

test("sign-in: codes are rate limited per number", async () => {
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await startLogin("+15405550199", { "cf-connecting-ip": "203.0.113.9" })).status);
  assert.deepEqual(codes, [200, 200, 200, 429]);
});

test("upload without a header row (?headers=0); party comes back with the guest", async () => {
  const E = "no-header";
  const r = await req(`/api/admin/upload?e=${E}&headers=0`, { method: "POST", body: "Asha Patel,Table 3,,Patel family\nBo Lee,Table 7,2\n",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "text/csv" } });
  assert.equal(r.status, 200);
  const up = await r.json();
  assert.deepEqual([up.count, up.tables], [2, 2]);
  const token = new URL(up.guest_url).searchParams.get("token");
  const s = await (await req(`/api/search?e=${E}&q=asha`, { headers: { "x-guest-token": token } })).json();
  const g = await (await req(`/api/guest/${s.results[0].id}?e=${E}`, { headers: { "x-guest-token": token } })).json();
  assert.deepEqual([g.name, g.table, g.seat, g.party], ["Asha Patel", "Table 3", null, "Patel family"]);
  // The same file with the header option on is refused with a hint
  const bad = await req(`/api/admin/upload?e=${E}`, { method: "POST", body: "Asha Patel,Table 3\n",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "text/csv" } });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).details[0], /untick/);
});

test("uploader name is sanitized", async () => {
  await load(SAMPLE, "names");
  await upload(JPEG, { event: "names", headers: { "x-uploader": "Aunt <b>Meera</b>" } });
  const [p] = (await (await req("/api/admin/photos?e=names", { headers: AUTH })).json()).photos;
  assert.equal(p.uploader, "Aunt bMeerab");
});

test("manifest carries event + token in start_url", async () => {
  const m = await (await req("/api/manifest?e=test&token=abcdefghij0123456789")).json();
  assert.equal(m.start_url, "/camera?e=test&token=abcdefghij0123456789");
  assert.equal(m.display, "fullscreen");
  const bad = await (await req("/api/manifest?e=test&token=<script>")).json();
  assert.equal(bad.start_url, "/camera?e=test");
});

test("self-serve: email accounts, password sign-in, and creating an event", async () => {
  const IP = { "cf-connecting-ip": "203.0.113.77" };
  const post = (path, body, headers = {}) => jsonReq(path, "POST", body, { ...IP, ...headers });
  const cookieOf = (r) => r.headers.getSetCookie().find((c) => c.startsWith("admin_session=")).split(";")[0];

  assert.equal((await post("/api/auth/signup", { email: "nope", password: "long enough pw" })).status, 400);
  assert.equal((await post("/api/auth/signup", { email: "Host@Example.com", password: "short" })).status, 400);
  const up = await post("/api/auth/signup", { email: "Host@Example.com", password: "a long passphrase" });
  assert.equal(up.status, 200);
  const j = await up.json();
  assert.equal(j.login, "host@example.com");
  assert.deepEqual(j.events, []);
  const H = { cookie: cookieOf(up) };
  assert.equal((await post("/api/auth/signup", { email: "host@example.com", password: "another long one" })).status, 409);

  // wrong password, unknown account: same answer
  assert.equal((await post("/api/auth/login", { email: "host@example.com", password: "wrong password" })).status, 401);
  assert.equal((await post("/api/auth/login", { email: "who@example.com", password: "a long passphrase" })).status, 401);
  const inn = await post("/api/auth/login", { email: " HOST@example.com ", password: "a long passphrase" });
  assert.equal(inn.status, 200);

  // creating an event needs a session
  assert.equal((await post("/api/events", { title: "X", event: "xyz-party" })).status, 401);
  const avail = async (e) => (await (await req(`/api/events/available?e=${e}`, { headers: H })).json());
  assert.equal((await avail("ab")).available, false);
  assert.equal((await avail("admin")).available, false);
  assert.equal((await avail("test")).available, false);            // has guests (earlier tests)
  assert.equal((await avail("smith-jones-2027")).available, true);

  assert.equal((await post("/api/events", { title: "", event: "smith-jones-2027" }, H)).status, 400);
  const made = await post("/api/events", { title: "Smith & Jones Wedding", event: "Smith-Jones-2027", tz: "America/Chicago" }, H);
  assert.equal(made.status, 201);
  const m = await made.json();
  assert.equal(m.event, "smith-jones-2027");
  assert.deepEqual(m.events, [{ event: "smith-jones-2027", role: "owner", title: "Smith & Jones Wedding" }]);
  assert.equal((await post("/api/events", { title: "Again", event: "smith-jones-2027" }, H)).status, 409);

  // the owner can run it: upload a list, read the guest link, see the time zone
  const up2 = await req(`/api/admin/upload?e=smith-jones-2027`, { method: "POST", body: SAMPLE, headers: H });
  assert.equal(up2.status, 200);
  assert.equal((await (await req(`/api/admin/functions?e=smith-jones-2027`, { headers: H })).json()).tz, "America/Chicago");
  // ...but not someone else's event
  assert.equal((await req(`/api/admin/stats?e=test`, { headers: H })).status, 401);
  const ev = await (await guest(`/api/event?e=smith-jones-2027`, "smith-jones-2027")).json();
  assert.equal(ev.title, "Smith & Jones Wedding");
  assert.equal(ev.hosts, null);

  // details: rename, set the hosts; guests and the app manifest follow
  assert.equal((await jsonReq(`/api/admin/details?e=smith-jones-2027`, "PUT", { title: "" }, H)).status, 400);
  const det = await (await jsonReq(`/api/admin/details?e=smith-jones-2027`, "PUT", { title: "Ana & Ben's Wedding", hosts: " Ana  & Ben " }, H)).json();
  assert.deepEqual([det.title, det.hosts], ["Ana & Ben's Wedding", "Ana & Ben"]);
  const ev2 = await (await guest(`/api/event?e=smith-jones-2027`, "smith-jones-2027")).json();
  assert.deepEqual([ev2.title, ev2.hosts], ["Ana & Ben's Wedding", "Ana & Ben"]);
  const man = await (await req(`/api/manifest?e=smith-jones-2027`)).json();
  assert.equal(man.name, "Ana & Ben's Wedding · Camera");
  assert.equal(man.short_name, "Ana & Ben");

  // an owner can add a teammate by email; they sign up with that address and see the event
  assert.equal((await jsonReq(`/api/admin/team?e=smith-jones-2027`, "POST", { login: "Planner@Example.com" }, H)).status, 200);
  const mate = await (await post("/api/auth/signup", { email: "planner@example.com", password: "planner passphrase" })).json();
  assert.deepEqual(mate.events.map((x) => [x.event, x.role]), [["smith-jones-2027", "admin"]]);
});

test("admin edits, removes and adds single guests", async () => {
  const E = "edits";
  await load("name,table,seat,party\nJane Smith,Table 2,1,Smiths\nJohn Smith,Table 2,2,Smiths\nRavi Kumar,Table 10,,\n", E);
  const list = async (f = 0) => (await (await req(`/api/admin/guests?e=${E}&f=${f}`, { headers: AUTH })).json()).guests;

  // Needs admin access; sorted by table (naturally: 2 before 10), then name
  assert.equal((await req(`/api/admin/guests?e=${E}`)).status, 401);
  const before = await list();
  assert.deepEqual(before.map((g) => [g.name, g.table]), [["Jane Smith", "Table 2"], ["John Smith", "Table 2"], ["Ravi Kumar", "Table 10"]]);
  const jane = before[0];

  // Edit: new name and table, and guests find her by the new name
  let r = await jsonReq(`/api/admin/guest?e=${E}&id=${jane.id}`, "PUT", { name: "  Jane   Smith-Rao ", table: "Table 10", seat: "", party: "Raos" });
  assert.equal(r.status, 200);
  const edited = (await r.json()).guests.find((g) => g.id === jane.id);
  assert.deepEqual([edited.name, edited.table, edited.seat, edited.party], ["Jane Smith-Rao", "Table 10", "", "Raos"]);
  assert.deepEqual(await names("smith-rao", E), ["Jane Smith-Rao"]);
  const tok = await tokenFor(E);
  const g = await (await req(`/api/guest/${jane.id}?e=${E}`, { headers: { "x-guest-token": tok } })).json();
  assert.deepEqual(g.tablemates, ["Ravi Kumar"]);

  // Same rules as a CSV: name and table required, no second guest with the same name
  assert.equal((await jsonReq(`/api/admin/guest?e=${E}&id=${jane.id}`, "PUT", { name: "", table: "1" })).status, 400);
  assert.equal((await jsonReq(`/api/admin/guest?e=${E}&id=${jane.id}`, "PUT", { name: "Jane", table: "" })).status, 400);
  assert.equal((await jsonReq(`/api/admin/guest?e=${E}&id=${jane.id}`, "PUT", { name: "x".repeat(121), table: "1" })).status, 400);
  r = await jsonReq(`/api/admin/guest?e=${E}&id=${jane.id}`, "PUT", { name: "john smith", table: "1" });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /already on the guest list/);

  // Add one guest; a duplicate name is refused
  r = await jsonReq(`/api/admin/guests?e=${E}`, "POST", { name: "Late Guest", table: "Table 2", seat: "3" });
  assert.equal(r.status, 200);
  const added = await r.json();
  assert.ok(added.guests.some((x) => x.id === added.id && x.name === "Late Guest" && x.seat === "3"));
  assert.equal((await jsonReq(`/api/admin/guests?e=${E}`, "POST", { name: "Late  guest", table: "5" })).status, 409);
  assert.deepEqual(await names("late", E), ["Late Guest"]);

  // Remove
  r = await req(`/api/admin/guest?e=${E}&id=${added.id}`, { method: "DELETE", headers: AUTH });
  assert.equal(r.status, 200);
  assert.ok(!(await r.json()).guests.some((x) => x.id === added.id));
  assert.equal((await req(`/api/admin/guest?e=${E}&id=${added.id}`, { method: "DELETE", headers: AUTH })).status, 404);
  assert.deepEqual(await names("late", E), []);

  // A guest from another event can't be touched through this one
  await load("name,table\nOther Person,1\n", "edits-other");
  const other = (await (await req(`/api/admin/guests?e=edits-other`, { headers: AUTH })).json()).guests[0];
  assert.equal((await jsonReq(`/api/admin/guest?e=${E}&id=${other.id}`, "PUT", { name: "Hijack", table: "1" })).status, 404);
  assert.equal((await req(`/api/admin/guest?e=${E}&id=${other.id}`, { method: "DELETE", headers: AUTH })).status, 404);

  // Per-function lists: adding goes to the chosen function; an unknown function is refused
  const fnr = await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Reception", startsAt: Date.now(), seating: true })).json();
  assert.equal((await jsonReq(`/api/admin/guests?e=${E}&f=${fnr.id}`, "POST", { name: "Jane Smith-Rao", table: "Lotus" })).status, 200);
  assert.equal((await jsonReq(`/api/admin/guests?e=${E}&f=999`, "POST", { name: "A B", table: "1" })).status, 404);
  assert.deepEqual((await list(fnr.id)).map((x) => x.table), ["Lotus"]);
  assert.equal((await list()).length, 3);                  // the main list didn't change
});

test("invite list: import merges, add/edit/remove households, export for labels", async () => {
  const E = "invites";
  const imp = (csv) => req(`/api/admin/households/import?e=${E}`, { method: "POST", headers: { ...AUTH, "content-type": "text/csv" }, body: csv });
  const list = async () => (await (await req(`/api/admin/households?e=${E}`, { headers: AUTH })).json()).households;

  assert.equal((await req(`/api/admin/households?e=${E}`)).status, 401);
  let r = await imp("Guest,Household,Email,Address,City,State,ZIP\n" +
    "Asha Rao,The Rao Family,asha@example.com,12 Elm St,Marshall,VA,20115\nVikram Rao,The Rao Family,,,,,\nJen Park,,jen@example.com,,,,\n");
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.deepEqual([j.added, j.updated, j.people], [2, 0, 3]);
  assert.deepEqual(j.households.map((h) => [h.name, h.people.map((p) => p.name), h.email]),
    [["Jen Park", ["Jen Park"], "jen@example.com"], ["The Rao Family", ["Asha Rao", "Vikram Rao"], "asha@example.com"]]);

  // Re-import: empty cells keep saved values, new details fill in, a person can move household
  r = await imp("Guest,Household,Email,Phone\nAsha Rao,The Rao Family,,540 555 0100\nJen Park,The Rao Family,,\n");
  j = await r.json();
  assert.deepEqual([j.added, j.updated], [0, 1]);
  const rao = j.households.find((h) => h.name === "The Rao Family");
  assert.deepEqual([rao.email, rao.phone, rao.city], ["asha@example.com", "540 555 0100", "Marshall"]);
  assert.deepEqual(rao.people.map((p) => p.name).sort(), ["Asha Rao", "Jen Park", "Vikram Rao"]);
  assert.ok(!j.households.some((h) => h.name === "Jen Park"));      // left empty by the move, so dropped

  // A bad file changes nothing
  r = await imp("Guest,Email\nNew Person,not-an-email\n");
  assert.equal(r.status, 400);
  assert.match((await r.json()).details[0], /email/);
  assert.equal((await list()).length, 1);

  // Add one by hand; the name and people must be unique
  r = await jsonReq(`/api/admin/households?e=${E}`, "POST", { name: "", people: ["Sam Lee", "Kim Lee"], email: "sam@example.com", plusOnes: 2 });
  assert.equal(r.status, 200);
  j = await r.json();
  const lee = j.households.find((h) => h.id === j.id);
  assert.deepEqual([lee.name, lee.plusOnes], ["Sam Lee & Kim Lee", 2]);
  assert.equal((await jsonReq(`/api/admin/households?e=${E}`, "POST", { name: "the rao family", people: ["X Y"] })).status, 409);
  r = await jsonReq(`/api/admin/households?e=${E}`, "POST", { people: ["Jen Park"] });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /already in The Rao Family/);

  // Edit: rename, drop a person, add a person, change the address
  r = await jsonReq(`/api/admin/household?e=${E}&id=${lee.id}`, "PUT",
    { name: "The Lees", people: ["Sam Lee", "Ari Lee"], address1: "9 Oak Ave", city: "Leesburg", region: "VA", postal: "20175" });
  assert.equal(r.status, 200);
  const lees = (await r.json()).households.find((h) => h.id === lee.id);
  assert.deepEqual([lees.name, lees.people.map((p) => p.name), lees.email, lees.city], ["The Lees", ["Sam Lee", "Ari Lee"], "", "Leesburg"]);
  assert.equal((await jsonReq(`/api/admin/household?e=${E}&id=${lee.id}`, "PUT", { people: ["Asha Rao"] })).status, 409);

  // Export: a CSV download with one row per household
  r = await req(`/api/admin/households.csv?e=${E}`, { headers: AUTH });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-disposition"), /attachment; filename="invites-invite-list.csv"/);
  const rows = (await r.text()).trim().split("\r\n");
  assert.equal(rows[0], "Household,Guests,Email,Phone,Address 1,Address 2,City,State,ZIP,Country,Plus-ones,RSVP link");
  assert.ok(rows.some((x) => new RegExp(`^The Lees,Sam Lee & Ari Lee,,,9 Oak Ave,,Leesburg,VA,20175,,0,${BASE}/r/[a-z0-9]{20}$`).test(x)), rows.join("\n"));

  // Remove; another event's household can't be touched from here
  assert.equal((await req(`/api/admin/household?e=${E}&id=${lee.id}`, { method: "DELETE", headers: AUTH })).status, 200);
  assert.equal((await req(`/api/admin/household?e=${E}&id=${lee.id}`, { method: "DELETE", headers: AUTH })).status, 404);
  assert.equal((await jsonReq(`/api/admin/household?e=other-ev&id=${rao.id}`, "PUT", { people: ["Z Z"] })).status, 404);
  assert.deepEqual((await list()).map((h) => h.name), ["The Rao Family"]);
});

test("RSVP: a household answers at its own link; hosts see answers, set meals and a reply-by day", async () => {
  const E = "rsvp-ev";
  await req(`/api/admin/households/import?e=${E}`, { method: "POST", headers: { ...AUTH, "content-type": "text/csv" },
    body: "Guest,Household,Email,Plus-ones\nAsha Rao,The Raos,asha@example.com,1\nVikram Rao,The Raos,,\nJen Park,,jen@example.com,\n" });
  const hh = async () => (await (await req(`/api/admin/households?e=${E}`, { headers: AUTH })).json()).households;
  const raos = (await hh()).find((h) => h.name === "The Raos");
  assert.match(raos.rsvpToken, /^[a-z0-9]{20}$/);
  const rsvp = (body, token = raos.rsvpToken) => body === undefined
    ? req(`/api/rsvp/${token}`)
    : req(`/api/rsvp/${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  // Unknown link
  assert.equal((await rsvp(undefined, "x".repeat(20))).status, 404);
  assert.equal((await rsvp(undefined, "short;drop")).status, 404);

  // No schedule yet: one question about "the event"
  let s = await (await rsvp()).json();
  assert.deepEqual(s.functions.map((f) => f.id), [0]);
  assert.deepEqual([s.household.name, s.household.plusOnes, s.repliedAt, s.meals], ["The Raos", 1, null, []]);

  // Hosts add a schedule, meals and a reply-by day
  const sg = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Sangeet", startsAt: Date.now() + 86400e3 })).json()).id;
  const wd = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Wedding", startsAt: Date.now() + 2 * 86400e3, seating: true })).json()).id;
  assert.equal((await jsonReq(`/api/admin/rsvp-settings?e=${E}`, "PUT", { deadline: "2099-01-01", meals: "Chicken\nVeg" })).status, 200);
  assert.equal((await jsonReq(`/api/admin/rsvp-settings?e=${E}`, "PUT", { deadline: "soon" })).status, 400);
  assert.equal((await req(`/api/admin/rsvp-settings?e=${E}`)).status, 401);
  s = await (await rsvp()).json();
  assert.deepEqual(s.functions.map((f) => f.name), ["Sangeet", "Wedding"]);
  assert.deepEqual([s.meals, s.deadline, s.closed], [["Chicken", "Veg"], "2099-01-01", false]);
  const [asha, vikram] = s.people;

  // Incomplete reply refused with a reason
  let r = await rsvp({ people: [{ id: asha.id, attending: { [sg]: true } }] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Asha Rao at Wedding/);

  // Full reply with a plus-one
  const reply = {
    people: [{ id: asha.id, attending: { [sg]: true, [wd]: true }, meal: "Veg", dietary: "No nuts" },
             { id: vikram.id, attending: { [sg]: false, [wd]: true }, meal: "Chicken" }],
    plusOnes: [{ name: "Sam Lee", attending: { [sg]: false, [wd]: true }, meal: "Chicken" }],
    note: "So happy for you!",
  };
  r = await rsvp(reply);
  assert.equal(r.status, 200);
  s = await r.json();
  assert.ok(s.repliedAt > 0);
  assert.deepEqual(s.people.map((p) => [p.name, p.kind, p.attending[sg], p.attending[wd], p.meal]),
    [["Asha Rao", "invited", true, true, "Veg"], ["Vikram Rao", "invited", false, true, "Chicken"], ["Sam Lee", "plus_one", false, true, "Chicken"]]);

  // Changing the reply keeps the plus-one (same id), and they can't add a second
  const sam = s.people[2];
  r = await rsvp({ ...reply, plusOnes: [{ id: sam.id, name: "Sam Lee", attending: { [sg]: true, [wd]: true }, meal: "Veg" }] });
  s = await r.json();
  assert.equal(s.people[2].id, sam.id);
  assert.equal(s.people[2].meal, "Veg");
  assert.equal((await rsvp({ ...reply, plusOnes: [reply.plusOnes[0], { name: "Two", attending: { [sg]: false, [wd]: false } }] })).status, 400);
  // A plus-one who already has an invitation is refused
  r = await rsvp({ ...reply, plusOnes: [{ name: "Jen Park", attending: { [sg]: false, [wd]: true }, meal: "Veg" }] });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /own invitation/);

  // Hosts see it all; renaming a guest in the admin keeps her answers
  let raos2 = (await hh()).find((h) => h.id === raos.id);
  assert.equal(raos2.rsvpNote, "So happy for you!");
  assert.deepEqual(raos2.people.map((p) => p.name), ["Asha Rao", "Vikram Rao", "Sam Lee"]);
  await jsonReq(`/api/admin/household?e=${E}&id=${raos.id}`, "PUT", { name: "The Raos", people: ["Asha Rao-Mehta", "Vikram Rao"], plusOnes: 1 });
  raos2 = (await hh()).find((h) => h.id === raos.id);
  const renamed = raos2.people.find((p) => p.name === "Asha Rao-Mehta");
  assert.equal(renamed.id, asha.id);
  assert.deepEqual(renamed.answers, { [sg]: 1, [wd]: 1 });
  assert.ok(raos2.people.some((p) => p.name === "Sam Lee" && p.kind === "plus_one"));   // the admin edit leaves plus-ones alone

  // CSV for the caterer
  r = await req(`/api/admin/rsvps.csv?e=${E}`, { headers: AUTH });
  const rows = (await r.text()).trim().split("\r\n");
  assert.equal(rows[0], "Household,Guest,Plus-one,Sangeet,Wedding,Meal,Dietary,Note,Replied");
  assert.ok(rows.some((x) => x.startsWith("The Raos,Asha Rao-Mehta,,Yes,Yes,Veg,No nuts,So happy for you!,")), rows.join("\n"));
  assert.ok(rows.some((x) => x.startsWith("Jen Park,Jen Park,,,,,,,")));

  // Deleting a function drops its answers
  await req(`/api/admin/function?e=${E}&id=${sg}`, { method: "DELETE", headers: AUTH });
  s = await (await rsvp()).json();
  assert.deepEqual(Object.keys(s.people[0].attending), [String(wd)]);

  // After the reply-by day: read-only
  await jsonReq(`/api/admin/rsvp-settings?e=${E}`, "PUT", { deadline: "2020-01-01", meals: "Chicken\nVeg" });
  s = await (await rsvp()).json();
  assert.equal(s.closed, true);
  r = await rsvp(reply);
  assert.equal(r.status, 403);
  assert.equal((await r.json()).closed, true);
});

test("invite-only functions: only invited households are asked; import, toggle, counts and CSV follow", async () => {
  const E = "family-only";
  const mehndi = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Mehndi", startsAt: Date.now() + 86400e3, inviteOnly: true })).json()).id;
  const wedding = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Wedding", startsAt: Date.now() + 2 * 86400e3 })).json()).id;
  let fns = (await (await req(`/api/admin/functions?e=${E}`, { headers: AUTH })).json()).functions;
  assert.deepEqual(fns.map((f) => [f.name, f.inviteOnly]), [["Mehndi", true], ["Wedding", false]]);

  // Import: "Invited to" by name, any case; an unknown name is refused with the schedule's names
  const imp = (csv) => req(`/api/admin/households/import?e=${E}`, { method: "POST", headers: { ...AUTH, "content-type": "text/csv" }, body: csv });
  let r = await imp("Guest,Household,Invited to\nA B,Family,haldi\n");
  assert.equal(r.status, 400);
  assert.match((await r.json()).details[0], /no function called 'haldi'.*Mehndi, Wedding/);
  r = await imp("Guest,Household,Invited to\nAsha Rao,Family,mehndi\nVikram Rao,Family,\nJen Park,Friend,\n");
  assert.equal(r.status, 200);
  let hh = (await r.json()).households;
  const fam = hh.find((h) => h.name === "Family"), friend = hh.find((h) => h.name === "Friend");
  assert.deepEqual(fam.invitedTo, [mehndi]);
  assert.deepEqual(friend.invitedTo, []);

  // Each household's RSVP asks only what they're invited to
  const asks = async (h) => (await (await req(`/api/rsvp/${h.rsvpToken}`)).json()).functions.map((f) => f.name);
  assert.deepEqual(await asks(fam), ["Mehndi", "Wedding"]);
  assert.deepEqual(await asks(friend), ["Wedding"]);
  // ...and an answer for a function they weren't asked about isn't saved
  const st = await (await req(`/api/rsvp/${friend.rsvpToken}`)).json();
  r = await req(`/api/rsvp/${friend.rsvpToken}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ people: [{ id: st.people[0].id, attending: { [mehndi]: true, [wedding]: true } }] }) });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys((await r.json()).people[0].attending), [String(wedding)]);

  // Hosts invite and un-invite one household at a time
  r = await jsonReq(`/api/admin/household-invite?e=${E}&id=${friend.id}&f=${mehndi}`, "PUT", { invited: true });
  assert.deepEqual((await r.json()).invitedTo, [mehndi]);
  assert.deepEqual(await asks(friend), ["Mehndi", "Wedding"]);
  await req(`/api/rsvp/${friend.rsvpToken}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ people: [{ id: st.people[0].id, attending: { [mehndi]: true, [wedding]: true } }] }) });
  r = await jsonReq(`/api/admin/household-invite?e=${E}&id=${friend.id}&f=${mehndi}`, "PUT", { invited: false });
  assert.deepEqual((await r.json()).invitedTo, []);
  let s = await (await req(`/api/rsvp/${friend.rsvpToken}`)).json();
  assert.deepEqual(Object.keys(s.people[0].attending), [String(wedding)]);     // their Mehndi answer went with the invitation
  assert.equal((await jsonReq(`/api/admin/household-invite?e=${E}&id=${friend.id}&f=999`, "PUT", { invited: true })).status, 404);
  assert.equal((await jsonReq(`/api/admin/household-invite?e=${E}&id=${friend.id}&f=${mehndi}`, "PUT", { invited: "yes" })).status, 400);
  assert.equal((await jsonReq(`/api/admin/household-invite?e=other&id=${friend.id}&f=${mehndi}`, "PUT", { invited: true })).status, 404);

  // The schedule shows how many households are invited; the CSV says "Not invited"
  fns = (await (await req(`/api/admin/functions?e=${E}`, { headers: AUTH })).json()).functions;
  assert.equal(fns.find((f) => f.id === mehndi).invitedHouseholds, 1);
  const rows = (await (await req(`/api/admin/rsvps.csv?e=${E}`, { headers: AUTH })).text()).trim().split("\r\n");
  assert.equal(rows[0], "Household,Guest,Plus-one,Mehndi,Wedding,Meal,Dietary,Note,Replied");
  assert.ok(rows.some((x) => x.startsWith("Friend,Jen Park,,Not invited,Yes,")), rows.join("\n"));
  assert.ok(rows.some((x) => x.startsWith("Family,Asha Rao,,,,")), rows.join("\n"));

  // Turning invite-only off asks everyone; deleting the function drops its invitations
  const mf = fns.find((f) => f.id === mehndi);
  await jsonReq(`/api/admin/function?e=${E}&id=${mehndi}`, "PUT", { name: mf.name, startsAt: mf.startsAt, inviteOnly: false });
  assert.deepEqual(await asks(friend), ["Mehndi", "Wedding"]);
  await req(`/api/admin/function?e=${E}&id=${mehndi}`, { method: "DELETE", headers: AUTH });
  hh = (await (await req(`/api/admin/households?e=${E}`, { headers: AUTH })).json()).households;
  assert.deepEqual(hh.find((h) => h.name === "Family").invitedTo, []);
});

test("email invitations: settings, preview, test send, batches, once only, reminders, limits, the log", async () => {
  const E = "mail-ev";
  await jsonReq(`/api/admin/details?e=${E}`, "PUT", { title: "Asha & Vik's Wedding", hosts: "Asha & Vik" });
  await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Wedding", startsAt: Date.now() + 30 * 86400e3 });
  let r = await req(`/api/admin/households/import?e=${E}`, { method: "POST", headers: { ...AUTH, "content-type": "text/csv" },
    body: "Guest,Household,Email\nAnn One,The Ones,ann@example.com\nBo Two,The Twos,bo@example.com\nCy Three,The Threes,bounce@example.com\nDee Four,The Fours,\n" });
  const hh = Object.fromEntries((await r.json()).households.map((h) => [h.name, h]));

  // Settings: defaults, then the hosts' own words; a bad reply-to is refused
  let s = await (await req(`/api/admin/email-settings?e=${E}`, { headers: AUTH })).json();
  assert.equal(s.defaultSubject, "You're invited: Asha & Vik's Wedding");
  assert.equal(s.ready, true);
  assert.equal((await jsonReq(`/api/admin/email-settings?e=${E}`, "PUT", { replyTo: "nope" })).status, 400);
  s = await (await jsonReq(`/api/admin/email-settings?e=${E}`, "PUT", { subject: "Save the date!", message: "We can't wait.\n\nLove, A & V", replyTo: "Hosts@Example.com" })).json();
  assert.equal(s.replyTo, "hosts@example.com");

  // Preview: nothing sent; the household's own link; HTML escaped
  const pv = await (await jsonReq(`/api/admin/emails/preview?e=${E}`, "POST", { kind: "invite", id: hh["The Ones"].id })).json();
  assert.equal(pv.subject, "Save the date!");
  assert.equal(pv.to, "ann@example.com");
  assert.ok(pv.text.includes(`${BASE}/r/${hh["The Ones"].rsvpToken}`) && pv.text.includes("We can't wait."), pv.text);
  assert.ok(pv.html.includes("Asha &amp; Vik&#39;s Wedding") && !pv.html.includes("Vik's"), "html escaped");
  assert.equal(mails.length, 0);

  // Test send goes to the given address only, with a sample link
  r = await jsonReq(`/api/admin/emails/test?e=${E}`, "POST", { kind: "invite", to: "me@example.com" });
  assert.equal(r.status, 200);
  assert.equal(mails.at(-1).to, "me@example.com");
  assert.deepEqual(mails.at(-1).from, { email: "invites@hostlane.app", name: "Asha & Vik" });
  assert.equal(mails.at(-1).replyTo, "hosts@example.com");
  assert.ok(mails.at(-1).text.includes("/r/sample-link"));
  assert.equal((await jsonReq(`/api/admin/emails/test?e=${E}`, "POST", { kind: "invite", to: "x" })).status, 400);

  // Send: everyone with an email; a suppressed address fails without stopping the rest
  const ids = Object.values(hh).map((h) => h.id);
  r = await jsonReq(`/api/admin/emails/send?e=${E}`, "POST", { kind: "invite", ids });
  let j = await r.json();
  const status = (name) => j.results.find((x) => x.id === hh[name].id);
  assert.equal(status("The Ones").status, "sent");
  assert.equal(status("The Twos").status, "sent");
  assert.equal(status("The Threes").status, "failed");
  assert.match(status("The Threes").reason, /bounced/);
  assert.deepEqual([status("The Fours").status, status("The Fours").reason], ["skipped", "no email address"]);
  assert.equal(j.stopped, null);
  assert.equal(mails.filter((m) => m.to === "ann@example.com").length, 1);

  // Once only: a second run skips them, unless resend
  j = await (await jsonReq(`/api/admin/emails/send?e=${E}`, "POST", { kind: "invite", ids: [hh["The Ones"].id] })).json();
  assert.deepEqual(j.results[0], { id: hh["The Ones"].id, status: "skipped", reason: "already invited" });
  j = await (await jsonReq(`/api/admin/emails/send?e=${E}`, "POST", { kind: "invite", ids: [hh["The Ones"].id], resend: true })).json();
  assert.equal(j.results[0].status, "sent");

  // The household list carries the log
  let list = Object.fromEntries((await (await req(`/api/admin/households?e=${E}`, { headers: AUTH })).json()).households.map((h) => [h.name, h]));
  assert.ok(list["The Ones"].emails.invite > 0);
  assert.equal(list["The Ones"].emails.failed, null);
  assert.equal(list["The Threes"].emails.invite, null);
  assert.match(list["The Threes"].emails.failed.reason, /bounced/);

  // Reminders: only households that haven't replied
  const st = await (await req(`/api/rsvp/${hh["The Twos"].rsvpToken}`)).json();
  await req(`/api/rsvp/${hh["The Twos"].rsvpToken}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ people: [{ id: st.people[0].id, attending: { [st.functions[0].id]: true } }] }) });
  j = await (await jsonReq(`/api/admin/emails/send?e=${E}`, "POST", { kind: "reminder", ids: [hh["The Ones"].id, hh["The Twos"].id] })).json();
  assert.deepEqual(j.results.map((x) => x.status), ["sent", "skipped"]);
  assert.match(mails.at(-1).subject, /^Reminder: please reply for/);

  // A daily limit stops the run; the rest are reported as not sent
  dailyLimitAfter = mails.length;
  j = await (await jsonReq(`/api/admin/emails/send?e=${E}`, "POST", { kind: "invite", ids: [hh["The Ones"].id, hh["The Twos"].id], resend: true })).json();
  dailyLimitAfter = Infinity;
  assert.match(j.stopped, /daily sending limit/);
  assert.deepEqual(j.results.map((x) => x.status), ["failed", "skipped"]);

  // Bad requests
  assert.equal((await jsonReq(`/api/admin/emails/send?e=${E}`, "POST", { kind: "spam", ids })).status, 400);
  assert.equal((await jsonReq(`/api/admin/emails/send?e=${E}`, "POST", { kind: "invite", ids: Array.from({ length: 26 }, (_, i) => i + 1) })).status, 400);
  j = await (await jsonReq(`/api/admin/emails/send?e=other-ev`, "POST", { kind: "invite", ids: [hh["The Ones"].id] })).json();
  assert.equal(j.results[0].reason, "not on this event's list");
});

test("themes: the hosts choose, guest pages, RSVPs and emails follow, bad choices are refused", async () => {
  const E = "theme-ev";
  await jsonReq(`/api/admin/details?e=${E}`, "PUT", { title: "Look Test", hosts: "A & B" });
  let t = await (await req(`/api/admin/theme?e=${E}`, { headers: AUTH })).json();
  assert.deepEqual(t, { theme: "forest", accent: null });

  assert.equal((await jsonReq(`/api/admin/theme?e=${E}`, "PUT", { theme: "nope" })).status, 400);
  assert.equal((await jsonReq(`/api/admin/theme?e=${E}`, "PUT", { theme: "blush", accent: "#ffee99" })).status, 400);
  assert.equal((await jsonReq(`/api/admin/theme?e=nowhere`, "PUT", { theme: "blush" })).status, 400, "no such event yet");
  t = await (await jsonReq(`/api/admin/theme?e=${E}`, "PUT", { theme: "blush", accent: "#7A2E3E" })).json();
  assert.deepEqual(t, { theme: "blush", accent: "#7a2e3e" });

  // guests: /api/event and the household RSVP both say which look to wear
  const ev = await (await guest(`/api/event?e=${E}`, E)).json();
  assert.deepEqual(ev.theme, { theme: "blush", accent: "#7a2e3e" });
  const imp = await (await req(`/api/admin/households/import?e=${E}`, { method: "POST", headers: { ...AUTH, "content-type": "text/csv" },
    body: "Guest,Household,Email\nAnn One,The Ones,ann@example.com\n" })).json();
  const rs = await (await req(`/api/rsvp/${imp.households[0].rsvpToken}`)).json();
  assert.deepEqual(rs.event.theme, { theme: "blush", accent: "#7a2e3e" });

  // email wears it
  const pv = await (await jsonReq(`/api/admin/emails/preview?e=${E}`, "POST", { kind: "invite" })).json();
  assert.ok(pv.html.includes("#7a2e3e") && pv.html.includes("#fbf1ef"), "blush accent and paper in the email");

  // choosing the default again stores nothing special
  t = await (await jsonReq(`/api/admin/theme?e=${E}`, "PUT", { theme: "forest" })).json();
  assert.deepEqual(t, { theme: "forest", accent: null });
  assert.deepEqual((await (await guest(`/api/event?e=${E}`, E)).json()).theme, { theme: "forest", accent: null });
});

test("seating plan: tables with sizes, numbered seats, placing the people who said yes", async () => {
  const E = "plan-ev";
  const fid = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Dinner", startsAt: Date.now() + 5 * 86400e3, seating: true })).json()).id;
  const imp = await (await req(`/api/admin/households/import?e=${E}`, { method: "POST", headers: { ...AUTH, "content-type": "text/csv" },
    body: "Guest,Household\nAsha Rao,The Raos\nVik Rao,The Raos\nKid Rao,The Raos\nJen Park,The Parks\nLee Wu,The Wus\n" })).json();
  const hh = Object.fromEntries(imp.households.map((h) => [h.name, h]));
  const person = (h, name) => h.people.find((p) => p.name === name).id;
  const reply = async (h, answers) => req(`/api/rsvp/${h.rsvpToken}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ people: h.people.map((p) => ({ id: p.id, attending: { [fid]: answers[p.name] ?? false } })) }) });
  assert.equal((await reply(hh["The Raos"], { "Asha Rao": true, "Vik Rao": true, "Kid Rao": true })).status, 200);
  assert.equal((await reply(hh["The Parks"], { "Jen Park": true })).status, 200);
  assert.equal((await reply(hh["The Wus"], {})).status, 200);
  const plan = async () => (await (await req(`/api/admin/seating?e=${E}&f=${fid}`, { headers: AUTH })).json());
  const put = (body) => jsonReq(`/api/admin/seating?e=${E}&f=${fid}`, "PUT", body);

  // Only the people who said yes are offered; nobody is placed yet
  let p = await plan();
  assert.deepEqual(p.households.map((h) => [h.name, h.people.length]), [["The Parks", 1], ["The Raos", 3]]);
  assert.deepEqual(p.tables, []);

  // No table yet, and no size to make one from
  let r = await put({ assign: [{ personId: person(hh["The Parks"], "Jen Park"), table: "Table 1" }] });
  assert.equal(r.status, 404);
  assert.match((await r.json()).error, /Add it first/);
  r = await put({ tables: { add: [{}] } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Set seats per table first/);
  assert.equal((await put({ tableSize: 0 })).status, 400);

  // Set the size, add tables: they exist while empty, with numbered seats
  p = await (await put({ tableSize: 4, tables: { add: [{}, {}, { name: "Head table", size: 2 }] } })).json();
  assert.equal(p.tableSize, 4);
  assert.deepEqual(p.tables.map((t) => [t.name, t.size, t.slots.length, t.seated]), [["Head table", 2, 2, 0], ["Table 1", 4, 4, 0], ["Table 2", 4, 4, 0]]);
  assert.equal((await put({ tables: { add: [{ name: "table 1" }] } })).status, 409, "same name however typed");

  // A household sits together: first free seats, in order
  const raos = ["Asha Rao", "Vik Rao", "Kid Rao"].map((n) => ({ personId: person(hh["The Raos"], n), table: "Table 1" }));
  p = await (await put({ assign: raos })).json();
  const t1 = p.tables.find((t) => t.name === "Table 1");
  assert.deepEqual(t1.slots.map((s) => s?.name ?? null), ["Asha Rao", "Vik Rao", "Kid Rao", null]);
  assert.equal(t1.slots[0].party, "The Raos");
  assert.equal(p.households.find((h) => h.name === "The Raos").people[1].seat, "2");

  // The seats are on the list guests search
  const list = (await (await req(`/api/admin/guests?e=${E}&f=${fid}`, { headers: AUTH })).json()).guests;
  assert.deepEqual(list.map((g) => [g.name, g.table, g.seat]), [["Asha Rao", "Table 1", "1"], ["Kid Rao", "Table 1", "3"], ["Vik Rao", "Table 1", "2"]]);

  // Full tables, taken seats and wrong seat numbers are refused, and nothing half-applies
  const jen = person(hh["The Parks"], "Jen Park");
  r = await put({ assign: [{ personId: jen, table: "Table 1", seat: 2 }] });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /Seat 2 at Table 1 is taken by Vik Rao/);
  assert.equal((await put({ assign: [{ personId: jen, table: "Table 1", seat: 9 }] })).status, 400);
  p = await (await put({ assign: [{ personId: jen, table: "Table 1" }] })).json();
  assert.equal(p.tables.find((t) => t.name === "Table 1").slots[3].name, "Jen Park");
  const leeAnswer = person(hh["The Wus"], "Lee Wu");
  assert.equal((await put({ assign: [{ personId: leeAnswer, table: "Table 2" }] })).status, 400, "said no");
  // A batch with one bad change applies none of it: Kid's move to Table 2 is undone by Vik's clash with Asha in seat 1
  r = await put({ assign: [{ personId: person(hh["The Raos"], "Kid Rao"), table: "Table 2" }, { personId: person(hh["The Raos"], "Vik Rao"), table: "Table 1", seat: 1 }] });
  assert.equal(r.status, 409);
  assert.equal((await plan()).tables.find((t) => t.name === "Table 2").seated, 0);

  // Moving: leaves the old seat, takes a free one
  p = await (await put({ assign: [{ personId: jen, table: "Table 2", seat: 3 }] })).json();
  assert.equal(p.tables.find((t) => t.name === "Table 1").slots[3], null);
  assert.equal(p.tables.find((t) => t.name === "Table 2").slots[2].name, "Jen Park");

  // Resizing and removing never strand people
  r = await put({ tables: { resize: [{ name: "Table 1", size: 2 }] } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Move them first/);
  assert.equal((await put({ tables: { remove: ["Table 2"] } })).status, 400);
  assert.equal((await put({ tables: { resize: [{ name: "Table 2", size: 2 }] } })).status, 400, "Jen is in seat 3");
  assert.equal((await put({ assign: [{ personId: jen, table: "" }] })).status, 200);       // unseat first, then the table can go
  p = await (await put({ tables: { remove: ["Table 2"], resize: [{ name: "Head table", size: 3 }] } })).json();
  assert.deepEqual(p.tables.map((t) => [t.name, t.size]), [["Head table", 3], ["Table 1", 4]]);

  // Renaming a person renames the seat; changing an answer to no flags it; removing the person removes the seat
  const asha = person(hh["The Raos"], "Asha Rao");
  const hs = await (await req(`/api/admin/households?e=${E}`, { headers: AUTH })).json();
  const raosNow = hs.households.find((h) => h.name === "The Raos");
  await jsonReq(`/api/admin/household?e=${E}&id=${raosNow.id}`, "PUT", { name: "The Raos", people: ["Asha Rao-Shah", "Vik Rao", "Kid Rao"] });
  assert.equal((await plan()).tables.find((t) => t.name === "Table 1").slots[0].name, "Asha Rao-Shah");
  await reply(hh["The Raos"], { "Asha Rao": true, "Vik Rao": false, "Kid Rao": true });   // helper keys by the names at import
  p = await plan();
  assert.deepEqual(p.notComing.map((x) => [x.name, x.table]), [["Vik Rao", "Table 1"]]);
  p = await (await put({ assign: [{ personId: person(hh["The Raos"], "Vik Rao"), table: "" }] })).json();
  assert.deepEqual(p.notComing, []);
  await jsonReq(`/api/admin/household?e=${E}&id=${raosNow.id}`, "PUT", { name: "The Raos", people: ["Asha Rao-Shah"] });
  assert.deepEqual((await plan()).tables.find((t) => t.name === "Table 1").slots.map((s) => s?.name ?? null), ["Asha Rao-Shah", null, null, null]);

  // A table that exists only on a CSV list is adopted, sized to fit who's there; its seats count
  const up = await req(`/api/admin/upload?e=${E}&f=${fid}`, { method: "POST", headers: { ...AUTH, "content-type": "text/csv" }, body: "Name,Table\nSam Old,Garden\nPat Old,Garden\nQuinn Old,Garden\n" });
  assert.equal(up.status, 200);
  p = await plan();
  const garden = p.tables.find((t) => t.name === "Garden");
  assert.deepEqual([garden.size, garden.seated], [4, 3]);     // the default size (4) holds three
  assert.equal(garden.extra.length, 3, "no seat numbers on the list: seated, without a numbered seat");

  assert.equal((await req(`/api/admin/seating?e=${E}&f=999`, { headers: AUTH })).status, 404);
});

test("timeline settings: public to read, the owner's token to change, and isolated from the host token", async () => {
  const SUPER = { authorization: "Bearer super-secret" };
  const put = (body, headers = SUPER) => req("/api/super/timeline", { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });

  // Anyone can read the settings hosts' screens plan with (nothing secret in them)
  let pub = await (await req("/api/timeline-config")).json();
  assert.equal(pub.custom, false);
  assert.equal(pub.config.types.wedding.invite.before, 56);
  assert.deepEqual(pub.config.styles, [{ id: "classic", name: "Classic", days: 24 }]);
  assert.equal(pub.config.vendors, undefined, "hosts' settings carry no printers");
  for (const secret of ["Standard printer", "standard", "proofDays", "vendor"]) assert.ok(!JSON.stringify(pub).includes(secret), `public settings leak "${secret}"`);

  // Owner routes: no token, a wrong token, and the host master token (ADMIN_TOKEN) are all refused
  for (const headers of [{}, { authorization: "Bearer nope" }, AUTH]) {
    assert.equal((await req("/api/super/timeline", { headers })).status, 401);
    assert.equal((await put(pub.config, headers)).status, 401);
  }
  assert.equal((await req("/api/super/whoami", { headers: SUPER })).status, 200);

  // The owner sees the saved settings and the built-in defaults
  const cur = await (await req("/api/super/timeline", { headers: SUPER })).json();
  assert.equal(cur.defaults.types.wedding.invite.before, 56);

  // A bad change is explained and saves nothing
  const bad = JSON.parse(JSON.stringify(cur.config)); bad.types.wedding.rsvp.before = 40;
  let r = await put(bad);
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /first reminder/i);
  assert.equal((await (await req("/api/timeline-config")).json()).custom, false);

  // A good change: a slower printer, wedding invitations at 10 weeks. Hosts' reads see it at once.
  const good = JSON.parse(JSON.stringify(cur.config));
  good.types.wedding.invite.before = 70;
  good.vendors.push({ id: "slow", name: "Slow Press", proofDays: 14, productionDays: 21, shippingDays: 10 });
  good.styles.push({ id: "foil", name: "Gold foil", vendor: "slow", extraDays: 7 });
  r = await put(good);
  assert.equal(r.status, 200);
  pub = await (await req("/api/timeline-config")).json();
  assert.equal(pub.custom, true);
  assert.equal(pub.config.types.wedding.invite.before, 70);
  assert.deepEqual(pub.config.styles, [{ id: "classic", name: "Classic", days: 24 }, { id: "foil", name: "Gold foil", days: 52 }]);
  assert.ok(!JSON.stringify(pub).includes("Slow Press"), "still no printer names for hosts");
  assert.equal((await (await req("/api/super/timeline", { headers: SUPER })).json()).config.vendors.length, 2, "the owner sees the printers");
  assert.equal(pub.config.types.wedding.name, "Wedding");

  // Back to the built-in defaults
  r = await req("/api/super/timeline", { method: "DELETE", headers: SUPER });
  assert.equal(r.status, 200);
  pub = await (await req("/api/timeline-config")).json();
  assert.deepEqual([pub.custom, pub.config.types.wedding.invite.before], [false, 56]);

  // Guessing the token is slowed down: ten wrong tries from one address, then even the right one waits
  const ip = { "cf-connecting-ip": "203.0.113.77" };
  for (let i = 0; i < 10; i++) assert.equal((await req("/api/super/whoami", { headers: { ...ip, authorization: `Bearer guess-${i}` } })).status, 401);
  assert.equal((await req("/api/super/whoami", { headers: { ...ip, ...SUPER } })).status, 429);
  assert.equal((await req("/api/super/whoami", { headers: SUPER })).status, 200, "other addresses are unaffected");
});

test("one guest list: seating only sets seats on the people already there", async () => {
  const E = "onelist";
  const households = async () => (await (await req(`/api/admin/households?e=${E}`, { headers: AUTH })).json()).households;
  const people = async () => (await households()).flatMap((h) => h.people.map((p) => ({ ...p, household: h.name })));
  const seated = async (f = 0) => (await (await req(`/api/admin/guests?e=${E}&f=${f}`, { headers: AUTH })).json()).guests;

  // A seating CSV adds its names to the one list, grouped into a household by party
  await load("Guest,Table,Party\nAsha Rao,Table 1,The Rao Family\nVik Rao,Table 1,The Rao Family\nSam Lee,Table 2,\n", E);
  let ps = await people();
  assert.deepEqual(ps.map((p) => [p.name, p.household]).sort(), [["Asha Rao", "The Rao Family"], ["Sam Lee", "Sam Lee"], ["Vik Rao", "The Rao Family"]]);
  assert.equal((await seated()).length, 3);

  // Uploading again doesn't duplicate anyone, and keeps what's known about them (their household)
  await load("Guest,Table\nAsha Rao,Table 9\n", E);
  ps = await people();
  assert.equal(ps.length, 3);
  assert.deepEqual((await seated()).map((g) => [g.name, g.table]), [["Asha Rao", "Table 9"]]);   // Vik and Sam are off this chart, still on the list

  // The same person gets a seat in each function: one record, two seats
  const fn = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Reception", startsAt: Date.now() + 864e5, seating: true })).json()).id;
  const asha = (await seated())[0];
  let r = await jsonReq(`/api/admin/guests?e=${E}&f=${fn}`, "POST", { name: "asha rao", table: "Lotus", seat: "4" });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).id, asha.id, "adding to another function seats the same person");
  assert.equal((await people()).length, 3);
  assert.equal((await jsonReq(`/api/admin/guests?e=${E}&f=${fn}`, "POST", { name: "Asha Rao", table: "Rose" })).status, 409);

  // Renaming her on one list renames her everywhere
  r = await jsonReq(`/api/admin/guest?e=${E}&id=${asha.id}&f=${fn}`, "PUT", { name: "Asha Rao-Patel", table: "Lotus", seat: "4" });
  assert.equal(r.status, 200);
  assert.deepEqual((await seated(0)).map((g) => g.name), ["Asha Rao-Patel"]);
  assert.ok((await people()).some((p) => p.name === "Asha Rao-Patel"));

  // Taking someone off a list only removes the seat. The person, and their other seat, stay.
  assert.equal((await req(`/api/admin/guest?e=${E}&id=${asha.id}&f=${fn}`, { method: "DELETE", headers: AUTH })).status, 200);
  assert.deepEqual((await seated(fn)).length, 0);
  assert.equal((await seated(0)).length, 1);
  assert.equal((await people()).length, 3);

  // Removing a household removes its people and their seats
  const rao = (await households()).find((h) => h.name === "The Rao Family");
  assert.equal((await req(`/api/admin/household?e=${E}&id=${rao.id}`, { method: "DELETE", headers: AUTH })).status, 200);
  assert.deepEqual(await seated(0), []);
  assert.deepEqual((await people()).map((p) => p.name), ["Sam Lee"]);
});

test("seats point at real tables: a typed-in table exists, with a size that fits, and can't be removed while occupied", async () => {
  const E = "tableids";
  await load("Guest,Table,Seat\nAsha Rao,Lotus,2\nVik Rao,Lotus,12\nSam Lee,Rose,\n", E);
  const plan = async () => (await (await req(`/api/admin/seating?e=${E}&f=0`, { headers: AUTH })).json()).tables;
  let t = await plan();
  const lotus = t.find((x) => x.name === "Lotus");
  assert.ok(lotus.size >= 12 && lotus.seated === 2, "the table grew to hold seat 12");
  assert.equal(t.find((x) => x.name === "Rose").seated, 1);

  // Typing a table in Manage guests makes it (and the plan shows it) with the default size
  const r = await jsonReq(`/api/admin/guests?e=${E}`, "POST", { name: "Kim Lee", table: "Garden", seat: "1" });
  assert.equal(r.status, 200);
  t = await plan();
  const garden = t.find((x) => x.name === "Garden");
  assert.ok(garden && garden.size >= 1 && garden.seated === 1);

  // Same table typed differently is the same table
  await jsonReq(`/api/admin/guests?e=${E}`, "POST", { name: "Joe Lee", table: "  garden ", seat: "2" });
  t = await plan();
  assert.equal(t.filter((x) => x.name.toLowerCase() === "garden").length, 1);
  assert.equal(t.find((x) => x.name === "Garden").seated, 2);

  // An occupied table can't be removed (the plan refuses, and the database would too)
  const rm = await jsonReq(`/api/admin/seating?e=${E}&f=0`, "PUT", { tables: { remove: ["Garden"] } });
  assert.equal(rm.status, 400);
});

test("onboarding: the host says what kind of event, when, and how invitations go out; the reply-by day is filled in", async () => {
  const IP = { "cf-connecting-ip": "203.0.113.88" };
  const post = (path, body, headers = {}) => jsonReq(path, "POST", body, { ...IP, ...headers });
  const up = await post("/api/auth/signup", { email: "onboard@example.com", password: "an onboarding passphrase" });
  const H = { cookie: up.headers.getSetCookie().find((c) => c.startsWith("admin_session=")).split(";")[0] };
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

  // half-answered or odd answers are refused in plain words
  assert.equal((await post("/api/events", { title: "A", event: "onboard-a", type: "wedding" }, H)).status, 400);
  assert.equal((await post("/api/events", { title: "A", event: "onboard-a", type: "moon-landing", date: day(100) }, H)).status, 400);
  assert.equal((await post("/api/events", { title: "A", event: "onboard-a", type: "wedding", date: "2027-02-31" }, H)).status, 400);
  assert.equal((await post("/api/events", { title: "A", event: "onboard-a", type: "wedding", date: day(100), medium: "carrier-pigeon" }, H)).status, 400);
  assert.equal((await post("/api/events", { title: "A", event: "onboard-a", type: "wedding", date: day(100), medium: "physical", style: "nope" }, H)).status, 400);

  // a wedding 200 days out, printed invitations: stored, and the reply-by day is the plan's (25 days before)
  const made = await post("/api/events", { title: "Onboard Wedding", event: "onboard-w", type: "wedding", date: day(200), medium: "physical", style: "classic" }, H);
  assert.equal(made.status, 201);
  const plan = await (await req("/api/admin/plan?e=onboard-w", { headers: H })).json();
  assert.deepEqual([plan.set, plan.type, plan.date, plan.medium, plan.style], [true, "wedding", day(200), "physical", "classic"]);
  const rs = await (await req("/api/admin/rsvp-settings?e=onboard-w", { headers: H })).json();
  assert.equal(rs.deadline, day(200 - 25));

  // changing the plan to short notice keeps the reply-by day the host already has (and never names a printer)
  const r = await jsonReq("/api/admin/plan?e=onboard-w", "PUT", { type: "shower", date: day(7), medium: "electronic" }, H);
  assert.equal(r.status, 200);
  const after = await r.json();
  assert.deepEqual([after.type, after.medium, after.style], ["shower", "electronic", null]);
  assert.equal((await (await req("/api/admin/rsvp-settings?e=onboard-w", { headers: H })).json()).deadline, day(200 - 25));
  assert.ok(!JSON.stringify(after).includes("printer"));
  assert.equal((await jsonReq("/api/admin/plan?e=onboard-w", "PUT", { type: "shower" }, H)).status, 400);
  assert.equal((await req("/api/admin/plan?e=onboard-w")).status, 401);

  // an event made without the plan works as before, and says it hasn't been set
  assert.equal((await post("/api/events", { title: "Plain", event: "onboard-plain" }, H)).status, 201);
  const none = await (await req("/api/admin/plan?e=onboard-plain", { headers: H })).json();
  assert.deepEqual([none.set, none.type, none.date, none.medium], [false, null, null, "electronic"]);
  // a short-notice event has no reply-by day to fill in
  assert.equal((await post("/api/events", { title: "Soon", event: "onboard-soon", type: "wedding", date: day(5) }, H)).status, 201);
  assert.equal((await (await req("/api/admin/rsvp-settings?e=onboard-soon", { headers: H })).json()).deadline, null);
});

test("delete my account: needs the password and the typed email; leaves others' events alone; removes what's only theirs", async () => {
  const IP = { "cf-connecting-ip": "203.0.113.99" };
  const post = (path, body, headers = {}) => jsonReq(path, "POST", body, { ...IP, ...headers });
  const cookieOf = (r) => r.headers.getSetCookie().find((c) => c.startsWith("admin_session=")).split(";")[0];
  const PW = "a deletion passphrase";
  const signup = async (email) => ({ email, H: { cookie: cookieOf(await post("/api/auth/signup", { email, password: PW })) } });
  const ann = await signup("ann-del@example.com"), bo = await signup("bo-del@example.com");

  // Ann owns three events: one of her own (with a guest list and a photo), one shared with Bo as a co-owner, one where Bo is only an admin
  const mk = (who, event) => post("/api/events", { title: `${event} party`, event }, who.H);
  for (const e of ["del-mine", "del-shared", "del-teamed"]) assert.equal((await mk(ann, e)).status, 201);
  assert.equal((await jsonReq("/api/admin/team?e=del-shared", "POST", { login: bo.email, role: "owner" }, ann.H)).status, 200);
  assert.equal((await jsonReq("/api/admin/team?e=del-teamed", "POST", { login: bo.email, role: "admin" }, ann.H)).status, 200);
  await load("Guest,Table,Party\nAsha Rao,Table 1,The Raos\nVik Rao,Table 1,The Raos\n", "del-mine");
  const tok = await tokenFor("del-mine");
  assert.equal((await upload(JPEG, { event: "del-mine", token: tok })).status, 201);

  // what it would do
  const acct = await (await req("/api/auth/account", { headers: ann.H })).json();
  assert.equal(acct.canDelete, true);
  assert.deepEqual(acct.events.map((e) => [e.event, e.outcome]), [["del-mine", "delete"], ["del-shared", "leave"], ["del-teamed", "blocked"]]);
  assert.equal(acct.events[0].people, 2);
  assert.equal(acct.events[0].photos, 1);
  assert.equal((await req("/api/auth/account")).status, 401);

  // refused: no session, wrong email typed, wrong password, and the only-owner-with-a-team event
  assert.equal((await post("/api/auth/delete-account", { password: PW, confirm: ann.email })).status, 401);
  assert.equal((await post("/api/auth/delete-account", { password: PW, confirm: "someone@else.com" }, ann.H)).status, 400);
  assert.equal((await post("/api/auth/delete-account", { password: "wrong password here", confirm: ann.email }, ann.H)).status, 401);
  const blocked = await post("/api/auth/delete-account", { password: PW, confirm: ann.email }, ann.H);
  assert.equal(blocked.status, 409);
  assert.deepEqual((await blocked.json()).blocked.map((e) => e.event), ["del-teamed"]);
  assert.equal((await req("/api/admin/stats?e=del-mine", { headers: ann.H })).status, 200, "nothing was deleted");

  // make Bo an owner of the last one too; now it goes through
  assert.equal((await jsonReq("/api/admin/team?e=del-teamed", "POST", { login: bo.email, role: "owner" }, ann.H)).status, 200);
  const gone = await post("/api/auth/delete-account", { password: PW, confirm: " ANN-del@example.com " }, ann.H);
  assert.equal(gone.status, 200);
  const done = await gone.json();
  assert.deepEqual(done.deleted.map((e) => e.event), ["del-mine"]);
  assert.deepEqual(done.left.map((e) => e.event).sort(), ["del-shared", "del-teamed"]);

  // she is gone: no session, no sign-in; her own event and its data are gone (the address is free again); Bo's events live on
  assert.equal((await req("/api/auth/me", { headers: ann.H })).status, 401);
  assert.equal((await post("/api/auth/login", { email: ann.email, password: PW })).status, 401);
  assert.equal((await (await req("/api/events/available?e=del-mine", { headers: bo.H })).json()).available, true);
  assert.equal((await req("/api/admin/stats?e=del-mine", { headers: bo.H })).status, 401);
  const mine = await (await req("/api/auth/me", { headers: bo.H })).json();
  assert.deepEqual(mine.events.map((e) => [e.event, e.role]), [["del-shared", "owner"], ["del-teamed", "owner"]]);

  // someone with no events can delete too, and the email can be used to sign up again
  const cy = await signup("cy-del@example.com");
  assert.equal((await post("/api/auth/delete-account", { password: PW, confirm: cy.email }, cy.H)).status, 200);
  assert.equal((await post("/api/auth/signup", { email: cy.email, password: PW })).status, 200);
});
