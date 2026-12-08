// Spoken Coach — personal, noncommercial English speaking practice.
// Zero-dependency Node server. GEMINI_API_KEY is read ONLY from the server
// environment (or a local .env that is gitignored); it is never sent to the browser.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { dialogues, tedCatalog } = require("./content");

// --- tiny .env loader (does not override real environment variables) ---
try {
  const envText = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch { /* no .env is fine */ }

const PORT = Number(process.env.PORT || 4173);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "";
const EVAL_MODELS = ["gemini-3.8-flash", "gemini-flash-latest", "gemini-3.5-flash-lite"];
const EVAL_MODEL_CHAIN = [...new Set([GEMINI_MODEL && !EVAL_MODELS.includes(GEMINI_MODEL) ? GEMINI_MODEL : "", ...EVAL_MODELS].filter(Boolean))];
const DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
const SUPPORTED_TTS_MODELS = [DEFAULT_TTS_MODEL, "gemini-3.8-flash-lite-tts", "gemini-3.1-flash-tts-preview"];
const GEMINI_TTS_MODEL = SUPPORTED_TTS_MODELS.includes(process.env.GEMINI_TTS_MODEL) ? process.env.GEMINI_TTS_MODEL : DEFAULT_TTS_MODEL;
const TTS_FALLBACK_MODELS = SUPPORTED_TTS_MODELS.slice(1);
const TTS_STYLE = "natural American English, casual and clear";
const TTS_STYLE_VERSION = "tts-interactions-v3";
const GEMINI_VOICE = process.env.GEMINI_VOICE || "Sulafat";
const DATA_DIR = path.join(__dirname, "data");
const AUDIO_DIR = path.join(DATA_DIR, "audio-cache");
const STORE_FILE = path.join(DATA_DIR, "store.json");
fs.mkdirSync(AUDIO_DIR, { recursive: true });

function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE_FILE, "utf8")); }
  catch { return { progress: {}, vocab: [], imported: [] }; }
}
function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));
}
let store = loadStore();
store.progress = store.progress || {}; store.vocab = store.vocab || []; store.imported = store.imported || [];

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".wav": "audio/wav", ".png": "image/png", ".ico": "image/x-icon" };
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}
function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => { size += c.length; if (size > limitBytes) { reject(new Error("body_too_large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
async function readJson(req, limitBytes = 1024 * 1024) {
  const text = await readBody(req, limitBytes);
  return text ? JSON.parse(text) : {};
}
const clampScore = v => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
const cleanStr = (v, max = 500) => String(v == null ? "" : v).slice(0, max);

async function geminiGenerate(model, payload, timeoutMs = 30000) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let r;
  try {
    r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new Error(`Gemini 判断超时（模型 ${model}，${Math.round(timeoutMs / 1000)} 秒无响应）`);
    }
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
function firstText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.map(p => p.text || "").join("");
}
function pcmToWav(pcm, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function isInteractionsTtsModel(model) {
  // gemini-3.8-*-tts uses the Interactions API, not generateContent.
  return /^gemini-3\.8.*-tts/.test(String(model || ""));
}
async function geminiInteractions(payload) {
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-goog-api-key": GEMINI_API_KEY },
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
// Returns a WAV Buffer for one TTS model, whichever API it speaks.
async function geminiTts(model, text, voice) {
  if (isInteractionsTtsModel(model)) {
    const data = await geminiInteractions(buildInteractionsTtsPayload(model, text, voice));
    let audio = null;
    for (const step of data?.steps || []) {
      if (step.type !== "model_output") continue;
      audio = (step.content || []).find(c => c.type === "audio" && c.data) || audio;
    }
    if (!audio) throw new Error("Gemini TTS 未返回音频");
    const raw = Buffer.from(audio.data, "base64");
    const mime = audio.mime_type || audio.mimeType || "";
    if (/wav/i.test(mime) || !mime) return raw;
    const rateMatch = mime.match(/rate=(\d+)/);
    return pcmToWav(raw, rateMatch ? Number(rateMatch[1]) : 24000);
  }
  const data = await geminiGenerate(model, buildLegacyTtsPayload(text, voice));
  const part = (data?.candidates?.[0]?.content?.parts || []).find(x => x.inlineData && x.inlineData.data);
  if (!part) throw new Error("Gemini TTS 未返回音频");
  const raw = Buffer.from(part.inlineData.data, "base64");
  const mime = part.inlineData.mimeType || "";
  const rateMatch = mime.match(/rate=(\d+)/);
  return /wav/i.test(mime) ? raw : pcmToWav(raw, rateMatch ? Number(rateMatch[1]) : 24000);
}

function splitSentences(text) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const parts = cleaned.match(/[^.!?。！？]+[.!?。！？]+["')\]]*|[^.!?。！？]+$/g) || [];
  return parts.map(s => s.trim()).filter(s => s.length > 1).slice(0, 400);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    if (p === "/api/health") return sendJson(res, 200, { ok: true, geminiConfigured: Boolean(GEMINI_API_KEY), model: EVAL_MODEL_CHAIN[0], models: EVAL_MODEL_CHAIN, ttsModel: GEMINI_TTS_MODEL, voice: GEMINI_VOICE });

    if (p === "/api/dialogues" && req.method === "GET") {
      return sendJson(res, 200, { dialogues: [...dialogues, ...store.imported], tedCatalog });
    }
    if (p === "/api/progress" && req.method === "GET") return sendJson(res, 200, { progress: store.progress });
    if (p === "/api/progress" && req.method === "PUT") {
      const body = await readJson(req);
      if (body && typeof body.progress === "object") { store.progress = body.progress; saveStore(store); }
      return sendJson(res, 200, { ok: true });
    }
    if (p === "/api/vocab" && req.method === "GET") return sendJson(res, 200, { vocab: store.vocab });
    if (p === "/api/vocab" && req.method === "POST") {
      const b = await readJson(req);
      const word = cleanStr(b.word, 80).trim().toLowerCase();
      if (!word) return sendJson(res, 400, { error: "word_required" });
      const existing = store.vocab.find(v => v.word === word);
      if (existing) return sendJson(res, 200, { ok: true, vocab: store.vocab, duplicate: true });
      store.vocab.unshift({ id: crypto.randomUUID(), word, phonetic: cleanStr(b.phonetic, 80), meaning: cleanStr(b.meaning, 200), sentence: cleanStr(b.sentence, 500), time: new Date().toISOString() });
      saveStore(store);
      return sendJson(res, 200, { ok: true, vocab: store.vocab });
    }
    if (p.startsWith("/api/vocab/") && req.method === "DELETE") {
      const id = decodeURIComponent(p.slice("/api/vocab/".length));
      store.vocab = store.vocab.filter(v => v.id !== id); saveStore(store);
      return sendJson(res, 200, { ok: true, vocab: store.vocab });
    }
    if (p === "/api/import" && req.method === "POST") {
      const b = await readJson(req, 2 * 1024 * 1024);
      const en = splitSentences(b.enText);
      if (!en.length) return sendJson(res, 400, { error: "no_sentences", message: "没有解析到英文句子，请粘贴 transcript 文本。" });
      const zhLines = String(b.zhText || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const item = {
        id: "imported-" + crypto.randomUUID().slice(0, 8),
        level: ["Easy", "Medium", "Hard"].includes(b.level) ? b.level : "Medium",
        title: cleanStr(b.title, 160) || "Imported TED Talk",
        topic: cleanStr(b.topic, 80) || "TED",
        source: "ted-import",
        speaker: cleanStr(b.speaker, 120),
        sourceUrl: /^https:\/\/(www\.)?ted\.com\//.test(b.sourceUrl || "") ? cleanStr(b.sourceUrl, 500) : "https://www.ted.com/talks",
        sentences: en.map((s, i) => ({ en: s, zh: zhLines[i] || "" }))
      };
      store.imported.unshift(item); saveStore(store);
      return sendJson(res, 200, { ok: true, dialogue: item, note: "Stored only in local gitignored data/." });
    }
    if (p.startsWith("/api/import/") && req.method === "DELETE") {
      const id = decodeURIComponent(p.slice("/api/import/".length));
      store.imported = store.imported.filter(d => d.id !== id); saveStore(store);
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/test-connection" && req.method === "POST") {
      if (!GEMINI_API_KEY) return sendJson(res, 503, { error: "no_key", message: "服务端未配置 GEMINI_API_KEY。" });
      const attempts = [];
      for (const model of EVAL_MODEL_CHAIN) {
        try {
          await geminiGenerate(model, {
            contents: [{ role: "user", parts: [{ text: "Reply with OK" }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 8 }
          }, 20000);
          return sendJson(res, 200, { ok: true, model });
        } catch (e) {
          attempts.push({ model, status: e.status || 0, message: cleanStr(e.message, 200) });
          if (e.status === 401 || e.status === 403) return sendJson(res, 502, { error: "key", message: `key 无效或无权限（HTTP ${e.status}）：${cleanStr(e.message, 200)}`, attempts });
          if (e.status === 429) return sendJson(res, 502, { error: "quota", message: `配额不足/限流（HTTP 429）：${cleanStr(e.message, 200)}`, attempts });
        }
      }
      return sendJson(res, 502, { error: "models_unavailable", message: "模型都不可用", attempts });
    }

    if (p === "/api/tts" && req.method === "POST") {
      const b = await readJson(req);
      const text = cleanStr(b.text, 600).trim();
      if (!text) return sendJson(res, 400, { error: "text_required" });
      if (!GEMINI_API_KEY) return sendJson(res, 503, { error: "no_key", fallback: "browser", message: "服务端未配置 GEMINI_API_KEY，前端将使用浏览器语音。" });
      const voice = cleanStr(b.voice, 40) || GEMINI_VOICE;
      const models = [...new Set([GEMINI_TTS_MODEL, ...TTS_FALLBACK_MODELS].filter(Boolean))];
      let lastError = null;
      for (const model of models) {
        const hash = crypto.createHash("sha256").update([model, voice, TTS_STYLE_VERSION, text].join("|")).digest("hex");
        const cacheFile = path.join(AUDIO_DIR, hash + ".wav");
        const headers = { "Content-Type": "audio/wav", "Cache-Control": "private, max-age=86400", "X-TTS-Model": model, "X-TTS-Voice": voice };
        if (fs.existsSync(cacheFile)) {
          res.writeHead(200, headers);
          return res.end(fs.readFileSync(cacheFile));
        }
        try {
          const wav = await geminiTts(model, text, voice);
          fs.writeFileSync(cacheFile, wav);
          res.writeHead(200, headers);
          return res.end(wav);
        } catch (e) { lastError = e; }
      }
      return sendJson(res, 502, { error: "tts_failed", fallback: "browser", message: "Gemini TTS 失败：" + cleanStr(lastError && lastError.message, 240) });
    }

    if (p === "/api/evaluate" && req.method === "POST") {
      const b = await readJson(req, 12 * 1024 * 1024);
      const target = cleanStr(b.target, 600).trim();
      const audioBase64 = String(b.audioBase64 || "");
      const mimeType = /^audio\/[a-z0-9.+-]+$/i.test(b.mimeType || "") ? b.mimeType : "audio/wav";
      if (!target || !audioBase64) return sendJson(res, 400, { error: "target_and_audio_required" });
      if (audioBase64.length > 10 * 1024 * 1024) return sendJson(res, 413, { error: "audio_too_large", message: "录音太长，请只读当前这一句。" });
      if (!GEMINI_API_KEY) return sendJson(res, 503, { error: "no_key", fallback: "offline", message: "服务端未配置 GEMINI_API_KEY，可用离线估算。" });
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
      let parsed = null, usedModel = "";
      for (const model of EVAL_MODEL_CHAIN) {
        for (const jsonMode of [true, false]) {
          try {
            const generationConfig = { temperature: 0.2 };
            if (jsonMode) generationConfig.responseMimeType = "application/json";
            const data = await geminiGenerate(model, {
              contents: [{ role: "user", parts: [{ text: prompt }, { inlineData: { mimeType, data: audioBase64 } }] }],
              generationConfig
            });
            const text = firstText(data);
            try { parsed = JSON.parse(text); } catch {
              const a = text.indexOf("{"), b = text.lastIndexOf("}");
              if (a >= 0 && b > a) { try { parsed = JSON.parse(text.slice(a, b + 1)); } catch { /* fallthrough */ } }
            }
            if (!parsed) throw new Error(`模型返回不是 JSON：${cleanStr(text || JSON.stringify(data), 300)}`);
            usedModel = model;
            break;
          } catch (e) {
            attempts.push({ model, status: e.status || 0, message: cleanStr(e.message, 200) });
            if (e.status === 401 || e.status === 403) return sendJson(res, 502, { error: "key", message: `Gemini key 无效或无权限（HTTP ${e.status}）：${cleanStr(e.message, 200)}`, attempts });
            if (e.status === 429) return sendJson(res, 502, { error: "quota", message: `Gemini 配额不足/限流（HTTP 429）：${cleanStr(e.message, 200)}`, attempts });
            if (e.status === 400 && jsonMode) continue;
            break;
          }
        }
        if (parsed) break;
      }
      if (!parsed) return sendJson(res, 502, { error: "evaluate_failed", message: "模型调用失败，已依次尝试全部纠音模型", attempts });
      const result = {
        source: "gemini", model: usedModel,
        transcript: cleanStr(parsed.transcript, 600),
        overall: clampScore(parsed.overall), accuracy: clampScore(parsed.accuracy),
        fluency: clampScore(parsed.fluency), completeness: clampScore(parsed.completeness),
        issues: Array.isArray(parsed.issues) ? parsed.issues.slice(0, 12).map(i => ({
          word: cleanStr(i.word, 60), type: cleanStr(i.type, 30), heard: cleanStr(i.heard, 80), hint: cleanStr(i.hint, 240)
        })) : [],
        tips: Array.isArray(parsed.tips) ? parsed.tips.slice(0, 6).map(t => cleanStr(t, 300)) : [],
        drill: cleanStr(parsed.drill, 300)
      };
      return sendJson(res, 200, result);
    }

    if (p.startsWith("/api/")) return sendJson(res, 404, { error: "not_found" });

    if (p === "/content-data.js") {
      // Server mode flag; the static build writes its own content-data.js
      // with __STATIC_MODE__=true and the embedded dialogue data.
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("window.__STATIC_MODE__=false;window.__CONTENT__=null;\n");
    }

    // static files
    const rel = p === "/" ? "index.html" : p.slice(1);
    const filePath = path.join(__dirname, "public", rel);
    if (!filePath.startsWith(path.join(__dirname, "public")) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    return res.end(fs.readFileSync(filePath));
  } catch (err) {
    const code = err.message === "body_too_large" ? 413 : 500;
    return sendJson(res, code, { error: "server_error", message: cleanStr(err.message, 300) });
  }
});

server.listen(PORT, () => {
  console.log(`Spoken Coach running at http://localhost:${PORT}`);
  console.log(`Gemini configured: ${Boolean(GEMINI_API_KEY)} (models=${EVAL_MODEL_CHAIN.join(">")}, tts=${GEMINI_TTS_MODEL})`);
});
