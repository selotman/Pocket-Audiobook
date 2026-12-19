// Stitches a chapter's passages into one continuous recording and encodes it to MP3.
// Pieces arrive in order: {pcm (Int16, trimmed), gain, pause (samples)}; a quiet constant
// room tone runs underneath so joins never fall into digital silence; a soft limiter
// catches peaks; the MP3 encoder runs once over the whole chapter (no gaps between pieces).
importScripts("./lamejs.iife.js");

const SR = 24000, ROOM_DB = -68;
let enc = null, out = [], pos = 0, tone = null;

function makeTone() {
  // seeded noise, gently low-passed, 20 s loop
  let s = 7 >>> 0;
  const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const L = SR * 20, w = new Float32Array(L + 24);
  for (let i = 0; i < w.length; i += 2) {
    const u = Math.max(rnd(), 1e-12), v = rnd(), r = Math.sqrt(-2 * Math.log(u));
    w[i] = r * Math.cos(2 * Math.PI * v); if (i + 1 < w.length) w[i + 1] = r * Math.sin(2 * Math.PI * v);
  }
  const t = new Float32Array(L); let acc = 0;
  for (let i = 0; i < 24; i++) acc += w[i];
  for (let i = 0; i < L; i++) { t[i] = acc / 24; acc += w[i + 24] - w[i]; }
  let ss = 0; for (const x of t) ss += x * x;
  const k = 10 ** (ROOM_DB / 20) / Math.sqrt(ss / L);
  for (let i = 0; i < L; i++) t[i] *= k;
  return t;
}

function emit(f) {
  // f: Float32 samples (speech + silence); add room tone, limit, encode
  const pcm = new Int16Array(f.length);
  const L = tone.length, knee = 0.8;
  for (let i = 0; i < f.length; i++) {
    let x = f[i];
    const ax = Math.abs(x);
    if (ax > knee) x = Math.sign(x) * (knee + 0.17 * Math.tanh((ax - knee) / 0.17));
    x += tone[(pos + i) % L];
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(x * 32767)));
  }
  pos += f.length;
  const step = 1152 * 20;
  for (let i = 0; i < pcm.length; i += step) {
    const b = enc.encodeBuffer(pcm.subarray(i, i + step));
    if (b.length) out.push(new Uint8Array(b));
  }
}

onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === "begin") {
      enc = new lamejs.Mp3Encoder(1, SR, m.kbps || 64);
      out = []; pos = 0; tone = tone || makeTone();
      if (m.lead) emit(new Float32Array(m.lead));
      postMessage({ id: m.id, ok: true });
    } else if (m.type === "piece") {
      const f = new Float32Array(m.pcm.length + m.pause);
      const g = m.gain / 32767;
      for (let i = 0; i < m.pcm.length; i++) f[i] = m.pcm[i] * g;
      emit(f);
      postMessage({ id: m.id, ok: true, pos });
    } else if (m.type === "end") {
      const b = enc.flush();
      if (b.length) out.push(new Uint8Array(b));
      const blob = new Blob(out, { type: "audio/mpeg" });
      out = []; enc = null;
      postMessage({ id: m.id, ok: true, blob, samples: pos });
    }
  } catch (err) {
    postMessage({ id: m.id, ok: false, error: String(err?.message || err) });
  }
};
