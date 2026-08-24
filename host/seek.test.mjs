import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SEEK_MAX_CHARS,
  MAX_SEEK_MAX_CHARS,
  MIN_SEEK_MAX_CHARS,
  seekText,
} from "./seek.mjs";

test("seekText validates queries and options", () => {
  assert.throws(() => seekText("abc", ""), TypeError);
  assert.throws(() => seekText("abc", []), TypeError);
  assert.throws(() => seekText("abc", ["a", 1]), TypeError);
  assert.throws(() => seekText("abc", "a", null), TypeError);
  assert.throws(() => seekText("abc", "a", { before: 2 }), /unknown option/);
  assert.throws(() => seekText("abc", "a", { maxChars: MIN_SEEK_MAX_CHARS - 1 }), RangeError);
  assert.throws(() => seekText("abc", "a", { maxChars: MAX_SEEK_MAX_CHARS + 1 }), RangeError);
  assert.throws(() => seekText("abc", "a", { maxChars: 500.5 }), RangeError);
  assert.equal(DEFAULT_SEEK_MAX_CHARS, 12_000);
});

test("short strings with all queries matched return the exact original", () => {
  const text = "alpha\r\nbeta\nγamma";
  assert.equal(seekText(text, ["alpha", /beta/i]), text);
});

test("literal and regex matches preserve RegExp state and report UTF-16 offsets", () => {
  const regex = /needle/i;
  regex.lastIndex = 7;
  const text = `${"x".repeat(260)}😀 NEEDLE tail`;
  const result = seekText(text, ["😀", regex], { maxChars: 256 });
  assert.equal(regex.lastIndex, 7);
  assert.match(result, /chars \d+-274/);
  assert.match(result, /queries 1,2/);
  assert.match(result, /😀 NEEDLE tail/);
  assert.ok(result.length <= 256);
  assert.doesNotMatch(result, /[\uD800-\uDBFF](?:@@|…)/);
});

test("all misses return a bounded message and partial misses are explicit", () => {
  const none = seekText("abc", ["x", /y/i], { maxChars: 256 });
  assert.equal(none, 'No seek matches for: "x", /y/i');

  const text = `${"before\n".repeat(80)}needle\n${"after\n".repeat(80)}`;
  const partial = seekText(text, ["needle", /absent/i], { maxChars: 300 });
  assert.match(partial, /^@@ no matches: \[2\] \/absent\/i @@/);
  assert.match(partial, /needle/);
  assert.ok(partial.length <= 300);

  const manyMisses = Array.from({ length: 30 }, (_, index) => `missing-${index}-${"x".repeat(20)}`);
  const crowded = seekText(`${"z".repeat(300)}needle${"z".repeat(300)}`, ["needle", ...manyMisses], {
    maxChars: 256,
  });
  assert.match(crowded, /^@@ no matches:/);
  assert.match(crowded, /needle/);
  assert.ok(crowded.length <= 256);
});

test("first matches receive line context before later occurrences", () => {
  const text = [
    "prefix ".repeat(20),
    "first alpha context",
    "middle ".repeat(30),
    "first beta context",
    "gap ".repeat(50),
    "later alpha",
    "later beta",
  ].join("\n");
  const result = seekText(text, ["alpha", "beta"], { maxChars: 320 });
  assert.match(result, /first alpha context/);
  assert.match(result, /first beta context/);
  assert.match(result, /queries 1/);
  assert.match(result, /queries 2/);
  assert.ok(result.length <= 320);
});

test("same-line, overlapping, and adjacent hits merge into one window", () => {
  const text = `${"z".repeat(300)}\nalpha beta alphabet\n${"q".repeat(300)}`;
  const result = seekText(text, ["alpha", /beta/g], { maxChars: 300 });
  assert.equal((result.match(/@@ chars/g) || []).length, 1);
  assert.match(result, /3 matches/);
  assert.match(result, /alpha beta alphabet/);
});

test("literal matches are non-overlapping and rendered line coordinates match JS offsets", () => {
  const text = `${"line zero\r\n".repeat(30)}aaaa\r\n${"middle\n".repeat(40)}needle\n${"tail\n".repeat(40)}`;
  const result = seekText(text, ["aa", "needle"], { maxChars: 400 });
  assert.match(result, /2 matches; queries 1/);
  const headers = [...result.matchAll(/@@ chars (\d+)-(\d+), lines (\d+)-(\d+);/g)];
  assert.ok(headers.length >= 2);
  for (const header of headers) {
    const start = Number(header[1]);
    const end = Number(header[2]);
    const expectedStart = 1 + (text.slice(0, start).match(/\n/g) || []).length;
    const expectedEnd = 1 + (text.slice(0, end > start ? end - 1 : end).match(/\n/g) || []).length;
    assert.equal(Number(header[3]), expectedStart);
    assert.equal(Number(header[4]), expectedEnd);
  }
});

test("zero-length Unicode regexes advance and CRLF bodies remain exact", () => {
  const text = `${"x".repeat(260)}\r\n😀line\r\nend${"y".repeat(260)}`;
  const result = seekText(text, /(?=😀)/gu, { maxChars: 300 });
  assert.match(result, /😀line\r\n/);
  assert.ok(result.length <= 300);
});

test("a minified line falls back to character expansion", () => {
  const text = `{"left":"${"a".repeat(800)}","needle":true,"right":"${"b".repeat(800)}"}`;
  const result = seekText(text, '"needle"', { maxChars: 300 });
  assert.match(result, /"needle":true/);
  assert.match(result, /chars omitted/);
  assert.ok(result.length <= 300);
});

test("mandatory first matches throw instead of clipping or dropping a query", () => {
  const text = `${"a".repeat(300)}---${"b".repeat(300)}`;
  assert.throws(
    () => seekText(text, [/a{300}/, /b{300}/], { maxChars: 256 }),
    /cannot contain the first match/,
  );
});

test("high-frequency matches remain bounded and deterministic", () => {
  const text = Array.from({ length: 2_000 }, (_, index) => `row ${index}: error`).join("\n");
  const first = seekText(text, "error", { maxChars: 1_000 });
  const second = seekText(text, "error", { maxChars: 1_000 });
  assert.equal(first, second);
  assert.ok(first.length <= 1_000);
  assert.match(first, /row 0: error/);
});
