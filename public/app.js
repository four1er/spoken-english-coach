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
  rate: 1.0, highlight: true, voice: storedVoice,
  micPrimed: false, micDenied: false, recSession: null,
  // one-button-v1: single 朗读并纠正 button state machine.
  // idle -> reading -> recording -> judging -> idle(pass, next sentence)
  //                                        -> failed / error (retry)
  phase: "idle", recTimerId: null,
  progress: {}, vocab: [], geminiConfigured: false,
  audio: null, rafId: null, gapTimer: null, estDuration: 0,
  audioSegment: null, audioBoundaries: null, browserSpeech: null, segmentCache: new WeakMap(),
  recording: null, recBlob: null, recUrl: null, problemWords: new Set(), selectedWord: "",
  staticMode: Boolean(window.__STATIC_MODE__),
  geminiKey: localStorage.getItem("geminiKey") || "",
  geminiModel: localStorage.getItem("geminiModel") || "",
  geminiTtsModel: storedTtsModel || DEFAULT_TTS_MODEL,
  ttsCache: new Map(), ttsPrefetching: new Set(), ttsModelFailures: {}, playToken: 0
};
$("voiceSelect").value = state.voice;

const fmt = s => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const wordsOf = text => text.split(/\s+/).filter(Boolean);
const norm = w => w.toLowerCase().replace(/[^a-z']/g, "");

const PASS_SCORE = 80;
const EVAL_TIMEOUT_MS = 30000;
const MAX_RECORD_SEC = 15;
// Correction model fallback chain (multimodal). A custom model from
// settings is tried first; model-unavailable errors fall through.
const EVAL_MODELS = ["gemini-3.8-flash", "gemini-flash-latest", "gemini-3.5-flash-lite"];
function evalModelChain() {
  const custom = (state.geminiModel || "").trim();
  return [...new Set([custom && !EVAL_MODELS.includes(custom) ? custom : "", ...EVAL_MODELS].filter(Boolean))];
}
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
    btn.onclick = () => { selectDialogue(d, false); list.classList.add("hidden"); };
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
  if (autoplay) startFlow();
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
  state.estDuration = window.SpokenTiming.estimateDuration(s.en, state.rate);
  // Feedback stays visible across sentences: it is labeled with the
  // sentence it belongs to (auto correction returns asynchronously).
  prog().sentenceIdx = state.sentenceIdx; saveProgressSoon();
}
function highlightWord(i) {
  document.querySelectorAll(".sentence-en .w").forEach((el, j) => el.classList.toggle("hl", state.highlight && j === i));
}
function clearHighlight() { document.querySelectorAll(".sentence-en .w").forEach(el => el.classList.remove("hl")); }

function setPlayingUI(mode) { // playing | paused | idle
  $("stateText").textContent = mode === "playing" ? "正在播放" : mode === "paused" ? "已暂停" : "选择对话";
  $("stateDot").className = "dot" + (mode === "playing" ? " playing" : mode === "paused" ? " paused" : "");
  $("eq").classList.toggle("playing", mode === "playing");
}
function setPhase(phase, statusText) {
  state.phase = phase;
  const btn = $("btnMain");
  const labels = {
    idle: "朗读并纠正", reading: "朗读中…",
    recording: "跟读录音中（读完点我结束）", judging: "AI 判断中…",
    failed: "再读一次", error: "重试"
  };
  btn.textContent = labels[phase] || labels.idle;
  btn.disabled = phase === "reading" || phase === "judging";
  btn.classList.toggle("recording", phase === "recording");
  if (statusText !== undefined) {
    const cd = $("countdown");
    cd.textContent = statusText || "";
    cd.classList.toggle("hidden", !statusText);
  }
}

function stopPlayback() {
  cancelRecording();
  state.playToken += 1;
  state.playing = false; state.paused = false;
  stopHighlightLoop(); clearTimeout(state.gapTimer);
  state.audioSegment = null; state.audioBoundaries = null; state.browserSpeech = null;
  if (state.audio) { state.audio.pause(); state.audio = null; }
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  clearHighlight(); setPlayingUI("idle");
  setPhase("idle", "");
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
function setProgressUI() { /* progress bar removed in one-button UI */ }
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
      headers: { "Content-Type": "application/json", "x-goog-api-key": (opts && opts.key) || state.geminiKey },
      body: JSON.stringify(payload)
    }, timeoutMs, opts && opts.signal);
  } catch (e) {
    if (e && /超时/.test(e.message || "")) throw new Error(`Gemini 判断超时（模型 ${model}，${Math.round(timeoutMs / 1000)} 秒无响应）`);
    throw e;
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error((data && data.error && data.error.message) || "请求失败");
    err.status = r.status; err.model = model;
    throw err;
  }
  return data;
}
function classifyGeminiError(e) {
  const st = e && e.status;
  if (st === 401 || st === 403) return "key";
  if (st === 429) return "quota";
  if (st === 400 || st === 404) return "model";
  return "other";
}
function formatAttempts(attempts) {
  return attempts.map(a => `${a.model} → ${a.status ? "HTTP " + a.status : "网络/超时"}：${String(a.message || "").slice(0, 160)}`).join("；");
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
  const attempts = [];
  for (const model of evalModelChain()) {
    // First with responseMimeType JSON mode; on 400 retry same model
    // without it (some models reject the field) and parse loosely.
    for (const jsonMode of [true, false]) {
      try {
        const generationConfig = { temperature: 0.2 };
        if (jsonMode) generationConfig.responseMimeType = "application/json";
        const data = await geminiDirect(model, {
          contents: [{ role: "user", parts: [{ text: prompt }, { inlineData: { mimeType, data: audioBase64 } }] }],
          generationConfig
        }, { timeoutMs: EVAL_TIMEOUT_MS, signal });
        const text = (data?.candidates?.[0]?.content?.parts || []).map(x => x.text || "").join("");
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {
          const a = text.indexOf("{"), b = text.lastIndexOf("}");
          if (a >= 0 && b > a) { try { parsed = JSON.parse(text.slice(a, b + 1)); } catch { /* fallthrough */ } }
        }
        if (!parsed) throw new Error(`模型返回不是 JSON：${(text || JSON.stringify(data)).slice(0, 300)}`);
        return {
          source: "gemini", model,
          transcript: String(parsed.transcript || ""),
          overall: clampScore(parsed.overall), accuracy: clampScore(parsed.accuracy),
          fluency: clampScore(parsed.fluency), completeness: clampScore(parsed.completeness),
          issues: Array.isArray(parsed.issues) ? parsed.issues.slice(0, 12) : [],
          tips: Array.isArray(parsed.tips) ? parsed.tips.slice(0, 6) : [],
          drill: String(parsed.drill || "")
        };
      } catch (e) {
        if (signal && signal.aborted) throw e;
        const kind = classifyGeminiError(e);
        attempts.push({ model, status: e.status || 0, message: e.message || String(e) });
        if (kind === "key") throw new Error(`Gemini key 无效或无权限（HTTP ${e.status}）：${e.message}。请在设置里换一把新生成的 key，并点「测试连接」确认。尝试记录：${formatAttempts(attempts)}`);
        if (kind === "quota") throw new Error(`Gemini 配额不足/限流（HTTP 429）：${e.message}。稍后再试或检查 Google AI Studio 配额。尝试记录：${formatAttempts(attempts)}`);
        if (kind === "model" && jsonMode && e.status === 400) continue; // retry without responseMimeType
        break; // next model
      }
    }
  }
  throw new Error(`模型调用失败，已依次尝试：${formatAttempts(attempts)}。可在设置里点「测试连接」自查 key 与模型可用性。`);
}
// Settings 自查: minimal text call per model in the chain.
async function testGeminiConnection() {
  const msg = $("testConnMsg");
  msg.textContent = "测试中…";
  try {
    if (!state.staticMode) {
      const { ok, status, data } = await api("/api/test-connection", { method: "POST", timeoutMs: 20000 });
      msg.textContent = ok ? `✅ 连接成功（模型 ${data.model}）` : `❌ ${data.message || "失败（HTTP " + status + "）"}`;
      return;
    }
    const key = $("geminiKeyInput").value.trim() || state.geminiKey;
    if (!key) { msg.textContent = "❌ 还没填 key，先粘贴新生成的 key 再测试。"; return; }
    const custom = $("geminiModelInput").value.trim();
    const chain = [...new Set([custom && !EVAL_MODELS.includes(custom) ? custom : "", ...EVAL_MODELS].filter(Boolean))];
    const attempts = [];
    for (const model of chain) {
      try {
        await geminiDirect(model, {
          contents: [{ role: "user", parts: [{ text: "Reply with OK" }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 8 }
        }, { timeoutMs: 20000, key });
        msg.textContent = `✅ 连接成功（模型 ${model} 可用）。记得点「保存到本浏览器」。`;
        return;
      } catch (e) {
        attempts.push({ model, status: e.status || 0, message: e.message || String(e) });
        const kind = classifyGeminiError(e);
        if (kind === "key") { msg.textContent = `❌ key 无效或无权限（HTTP ${e.status}）：${e.message}`; return; }
        if (kind === "quota") { msg.textContent = `❌ 配额不足/限流（HTTP 429）：${e.message}`; return; }
      }
    }
    msg.textContent = `❌ 模型都不可用：${formatAttempts(attempts)}`;
  } catch (e) {
    msg.textContent = "❌ 网络错误：" + (e && e.message ? e.message : String(e));
  }
}

async function playCurrent() {
  if (!state.dialogue) return;
  const sentence = state.dialogue.sentences[state.sentenceIdx];
  stopPlayback();
  setPhase("reading", "朗读中…听完后自动开始录音跟读");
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

// Advance without auto-playing: the user presses the one button again.
function advanceSentence() {
  const isLast = state.sentenceIdx >= state.dialogue.sentences.length - 1;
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
}

function onSentenceEnded() {
  stopHighlightLoop(); clearHighlight();
  state.browserSpeech = null;
  const p = prog();
  if (!p.completed.includes(state.sentenceIdx)) p.completed.push(state.sentenceIdx);
  saveProgressSoon(); renderList();
  state.playing = false;
  setPlayingUI("idle");
  // Reading done -> immediately record the user's shadowing.
  beginRecording();
}

async function beginRecording() {
  const snapshot = currentSnapshot();
  state.micDenied = false;
  const session = { auto: true, snapshot, cancelled: false };
  try {
    const started = await startRecordingSession(session);
    if (!started) throw new Error("录音未启动");
  } catch (e) {
    state.micDenied = true;
    showFeedback({ error: "无法使用麦克风：请在浏览器地址栏允许麦克风权限后重试（需要 https 或 localhost）。" }, snapshot);
    setPhase("error", "麦克风不可用，允许权限后点「重试」");
    return;
  }
  setPhase("recording", "● 录音中 — 大声读这一句，读完点按钮结束并发送给 AI 纠正");
  const t0 = Date.now();
  clearInterval(state.recTimerId);
  state.recTimerId = setInterval(() => {
    const sec = Math.floor((Date.now() - t0) / 1000);
    $("btnMain").textContent = `跟读录音中 ${sec}s（读完点我结束）`;
    if (sec >= MAX_RECORD_SEC) finishRecordingAndJudge();
  }, 250);
}

async function finishRecordingAndJudge() {
  if (state.phase !== "recording") return;
  clearInterval(state.recTimerId);
  const snapshot = currentSnapshot();
  setPhase("judging", "AI 判断中…");
  const stopped = await finishRecording();
  if (!stopped || !stopped.blob) {
    showFeedback({ error: "没录到声音（麦克风可能被占用或权限被拒）。" }, snapshot);
    setPhase("error", "没录到声音，点「重试」再来一次");
    return;
  }
  const result = await evaluateRecording(stopped.blob, snapshot, { duration: stopped.duration });
  if (result.ok && result.data.overall >= PASS_SCORE) {
    advanceSentence();
    setPhase("idle", `✅ 通过（${result.data.overall} / ${PASS_SCORE} 分），已到下一句，点按钮继续`);
  } else if (result.ok) {
    setPhase("failed", `未通过（${result.data.overall} / ${PASS_SCORE} 分），看纠正建议后点「再读一次」`);
  } else {
    setPhase("error", "纠音失败，原因见下方；处理后点「重试」");
  }
}

async function startFlow() {
  if (!state.dialogue) return;
  if (state.staticMode && !state.geminiKey) {
    showFeedback({ error: "还没填 Gemini key：朗读会先用浏览器语音，但 AI 纠音需要 key。请点右上角「设置」填入新生成的 key（只存本浏览器），可用设置里的「测试连接」自查。" }, currentSnapshot());
  } else if (!state.staticMode && !state.geminiConfigured) {
    showFeedback({ error: "服务端还没配置 GEMINI_API_KEY：朗读会先用浏览器语音，但 AI 纠音不可用。" }, currentSnapshot());
  }
  setPhase("reading", "朗读中…听完后自动开始录音跟读");
  if (!(await primeMic())) {
    showFeedback({ error: "无法使用麦克风：请在浏览器地址栏允许麦克风权限后重试（需要 https 或 localhost）。" }, currentSnapshot());
    setPhase("error", "麦克风不可用，允许权限后点「重试」");
    return;
  }
  playCurrent();
}
$("btnMain").onclick = () => {
  if (state.phase === "recording") { finishRecordingAndJudge(); return; }
  if (state.phase === "reading" || state.phase === "judging") return;
  startFlow();
};
$("levelSelect").onchange = e => {
  state.filter = e.target.value;
  renderList();
  const list = filtered();
  if (list.length && !list.some(d => d.id === state.dialogue?.id)) selectDialogue(list[0], false);
  $("dialogueList").classList.remove("hidden");
};
$("dialoguePicker").onclick = () => $("dialogueList").classList.toggle("hidden");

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
      ? `静态版：已保存浏览器 key（纠音模型链 ${evalModelChain().join(" → ")}，TTS 模型 ${state.geminiTtsModel}），直连 Google Gemini。`
      : "静态版：还没填 Gemini key。朗读用浏览器语音，AI 纠音需要填入新生成的 key。";
  }
}
$("btnTestConn").onclick = () => testGeminiConnection();
$("btnSaveKey").onclick = () => {
  state.geminiKey = $("geminiKeyInput").value.trim();
  state.geminiModel = $("geminiModelInput").value.trim();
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

// --- shadowing recording (one-button-v1) ---
// Reading ends -> recording starts; user taps the button when done
// (or 15s cap) and the recording goes straight to AI correction.
function currentSnapshot() {
  return {
    dialogueId: state.dialogue.id, sentenceIdx: state.sentenceIdx,
    target: state.dialogue.sentences[state.sentenceIdx].en
  };
}
async function primeMic() {
  if (state.micPrimed) return true;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());
    state.micPrimed = true; state.micDenied = false;
    return true;
  } catch { state.micDenied = true; return false; }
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
    session.resolveStop({ blob, duration, cancelled: session.cancelled });
  };
  state.recording = rec;
  rec.start();
  return true;
}
async function finishRecording() {
  const session = state.recSession;
  if (!session) return null;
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
function cancelRecording() {
  clearInterval(state.recTimerId);
  const session = state.recSession;
  if (!session) return;
  session.cancelled = true;
  if (state.recording) state.recording.stop();
  else if (state.recSession === session) state.recSession = null;
}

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
        const error = "还没填 Gemini key（右上角「设置」里填，只存本浏览器），暂时不能 AI 纠音。填好后可用设置里的「测试连接」确认。";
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
      const error = "服务端还没配置 GEMINI_API_KEY，暂时不能 AI 纠音。";
      showFeedback({ error }, snapshot);
      return { ok: false, code: "no_key", error };
    }
    throw new Error((data.message || `纠音失败（HTTP ${status}）`) + (data.attempts ? ` 尝试记录：${formatAttempts(data.attempts)}` : ""));
  } catch (e) {
    if (signal && signal.aborted) return { ok: false, code: "cancelled", error: "已取消" };
    let error = "纠音失败：" + (e && e.message ? e.message : "网络错误");
    if (!prepared.converted) error += `（录音转 WAV 失败，已用原始格式 ${prepared.mimeType} 发送：${prepared.convertError}）`;
    showFeedback({ error }, snapshot);
    return { ok: false, code: "failed", error };
  }
}
function recordScoreFor(snapshot, score) {
  const p = state.progress[snapshot.dialogueId] ||
    (state.progress[snapshot.dialogueId] = { sentenceIdx: 0, completed: [], scores: [] });
  p.scores.push({ sentenceIdx: snapshot.sentenceIdx, score, time: new Date().toISOString() });
  if (!p.completed.includes(snapshot.sentenceIdx)) p.completed.push(snapshot.sentenceIdx);
  saveProgressSoon(); renderList();
}

function showFeedback(f, snapshot) {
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
    ? `<p><strong>${f.overall >= PASS_SCORE ? "✅ 通过" : "未通过"}</strong>（总分 ${f.overall}，通过线 ${PASS_SCORE} 分${f.model ? "，模型 " + escapeHtml(f.model) : ""}）</p>` : "";
  box.innerHTML = header + verdict + `
    <div class="score-row">
      <div class="score"><b>${f.overall}</b><span>总分（Gemini）</span></div>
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
      ? `Gemini 已配置（纠音模型链 ${(health.data.models || [health.data.model]).join(" → ")}，TTS 模型 ${health.data.ttsModel}）。`
      : "Gemini 未配置：朗读使用浏览器语音，AI 纠音不可用。在服务端设置 GEMINI_API_KEY 后重启即可启用。";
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
