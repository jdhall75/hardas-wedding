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
  assert.match(parseGuestCsv("guest,seat\nA,1\n").errors[0], /missing column/);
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
