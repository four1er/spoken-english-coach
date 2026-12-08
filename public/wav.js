// Pure WAV encoding helpers (ai-gate-v1). Gemini audio input accepts
// wav/mp3/aac/ogg/flac; Android MediaRecorder produces webm/opus, which
// is unreliable there, so recordings are re-encoded to 16kHz mono WAV
// in the browser before evaluation. UMD so Node tests can require it.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SpokenWav = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  // Linear-interpolation resample of mono Float32 samples.
  function resampleMono(samples, fromRate, toRate) {
    if (!samples || !samples.length) return new Float32Array(0);
    if (fromRate === toRate) return Float32Array.from(samples);
    const outLen = Math.max(1, Math.round(samples.length * toRate / fromRate));
    const out = new Float32Array(outLen);
    const ratio = fromRate / toRate;
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = samples[Math.min(idx, samples.length - 1)];
      const b = samples[Math.min(idx + 1, samples.length - 1)];
      out[i] = a + (b - a) * frac;
    }
    return out;
  }
  // Encode mono Float32 samples (-1..1) as 16-bit PCM WAV bytes.
  function encodeWavPcm16(samples, sampleRate) {
    const n = samples ? samples.length : 0;
    const buffer = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buffer);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); writeStr(8, "WAVE");
    writeStr(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    writeStr(36, "data"); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, samples[i] || 0));
      v.setInt16(44 + i * 2, Math.round(s < 0 ? s * 32768 : s * 32767), true);
    }
    return new Uint8Array(buffer);
  }
  return { resampleMono, encodeWavPcm16 };
});
