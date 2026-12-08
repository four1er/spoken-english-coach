// Node tests for public/timing.js (weighted timing + silence trim).
"use strict";
const assert = require("assert");
const T = require("../public/timing");

// Boundaries: monotonic, cover [0,1], char offsets correct.
const text = "Good morning. Did you sleep well last night?";
const b = T.wordBoundaries(text);
assert.strictEqual(b.length, 8);
assert.strictEqual(b[0].start, 0);
assert.strictEqual(b[b.length - 1].end, 1);
for (let i = 1; i < b.length; i++) {
  assert.ok(b[i].start >= b[i - 1].start && b[i].end > b[i].start, "monotonic boundaries");
  assert.strictEqual(b[i].start, b[i - 1].end, "contiguous boundaries");
}
assert.strictEqual(text.slice(b[2].charStart, b[2].charStart + 3), "Did");
assert.strictEqual(T.wordIndexAtCharIndex(b, b[2].charStart), 2);
assert.strictEqual(T.wordIndexAtCharIndex(b, b[2].charStart + 2), 2);
assert.strictEqual(T.wordIndexAtRatio(b, 0), 0);
assert.strictEqual(T.wordIndexAtRatio(b, 1), b.length - 1);
assert.strictEqual(T.ratioForWordIndex(b, 2), b[2].start);

// Long / multi-syllable words get more time than short ones.
assert.ok(T.wordWeight("infrastructure") > T.wordWeight("cat") * 1.8, "long word weighs more");
assert.ok(T.syllableEstimate("infrastructure") >= 4);
assert.strictEqual(T.syllableEstimate("make"), 1);
assert.ok(T.syllableEstimate("table") >= 2);

// Comma and internal sentence-final punctuation add pause time.
const withComma = T.wordBoundaries("Wait, listen carefully now");
const noComma = T.wordBoundaries("Wait listen carefully now");
assert.ok(withComma[0].span > noComma[0].span + 0.3, "comma pause");
assert.ok(T.pauseAfter("morning.", false) > T.pauseAfter("morning,", false), "sentence pause > comma");
assert.ok(T.estimateDuration("Hello there", 1) < T.estimateDuration(text, 1), "duration scales");

// Silence trim: 0.5s silence + 1s tone + 0.7s silence at 16kHz.
const sr = 16000;
const samples = new Float32Array(Math.round(2.2 * sr));
for (let i = Math.round(0.5 * sr); i < Math.round(1.5 * sr); i++) {
  samples[i] = 0.4 * Math.sin((2 * Math.PI * 220 * i) / sr);
}
const seg = T.analyzeSpeechSegment(samples, sr);
assert.ok(seg, "segment found");
assert.ok(Math.abs(seg.start - 0.5) < 0.08, `start ~0.5 got ${seg.start}`);
assert.ok(Math.abs(seg.end - 1.5) < 0.1, `end ~1.5 got ${seg.end}`);
assert.strictEqual(T.segmentRatio(seg.start, seg), 0);
assert.strictEqual(T.segmentRatio(seg.end, seg), 1);
assert.ok(Math.abs(T.segmentRatio((seg.start + seg.end) / 2, seg) - 0.5) < 1e-9);

// Quiet speech above the floor still detected; pure silence -> null.
const quiet = new Float32Array(sr);
for (let i = 2000; i < 12000; i++) quiet[i] = 0.02 * Math.sin(i / 10);
assert.ok(T.analyzeSpeechSegment(quiet, sr), "quiet speech detected");
assert.strictEqual(T.analyzeSpeechSegment(new Float32Array(sr), sr), null);
assert.strictEqual(T.analyzeSpeechSegment(null, sr), null);

console.log("timing tests passed");
