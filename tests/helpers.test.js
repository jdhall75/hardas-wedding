// Unit tests for pure helpers.  Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeName, normalizeEvent, parseCsv, parseGuestCsv, newGuestToken, safeEqual, TOKEN_LEN,
} from "../src/lib.js";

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
