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
