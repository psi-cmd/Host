import assert from "node:assert/strict";
import test from "node:test";
import { clipSegmentsToRange, clipTimestampedText, normalizeTranscriptRange } from "./transcript-range.mjs";

test("normalizeTranscriptRange validates bounds", () => {
  assert.deepEqual(normalizeTranscriptRange({}), { startSeconds: 0, endSeconds: Infinity, ranged: false });
  assert.throws(() => normalizeTranscriptRange({ startSeconds: -1 }), /startSeconds/);
  assert.throws(() => normalizeTranscriptRange({ startSeconds: 20, endSeconds: 10 }), /greater than or equal/);
});

test("clipSegmentsToRange keeps cues overlapping the requested window", () => {
  const cues = [
    { startSeconds: 9.8, endSeconds: 10.2, text: "crosses start" },
    { startSeconds: 12, endSeconds: 13, text: "inside" },
    { startSeconds: 21, endSeconds: 22, text: "after" },
  ];
  const out = clipSegmentsToRange(cues, { startSeconds: 10, endSeconds: 20 });
  assert.deepEqual(out.segments.map((x) => x.text), ["crosses start", "inside"]);
});

test("clipTimestampedText keeps complete timestamped lines and continuations", () => {
  const text = "00:07.000 before\n00:10.000 keep\ncontinued\n00:15.500 keep two\n00:21.000 after";
  assert.equal(
    clipTimestampedText(text, { startSeconds: 10, endSeconds: 20 }).transcript,
    "00:10.000 keep\ncontinued\n00:15.500 keep two",
  );
  const youtube = "[00:09.000] before\n[00:12.000] keep\n[01:02:03.004] late";
  assert.equal(clipTimestampedText(youtube, { startSeconds: 10, endSeconds: 20 }).transcript, "[00:12.000] keep");
});
