// Per-passage processing (main thread): trim each passage's own silence and
// measure its speech level. The chapter is then stitched by encoder-worker.js.
export const SR = 24000;
const WIN = 240; // 10 ms

function framesRms(a) {
  const n = Math.floor(a.length / WIN);
  if (!n) { let s = 0; for (const x of a) s += x * x; return [Math.sqrt(s / Math.max(1, a.length))]; }
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = i * WIN, e = j + WIN; j < e; j++) s += a[j] * a[j]; r[i] = Math.sqrt(s / WIN); }
  return r;
}

export function trim(a) {
  const rms = framesRms(a);
  let peak = 0; for (const x of rms) if (x > peak) peak = x;
  const thr = Math.max(peak * 10 ** (-38 / 20), 10 ** (-60 / 20));
  let first = -1, last = -1;
  for (let i = 0; i < rms.length; i++) if (rms[i] > thr) { if (first < 0) first = i; last = i; }
  if (first < 0) return a;
  const start = Math.max(0, first * WIN - Math.round(SR * 0.02));
  const end = Math.min(a.length, (last + 1) * WIN + Math.round(SR * 0.09));
  const out = a.slice(start, end);
  const fi = Math.round(SR * 0.006), fo = Math.round(SR * 0.03);
  if (out.length > fi + fo) {
    for (let i = 0; i < fi; i++) out[i] *= Math.sin((i / (fi - 1)) * Math.PI / 2) ** 2;
    for (let i = 0; i < fo; i++) out[out.length - fo + i] *= Math.cos((i / (fo - 1)) * Math.PI / 2) ** 2;
  }
  return out;
}

export function voicedRms(a) {
  const rms = framesRms(a);
  let peak = 0; for (const x of rms) if (x > peak) peak = x;
  const thr = peak * 10 ** (-30 / 20);
  let s = 0, n = 0; for (const x of rms) if (x > thr) { s += x * x; n++; }
  return n ? Math.sqrt(s / n) : 0;
}

export function toInt16(a) {
  const o = new Int16Array(a.length);
  for (let i = 0; i < a.length; i++) { const v = Math.max(-1, Math.min(1, a[i])); o[i] = Math.round(v * 32767); }
  return o;
}

// gains toward the chapter median (±1.5 dB), then one chapter gain to the target level
export function gainsFor(levels, targetDb = -19) {
  const good = levels.filter((l) => l > 0).sort((a, b) => a - b);
  const median = good.length ? (good.length % 2 ? good[(good.length - 1) / 2] : (good[good.length / 2 - 1] + good[good.length / 2]) / 2) : 0.1;
  const lo = 10 ** (-1.5 / 20), hi = 10 ** (1.5 / 20);
  const chapter = median > 0 ? 10 ** (targetDb / 20) / median : 1;
  return levels.map((l) => (l > 0 ? Math.min(hi, Math.max(lo, median / l)) : 1) * chapter);
}
