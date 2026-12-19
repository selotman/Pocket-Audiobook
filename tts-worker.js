// Kokoro text-to-speech, running entirely in this browser (Web Worker).
// Text -> espeak-ng phonemes (WebAssembly) -> Kokoro ONNX model (WebGPU or WebAssembly) -> 24 kHz audio.
import * as ort from "./ort.wasm.min.mjs";
import { phonemize as espeak } from "./phonemizer.js";

const SR = 24000;
let session = null, vocab = null, inputNames = null, device = "wasm";
const voices = new Map();

ort.env.wasm.wasmPaths = new URL("./", import.meta.url).href;
// several cores when the page is cross-origin isolated (set up by sw.js), otherwise one
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
let voiceBase = "";

// ---- text -> phonemes (ported from kokoro-js, Apache-2.0) -------------------------
function splitNum(m) {
  if (m.includes(".")) return m;
  if (m.includes(":")) {
    const [h, mi] = m.split(":").map(Number);
    return mi === 0 ? `${h} o'clock` : mi < 10 ? `${h} oh ${mi}` : `${h} ${mi}`;
  }
  const y = parseInt(m.slice(0, 4), 10);
  if (y < 1100 || y % 1000 < 10) return m;
  const l = m.slice(0, 2), r = parseInt(m.slice(2, 4), 10), s = m.endsWith("s") ? "s" : "";
  if (y % 1000 >= 100 && y % 1000 <= 999) {
    if (r === 0) return `${l} hundred${s}`;
    if (r < 10) return `${l} oh ${r}${s}`;
  }
  return `${l} ${r}${s}`;
}
function money(m) {
  const unit = m[0] === "$" ? "dollar" : "pound";
  if (isNaN(Number(m.slice(1)))) return `${m.slice(1)} ${unit}s`;
  if (!m.includes(".")) return `${m.slice(1)} ${unit}${m.slice(1) === "1" ? "" : "s"}`;
  const [b, c] = m.slice(1).split("."), cents = parseInt(c.padEnd(2, "0"), 10);
  return `${b} ${unit}${b === "1" ? "" : "s"} and ${cents} ${m[0] === "$" ? (cents === 1 ? "cent" : "cents") : cents === 1 ? "penny" : "pence"}`;
}
function pointNum(m) { const [a, b] = m.split("."); return `${a} point ${b.split("").join(" ")}`; }

function normalize(t) {
  return t.replace(/[‘’]/g, "'").replace(/«/g, "“").replace(/»/g, "”").replace(/[“”]/g, '"')
    .replace(/\(/g, "«").replace(/\)/g, "»")
    .replace(/[^\S \n]/g, " ").replace(/  +/, " ").replace(/(?<=\n) +(?=\n)/g, "")
    .replace(/\bD[Rr]\.(?= [A-Z])/g, "Doctor").replace(/\b(?:Mr\.|MR\.(?= [A-Z]))/g, "Mister")
    .replace(/\b(?:Ms\.|MS\.(?= [A-Z]))/g, "Miss").replace(/\b(?:Mrs\.|MRS\.(?= [A-Z]))/g, "Mrs")
    .replace(/\betc\.(?! [A-Z])/gi, "etc").replace(/\b(y)eah?\b/gi, "$1e'a")
    .replace(/\d*\.\d+|\b\d{4}s?\b|(?<!:)\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)/g, splitNum)
    .replace(/(?<=\d),(?=\d)/g, "")
    .replace(/[$£]\d+(?:\.\d+)?(?: hundred| thousand| (?:[bm]|tr)illion)*\b|[$£]\d+\.\d\d?\b/gi, money)
    .replace(/\d*\.\d+/g, pointNum).replace(/(?<=\d)-(?=\d)/g, " to ").replace(/(?<=\d)S/g, " S")
    .replace(/(?<=[BCDFGHJ-NP-TV-Z])'?s\b/g, "'S").replace(/(?<=X')S\b/g, "s")
    .replace(/(?:[A-Za-z]\.){2,} [a-z]/g, (m) => m.replace(/\./g, "-"))
    .replace(/(?<=[A-Z])\.(?=[A-Z])/gi, "-").trim();
}
const PUNCT = ';:,.!?¡¿—…"«»“”(){}[]';
const PUNCT_RE = new RegExp(`(\\s*[${PUNCT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}]+\\s*)+`, "g");

async function toPhonemes(text, british) {
  text = normalize(text);
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(PUNCT_RE)) {
    if (last < m.index) parts.push({ p: false, t: text.slice(last, m.index) });
    if (m[0].length) parts.push({ p: true, t: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ p: false, t: text.slice(last) });
  const lang = british ? "en" : "en-us";
  const out = [];
  for (const part of parts) out.push(part.p ? part.t : (await espeak(part.t, lang)).join(" "));
  let ph = out.join("")
    .replace(/kəkˈoːɹoʊ/g, "kˈoʊkəɹoʊ").replace(/kəkˈɔːɹəʊ/g, "kˈəʊkəɹəʊ")
    .replace(/ʲ/g, "j").replace(/r/g, "ɹ").replace(/x/g, "k").replace(/ɬ/g, "l")
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, " ").replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, "z");
  if (!british) ph = ph.replace(/(?<=nˈaɪn)ti(?!ː)/g, "di");
  return ph.trim();
}

// ---- model ----------------------------------------------------------------------------
// Downloaded once from the official Kokoro release on Hugging Face, then kept in this
// browser's cache so later starts (and offline use) don't download again.
async function cachedFetch(url, onBytes) {
  let cache = null;
  try { cache = await caches.open("kokoro-v1"); } catch (_) {}
  if (cache) { try { const hit = await cache.match(url); if (hit) return await hit.arrayBuffer(); } catch (_) {} }
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(url, { mode: "cors" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const total = +r.headers.get("content-length") || 0;
      const reader = r.body.getReader(); const parts = []; let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value); n += value.length;
        if (onBytes) onBytes(n, total);
      }
      const buf = new Uint8Array(n); let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
      if (cache) { try { await cache.put(url, new Response(buf.slice(0))); } catch (_) {} }
      return buf.buffer;
    } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); }
  }
  throw new Error(`Could not download the voice (${lastErr?.message}). Check your internet connection and try again.`);
}

async function load({ modelUrl, voices, size, threads }) {
  voiceBase = voices;
  if (threads && self.crossOriginIsolated) ort.env.wasm.numThreads = threads;
  const [bytes, vj] = await Promise.all([
    cachedFetch(modelUrl, (n, t) => postMessage({ type: "progress", phase: "download", loaded: n, total: t || size })),
    fetch("./vocab.json").then((r) => r.json()),
  ]);
  vocab = vj;
  postMessage({ type: "progress", phase: "init" });
  session = await ort.InferenceSession.create(new Uint8Array(bytes), { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
  inputNames = session.inputNames;
  device = "wasm";
  await synth({ text: "Ready to read.", voice: "af_heart", speed: 1 });
  return { device, threads: ort.env.wasm.numThreads };
}

async function voiceData(name) {
  if (!voices.has(name)) {
    if (!/^[a-z]{2}_[a-z]+$/.test(name)) throw new Error("Unknown voice " + name);
    voices.set(name, new Float32Array(await cachedFetch(`${voiceBase}${name}.bin`)));
  }
  return voices.get(name);
}

async function synth({ text, voice, speed }) {
  const ph = await toPhonemes(text, voice.startsWith("b"));
  const ids = [];
  for (const ch of ph) { const id = vocab[ch]; if (id !== undefined) ids.push(id); }
  const n = Math.min(ids.length, 510);
  if (!n) throw new Error("Nothing to say in: " + text.slice(0, 60));
  const tokens = [0, ...ids.slice(0, 510), 0];
  const v = await voiceData(voice);
  const style = v.slice(n * 256, n * 256 + 256);
  const feeds = {};
  feeds[inputNames[0]] = new ort.Tensor("int64", BigInt64Array.from(tokens.map(BigInt)), [1, tokens.length]);
  feeds[inputNames[1]] = new ort.Tensor("float32", style, [1, 256]);
  feeds[inputNames[2]] = new ort.Tensor("float32", new Float32Array([speed]), [1]);
  const out = await session.run(feeds);
  const audio = out[session.outputNames[0]].data;
  const a = new Float32Array(audio);
  if (a.length < SR * 0.05) throw new Error("The voice returned no audio");
  for (let i = 0; i < a.length; i += 997) if (!Number.isFinite(a[i])) throw new Error("The voice returned invalid audio");
  return { audio: a, truncated: ids.length > 510 };
}

onmessage = async (e) => {
  const { id, type } = e.data;
  try {
    if (type === "load") postMessage({ id, ok: true, result: await load(e.data) });
    else if (type === "synth") {
      const r = await synth(e.data);
      postMessage({ id, ok: true, result: r }, [r.audio.buffer]);
    } else if (type === "phonemes") postMessage({ id, ok: true, result: await toPhonemes(e.data.text, false) });
  } catch (err) {
    postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
