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

before(async () => {
  const wrangler = join(ROOT, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "seating-finder", "--local", "--persist-to", persist],
    { cwd: ROOT, stdio: "ignore", env: { ...process.env, CI: "1" } });
  await new Promise((r) => twilioFake.listen(TWILIO_PORT, "127.0.0.1", r));
  dev = spawn(wrangler, ["dev", "--port", String(PORT), "--persist-to", persist, "--var", `ADMIN_TOKEN:${ADMIN}`, "--var", "DEV_CODE_ECHO:1",
    "--var", `TWILIO_BASE:http://127.0.0.1:${TWILIO_PORT}`, "--var", "TWILIO_ACCOUNT_SID:ACtest", "--var", "TWILIO_AUTH_TOKEN:tw-secret",
    "--var", "TWILIO_VERIFY_SID:VAtest"],
    { cwd: ROOT, stdio: "ignore", env: { ...process.env, CI: "1" } });
  for (let i = 0; i < 60; i++) {
    try { await fetch(BASE + "/"); return; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error("wrangler dev did not start");
});

after(() => { dev?.kill(); twilioFake.close(); rmSync(persist, { recursive: true, force: true }); });

// ---- helpers ----------------------------------------------------------------
const req = (path, init = {}) => fetch(BASE + path, init);
// Upload a named guest list. Names are unique, so (like re-uploading used to) this first deletes a list of the same name.
const load = async (csv, event = "test", name = "Main list") => {
  const { lists } = await (await req(`/api/admin/lists?e=${event}`, { headers: AUTH })).json();
  for (const l of lists.filter((x) => x.name.toLowerCase() === name.toLowerCase())) {
    await req(`/api/admin/list?e=${event}&id=${l.id}`, { method: "DELETE", headers: AUTH });
  }
  return req(`/api/admin/upload?e=${event}&name=${encodeURIComponent(name)}`, { method: "POST", body: csv, headers: AUTH });
};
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
test("static assets served without the Worker", async () => {
  const r = await req("/");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Find your seat/i);
});

test("admin requires auth", async () => {
  assert.equal((await req("/api/admin/upload?e=test&name=x", { method: "POST", body: SAMPLE })).status, 401);
  assert.equal((await req("/api/admin/upload?e=test&name=x", { method: "POST", body: SAMPLE,
    headers: { authorization: "Bearer nope" } })).status, 401);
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
  const bad = await req("/api/admin/upload?e=test&name=Broken", { method: "POST", body: "name,table\nX Y,\n", headers: AUTH });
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
  const up = await load("name,table\nJane Smith,Lotus\nRavi Kumar,Lotus\n", E, "Reception list");
  assert.equal(up.status, 200);
  const chosen = (await up.json()).lists.find((l) => l.name === "Reception list").id;
  // the function picks its list; a list that isn't this event's is refused
  const pick = (body) => jsonReq(`/api/admin/function?e=${E}&id=${b.id}`, "PUT", { name: "Reception", startsAt: t0 + 2 * HOUR, seating: true, ...body });
  assert.equal((await pick({ listId: 999999 })).status, 404);
  assert.equal((await pick({ listId: chosen })).status, 200);

  const tok = await tokenFor(E);
  const find = async (f) => (await (await req(`/api/search?e=${E}&q=jane&f=${f}`, { headers: { "x-guest-token": tok } })).json()).results;
  assert.equal((await find(b.id))[0].table, "Lotus");
  assert.equal((await find(0))[0].table, "Table 1");
  assert.equal((await find(a.id))[0].table, "Table 1");     // no chart of its own: the main list
  const hit = (await find(b.id))[0];
  const g = await (await req(`/api/guest/${hit.id}?e=${E}`, { headers: { "x-guest-token": tok } })).json();
  assert.deepEqual(g.tablemates, ["Ravi Kumar"]);           // only from the same function

  // guests see the schedule
  const ev = await (await req(`/api/event?e=${E}`, { headers: { "x-guest-token": tok } })).json();
  assert.deepEqual(ev.functions.map((f) => [f.name, f.seating]), [["Mehndi", false], ["Reception", true]]);
  assert.equal(ev.galleryOpen, true);
  assert.equal((await req(`/api/event?e=${E}`)).status, 403);

  // edit and delete (the function's guest list stays, and the main list serves it again)
  const ed = await (await jsonReq(`/api/admin/function?e=${E}&id=${a.id}`, "PUT", { name: "Mehndi & Haldi", startsAt: t0, seating: false })).json();
  assert.equal(ed.functions[0].name, "Mehndi & Haldi");
  assert.equal(ed.functions[1].guests, 2);
  assert.equal(ed.functions[1].listName, "Reception list");
  assert.equal((await jsonReq(`/api/admin/function?e=other&id=${a.id}`, "PUT", { name: "x", startsAt: t0 })).status, 404);
  const del = await (await req(`/api/admin/function?e=${E}&id=${b.id}`, { method: "DELETE", headers: AUTH })).json();
  assert.deepEqual(del.functions.map((f) => f.id), [a.id]);
  assert.equal((await find(b.id))[0].table, "Table 1");     // the deleted function now falls back to the main list
  const left = (await (await req(`/api/admin/lists?e=${E}`, { headers: AUTH })).json()).lists;
  assert.deepEqual(left.map((l) => l.name).sort(), ["Main list", "Reception list"]);
});

test("name lookup for photo credits spans every seating list, each name once", async () => {
  const E = "credits";
  await load("name,table\nJane Smith,1\nPriya Patel,2\n", E);
  const f = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Reception", startsAt: Date.now(), seating: true })).json()).id;
  await load("name,table\nJane Smith,Lotus\nPriyanka Shah,Rose\n", E, "Reception");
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
  assert.equal((await jsonReq(`/api/admin/team?e=${E}`, "POST", { login: "x@example.com" })).status, 400);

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
  assert.deepEqual(body.events, [{ event: E, role: "owner" }]);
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
  const r = await req(`/api/admin/upload?e=${E}&name=Main&headers=0`, { method: "POST", body: "Asha Patel,Table 3,,Patel family\nBo Lee,Table 7,2\n",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "text/csv" } });
  assert.equal(r.status, 200);
  const up = await r.json();
  assert.deepEqual([up.count, up.tables], [2, 2]);
  const token = new URL(up.guest_url).searchParams.get("token");
  const s = await (await req(`/api/search?e=${E}&q=asha`, { headers: { "x-guest-token": token } })).json();
  const g = await (await req(`/api/guest/${s.results[0].id}?e=${E}`, { headers: { "x-guest-token": token } })).json();
  assert.deepEqual([g.name, g.table, g.seat, g.party], ["Asha Patel", "Table 3", null, "Patel family"]);
  // The same file with the header option on is refused with a hint
  const bad = await req(`/api/admin/upload?e=${E}&name=Other`, { method: "POST", body: "Asha Patel,Table 3\n",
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

test("guest lists: unique names, created date, delete, main list, per-function choice", async () => {
  const E = "lists";
  const up = (name, csv = "name,table\nAsha Patel,1\n") =>
    req(`/api/admin/upload?e=${E}&name=${encodeURIComponent(name)}`, { method: "POST", headers: AUTH, body: csv });
  const lists = async () => (await (await req(`/api/admin/lists?e=${E}`, { headers: AUTH })).json()).lists;
  const find = async (q, f = 0) => (await (await req(`/api/search?e=${E}&q=${q}&f=${f}`, { headers: { "x-guest-token": await tokenFor(E) } })).json()).results;

  assert.equal((await up("")).status, 400);                       // a name is required
  assert.equal((await req(`/api/admin/upload?e=${E}`, { method: "POST", headers: AUTH, body: "name,table\nA B,1\n" })).status, 400);
  const before = Date.now();
  const first = await up("Rohan's family", "name,table\nAsha Patel,1\nVik Rao,2\n");
  assert.equal(first.status, 200);
  assert.equal((await first.json()).name, "Rohan's family");
  const [a] = await lists();
  assert.equal(a.name, "Rohan's family");
  assert.ok(a.createdAt >= before && a.createdAt <= Date.now());
  assert.deepEqual([a.guests, a.tables, a.isMain], [2, 2, true]);   // the first list becomes the main list

  // names are unique whatever the case or spacing; a refused upload leaves nothing behind
  assert.equal((await up("  rohan's   FAMILY ")).status, 409);
  assert.equal((await lists()).length, 1);

  // a second list, chosen by a seated function
  assert.equal((await up("Deanna's family", "name,table\nAsha Patel,Lotus\nMira Das,Lotus\n")).status, 200);
  const [b] = await lists();                                        // newest first
  assert.equal(b.name, "Deanna's family");
  assert.equal(b.isMain, false);
  const fid = (await (await jsonReq(`/api/admin/functions?e=${E}`, "POST", { name: "Sangeet", startsAt: Date.now(), seating: true, listId: b.id })).json()).id;
  assert.equal((await find("asha", fid))[0].table, "Lotus");
  assert.equal((await find("asha", 0))[0].table, "1");              // no schedule choice: the main list
  assert.equal((await find("mira", 0)).length, 0);

  // changing the main list
  assert.equal((await jsonReq(`/api/admin/main-list?e=${E}`, "PUT", { id: 123456 })).status, 404);
  assert.equal((await jsonReq(`/api/admin/main-list?e=${E}`, "PUT", { id: b.id })).status, 200);
  assert.equal((await find("asha", 0))[0].table, "Lotus");

  // another event can use the same name
  assert.equal((await req(`/api/admin/upload?e=other-lists&name=Rohan's%20family`, { method: "POST", headers: AUTH, body: "name,table\nZed Q,1\n" })).status, 200);

  // deleting: the list, its guests and the choice go; the function falls back to the main list
  assert.equal((await req(`/api/admin/list?e=${E}&id=${b.id}`, { method: "DELETE", headers: { authorization: `Bearer nope` } })).status, 401);
  assert.equal((await req(`/api/admin/list?e=other-lists&id=${b.id}`, { method: "DELETE", headers: AUTH })).status, 404);
  const del = await (await req(`/api/admin/list?e=${E}&id=${b.id}`, { method: "DELETE", headers: AUTH })).json();
  assert.deepEqual(del.lists.map((l) => l.name), ["Rohan's family"]);
  assert.equal(del.functions[0].listId, null);
  assert.deepEqual(await find("mira", fid), []);
  assert.equal((await find("asha", fid))[0].table, "1");            // the main list was deleted, so the remaining list took over
});

test("edit a list's guests: changes and deletes apply together; names stay unique", async () => {
  const E = "edit-guests";
  const up = await (await load("name,table,seat,party\nAsha Rao,1,1,Rao family\nVik Rao,1,2,Rao family\nMira Das,2,,\n", E, "Family")).json();
  const list = up.lists[0].id;
  const url = `/api/admin/guests?e=${E}&list=${list}`;
  const put = (body, headers = AUTH) => jsonReq(url, "PUT", body, headers);
  const get = async () => (await (await req(url, { headers: AUTH })).json()).guests;
  const [asha, mira, vik] = await get();   // sorted by name
  assert.deepEqual([asha.name, asha.table, asha.seat, asha.party], ["Asha Rao", "1", "1", "Rao family"]);

  // auth and scope
  assert.equal((await req(url, { headers: { authorization: "Bearer nope" } })).status, 401);
  assert.equal((await req(`/api/admin/guests?e=${E}&list=999999`, { headers: AUTH })).status, 404);
  assert.equal((await req(`/api/admin/guests?e=other-event&list=${list}`, { headers: AUTH })).status, 404);

  // a rejected save changes nothing: empty table, a name that collides, an unknown guest
  assert.equal((await put({ changes: [{ id: asha.id, name: "Asha Rao", table: "", seat: "", party: "" }] })).status, 400);
  assert.equal((await put({ changes: [{ id: vik.id, name: " asha   RAO ", table: "1", seat: "", party: "" }] })).status, 409);
  assert.equal((await put({ changes: [{ id: 999999, name: "X Y", table: "1" }] })).status, 400);
  assert.equal((await put({ deletes: [999999] })).status, 400);
  assert.deepEqual((await get()).map((g) => g.name), ["Asha Rao", "Mira Das", "Vik Rao"]);

  // edit one guest, delete another; the search finds the new name and tablemates follow the new table
  const ok = await put({ changes: [{ id: asha.id, name: "Asha  Rao-Patel", table: "Lotus", seat: "4", party: "" }], deletes: [mira.id] });
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.deepEqual([j.saved, j.deleted], [1, 1]);
  assert.deepEqual(j.guests.map((g) => [g.name, g.table, g.seat]), [["Asha Rao-Patel", "Lotus", "4"], ["Vik Rao", "1", "2"]]);
  assert.equal(j.lists[0].guests, 2);
  assert.deepEqual(await names("patel", E), ["Asha Rao-Patel"]);
  assert.deepEqual(await names("mira", E), []);

  // swapping two names in one save is fine (uniqueness is checked on the finished list)
  assert.equal((await put({ changes: [
    { id: asha.id, name: "Vik Rao", table: "Lotus", seat: "4", party: "" },
    { id: vik.id, name: "Asha Rao-Patel", table: "1", seat: "2", party: "" }] })).status, 200);
});

test("export a list as CSV: edited values, quoting, auth, round trip through upload", async () => {
  const E = "export-guests";
  const up = await (await load('name,table,seat,party\nAsha Rao,1,1,"Rao, family"\n"Das, Mira",2,,\n', E, "Export me")).json();
  const list = up.lists[0].id;
  const [asha] = (await (await req(`/api/admin/guests?e=${E}&list=${list}`, { headers: AUTH })).json()).guests;
  await jsonReq(`/api/admin/guests?e=${E}&list=${list}`, "PUT", { changes: [{ id: asha.id, name: "Asha Rao", table: "Lotus", seat: "1", party: "Rao, family" }] }, AUTH);
  const url = `/api/admin/export?e=${E}&list=${list}`;
  assert.equal((await req(url, { headers: { authorization: "Bearer nope" } })).status, 401);
  assert.equal((await req(`/api/admin/export?e=${E}&list=999999`, { headers: AUTH })).status, 404);
  const res = await req(url, { headers: AUTH });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/csv/);
  assert.match(res.headers.get("content-disposition"), /attachment.*Export%20me\.csv/);
  const text = (await res.text()).replace(/^﻿/, "");
  assert.equal(text, 'Guest,Table,Seat,Party\r\nAsha Rao,Lotus,1,"Rao, family"\r\n"Das, Mira",2,,\r\n');
  // the export can be uploaded again as it is
  const again = await load(text, E, "Round trip");
  assert.equal(again.status, 200);
});
