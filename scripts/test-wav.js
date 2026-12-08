// Node test for public/wav.js pure functions.
const assert = require("assert");
const { resampleMono, encodeWavPcm16 } = require("../public/wav");

// 0.5s of 48kHz sine -> resample to 16kHz -> 8000 samples.
const src = new Float32Array(24000);
for (let i = 0; i < src.length; i++) src[i] = Math.sin(2 * Math.PI * 440 * i / 48000) * 0.5;
const down = resampleMono(src, 48000, 16000);
assert.strictEqual(down.length, 8000, "resampled length");
assert.ok(Math.max(...down.map(Math.abs)) <= 0.51, "amplitude preserved");
assert.strictEqual(resampleMono(src, 16000, 16000).length, src.length, "same-rate passthrough");
assert.strictEqual(resampleMono(new Float32Array(0), 48000, 16000).length, 0, "empty input");

const wav = encodeWavPcm16(down, 16000);
assert.strictEqual(wav.length, 44 + 8000 * 2, "wav byte length");
const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
const tag = off => String.fromCharCode(wav[off], wav[off + 1], wav[off + 2], wav[off + 3]);
assert.strictEqual(tag(0), "RIFF");
assert.strictEqual(tag(8), "WAVE");
assert.strictEqual(tag(12), "fmt ");
assert.strictEqual(tag(36), "data");
assert.strictEqual(v.getUint32(4, true), 36 + 8000 * 2, "RIFF size");
assert.strictEqual(v.getUint16(20, true), 1, "PCM format");
assert.strictEqual(v.getUint16(22, true), 1, "mono");
assert.strictEqual(v.getUint32(24, true), 16000, "sample rate");
assert.strictEqual(v.getUint32(28, true), 32000, "byte rate");
assert.strictEqual(v.getUint16(34, true), 16, "bits per sample");
assert.strictEqual(v.getUint32(40, true), 8000 * 2, "data size");

// Clipping: out-of-range samples clamp instead of wrapping.
const clipped = encodeWavPcm16(new Float32Array([2, -2, 0]), 16000);
const cv = new DataView(clipped.buffer, clipped.byteOffset, clipped.byteLength);
assert.strictEqual(cv.getInt16(44, true), 32767);
assert.strictEqual(cv.getInt16(46, true), -32768);
assert.strictEqual(cv.getInt16(48, true), 0);

console.log("test-wav: all assertions passed");
