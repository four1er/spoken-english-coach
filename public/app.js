"use strict";
const $ = id => document.getElementById(id);
const state = {
  dialogues: [], tedCatalog: [], filter: "All",
  dialogue: null, sentenceIdx: 0, playing: false, paused: false,
  rate: 1.0, gap: true, highlight: true, voice: localStorage.getItem("voice") || "Kore",
  progress: {}, vocab: [], geminiConfigured: false,
  audio: null, highlightTimer: null, gapTimer: null, startedAt: 0, estDuration: 0,
  recording: null, recBlob: null, recUrl: null, problemWords: new Set(), selectedWord: "",
  staticMode: Boolean(window.__STATIC_MODE__),
  geminiKey: localStorage.getItem("geminiKey") || "",
  geminiModel: localStorage.getItem("geminiModel") || "gemini-flash-latest",
  geminiTtsModel: localStorage.getItem("geminiTtsModel") || "gemini-2.5-flash-preview-tts"
};
$("voiceSelect").value = state.voice;

const fmt = s => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const wordsOf = text => text.split(/\s+/).filter(Boolean);
const norm = w => w.toLowerCase().replace(/[^a-z']/g, "");

async function api(path, opts) {
  if (state.staticMode) return { ok: false, status: 0, data: {} };
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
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
  const est = Math.max(2, wordsOf(s.en).length / (2.4 * state.rate));
  state.estDuration = est;
  $("durationText").textContent = "时长: " + fmt(est);
  $("feedback").classList.add("hidden");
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
  state.playing = false; state.paused = false;
  clearInterval(state.highlightTimer); clearTimeout(state.gapTimer);
  if (state.audio) { state.audio.pause(); state.audio = null; }
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  $("countdown").classList.add("hidden");
  clearHighlight(); setPlayingUI("idle");
}

function startHighlight(durationSec) {
  clearInterval(state.highlightTimer);
  const total = wordsOf(state.dialogue.sentences[state.sentenceIdx].en).length;
  state.startedAt = Date.now();
  state.highlightTimer = setInterval(() => {
    const elapsed = (Date.now() - state.startedAt) / 1000;
    const ratio = Math.min(1, elapsed / Math.max(0.5, durationSec));
    highlightWord(Math.min(total - 1, Math.floor(ratio * total)));
    $("progressBar").value = Math.round(ratio * 100);
    $("progressText").textContent = "进度: " + fmt(Math.min(elapsed, durationSec));
    $("durationText").textContent = "时长: " + fmt(durationSec);
  }, 120);
}

// --- direct Gemini calls (static/Pages mode, user's own key) ---
async function geminiDirect(model, payload) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": state.geminiKey },
    body: JSON.stringify(payload)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data && data.error && data.error.message) || `Gemini HTTP ${r.status}`);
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
async function geminiTtsDirect(text) {
  const data = await geminiDirect(state.geminiTtsModel, {
    contents: [{ parts: [{ text }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: state.voice } } }
    }
  });
  const part = (data?.candidates?.[0]?.content?.parts || []).find(x => x.inlineData && x.inlineData.data);
  if (!part) throw new Error("Gemini TTS 未返回音频");
  const raw = Uint8Array.from(atob(part.inlineData.data), c => c.charCodeAt(0));
  const mime = part.inlineData.mimeType || "";
  if (/wav/i.test(mime)) return new Blob([raw], { type: "audio/wav" });
  const rateMatch = mime.match(/rate=(\d+)/);
  return pcmToWavBlob(raw, rateMatch ? Number(rateMatch[1]) : 24000);
}
const clampScore = v => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
async function geminiEvaluateDirect(target, audioBase64, mimeType) {
  const prompt = [
    "You are a strict but encouraging American English pronunciation coach for a Chinese learner.",
    `Target sentence: "${target}"`,
    "Listen to the learner's recording. Return ONLY valid JSON with this exact shape:",
    '{"transcript":"what you heard","overall":0-100,"accuracy":0-100,"fluency":0-100,"completeness":0-100,',
    '"issues":[{"word":"target word","type":"missing|substituted|mispronounced|stress|linking","heard":"what it sounded like","hint":"IPA-ish hint plus short Chinese explanation"}],',
    '"tips":["concrete correction tip in Chinese"],"drill":"one short retry drill in Chinese"}',
    "Be specific about sounds (th, r/l, vowels, final consonants, word stress, linking). If the recording is silent or unintelligible, scores should be near 0 and say so in tips."
  ].join("\n");
  const data = await geminiDirect(state.geminiModel, {
    contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: audioBase64 } }] }],
    generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
  });
  const text = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
  const parsed = JSON.parse(text);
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
  state.playing = true; setPlayingUI("playing");
  // Gemini TTS: via backend in server mode, direct from browser (user's own
  // key in localStorage) in static/Pages mode. Falls back to browser voice.
  try {
    let blob = null;
    if (state.staticMode) {
      if (state.geminiKey) blob = await geminiTtsDirect(sentence.en);
    } else {
      const r = await fetch("/api/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: sentence.en, voice: state.voice }) });
      if (r.ok && (r.headers.get("content-type") || "").includes("audio")) blob = await r.blob();
    }
    if (blob && state.playing) {
      const audio = new Audio(URL.createObjectURL(blob));
      audio.playbackRate = state.rate;
      state.audio = audio;
      audio.onloadedmetadata = () => startHighlight(audio.duration / state.rate || state.estDuration);
      audio.onended = () => onSentenceEnded();
      audio.onerror = () => speakWithBrowser(sentence.en);
      await audio.play();
      return;
    }
  } catch { /* fall through to browser voice */ }
  if (state.playing) speakWithBrowser(sentence.en);
}

function speakWithBrowser(text) {
  if (!("speechSynthesis" in window)) { onSentenceEnded(); return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US"; u.rate = state.rate;
  const voices = speechSynthesis.getVoices().filter(v => v.lang && v.lang.startsWith("en"));
  const us = voices.find(v => v.lang === "en-US") || voices[0];
  if (us) u.voice = us;
  const est = Math.max(1.6, wordsOf(text).length / (2.4 * state.rate));
  startHighlight(est);
  u.onboundary = e => {
    if (typeof e.charIndex === "number") {
      const before = text.slice(0, e.charIndex).trim();
      highlightWord(before ? before.split(/\s+/).length - 1 : 0);
    }
  };
  u.onend = () => { if (state.playing && !state.paused) onSentenceEnded(); };
  u.onerror = () => { if (state.playing && !state.paused) onSentenceEnded(); };
  speechSynthesis.speak(u);
}

function onSentenceEnded() {
  clearInterval(state.highlightTimer); clearHighlight();
  $("progressBar").value = 100;
  const p = prog();
  if (!p.completed.includes(state.sentenceIdx)) p.completed.push(state.sentenceIdx);
  saveProgressSoon(); renderList();
  if (!state.playing) { setPlayingUI("idle"); return; }
  const isLast = state.sentenceIdx >= state.dialogue.sentences.length - 1;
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
    clearInterval(state.highlightTimer); clearTimeout(state.gapTimer);
    $("countdown").classList.add("hidden");
    setPlayingUI("paused");
  } else if (state.playing && state.paused) {
    state.paused = false; setPlayingUI("playing");
    if (state.audio) { state.audio.play(); startHighlight(state.audio.duration / state.rate || state.estDuration); }
    else if ("speechSynthesis" in window && speechSynthesis.paused) speechSynthesis.resume();
    else playCurrent();
  } else playCurrent();
};
$("btnPrev").onclick = () => { if (state.sentenceIdx > 0) { state.sentenceIdx--; renderSentence(); if (state.playing) playCurrent(); } };
$("btnNext").onclick = () => { if (state.sentenceIdx < state.dialogue.sentences.length - 1) { state.sentenceIdx++; renderSentence(); if (state.playing) playCurrent(); } };
$("btnReplay").onclick = () => playCurrent();
$("progressBar").oninput = e => {
  // Sentence-level seek: jump highlight position; restart playback near that word for browser voice.
  const ratio = Number(e.target.value) / 100;
  const total = wordsOf(state.dialogue.sentences[state.sentenceIdx].en).length;
  highlightWord(Math.min(total - 1, Math.floor(ratio * total)));
  if (state.audio && state.audio.duration) state.audio.currentTime = ratio * state.audio.duration;
};
$("levelSelect").onchange = e => {
  state.filter = e.target.value;
  renderList();
  const list = filtered();
  if (list.length && !list.some(d => d.id === state.dialogue?.id)) selectDialogue(list[0], false);
  $("dialogueList").classList.remove("hidden");
};
$("dialoguePicker").onclick = () => $("dialogueList").classList.toggle("hidden");

function bindSwitch(id, key) {
  $(id).onclick = () => {
    state[key] = !state[key];
    $(id).classList.toggle("on", state[key]);
    $(id).setAttribute("aria-checked", String(state[key]));
    if (key === "highlight" && !state.highlight) clearHighlight();
  };
}
bindSwitch("toggleGap", "gap"); bindSwitch("toggleHighlight", "highlight");
$("rateDown").onclick = () => setRate(state.rate - 0.1);
$("rateUp").onclick = () => setRate(state.rate + 0.1);
function setRate(r) {
  state.rate = Math.round(Math.max(0.5, Math.min(2, r)) * 10) / 10;
  $("rateLabel").textContent = `速率:${state.rate.toFixed(1)}x`;
  if (state.audio) state.audio.playbackRate = state.rate;
}

// --- word popover / vocab ---
$("wordClose").onclick = () => $("wordPop").classList.add("hidden");
$("wordSpeak").onclick = () => {
  if ("speechSynthesis" in window) { const u = new SpeechSynthesisUtterance(state.selectedWord); u.lang = "en-US"; u.rate = 0.85; speechSynthesis.speak(u); }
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
$("voiceSelect").onchange = e => { state.voice = e.target.value; localStorage.setItem("voice", state.voice); };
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
  state.geminiTtsModel = $("geminiTtsModelInput").value.trim() || "gemini-2.5-flash-preview-tts";
  localStorage.setItem("geminiKey", state.geminiKey);
  localStorage.setItem("geminiModel", state.geminiModel);
  localStorage.setItem("geminiTtsModel", state.geminiTtsModel);
  $("keyMsg").textContent = state.geminiKey ? "已保存到本浏览器。" : "key 为空，未启用。";
  refreshKeySettings();
};
$("btnClearKey").onclick = () => {
  state.geminiKey = "";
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

// --- shadowing recording ---
$("btnRecord").onclick = async () => {
  if (state.recording) { state.recording.stop(); return; }
  stopPlayback();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      state.recBlob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      if (state.recUrl) URL.revokeObjectURL(state.recUrl);
      state.recUrl = URL.createObjectURL(state.recBlob);
      state.recording = null;
      $("btnRecord").textContent = "● 重新录音"; $("btnRecord").classList.remove("recording");
      $("recTimer").classList.add("hidden");
      $("btnPlayMine").disabled = false; $("btnEvaluate").disabled = false;
      clearInterval(state._recT);
    };
    state.recording = rec;
    rec.start();
    $("btnRecord").textContent = "■ 停止录音"; $("btnRecord").classList.add("recording");
    $("recTimer").classList.remove("hidden");
    const t0 = Date.now();
    state._recT = setInterval(() => { $("recTimer").textContent = fmt((Date.now() - t0) / 1000); }, 250);
  } catch {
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
$("btnEvaluate").onclick = async () => {
  if (!state.recBlob) return;
  const target = state.dialogue.sentences[state.sentenceIdx].en;
  $("btnEvaluate").disabled = true; $("btnEvaluate").textContent = "AI 听音中…";
  try {
    const audioBase64 = await blobToBase64(state.recBlob);
    const mimeType = (state.recBlob.type || "audio/webm").split(";")[0];
    if (state.staticMode) {
      if (!state.geminiKey) {
        showFeedback({ error: "还没填 Gemini key（右上角「设置」里填，只存本浏览器），暂时不能 AI 纠音。可以先用下面的离线估算（浏览器语音识别再读一遍）。" });
        $("btnOffline").classList.remove("hidden");
      } else {
        const data = await geminiEvaluateDirect(target, audioBase64, mimeType);
        showFeedback(data); recordScore(data.overall);
      }
    } else {
      const { ok, status, data } = await api("/api/evaluate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, audioBase64, mimeType })
      });
      if (ok) { showFeedback(data); recordScore(data.overall); }
      else if (status === 503 && data.error === "no_key") {
        showFeedback({ error: "服务端还没配置 GEMINI_API_KEY，暂时不能 AI 纠音。可以先用下面的离线估算（浏览器语音识别再读一遍）。" });
        $("btnOffline").classList.remove("hidden");
      } else showFeedback({ error: data.message || "纠音失败，请重试。" });
    }
  } catch (e) { showFeedback({ error: "纠音失败：" + (e && e.message ? e.message : "网络错误") }); }
  $("btnEvaluate").disabled = false; $("btnEvaluate").textContent = "AI 纠音";
};
function recordScore(score) {
  const p = prog();
  p.scores.push({ sentenceIdx: state.sentenceIdx, score, time: new Date().toISOString() });
  if (!p.completed.includes(state.sentenceIdx)) p.completed.push(state.sentenceIdx);
  saveProgressSoon(); renderList();
}

// Offline fallback: SpeechRecognition + word-diff estimate.
$("btnOffline").onclick = () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { showFeedback({ error: "这个浏览器不支持语音识别离线估算（可用 Chrome）。配置 Gemini 后可直接 AI 纠音。" }); return; }
  const target = state.dialogue.sentences[state.sentenceIdx].en;
  const rec = new SR(); rec.lang = "en-US"; rec.interimResults = false;
  $("btnOffline").textContent = "正在听…请读出这一句";
  rec.onresult = e => {
    const heard = e.results[0][0].transcript;
    showFeedback(offlineScore(target, heard));
  };
  rec.onerror = () => showFeedback({ error: "离线识别失败，请再试一次或检查麦克风权限。" });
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

function showFeedback(f) {
  const box = $("feedback");
  box.classList.remove("hidden");
  if (f.error) { box.innerHTML = `<p class="issue" style="color:#b91c1c">${escapeHtml(f.error)}</p>`; return; }
  state.problemWords = new Set((f.issues || []).map(i => norm(i.word)));
  document.querySelectorAll(".sentence-en .w").forEach(el => {
    el.classList.toggle("problem", state.problemWords.has(norm(el.dataset.word)));
  });
  box.innerHTML = `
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
