// End-to-end tests against `wrangler dev` (real Workers runtime + local D1).
// Run: npm test   (first run downloads nothing extra beyond wrangler itself)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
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

before(async () => {
  const wrangler = join(ROOT, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "seating-finder", "--local", "--persist-to", persist],
    { cwd: ROOT, stdio: "ignore", env: { ...process.env, CI: "1" } });
  dev = spawn(wrangler, ["dev", "--port", String(PORT), "--persist-to", persist, "--var", `ADMIN_TOKEN:${ADMIN}`],
    { cwd: ROOT, stdio: "ignore", env: { ...process.env, CI: "1" } });
  for (let i = 0; i < 60; i++) {
    try { await fetch(BASE + "/"); return; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error("wrangler dev did not start");
});

after(() => { dev?.kill(); rmSync(persist, { recursive: true, force: true }); });

// ---- helpers ----------------------------------------------------------------
const req = (path, init = {}) => fetch(BASE + path, init);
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
test("static assets served without the Worker", async () => {
  const r = await req("/");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Find your seat/i);
});

test("admin requires auth", async () => {
  assert.equal((await req("/api/admin/upload?e=test", { method: "POST", body: SAMPLE })).status, 401);
  assert.equal((await req("/api/admin/upload?e=test", { method: "POST", body: SAMPLE,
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
