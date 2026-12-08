"use strict";
const $ = id => document.getElementById(id);
// --- TTS defaults (tts-interactions-v3) ---
// Per Google docs, gemini-3.8-*-tts uses the Interactions API (not
// generateContent); older supported TTS models use generateContent.
const DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
const SUPPORTED_TTS_MODELS = [DEFAULT_TTS_MODEL, "gemini-3.8-flash-lite-tts", "gemini-3.1-flash-tts-preview"];
const TTS_FALLBACK_MODELS = SUPPORTED_TTS_MODELS.slice(1);
// Docs recommend a short style; long instructions cause drift.
const TTS_STYLE = "natural American English, casual and clear";
const TTS_STYLE_VERSION = "tts-interactions-v3";
// Migrate any stored old/unsupported model name to the current default.
let storedTtsModel = localStorage.getItem("geminiTtsModel") || "";
if (storedTtsModel && !SUPPORTED_TTS_MODELS.includes(storedTtsModel)) {
  storedTtsModel = DEFAULT_TTS_MODEL;
  localStorage.setItem("geminiTtsModel", storedTtsModel);
}
// Voice: new storage key so the old Kore default becomes warm Sulafat,
// while a non-Kore voice the user explicitly picked before is preserved.
let storedVoice = localStorage.getItem("voiceV2") || "";
if (!storedVoice) {
  const legacyVoice = localStorage.getItem("voice") || "";
  storedVoice = legacyVoice && legacyVoice !== "Kore" ? legacyVoice : "Sulafat";
  localStorage.setItem("voiceV2", storedVoice);
}
const state = {
  dialogues: [], tedCatalog: [], filter: "All",
  dialogue: null, sentenceIdx: 0, playing: false, paused: false,
  rate: 1.0, gap: true, highlight: true, voice: storedVoice,
  // auto-record-v1: record during the shadowing gap, auto-submit correction.
  autoRecord: localStorage.getItem("autoRecord") !== "0",
  micPrimed: false, micDenied: false, recSession: null, offlineTarget: null,
  // ai-gate-v1: with auto correction on, playback waits for the AI verdict;
  // overall >= PASS_SCORE advances, otherwise replay + re-shadow.
  gate: null,
  progress: {}, vocab: [], geminiConfigured: false,
  audio: null, rafId: null, gapTimer: null, estDuration: 0,
  audioSegment: null, audioBoundaries: null, browserSpeech: null, segmentCache: new WeakMap(),
  recording: null, recBlob: null, recUrl: null, problemWords: new Set(), selectedWord: "",
  staticMode: Boolean(window.__STATIC_MODE__),
  geminiKey: localStorage.getItem("geminiKey") || "",
  geminiModel: localStorage.getItem("geminiModel") || "gemini-flash-latest",
  geminiTtsModel: storedTtsModel || DEFAULT_TTS_MODEL,
  ttsCache: new Map(), ttsPrefetching: new Set(), ttsModelFailures: {}, playToken: 0
};
$("voiceSelect").value = state.voice;

const fmt = s => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const wordsOf = text => text.split(/\s+/).filter(Boolean);
const norm = w => w.toLowerCase().replace(/[^a-z']/g, "");

const PASS_SCORE = 80;
const EVAL_TIMEOUT_MS = 30000;
async function api(path, opts) {
  if (state.staticMode) return { ok: false, status: 0, data: {} };
  const r = opts && opts.timeoutMs
    ? await fetchWithTimeout(path, opts, opts.timeoutMs, opts.signal)
    : await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}
// fetch with a hard timeout plus an optional external abort signal, so a
// hung request can never leave the UI pending forever.
async function fetchWithTimeout(url, opts, timeoutMs, externalSignal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("timeout")), timeoutMs);
  const onAbort = () => ctrl.abort(externalSignal.reason);
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort(externalSignal.reason);
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (e) {
    if (ctrl.signal.aborted && ctrl.signal.reason && ctrl.signal.reason.message === "timeout") {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}
function saveProgressSoon() {
  localStorage.setItem("progress", JSON.stringify(state.progress));
  clearTimeout(state._saveT);
  if (state.staticMode) return;
  state._saveT = setTimeout(() => {
    fetch("/api/progress", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ progress: state.progress }) }).catch(() => {});
  }, 400);
}
function prog() {
  if (!state.dialogue) return { sentenceIdx: 0, completed: [], scores: [] };
  state.progress[state.dialogue.id] = state.progress[state.dialogue.id] || { sentenceIdx: 0, completed: [], scores: [] };
  return state.progress[state.dialogue.id];
}

function filtered() { return state.dialogues.filter(d => state.filter === "All" || d.level === state.filter); }

function renderList() {
  const list = $("dialogueList");
  list.innerHTML = "";
  filtered().forEach((d, i) => {
    const done = (state.progress[d.id]?.completed || []).length;
    const btn = document.createElement("button");
    btn.className = "dialogue-item" + (state.dialogue && d.id === state.dialogue.id ? " active" : "");
    btn.innerHTML = `<span class="badge">D${i + 1}</span><span class="t">[${d.level}] ${escapeHtml(d.title)}</span><span class="meta">${d.source === "ted-import" ? "TED · 本地" : escapeHtml(d.topic || "")} · ${done}/${d.sentences.length}</span>`;
    btn.onclick = () => { selectDialogue(d, true); list.classList.add("hidden"); };
    list.appendChild(btn);
  });
}
function escapeHtml(s) { return String(s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

function selectDialogue(d, autoplay) {
  stopPlayback();
  state.dialogue = d;
  state.sentenceIdx = Math.min(prog().sentenceIdx || 0, d.sentences.length - 1);
  $("pickerTitle").textContent = `[${d.level}] ${d.title}`;
  const attr = $("attribution");
  if (d.source === "ted-import") {
    attr.innerHTML = `TED 出处：${escapeHtml(d.title)}${d.speaker ? " · " + escapeHtml(d.speaker) : ""} · <a href="${escapeHtml(d.sourceUrl)}" target="_blank" rel="noopener">在 TED 官网查看原演讲</a>（个人非商业学习，内容归 TED 及演讲者所有）`;
    attr.classList.remove("hidden");
  } else attr.classList.add("hidden");
  renderSentence(); renderList();
  if (autoplay) playCurrent();
}

function renderSentence() {
  const s = state.dialogue.sentences[state.sentenceIdx];
  state.problemWords = new Set();
  $("sentenceEn").innerHTML = wordsOf(s.en).map((w, i) => `<span class="w" data-i="${i}" data-word="${escapeHtml(w)}">${escapeHtml(w)}</span>`).join(" ");
  document.querySelectorAll(".sentence-en .w").forEach(el => {
    el.onclick = () => {
      state.selectedWord = norm(el.dataset.word);
      $("wordPopWord").textContent = el.dataset.word;
      $("wordPop").classList.remove("hidden");
      highlightWord(Number(el.dataset.i));
    };
  });
  $("sentenceZh").textContent = s.zh || "";
  $("sentenceMeta").textContent = `第 ${state.sentenceIdx + 1} / ${state.dialogue.sentences.length} 句`;
  $("btnPrev").disabled = state.sentenceIdx === 0;
  $("btnNext").disabled = state.sentenceIdx >= state.dialogue.sentences.length - 1;
  $("progressBar").value = 0;
  $("progressText").textContent = "进度: 00:00";
  const est = window.SpokenTiming.estimateDuration(s.en, state.rate);
  state.estDuration = est;
  $("durationText").textContent = "时长: " + fmt(est);
  // Feedback stays visible across sentences: it is labeled with the
  // sentence it belongs to (auto correction returns asynchronously).
  prog().sentenceIdx = state.sentenceIdx; saveProgressSoon();
}
function highlightWord(i) {
  document.querySelectorAll(".sentence-en .w").forEach((el, j) => el.classList.toggle("hl", state.highlight && j === i));
}
function clearHighlight() { document.querySelectorAll(".sentence-en .w").forEach(el => el.classList.remove("hl")); }

function setPlayingUI(mode) { // playing | paused | idle
  $("btnPlay").textContent = mode === "playing" ? "⏸" : "▶";
  $("stateText").textContent = mode === "playing" ? "正在播放" : mode === "paused" ? "已暂停" : "选择对话";
  $("stateDot").className = "dot" + (mode === "playing" ? " playing" : mode === "paused" ? " paused" : "");
  $("eq").classList.toggle("playing", mode === "playing");
}

function stopPlayback() {
  cancelGate();
  cancelAutoRecording();
  state.playToken += 1;
  state.playing = false; state.paused = false;
  stopHighlightLoop(); clearTimeout(state.gapTimer);
  state.audioSegment = null; state.audioBoundaries = null; state.browserSpeech = null;
  if (state.audio) { state.audio.pause(); state.audio = null; }
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  $("countdown").classList.add("hidden");
  hideGateActions();
  clearHighlight(); setPlayingUI("idle");
}

// --- highlight sync (highlight-sync-v4: + pause anchoring) ---
// Driven by actual playback position, mapped onto the silence-trimmed
// speech segment with weighted word timing (public/timing.js). No
// wall-clock guessing, no double-division by rate: audio.currentTime is
// already real time at whatever playbackRate is set.
const Timing = window.SpokenTiming;
function currentBoundaries() {
  return state.audioBoundaries || Timing.wordBoundaries(state.dialogue.sentences[state.sentenceIdx].en);
}
function stopHighlightLoop() {
  if (state.rafId !== null) cancelAnimationFrame(state.rafId);
  state.rafId = null;
}
function setProgressUI(ratio, elapsedSec, durationSec) {
  $("progressBar").value = Math.round(Math.max(0, Math.min(1, ratio)) * 100);
  $("progressText").textContent = "进度: " + fmt(Math.max(0, elapsedSec));
  $("durationText").textContent = "时长: " + fmt(Math.max(0, durationSec));
}
function highlightAtRatio(boundaries, ratio) {
  highlightWord(Timing.wordIndexAtRatio(boundaries, ratio));
}
function startAudioHighlight(audio, segment, token) {
  stopHighlightLoop();
  const boundaries = currentBoundaries();
  const segStart = segment ? segment.start : 0;
  const segEnd = segment ? segment.end : (audio.duration || state.estDuration);
  const segDur = Math.max(0.1, segEnd - segStart);
  const step = () => {
    if (token !== state.playToken || state.audio !== audio || audio.paused || audio.ended) { state.rafId = null; return; }
    const ratio = Timing.segmentRatio(audio.currentTime, segment, audio.duration);
    highlightAtRatio(boundaries, ratio);
    setProgressUI(ratio, Math.max(0, audio.currentTime - segStart) / state.rate, segDur / state.rate);
    state.rafId = requestAnimationFrame(step);
  };
  state.rafId = requestAnimationFrame(step);
}
function startBrowserHighlight(session) {
  stopHighlightLoop();
  const step = () => {
    if (state.browserSpeech !== session || !state.playing || state.paused || session.startedAt === null) { state.rafId = null; return; }
    const elapsed = (performance.now() - session.startedAt - session.accumulatedPause) / 1000;
    const ratio = Math.max(0, Math.min(1, elapsed / session.estDuration));
    if (performance.now() - session.boundaryAt > 1200) highlightAtRatio(session.boundaries, ratio);
    setProgressUI(ratio, Math.min(elapsed, session.estDuration), session.estDuration);
    state.rafId = requestAnimationFrame(step);
  };
  state.rafId = requestAnimationFrame(step);
}
let sharedAudioCtx = null;
async function decodeSpeechSegment(blob) {
  if (state.segmentCache.has(blob)) return state.segmentCache.get(blob);
  const job = (async () => {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      sharedAudioCtx = sharedAudioCtx || new Ctx();
      const buffer = await blob.arrayBuffer();
      const decoded = await sharedAudioCtx.decodeAudioData(buffer.slice(0));
      const mono = new Float32Array(decoded.length);
      for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
        const data = decoded.getChannelData(ch);
        for (let i = 0; i < decoded.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
      }
      return Timing.analyzeSpeechSegment(mono, decoded.sampleRate);
    } catch { return null; }
  })();
  state.segmentCache.set(blob, job);
  return job;
}

// --- direct Gemini calls (static/Pages mode, user's own key) ---
async function geminiDirect(model, payload, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || EVAL_TIMEOUT_MS;
  let r;
  try {
    r = await fetchWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": state.geminiKey },
      body: JSON.stringify(payload)
    }, timeoutMs, opts && opts.signal);
  } catch (e) {
    if (e && /超时/.test(e.message || "")) throw new Error(`Gemini 判断超时（模型 ${model}，${Math.round(timeoutMs / 1000)} 秒无响应）`);
    throw e;
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Gemini HTTP ${r.status}（模型 ${model}）：${(data && data.error && data.error.message) || "请求失败"}`);
  return data;
}
function pcmToWavBlob(pcmBytes, sampleRate) {
  const buffer = new ArrayBuffer(44 + pcmBytes.length);
  const v = new DataView(buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF"); v.setUint32(4, 36 + pcmBytes.length, true); writeStr(8, "WAVE");
  writeStr(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  writeStr(36, "data"); v.setUint32(40, pcmBytes.length, true);
  new Uint8Array(buffer, 44).set(pcmBytes);
  return new Blob([buffer], { type: "audio/wav" });
}
function setTtsSource(text, isError) {
  const el = $("ttsSource");
  if (!el) return;
  el.textContent = "朗读来源：" + text;
  el.classList.toggle("tts-error", Boolean(isError));
}
function isInteractionsTtsModel(model) {
  return /^gemini-3\.8.*-tts/.test(String(model || ""));
}
async function geminiInteractions(payload) {
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": state.geminiKey },
    body: JSON.stringify(payload)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data && data.error && data.error.message) || `Gemini HTTP ${r.status}`);
  return data;
}
function buildInteractionsTtsPayload(model, text, voice) {
  return {
    model,
    input: [{ type: "user_input", content: [{ type: "text", text, annotations: [{ type: "speech_metadata", style: TTS_STYLE }] }] }],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ voice }] }
  };
}
function buildLegacyTtsPayload(text, voice) {
  return {
    contents: [{ role: "user", parts: [{ text: `Say naturally in American English: ${text}` }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        languageCode: "en-US",
        voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } }
      }
    }
  };
}
async function geminiTtsDirect(text, model) {
  if (isInteractionsTtsModel(model)) {
    const data = await geminiInteractions(buildInteractionsTtsPayload(model, text, state.voice));
    let audio = null;
    for (const step of data?.steps || []) {
      if (step.type !== "model_output") continue;
      audio = (step.content || []).find(c => c.type === "audio" && c.data) || audio;
    }
    if (!audio) throw new Error("Gemini TTS 未返回音频");
    const raw = Uint8Array.from(atob(audio.data), c => c.charCodeAt(0));
    const mime = audio.mime_type || audio.mimeType || "";
    if (/wav/i.test(mime) || !mime) return new Blob([raw], { type: "audio/wav" });
    const rateMatch = mime.match(/rate=(\d+)/);
    return pcmToWavBlob(raw, rateMatch ? Number(rateMatch[1]) : 24000);
  }
  const data = await geminiDirect(model, buildLegacyTtsPayload(text, state.voice));
  const part = (data?.candidates?.[0]?.content?.parts || []).find(x => x.inlineData && x.inlineData.data);
  if (!part) throw new Error("Gemini TTS 未返回音频");
  const raw = Uint8Array.from(atob(part.inlineData.data), c => c.charCodeAt(0));
  const mime = part.inlineData.mimeType || "";
  if (/wav/i.test(mime)) return new Blob([raw], { type: "audio/wav" });
  const rateMatch = mime.match(/rate=(\d+)/);
  return pcmToWavBlob(raw, rateMatch ? Number(rateMatch[1]) : 24000);
}
function ttsCacheGet(key) { return state.ttsCache.get(key) || null; }
function ttsCacheSet(key, blob) {
  state.ttsCache.set(key, blob);
  while (state.ttsCache.size > 60) state.ttsCache.delete(state.ttsCache.keys().next().value);
}
function ttsModelChain() {
  return [...new Set([state.geminiTtsModel, ...TTS_FALLBACK_MODELS].filter(Boolean))];
}
// Static mode: try configured model, then fallbacks, skipping models that
// already failed this session. Returns { blob, model } or throws last error.
async function fetchGeminiAudioDirect(text) {
  let lastError = null;
  for (const model of ttsModelChain()) {
    const cacheKey = [model, state.voice, TTS_STYLE_VERSION, text].join("|");
    const cached = ttsCacheGet(cacheKey);
    if (cached) return { blob: cached, model };
    if (state.ttsModelFailures[model]) { lastError = new Error(state.ttsModelFailures[model]); continue; }
    try {
      const blob = await geminiTtsDirect(text, model);
      ttsCacheSet(cacheKey, blob);
      return { blob, model };
    } catch (e) {
      lastError = e;
      state.ttsModelFailures[model] = e && e.message ? e.message : String(e);
    }
  }
  throw lastError || new Error("Gemini TTS 不可用");
}
// Server mode: backend runs the same fallback chain and reports the model.
async function fetchGeminiAudioServer(text) {
  const cacheKey = ["server", state.voice, TTS_STYLE_VERSION, text].join("|");
  const cached = ttsCacheGet(cacheKey);
  if (cached) return cached;
  const r = await fetch("/api/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, voice: state.voice }) });
  if (r.ok && (r.headers.get("content-type") || "").includes("audio")) {
    const result = { blob: await r.blob(), model: r.headers.get("x-tts-model") || state.geminiTtsModel };
    ttsCacheSet(cacheKey, result);
    return result;
  }
  const data = await r.json().catch(() => ({}));
  throw new Error(data.message || `服务端 TTS HTTP ${r.status}`);
}
function prefetchNextSentence() {
  // Only after a Gemini success (caller guarantees), so a broken key/model
  // does not spam requests. Warms the in-memory cache for the next sentence.
  if (!state.dialogue) return;
  const next = state.dialogue.sentences[state.sentenceIdx + 1];
  if (!next) return;
  const guardKey = state.voice + "|" + next.en;
  if (state.ttsPrefetching.has(guardKey)) return;
  state.ttsPrefetching.add(guardKey);
  const job = state.staticMode
    ? (state.geminiKey ? fetchGeminiAudioDirect(next.en) : null)
    : (state.geminiConfigured ? fetchGeminiAudioServer(next.en) : null);
  if (job) job.catch(() => {}).finally(() => state.ttsPrefetching.delete(guardKey));
  else state.ttsPrefetching.delete(guardKey);
}
const clampScore = v => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
async function geminiEvaluateDirect(target, audioBase64, mimeType, signal) {
  const prompt = [
    "You are a strict but encouraging American English pronunciation coach for a Chinese learner.",
    `Target sentence: "${target}"`,
    "Listen to the learner's recording. Return ONLY valid JSON with this exact shape:",
    '{"transcript":"what you heard","overall":0-100,"accuracy":0-100,"fluency":0-100,"completeness":0-100,',
    '"issues":[{"word":"target word","type":"missing|substituted|mispronounced|stress|linking","heard":"what it sounded like","hint":"IPA-ish hint plus short Chinese explanation"}],',
    '"tips":["concrete correction tip in Chinese"],"drill":"one short retry drill in Chinese"}',
    "Be specific about sounds (th, r/l, vowels, final consonants, word stress, linking). If the recording is silent or unintelligible, scores should be near 0 and say so in tips."
  ].join("\n");
  // Documented REST shape is camelCase inlineData/mimeType.
  const data = await geminiDirect(state.geminiModel, {
    contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType, data: audioBase64 } }] }],
    generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
  }, { timeoutMs: EVAL_TIMEOUT_MS, signal });
  const text = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
  let parsed;
  try { parsed = JSON.parse(text); }
  catch {
    const raw = (text || JSON.stringify(data)).slice(0, 300);
    throw new Error(`模型返回不是 JSON（模型 ${state.geminiModel}）：${raw}`);
  }
  return {
    source: "gemini", transcript: String(parsed.transcript || ""),
    overall: clampScore(parsed.overall), accuracy: clampScore(parsed.accuracy),
    fluency: clampScore(parsed.fluency), completeness: clampScore(parsed.completeness),
    issues: Array.isArray(parsed.issues) ? parsed.issues.slice(0, 12) : [],
    tips: Array.isArray(parsed.tips) ? parsed.tips.slice(0, 6) : [],
    drill: String(parsed.drill || "")
  };
}

async function playCurrent() {
  if (!state.dialogue) return;
  const sentence = state.dialogue.sentences[state.sentenceIdx];
  stopPlayback();
  primeMicIfNeeded();
  const token = state.playToken;
  state.playing = true; setPlayingUI("playing");
  // Gemini TTS: via backend in server mode, direct from browser (user's own
  // key in localStorage) in static/Pages mode, with a model fallback chain.
  // Any degradation to the browser voice is shown, never silent.
  const geminiAvailable = state.staticMode ? Boolean(state.geminiKey) : true;
  if (geminiAvailable) {
    try {
      setTtsSource("Gemini 生成中…");
      const { blob, model } = state.staticMode
        ? await fetchGeminiAudioDirect(sentence.en)
        : await fetchGeminiAudioServer(sentence.en);
      if (!state.playing || token !== state.playToken) return;
      const segment = await decodeSpeechSegment(blob);
      if (!state.playing || token !== state.playToken) return;
      const audio = new Audio(URL.createObjectURL(blob));
      audio.preservesPitch = true;
      audio.webkitPreservesPitch = true;
      audio.playbackRate = state.rate;
      state.audio = audio;
      state.audioSegment = segment;
      state.audioBoundaries = Timing.anchoredWordBoundaries(sentence.en, segment);
      setTtsSource(`Gemini · ${state.voice} · ${model}`);
      audio.onloadedmetadata = () => {
        const segDur = segment ? segment.end - segment.start : (audio.duration || state.estDuration);
        setProgressUI(0, 0, segDur / state.rate);
      };
      audio.onplaying = () => startAudioHighlight(audio, segment, token);
      audio.onpause = () => stopHighlightLoop();
      audio.onended = () => onSentenceEnded();
      audio.onerror = () => { if (token === state.playToken) speakWithBrowser(sentence.en, token, "音频播放失败"); };
      await audio.play();
      if (token === state.playToken && !audio.paused) startAudioHighlight(audio, segment, token);
      prefetchNextSentence();
      return;
    } catch (e) {
      if (!state.playing || token !== state.playToken) return;
      const reason = e && e.message ? e.message : "Gemini TTS 失败";
      speakWithBrowser(sentence.en, token, reason);
      return;
    }
  }
  speakWithBrowser(sentence.en, token, state.staticMode ? "未填 Gemini key，去设置填 key 才能用 AI 朗读" : "");
}

function browserVoiceScore(v) {
  const name = v.name || "";
  let score = 0;
  if (v.lang === "en-US") score += 40;
  else if (/^en[-_]/.test(v.lang || "")) score += 10;
  const preferred = ["Google US English", "Microsoft Aria", "Microsoft Jenny", "Microsoft Guy", "Microsoft Christopher", "Samantha", "Alex", "Daniel"];
  preferred.forEach((p, i) => { if (name.includes(p)) score += 100 - i * 5; });
  if (/natural|neural|premium|enhanced/i.test(name)) score += 25;
  if (/espeak|festival|robot|compact|eloquence/i.test(name)) score -= 60;
  if (v.localService) score += 2;
  return score;
}
function pickBrowserVoice() {
  const voices = speechSynthesis.getVoices().filter(v => v.lang && v.lang.startsWith("en"));
  if (!voices.length) return null;
  return voices.slice().sort((a, b) => browserVoiceScore(b) - browserVoiceScore(a))[0];
}
async function ensureBrowserVoices() {
  if (!("speechSynthesis" in window)) return;
  if (speechSynthesis.getVoices().length) return;
  await new Promise(resolve => {
    const done = () => { speechSynthesis.removeEventListener("voiceschanged", done); resolve(); };
    speechSynthesis.addEventListener("voiceschanged", done);
    setTimeout(done, 800);
  });
}

async function speakWithBrowser(text, token, reason) {
  if (!("speechSynthesis" in window)) { setTtsSource("浏览器不支持语音合成", true); onSentenceEnded(); return; }
  await ensureBrowserVoices();
  if (token !== undefined && (!state.playing || token !== state.playToken)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US"; u.pitch = 1.0; u.rate = state.rate * 0.95;
  const voice = pickBrowserVoice();
  if (voice) u.voice = voice;
  setTtsSource(`浏览器语音${voice ? " · " + voice.name : ""}${reason ? `（Gemini 未用上：${reason}）` : ""}`, Boolean(reason));
  const session = {
    text, token, boundaries: Timing.wordBoundaries(text),
    estDuration: Timing.estimateDuration(text, state.rate * 0.95),
    startedAt: null, speakCalledAt: performance.now(),
    accumulatedPause: 0, pausedAt: null, boundaryAt: 0
  };
  state.browserSpeech = session;
  const begin = (at) => {
    if (state.browserSpeech !== session || session.startedAt !== null) return;
    session.startedAt = at;
    startBrowserHighlight(session);
  };
  u.onstart = () => begin(performance.now());
  u.onboundary = e => {
    if (typeof e.charIndex === "number") {
      session.boundaryAt = performance.now();
      highlightWord(Timing.wordIndexAtCharIndex(session.boundaries, e.charIndex));
    }
  };
  u.onend = () => { if (state.browserSpeech === session) state.browserSpeech = null; if (state.playing && !state.paused) onSentenceEnded(); };
  u.onerror = () => { if (state.browserSpeech === session) state.browserSpeech = null; if (state.playing && !state.paused) onSentenceEnded(); };
  speechSynthesis.speak(u);
  setTimeout(() => { if (speechSynthesis.speaking || speechSynthesis.pending) begin(session.speakCalledAt); }, 350);
}

function advanceSentence(isLast) {
  if (isLast) {
    const list = filtered();
    const idx = list.findIndex(d => d.id === state.dialogue.id);
    const next = list[(idx + 1) % list.length];
    state.dialogue = next; state.sentenceIdx = 0;
    $("pickerTitle").textContent = `[${next.level}] ${next.title}`;
    renderSentence(); renderList();
  } else {
    state.sentenceIdx += 1; renderSentence();
  }
  playCurrent();
}
function showGateActions(which) { // subset of ["skip","retry","continue"]
  $("gateActions").classList.toggle("hidden", !which.length);
  $("btnGateSkip").classList.toggle("hidden", !which.includes("skip"));
  $("btnGateRetry").classList.toggle("hidden", !which.includes("retry"));
  $("btnGateContinue").classList.toggle("hidden", !which.includes("continue"));
}
function hideGateActions() { showGateActions([]); }
function setCountdown(text) {
  const cd = $("countdown");
  cd.textContent = text;
  cd.classList.remove("hidden");
}
function cancelGate() {
  const gate = state.gate;
  if (!gate) return;
  gate.cancelled = true;
  if (gate.abort) gate.abort.abort(new Error("cancelled"));
  state.gate = null;
  hideGateActions();
}
const gateAlive = gate => state.gate === gate && !gate.cancelled && state.playing && !state.paused;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ai-gate-v1: sentence -> 7s shadowing recording -> wait for AI verdict.
// Pass (overall >= PASS_SCORE) advances; fail replays this sentence and
// shadows again; error/no-key/silence parks here with retry/continue.
async function runShadowingGate(snapshot, isLast, token) {
  const gate = { token, snapshot, isLast, cancelled: false, phase: "recording", abort: null, earlyFinish: false };
  state.gate = gate;
  showGateActions(["skip"]);
  if (state.micDenied) {
    gate.phase = "blocked";
    showFeedback({ error: "麦克风权限被拒，无法自动录音纠正。允许权限后点「重新跟读」，或「继续下一句」。" }, snapshot);
    setCountdown("自动纠音暂停：麦克风权限被拒");
    showGateActions(["retry", "continue"]);
    return;
  }
  const session = startAutoRecording(snapshot);
  let remain = 7;
  while (remain > 0 && gateAlive(gate) && !gate.earlyFinish) {
    const recording = session && state.recSession === session;
    setCountdown(recording
      ? `● 跟读录音中…还剩 ${Math.ceil(remain)} 秒 — 大声跟读这一句，结束 AI 判断，通过（≥${PASS_SCORE} 分）才继续`
      : `跟读时间 ${Math.ceil(remain)} 秒 — 现在大声跟读这一句`);
    await sleep(250);
    remain -= 0.25;
  }
  if (!gateAlive(gate)) return;
  gate.phase = "judging";
  setCountdown("AI 判断中…");
  showGateActions(["skip"]);
  const stopped = session ? await finishAutoRecording() : null;
  if (!gateAlive(gate)) return;
  if (!stopped || !stopped.blob) {
    gate.phase = "blocked";
    showFeedback({ error: "没录到声音（麦克风可能被占用或权限被拒）。点「重新跟读」再试，或「继续下一句」。" }, snapshot);
    setCountdown("自动纠音暂停：没录到声音");
    showGateActions(["retry", "continue"]);
    return;
  }
  gate.abort = new AbortController();
  const result = await evaluateRecording(stopped.blob, snapshot, { signal: gate.abort.signal, duration: stopped.duration });
  if (!gateAlive(gate)) return;
  if (result.ok && result.data.overall >= PASS_SCORE) {
    gate.phase = "passed";
    setCountdown(`✅ 通过（${result.data.overall} / ${PASS_SCORE} 分），进入下一句…`);
    showGateActions([]);
    await sleep(900);
    if (!gateAlive(gate)) return;
    state.gate = null;
    advanceSentence(isLast);
  } else if (result.ok) {
    gate.phase = "failed";
    setCountdown(`未通过（${result.data.overall} / ${PASS_SCORE} 分），重播本句，再跟读一次…`);
    showGateActions(["skip"]);
    await sleep(1600);
    if (!gateAlive(gate)) return;
    state.gate = null;
    playCurrent();
  } else {
    gate.phase = "blocked";
    setCountdown("自动纠音暂停：" + result.error);
    showGateActions(["retry", "continue"]);
  }
}

function onSentenceEnded() {
  stopHighlightLoop(); clearHighlight();
  state.browserSpeech = null;
  $("progressBar").value = 100;
  const p = prog();
  if (!p.completed.includes(state.sentenceIdx)) p.completed.push(state.sentenceIdx);
  saveProgressSoon(); renderList();
  if (!state.playing) { setPlayingUI("idle"); return; }
  const isLast = state.sentenceIdx >= state.dialogue.sentences.length - 1;
  const snapshot = {
    dialogueId: state.dialogue.id, sentenceIdx: state.sentenceIdx,
    target: state.dialogue.sentences[state.sentenceIdx].en
  };
  // Auto correction on: do not advance until the AI verdict passes.
  if (state.gap && state.autoRecord) {
    runShadowingGate(snapshot, isLast, state.playToken);
    return;
  }
  const wait = state.gap ? 7 : 0.6;
  let remain = wait;
  const cd = $("countdown");
  cd.classList.remove("hidden");
  const tick = () => {
    if (!state.playing) { cd.classList.add("hidden"); return; }
    cd.textContent = isLast
      ? `${Math.ceil(remain)} 秒后播放下一节对话…（跟读时间）`
      : state.gap ? `跟读时间 ${Math.ceil(remain)} 秒 — 现在大声跟读这一句` : "下一句…";
    if (remain <= 0) {
      cd.classList.add("hidden");
      if (!state.playing || state.paused) return;
      advanceSentence(isLast);
      return;
    }
    remain -= 0.25;
    state.gapTimer = setTimeout(tick, 250);
  };
  tick();
}
$("btnPlay").onclick = () => {
  if (state.playing && !state.paused) {
    state.paused = true;
    if (state.audio) state.audio.pause();
    if ("speechSynthesis" in window) speechSynthesis.pause();
    if (state.browserSpeech) state.browserSpeech.pausedAt = performance.now();
    stopHighlightLoop(); clearTimeout(state.gapTimer);
    cancelGate();
    cancelAutoRecording();
    $("countdown").classList.add("hidden");
    setPlayingUI("paused");
  } else if (state.playing && state.paused) {
    state.paused = false; setPlayingUI("playing");
    if (state.audio && !state.audio.ended) state.audio.play();
    else if ("speechSynthesis" in window && speechSynthesis.paused && state.browserSpeech) {
      const session = state.browserSpeech;
      if (session.pausedAt !== null) session.accumulatedPause += performance.now() - session.pausedAt;
      session.pausedAt = null;
      speechSynthesis.resume();
      if (session.startedAt !== null) startBrowserHighlight(session);
    }
    else playCurrent();
  } else playCurrent();
};
$("btnPrev").onclick = () => { if (state.sentenceIdx > 0) { cancelGate(); cancelAutoRecording(); state.sentenceIdx--; renderSentence(); if (state.playing) playCurrent(); } };
$("btnNext").onclick = () => { if (state.sentenceIdx < state.dialogue.sentences.length - 1) { cancelGate(); cancelAutoRecording(); state.sentenceIdx++; renderSentence(); if (state.playing) playCurrent(); } };
$("btnReplay").onclick = () => playCurrent();
$("btnGateSkip").onclick = () => {
  const gate = state.gate;
  if (!gate) return;
  const isLast = gate.isLast;
  cancelGate(); cancelAutoRecording();
  $("countdown").classList.add("hidden");
  advanceSentence(isLast);
};
$("btnGateContinue").onclick = () => {
  const gate = state.gate;
  if (!gate) return;
  const isLast = gate.isLast;
  cancelGate(); cancelAutoRecording();
  $("countdown").classList.add("hidden");
  advanceSentence(isLast);
};
$("btnGateRetry").onclick = () => {
  if (!state.gate) return;
  state.micDenied = false; // retry also re-asks for the microphone
  cancelGate(); cancelAutoRecording();
  $("countdown").classList.add("hidden");
  state.playing = true; state.paused = false;
  playCurrent();
};
$("progressBar").oninput = e => {
  const ratio = Number(e.target.value) / 100;
  highlightAtRatio(currentBoundaries(), ratio);
  if (state.audio && state.audio.duration) {
    const seg = state.audioSegment;
    state.audio.currentTime = seg ? seg.start + ratio * (seg.end - seg.start) : ratio * state.audio.duration;
  }
};
$("levelSelect").onchange = e => {
  state.filter = e.target.value;
  renderList();
  const list = filtered();
  if (list.length && !list.some(d => d.id === state.dialogue?.id)) selectDialogue(list[0], false);
  $("dialogueList").classList.remove("hidden");
};
$("dialoguePicker").onclick = () => $("dialogueList").classList.toggle("hidden");

function bindSwitch(id, key, onChange) {
  const sync = () => {
    $(id).classList.toggle("on", state[key]);
    $(id).setAttribute("aria-checked", String(state[key]));
  };
  sync();
  $(id).onclick = () => {
    state[key] = !state[key];
    sync();
    if (key === "highlight" && !state.highlight) clearHighlight();
    if (onChange) onChange(state[key]);
  };
}
bindSwitch("toggleGap", "gap"); bindSwitch("toggleHighlight", "highlight");
bindSwitch("toggleAutoRecord", "autoRecord", on => {
  localStorage.setItem("autoRecord", on ? "1" : "0");
  if (!on) {
    // Turning auto correction off mid-gate releases the wait and moves on.
    const gate = state.gate;
    cancelGate(); cancelAutoRecording();
    $("countdown").classList.add("hidden");
    if (gate && state.playing && !state.paused) advanceSentence(gate.isLast);
  } else primeMicIfNeeded();
});
$("rateDown").onclick = () => setRate(state.rate - 0.1);
$("rateUp").onclick = () => setRate(state.rate + 0.1);
function setRate(r) {
  state.rate = Math.round(Math.max(0.5, Math.min(2, r)) * 10) / 10;
  $("rateLabel").textContent = `速率:${state.rate.toFixed(1)}x`;
  if (state.audio) { state.audio.preservesPitch = true; state.audio.webkitPreservesPitch = true; state.audio.playbackRate = state.rate; }
}

// --- word popover / vocab ---
$("wordClose").onclick = () => $("wordPop").classList.add("hidden");
$("wordSpeak").onclick = async () => {
  if (!("speechSynthesis" in window)) return;
  await ensureBrowserVoices();
  const u = new SpeechSynthesisUtterance(state.selectedWord);
  u.lang = "en-US"; u.pitch = 1.0; u.rate = 0.85;
  const voice = pickBrowserVoice();
  if (voice) u.voice = voice;
  speechSynthesis.speak(u);
};
function saveVocabLocal() { localStorage.setItem("vocab", JSON.stringify(state.vocab)); }
$("wordSave").onclick = async () => {
  const sentence = state.dialogue.sentences[state.sentenceIdx].en;
  if (state.staticMode) {
    if (state.selectedWord && !state.vocab.some(v => v.word === state.selectedWord)) {
      state.vocab.unshift({ id: "v" + Date.now().toString(36), word: state.selectedWord, phonetic: "", meaning: "", sentence, time: new Date().toISOString() });
      saveVocabLocal(); renderVocab();
    }
  } else {
    const { data } = await api("/api/vocab", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ word: state.selectedWord, sentence }) });
    if (data.vocab) { state.vocab = data.vocab; renderVocab(); }
  }
  $("wordPop").classList.add("hidden");
};
function renderVocab() {
  const q = ($("vocabSearch").value || "").toLowerCase();
  const rows = state.vocab.filter(v => !q || [v.word, v.meaning, v.sentence].join(" ").toLowerCase().includes(q));
  $("vocabList").innerHTML = rows.length ? rows.map(v => `
    <div class="vocab-row"><strong>${escapeHtml(v.word)}</strong><span>${escapeHtml(v.phonetic || "—")}</span>
    <span>${escapeHtml(v.meaning || "—")}</span><span>${escapeHtml(v.sentence || "")}</span>
    <span>${new Date(v.time).toLocaleDateString()}</span>
    <button class="link-btn" data-del="${v.id}">删除</button></div>`).join("")
    : `<p class="note">暂无单词学习记录。播放时点任意单词即可存为生词。</p>`;
  document.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    if (state.staticMode) {
      state.vocab = state.vocab.filter(v => v.id !== b.dataset.del);
      saveVocabLocal(); renderVocab();
    } else {
      const { data } = await api("/api/vocab/" + encodeURIComponent(b.dataset.del), { method: "DELETE" });
      if (data.vocab) { state.vocab = data.vocab; renderVocab(); }
    }
  });
}
$("vocabSearch").oninput = renderVocab;

// --- modals ---
$("btnVocab").onclick = () => { renderVocab(); $("vocabModal").classList.remove("hidden"); };
$("btnTed").onclick = () => $("tedModal").classList.remove("hidden");
$("btnSettings").onclick = () => $("settingsModal").classList.remove("hidden");
document.querySelectorAll("[data-close]").forEach(b => b.onclick = () => $(b.dataset.close).classList.add("hidden"));
document.querySelectorAll(".modal").forEach(m => m.addEventListener("click", e => { if (e.target === m) m.classList.add("hidden"); }));
$("voiceSelect").onchange = e => { state.voice = e.target.value; localStorage.setItem("voiceV2", state.voice); };
function refreshKeySettings() {
  $("geminiKeyInput").value = state.geminiKey;
  $("geminiModelInput").value = state.geminiModel;
  $("geminiTtsModelInput").value = state.geminiTtsModel;
  if (state.staticMode) {
    $("geminiStatus").textContent = state.geminiKey
      ? `静态版：已保存浏览器 key（评估模型 ${state.geminiModel}，TTS 模型 ${state.geminiTtsModel}），直连 Google Gemini。`
      : "静态版：还没填 Gemini key。当前用浏览器语音朗读，纠音可用离线估算；填入新生成的 key 后启用 AI 纠音与 Gemini 声音。";
  }
}
$("btnSaveKey").onclick = () => {
  state.geminiKey = $("geminiKeyInput").value.trim();
  state.geminiModel = $("geminiModelInput").value.trim() || "gemini-flash-latest";
  state.geminiTtsModel = SUPPORTED_TTS_MODELS.includes($("geminiTtsModelInput").value.trim()) ? $("geminiTtsModelInput").value.trim() : DEFAULT_TTS_MODEL;
  state.ttsModelFailures = {};
  localStorage.setItem("geminiKey", state.geminiKey);
  localStorage.setItem("geminiModel", state.geminiModel);
  localStorage.setItem("geminiTtsModel", state.geminiTtsModel);
  $("keyMsg").textContent = state.geminiKey ? "已保存到本浏览器。" : "key 为空，未启用。";
  refreshKeySettings();
};
$("btnClearKey").onclick = () => {
  state.geminiKey = "";
  state.ttsModelFailures = {};
  localStorage.removeItem("geminiKey");
  $("keyMsg").textContent = "已清除。";
  refreshKeySettings();
};

// --- TED catalog + import ---
function renderTed() {
  $("tedCatalog").innerHTML = state.tedCatalog.map(t => `
    <div class="ted-item"><div><strong>${escapeHtml(t.title)}</strong><div class="note">${escapeHtml(t.speaker)} · ${escapeHtml(t.topic)} · [${t.level}]</div></div>
    <a href="${escapeHtml(t.url)}" target="_blank" rel="noopener">去 TED 官网找这篇 ↗</a></div>`).join("");
}
function splitSentencesLocal(text) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const parts = cleaned.match(/[^.!?。！？]+[.!?。！？]+["')\]]*|[^.!?。！？]+$/g) || [];
  return parts.map(s => s.trim()).filter(s => s.length > 1).slice(0, 400);
}
$("btnImport").onclick = async () => {
  const body = {
    title: $("impTitle").value, speaker: $("impSpeaker").value, sourceUrl: $("impUrl").value,
    level: $("impLevel").value, enText: $("impEn").value, zhText: $("impZh").value
  };
  let dialogue;
  if (state.staticMode) {
    const en = splitSentencesLocal(body.enText);
    if (!en.length) { $("importMsg").textContent = "没有解析到英文句子，请粘贴 transcript 文本。"; return; }
    const zhLines = String(body.zhText || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    dialogue = {
      id: "imported-" + Date.now().toString(36),
      level: ["Easy", "Medium", "Hard"].includes(body.level) ? body.level : "Medium",
      title: (body.title || "").slice(0, 160) || "Imported TED Talk",
      topic: "TED", source: "ted-import", speaker: (body.speaker || "").slice(0, 120),
      sourceUrl: /^https:\/\/(www\.)?ted\.com\//.test(body.sourceUrl || "") ? body.sourceUrl.slice(0, 500) : "https://www.ted.com/talks",
      sentences: en.map((s, i) => ({ en: s, zh: zhLines[i] || "" }))
    };
    const imported = JSON.parse(localStorage.getItem("importedDialogues") || "[]");
    imported.unshift(dialogue);
    try { localStorage.setItem("importedDialogues", JSON.stringify(imported)); }
    catch { $("importMsg").textContent = "浏览器本地存储空间不足，导入失败。"; return; }
  } else {
    const { ok, data } = await api("/api/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!ok) { $("importMsg").textContent = data.message || "导入失败"; return; }
    dialogue = data.dialogue;
  }
  state.dialogues.unshift(dialogue);
  $("importMsg").textContent = `已导入 ${dialogue.sentences.length} 句（仅存本地）。`;
  selectDialogue(dialogue, false);
  $("tedModal").classList.add("hidden");
};

// --- shadowing recording (auto-record-v1) ---
// During the 7s shadowing gap recording starts automatically and the
// correction is submitted when the gap ends, before the next TTS plays.
function currentSnapshot() {
  return {
    dialogueId: state.dialogue.id, sentenceIdx: state.sentenceIdx,
    target: state.dialogue.sentences[state.sentenceIdx].en
  };
}
function primeMicIfNeeded() {
  if (!state.autoRecord || !state.gap || state.micPrimed || state.micDenied || state.micPriming) return;
  if (navigator.userActivation && !navigator.userActivation.isActive) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    state.micDenied = true;
    showFeedback({ error: "这个浏览器不支持麦克风录音，自动录音纠正已暂停（播放不受影响）。" });
    return;
  }
  state.micPriming = true;
  navigator.mediaDevices.getUserMedia({ audio: true })
    .then(stream => { stream.getTracks().forEach(t => t.stop()); state.micPrimed = true; })
    .catch(() => {
      state.micDenied = true;
      showFeedback({ error: "麦克风权限被拒，自动录音纠正已暂停（播放不受影响）。允许权限后点下方「开始录音」可重试。" });
    })
    .finally(() => { state.micPriming = false; });
}
function setRecordingUI(on) {
  $("btnRecord").textContent = on ? "■ 停止录音" : (state.recBlob ? "● 重新录音" : "● 开始录音");
  $("btnRecord").classList.toggle("recording", on);
  $("recTimer").classList.toggle("hidden", !on);
}
async function startRecordingSession(session) {
  state.recSession = session;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    if (state.recSession === session) state.recSession = null;
    throw e;
  }
  state.micPrimed = true; state.micDenied = false;
  if (session.cancelled) {
    stream.getTracks().forEach(t => t.stop());
    if (state.recSession === session) state.recSession = null;
    return false;
  }
  const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  session.startedAt = Date.now();
  session.stopPromise = new Promise(resolve => { session.resolveStop = resolve; });
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = () => {
    stream.getTracks().forEach(t => t.stop());
    const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
    const duration = (Date.now() - session.startedAt) / 1000;
    state.recBlob = blob;
    if (state.recUrl) URL.revokeObjectURL(state.recUrl);
    state.recUrl = URL.createObjectURL(blob);
    state.recording = null;
    if (state.recSession === session) state.recSession = null;
    clearInterval(state._recT);
    setRecordingUI(false);
    $("btnPlayMine").disabled = false; $("btnEvaluate").disabled = false;
    session.resolveStop({ blob, duration, cancelled: session.cancelled });
  };
  state.recording = rec;
  rec.start();
  setRecordingUI(true);
  const t0 = session.startedAt;
  $("recTimer").textContent = "00:00";
  state._recT = setInterval(() => { $("recTimer").textContent = fmt((Date.now() - t0) / 1000); }, 250);
  return true;
}
function startAutoRecording(snapshot) {
  if (state.recording || state.recSession) return null;
  const session = { auto: true, snapshot, cancelled: false };
  startRecordingSession(session).catch(() => {
    state.micDenied = true;
    // Wake the gate immediately so it parks with retry/continue instead
    // of counting down a recording that never started.
    if (state.gate && state.gate.snapshot === snapshot) state.gate.earlyFinish = true;
    else showFeedback({ error: "麦克风权限被拒，自动录音纠正已暂停。允许权限后点下方「开始录音」可重试。" }, snapshot);
  });
  return session;
}
async function finishAutoRecording() {
  const session = state.recSession;
  if (!session || !session.auto) return null;
  if (state.recording) {
    state.recording.stop();
    return Promise.race([
      session.stopPromise,
      new Promise(r => setTimeout(() => r(null), 1500))
    ]);
  }
  session.cancelled = true;
  if (state.recSession === session) state.recSession = null;
  return null;
}
function cancelAutoRecording() {
  const session = state.recSession;
  if (!session || !session.auto) return;
  session.cancelled = true;
  if (state.recording) state.recording.stop();
  else if (state.recSession === session) state.recSession = null;
}
$("btnRecord").onclick = async () => {
  if (state.recording) {
    // Stopping an auto recording early jumps straight to AI judging.
    if (state.recSession && state.recSession.auto) {
      if (state.gate) state.gate.earlyFinish = true;
      else finishAutoRecording();
    } else state.recording.stop();
    return;
  }
  if (state.recSession) return; // auto recording still starting
  state.micDenied = false; // manual click is the retry after a denial
  stopPlayback();
  try {
    await startRecordingSession({ auto: false, snapshot: currentSnapshot(), cancelled: false });
  } catch {
    state.micDenied = true;
    showFeedback({ error: "无法使用麦克风：请在浏览器地址栏允许麦克风权限后重试（录音功能需要 https 或 localhost）。" });
  }
};
$("btnPlayMine").onclick = () => { if (state.recUrl) new Audio(state.recUrl).play(); };

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = reject; r.readAsDataURL(blob);
  });
}
// Decode any MediaRecorder blob (webm/opus on Android) and re-encode as
// 16kHz mono WAV, a format Gemini audio input reliably accepts. Returns
// { blob, mimeType, peak, duration, converted, convertError }.
async function recordingToWav(blob) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx || !window.SpokenWav) throw new Error("浏览器不支持音频解码转换");
  const ctx = new Ctx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const mono = new Float32Array(decoded.length);
    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < decoded.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
    }
    let peak = 0;
    for (let i = 0; i < mono.length; i += 8) peak = Math.max(peak, Math.abs(mono[i]));
    const samples = window.SpokenWav.resampleMono(mono, decoded.sampleRate, 16000);
    const wavBytes = window.SpokenWav.encodeWavPcm16(samples, 16000);
    return {
      blob: new Blob([wavBytes], { type: "audio/wav" }), mimeType: "audio/wav",
      peak, duration: decoded.duration, converted: true, convertError: ""
    };
  } finally {
    if (ctx.close) ctx.close().catch(() => {});
  }
}

// Returns { ok:true, data } or { ok:false, code, error }. Never hangs:
// conversion, timeout (30s) and every failure path surface a reason.
async function evaluateRecording(blob, snapshot, opts) {
  const target = snapshot.target;
  const signal = opts && opts.signal;
  showFeedback({ pending: true }, snapshot);
  let prepared;
  try {
    prepared = await recordingToWav(blob);
  } catch (e) {
    // Fall back to the original blob; note the conversion failure so a
    // subsequent Gemini rejection is diagnosable instead of silent.
    prepared = {
      blob, mimeType: (blob.type || "audio/webm").split(";")[0],
      peak: null, duration: (opts && opts.duration) || 0,
      converted: false, convertError: e && e.message ? e.message : String(e)
    };
  }
  const duration = prepared.duration || (opts && opts.duration) || 0;
  if (blob.size < 1000 || (duration && duration < 0.8) || (prepared.peak !== null && prepared.peak < 0.008)) {
    const error = "录音太短或没听到声音，这句没纠音。下次跟读时靠近麦克风、大声读完整句。";
    showFeedback({ error }, snapshot);
    return { ok: false, code: "silent", error };
  }
  try {
    const audioBase64 = await blobToBase64(prepared.blob);
    if (state.staticMode) {
      if (!state.geminiKey) {
        state.offlineTarget = snapshot;
        $("btnOffline").classList.remove("hidden");
        const error = "还没填 Gemini key（右上角「设置」里填，只存本浏览器），暂时不能 AI 纠音。可以点下方「离线估算」再读一遍（离线估算，只能看漏词/错词）。";
        showFeedback({ error }, snapshot);
        return { ok: false, code: "no_key", error };
      }
      const data = await geminiEvaluateDirect(target, audioBase64, prepared.mimeType, signal);
      showFeedback(data, snapshot); recordScoreFor(snapshot, data.overall);
      return { ok: true, data };
    }
    const { ok, status, data } = await api("/api/evaluate", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target, audioBase64, mimeType: prepared.mimeType }),
      timeoutMs: EVAL_TIMEOUT_MS, signal
    });
    if (ok) { showFeedback(data, snapshot); recordScoreFor(snapshot, data.overall); return { ok: true, data }; }
    if (status === 503 && data.error === "no_key") {
      state.offlineTarget = snapshot;
      $("btnOffline").classList.remove("hidden");
      const error = "服务端还没配置 GEMINI_API_KEY，暂时不能 AI 纠音。可以点下方「离线估算」再读一遍（离线估算，只能看漏词/错词）。";
      showFeedback({ error }, snapshot);
      return { ok: false, code: "no_key", error };
    }
    throw new Error(data.message || `纠音失败（HTTP ${status}）`);
  } catch (e) {
    if (signal && signal.aborted) return { ok: false, code: "cancelled", error: "已取消" };
    let error = "纠音失败：" + (e && e.message ? e.message : "网络错误");
    if (!prepared.converted) error += `（录音转 WAV 失败，已用原始格式 ${prepared.mimeType} 发送：${prepared.convertError}）`;
    showFeedback({ error }, snapshot);
    return { ok: false, code: "failed", error };
  }
}
$("btnEvaluate").onclick = async () => {
  if (!state.recBlob || state.evaluating || (state.gate && state.gate.phase === "judging")) return;
  state.evaluating = true;
  $("btnEvaluate").disabled = true; $("btnEvaluate").textContent = "AI 判断中…";
  try { await evaluateRecording(state.recBlob, currentSnapshot()); }
  finally {
    state.evaluating = false;
    $("btnEvaluate").disabled = false; $("btnEvaluate").textContent = "AI 纠音";
  }
};
function recordScoreFor(snapshot, score) {
  const p = state.progress[snapshot.dialogueId] ||
    (state.progress[snapshot.dialogueId] = { sentenceIdx: 0, completed: [], scores: [] });
  p.scores.push({ sentenceIdx: snapshot.sentenceIdx, score, time: new Date().toISOString() });
  if (!p.completed.includes(snapshot.sentenceIdx)) p.completed.push(snapshot.sentenceIdx);
  saveProgressSoon(); renderList();
}

// Offline fallback: SpeechRecognition + word-diff estimate.
$("btnOffline").onclick = () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { showFeedback({ error: "这个浏览器不支持语音识别离线估算（可用 Chrome）。配置 Gemini 后可直接 AI 纠音。" }); return; }
  const snapshot = state.offlineTarget || currentSnapshot();
  stopPlayback();
  const rec = new SR(); rec.lang = "en-US"; rec.interimResults = false;
  $("btnOffline").textContent = "正在听…请读出这一句";
  rec.onresult = e => {
    const heard = e.results[0][0].transcript;
    showFeedback(offlineScore(snapshot.target, heard), snapshot);
  };
  rec.onerror = () => showFeedback({ error: "离线识别失败，请再试一次或检查麦克风权限。" }, snapshot);
  rec.onend = () => { $("btnOffline").textContent = "离线估算（再读一遍）"; };
  rec.start();
};
function offlineScore(target, heard) {
  const t = wordsOf(target).map(norm).filter(Boolean);
  const h = wordsOf(heard).map(norm).filter(Boolean);
  const dp = Array.from({ length: t.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 0; j <= h.length; j++) dp[0][j] = j;
  for (let i = 1; i <= t.length; i++) for (let j = 1; j <= h.length; j++) {
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (t[i - 1] === h[j - 1] ? 0 : 1));
  }
  const dist = dp[t.length][h.length];
  const overall = Math.max(0, Math.round(100 * (1 - dist / Math.max(t.length, h.length, 1))));
  const heardSet = new Set(h);
  const issues = t.filter(w => !heardSet.has(w)).map(w => ({ word: w, type: "missing", heard: "", hint: "识别结果里没听到这个词，检查是否漏读或发音不清。" }));
  return {
    source: "offline", transcript: heard, overall, accuracy: overall,
    fluency: overall, completeness: Math.round(100 * t.filter(w => heardSet.has(w)).length / Math.max(1, t.length)),
    issues, tips: ["这是浏览器识别的离线估算，只能看漏词/错词，不能判断音素级发音。配置 Gemini 后可获得逐词纠音。"], drill: "把标红的词单独慢读三遍，再整句跟读。"
  };
}

function showFeedback(f, snapshot) {
  const details = $("shadowDetails");
  if (details) details.open = true;
  const box = $("feedback");
  box.classList.remove("hidden");
  const header = snapshot
    ? `<p class="note">纠音 · 第 ${snapshot.sentenceIdx + 1} 句：${escapeHtml(snapshot.target)}</p>` : "";
  if (f.pending) { box.innerHTML = header + `<p class="note">AI 判断中…（最长等 30 秒）</p>`; return; }
  if (f.error) { box.innerHTML = header + `<p class="issue" style="color:#b91c1c">${escapeHtml(f.error)}</p>`; return; }
  // Only mark problem words when the feedback belongs to the sentence on
  // screen; auto correction may return while the next sentence plays.
  const onScreen = !snapshot || (state.dialogue && snapshot.dialogueId === state.dialogue.id &&
    snapshot.sentenceIdx === state.sentenceIdx);
  state.problemWords = new Set((f.issues || []).map(i => norm(i.word)));
  if (onScreen) document.querySelectorAll(".sentence-en .w").forEach(el => {
    el.classList.toggle("problem", state.problemWords.has(norm(el.dataset.word)));
  });
  const verdict = typeof f.overall === "number"
    ? `<p><strong>${f.overall >= PASS_SCORE ? "✅ 通过" : "未通过"}</strong>（总分 ${f.overall}，通过线 ${PASS_SCORE} 分）</p>` : "";
  box.innerHTML = header + verdict + `
    <div class="score-row">
      <div class="score"><b>${f.overall}</b><span>总分${f.source === "offline" ? "（离线估算）" : "（Gemini）"}</span></div>
      <div class="score"><b>${f.accuracy}</b><span>准确度</span></div>
      <div class="score"><b>${f.fluency}</b><span>流利度</span></div>
      <div class="score"><b>${f.completeness}</b><span>完整度</span></div>
    </div>
    <p><strong>你读的是：</strong>${escapeHtml(f.transcript || "（未识别到）")}</p>
    ${f.issues && f.issues.length ? `<p><strong>问题词：</strong></p><ul>${f.issues.map(i => `<li><span class="issue"><strong>${escapeHtml(i.word)}</strong></span> ${i.heard ? `听起来像 “${escapeHtml(i.heard)}” · ` : ""}${escapeHtml(i.hint || "")}</li>`).join("")}</ul>` : "<p>没有明显问题词，读得不错。</p>"}
    ${f.tips && f.tips.length ? `<p><strong>纠正建议：</strong></p><ul>${f.tips.map(t => `<li>${escapeHtml(t)}</li>`).join("")}</ul>` : ""}
    ${f.drill ? `<p><strong>重试练习：</strong>${escapeHtml(f.drill)}</p>` : ""}`;
}

// --- init ---
(async function init() {
  refreshKeySettings();
  if (state.staticMode) {
    const embedded = window.__CONTENT__ || { dialogues: [], tedCatalog: [] };
    const imported = JSON.parse(localStorage.getItem("importedDialogues") || "[]");
    state.dialogues = [...imported, ...(embedded.dialogues || [])];
    state.tedCatalog = embedded.tedCatalog || [];
    state.progress = JSON.parse(localStorage.getItem("progress") || "{}");
    state.vocab = JSON.parse(localStorage.getItem("vocab") || "[]");
  } else {
    const health = await api("/api/health").catch(() => ({ data: {} }));
    state.geminiConfigured = Boolean(health.data.geminiConfigured);
    $("geminiStatus").textContent = state.geminiConfigured
      ? `Gemini 已配置（评估模型 ${health.data.model}，TTS 模型 ${health.data.ttsModel}）。`
      : "Gemini 未配置：当前使用浏览器语音朗读，纠音可用离线估算。在服务端设置 GEMINI_API_KEY 后重启即可启用 AI 纠音与 Gemini 声音。";
    const [dlg, prg, voc] = await Promise.all([api("/api/dialogues"), api("/api/progress"), api("/api/vocab")]);
    state.dialogues = dlg.data.dialogues || [];
    state.tedCatalog = dlg.data.tedCatalog || [];
    state.progress = prg.data.progress || JSON.parse(localStorage.getItem("progress") || "{}");
    state.vocab = voc.data.vocab || [];
  }
  renderTed(); renderList();
  if (state.dialogues.length) selectDialogue(state.dialogues[0], false);
  if ("speechSynthesis" in window) speechSynthesis.getVoices();
})();
