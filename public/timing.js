// highlight-sync-v4: weighted word timing + silence trim + pause anchoring.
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
    // Internal silence gaps (phrase pauses) for pause anchoring: runs of
    // below-threshold frames strictly inside the speech segment.
    const minPauseSec = opts.minPauseSec ?? 0.12;
    const pauses = [];
    let gapStart = -1;
    for (let f = first; f <= last + 1; f++) {
      const silent = f <= last && rms[f] <= threshold;
      if (silent && gapStart < 0) gapStart = f;
      if (!silent && gapStart >= 0) {
        const pStart = gapStart * frameSec;
        const pEnd = f * frameSec;
        if (pEnd - pStart >= minPauseSec) {
          pauses.push({ start: pStart, end: pEnd, center: (pStart + pEnd) / 2, duration: pEnd - pStart });
        }
        gapStart = -1;
      }
    }
    return { start, end, duration: totalSec, pauses };
  }

  // Pause anchoring: snap phrase boundaries (punctuation, or the nearest
  // word boundary when the text has none) to silence gaps actually
  // detected in the audio, then distribute words inside each phrase by
  // weight. Falls back to plain weighted boundaries when nothing matches.
  function anchoredWordBoundaries(text, segment) {
    const base = wordBoundaries(text);
    if (!base.length || !segment || !(segment.end > segment.start)) return base;
    const pauses = (segment.pauses || []).filter(p => p.end > segment.start && p.start < segment.end);
    if (!pauses.length || base.length < 3) return base;
    const segDur = segment.end - segment.start;
    const ratioOf = t => Math.max(0, Math.min(1, (t - segment.start) / segDur));
    // Candidate split points: word index i ends a phrase (next word i+1).
    let candidates = base.filter(b => b.index < base.length - 1 && b.pause > 0).map(b => b.index);
    const punctuated = candidates.length > 0;
    if (!punctuated) candidates = base.slice(0, -1).map(b => b.index);
    const expectedEnd = i => {
      const b = base[i];
      return b.start + (b.end - b.start) * (b.weight / b.span); // speech end, before trailing pause
    };
    const anchors = [{ word: 0, ratio: 0 }];
    const usedPauses = new Set();
    let lastRatio = 0;
    for (const i of candidates) {
      const expected = expectedEnd(i);
      if (expected < 0.06 || expected > 0.94) continue;
      let best = -1;
      let bestDist = Infinity;
      pauses.forEach((p, pi) => {
        if (usedPauses.has(pi)) return;
        if (!punctuated && p.duration < 0.15) return;
        const dist = Math.abs(ratioOf(p.center) - expected);
        if (dist < bestDist) { bestDist = dist; best = pi; }
      });
      const tolerance = punctuated ? 0.2 : 0.12;
      if (best < 0 || bestDist > tolerance) continue;
      const nextRatio = ratioOf(pauses[best].end);
      if (nextRatio <= lastRatio + 0.02 || nextRatio >= 0.98) continue;
      usedPauses.add(best);
      anchors.push({ word: i + 1, ratio: nextRatio });
      lastRatio = nextRatio;
    }
    if (anchors.length === 1) return base;
    anchors.push({ word: base.length, ratio: 1 });
    const out = base.map(b => ({ ...b }));
    for (let a = 0; a < anchors.length - 1; a++) {
      const from = anchors[a];
      const to = anchors[a + 1];
      const chunk = out.slice(from.word, to.word);
      const totalSpan = chunk.reduce((sum, b) => sum + b.span, 0) || 1;
      let acc = from.ratio;
      for (const b of chunk) {
        b.start = acc;
        acc += (to.ratio - from.ratio) * (b.span / totalSpan);
        b.end = acc;
      }
      if (chunk.length) chunk[chunk.length - 1].end = to.ratio;
    }
    out[out.length - 1].end = 1;
    return out;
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
    estimateDuration, analyzeSpeechSegment, segmentRatio, anchoredWordBoundaries
  };
});
