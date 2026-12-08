// highlight-sync-v3: weighted word timing + silence-trim math.
// Shared by the browser (window.SpokenTiming) and Node tests (require).
// Gemini TTS gives no forced alignment, so sync = actual playback time
// mapped onto the silence-trimmed speech segment with per-word weights.
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SpokenTiming = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function cleanWord(word) {
    return String(word || "").toLowerCase().replace(/[^a-z']/g, "");
  }

  function syllableEstimate(word) {
    const w = cleanWord(word).replace(/'/g, "");
    if (!w) return 1;
    if (w.length <= 3) return 1;
    const groups = w.match(/[aeiouy]+/g) || [];
    let count = groups.length;
    // Silent trailing e ("make", "please"), but not -le after a consonant
    // ("table", "simple") where it forms its own syllable.
    if (/[^aeiouy]e$/.test(w) && !/[^aeiouy]le$/.test(w) && count > 1) count -= 1;
    return Math.max(1, count);
  }

  function pauseAfter(word, isLast) {
    const w = String(word || "");
    if (/[,;:]$/.test(w)) return 0.35;
    if (/[—–-]$/.test(w)) return 0.3;
    if (/[.!?…]["')\]]*$/.test(w)) return isLast ? 0.12 : 0.55;
    return 0;
  }

  function wordWeight(word) {
    const clean = cleanWord(word);
    return 0.55 + syllableEstimate(word) * 0.85 + Math.min(clean.length, 12) * 0.045;
  }

  // [{ word, index, charStart, weight, pause, start, end }] with start/end
  // as ratios in [0,1]. A word's interval includes its trailing pause, so
  // the highlight rests on it during the pause instead of jumping ahead.
  function wordBoundaries(text) {
    const tokens = [...String(text || "").matchAll(/\S+/g)];
    if (!tokens.length) return [];
    const items = tokens.map((m, i) => {
      const weight = wordWeight(m[0]);
      const pause = pauseAfter(m[0], i === tokens.length - 1);
      return { word: m[0], index: i, charStart: m.index, weight, pause, span: weight + pause };
    });
    const total = items.reduce((sum, it) => sum + it.span, 0) || 1;
    let acc = 0;
    for (const it of items) {
      it.start = acc / total;
      acc += it.span;
      it.end = acc / total;
    }
    items[items.length - 1].end = 1;
    return items;
  }

  function wordIndexAtRatio(boundaries, ratio) {
    if (!boundaries.length) return -1;
    const r = Math.max(0, Math.min(1, Number(ratio) || 0));
    for (const b of boundaries) if (r < b.end) return b.index;
    return boundaries.length - 1;
  }

  function ratioForWordIndex(boundaries, index) {
    const b = boundaries[Math.max(0, Math.min(boundaries.length - 1, index))];
    return b ? b.start : 0;
  }

  function wordIndexAtCharIndex(boundaries, charIndex) {
    if (!boundaries.length) return -1;
    let idx = 0;
    for (const b of boundaries) {
      if (charIndex >= b.charStart) idx = b.index;
      else break;
    }
    return idx;
  }

  function estimateDuration(text, rate) {
    const boundaries = wordBoundaries(text);
    const totalWeight = boundaries.reduce((sum, b) => sum + b.span, 0);
    return Math.max(1.2, (totalWeight * 0.34) / Math.max(0.3, rate || 1));
  }

  // Find the spoken segment inside decoded audio: first/last frame whose
  // RMS clears an adaptive threshold. Returns seconds { start, end, duration }
  // or null when there is no detectable speech.
  function analyzeSpeechSegment(samples, sampleRate, options) {
    const opts = options || {};
    if (!samples || !samples.length || !sampleRate) return null;
    const frameSize = Math.max(1, Math.round(sampleRate * (opts.frameSec || 0.01)));
    const frameCount = Math.ceil(samples.length / frameSize);
    const rms = new Float64Array(frameCount);
    let maxRms = 0;
    for (let f = 0; f < frameCount; f++) {
      const from = f * frameSize;
      const to = Math.min(samples.length, from + frameSize);
      let sum = 0;
      for (let i = from; i < to; i++) sum += samples[i] * samples[i];
      rms[f] = Math.sqrt(sum / Math.max(1, to - from));
      if (rms[f] > maxRms) maxRms = rms[f];
    }
    if (maxRms <= 0) return null;
    const threshold = Math.max(maxRms * (opts.thresholdRatio || 0.08), opts.floor || 0.003);
    let first = -1;
    let last = -1;
    for (let f = 0; f < frameCount; f++) {
      if (rms[f] > threshold) { if (first < 0) first = f; last = f; }
    }
    if (first < 0) return null;
    const totalSec = samples.length / sampleRate;
    const frameSec = frameSize / sampleRate;
    const start = Math.max(0, first * frameSec - (opts.padStartSec ?? 0.03));
    const end = Math.min(totalSec, (last + 1) * frameSec + (opts.padEndSec ?? 0.05));
    if (end - start < 0.1) return null;
    return { start, end, duration: totalSec };
  }

  function segmentRatio(currentTime, segment, fallbackDuration) {
    if (segment && segment.end > segment.start) {
      return Math.max(0, Math.min(1, (currentTime - segment.start) / (segment.end - segment.start)));
    }
    const d = fallbackDuration || 0;
    return d > 0 ? Math.max(0, Math.min(1, currentTime / d)) : 0;
  }

  return {
    cleanWord, syllableEstimate, pauseAfter, wordWeight, wordBoundaries,
    wordIndexAtRatio, ratioForWordIndex, wordIndexAtCharIndex,
    estimateDuration, analyzeSpeechSegment, segmentRatio
  };
});
