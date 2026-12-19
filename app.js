// Pocket audiobooks — everything runs on this device: import, narration (Kokoro), storage, playback.
import { parseEpub, parseTxt, planChapter, verifyPlan, bookIntro, blockLetters } from "./book.js";
import { trim, voicedRms, toInt16, gainsFor, SR } from "./audio.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => Math.random().toString(16).slice(2, 10) + Date.now().toString(16).slice(-4);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const WPS = 2.55; // narrated words per second of audio
const ASM = "1";
// The voice: Kokoro v1.0 (int8), from its official release on Hugging Face.
const HF = "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/";
let CONFIG = {
  models: { fp16: HF + "onnx/model_fp16.onnx", q8: HF + "onnx/model_quantized.onnx" },
  sizes: { fp16: 163000000, q8: 92400000 }, voices: HF + "voices/",
};
try { Object.assign(CONFIG, JSON.parse(localStorage.getItem("ab:config") || "{}")); } catch (_) {}
const ICONS = {
  play: '<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" fill="currentColor"/>',
  pause: '<rect x="6.5" y="5" width="4" height="14" rx="1.2" fill="currentColor"/><rect x="13.5" y="5" width="4" height="14" rx="1.2" fill="currentColor"/>',
  back: '<path d="M12 5V2L7 6l5 4V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z" fill="currentColor"/><text x="12" y="16.2" font-size="6.6" text-anchor="middle" fill="currentColor" font-family="system-ui" font-weight="700">15</text>',
  fwd: '<path d="M12 5V2l5 4-5 4V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8z" fill="currentColor"/><text x="12" y="16.2" font-size="6.6" text-anchor="middle" fill="currentColor" font-family="system-ui" font-weight="700">15</text>',
  prev: '<path d="M6 5h2v14H6zM9.5 12l9 6.5v-13z" fill="currentColor"/>',
  next: '<path d="M16 5h2v14h-2zM14.5 12l-9 6.5v-13z" fill="currentColor"/>',
  down: '<path d="M6 9l6 6 6-6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  save: '<path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 19h14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
};
const icon = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;
function fmt(t) {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
function fmtLong(t) {
  t = Math.round(t || 0);
  const h = Math.floor(t / 3600), m = Math.round((t % 3600) / 60);
  return h ? `${h} h ${m} min` : `${Math.max(m, t > 0 ? 1 : 0)} min`;
}
function toast(msg, ms = 3500) {
  const el = document.createElement("div");
  el.className = "toast"; el.textContent = msg; document.body.appendChild(el);
  setTimeout(() => el.remove(), ms);
}
async function sha1(s) {
  const b = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

/* ============================================================ storage */
const DB = {
  db: null, mem: null,
  async open() {
    try {
      this.db = await new Promise((res, rej) => {
        const r = indexedDB.open("pocket-audiobooks", 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          d.createObjectStore("books", { keyPath: "id" });
          d.createObjectStore("chapters", { keyPath: "id" }).createIndex("book", "bookId");
          for (const s of ["blocks", "audio", "chunks", "kv"]) d.createObjectStore(s);
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
        setTimeout(() => rej(new Error("timeout")), 8000);
      });
    } catch (e) {
      this.db = null;
      this.mem = { books: new Map(), chapters: new Map(), blocks: new Map(), audio: new Map(), chunks: new Map(), kv: new Map() };
    }
    try { await navigator.storage?.persist?.(); } catch (_) {}
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode), s = t.objectStore(store);
      const r = fn(s);
      t.oncomplete = () => res(r && "result" in r ? r.result : undefined);
      t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error("Storage is full or unavailable"));
    });
  },
  async get(store, key) { if (this.mem) return this.mem[store].get(key); return this.tx(store, "readonly", (s) => s.get(key)); },
  async put(store, val, key) {
    if (this.mem) { this.mem[store].set(key ?? val.id, val); return; }
    return this.tx(store, "readwrite", (s) => (key === undefined ? s.put(val) : s.put(val, key)));
  },
  async del(store, key) { if (this.mem) { this.mem[store].delete(key); return; } return this.tx(store, "readwrite", (s) => s.delete(key)); },
  async all(store) { if (this.mem) return [...this.mem[store].values()]; return this.tx(store, "readonly", (s) => s.getAll()); },
  async chaptersOf(bookId) {
    const rows = this.mem ? [...this.mem.chapters.values()].filter((c) => c.bookId === bookId)
      : await this.tx("chapters", "readonly", (s) => s.index("book").getAll(bookId));
    return rows.sort((a, b) => a.idx - b.idx);
  },
};

/* ============================================================ engine */
const Engine = {
  worker: null, seq: 0, pending: new Map(), variant: null, device: null, loading: null, rate: null,
  state: "idle", progress: 0, models: null,
  call(msg, transfer) {
    return new Promise((res, rej) => {
      const id = ++this.seq; this.pending.set(id, [res, rej]);
      this.worker.postMessage({ ...msg, id }, transfer || []);
    });
  },
  async load(variant) {
    if (this.variant === variant && this.state === "ready") return;
    if (this.loading && this.loadingVariant === variant) return this.loading;
    if (this.worker) { this.worker.terminate(); for (const [, [, rej]] of this.pending) rej(new Error("Voice engine restarted")); this.pending.clear(); }
    this.loadingVariant = variant;
    this.loading = (async () => {
      this.state = "download"; this.progress = 0; UI.status();
      this.worker = new Worker("./tts-worker.js", { type: "module" });
      this.worker.onmessage = (e) => {
        const d = e.data;
        if (d.type === "progress") {
          if (d.phase === "download") { this.state = "download"; this.progress = d.loaded / d.total; }
          else this.state = "init";
          UI.status(); return;
        }
        const p = this.pending.get(d.id); if (!p) return;
        this.pending.delete(d.id); d.ok ? p[0](d.result) : p[1](new Error(d.error));
      };
      this.worker.onerror = (e) => { for (const [, [, rej]] of this.pending) rej(new Error(e.message || "Voice engine crashed")); this.pending.clear(); this.state = "error"; };
      try {
        const info = await this.call({ type: "load", modelUrl: CONFIG.models[variant], voices: CONFIG.voices, size: CONFIG.sizes[variant], threads: CONFIG.threads });
        this.variant = variant; this.device = info.device; this.threads = info.threads; this.state = "ready";
      } catch (e) { this.state = "error"; this.error = e.message; throw e; }
      finally { this.loading = null; UI.status(); }
    })();
    return this.loading;
  },
  async synth(text, voice, speed) {
    const t0 = performance.now();
    const r = await this.call({ type: "synth", text, voice, speed });
    const secs = r.audio.length / SR, el = (performance.now() - t0) / 1000;
    this.rate = this.rate ? this.rate * 0.8 + 0.2 * (secs / el) : secs / el;
    return r.audio;
  },
};

const Settings = {
  v: { quality: "high" },
  async load() { try { Object.assign(this.v, (await DB.get("kv", "settings")) || {}); } catch (_) {} },
  async save() { await DB.put("kv", this.v, "settings"); },
  variant() { return this.v.quality === "standard" ? "q8" : "fp16"; },
};

/* ============================================================ library model */
const Lib = {
  books: [], chapters: new Map(), covers: new Map(),
  async load() {
    this.books = await DB.all("books");
    for (const b of this.books) this.chapters.set(b.id, await DB.chaptersOf(b.id));
  },
  book(id) { return this.books.find((b) => b.id === id); },
  chs(id) { return this.chapters.get(id) || []; },
  ch(id) { for (const l of this.chapters.values()) { const c = l.find((x) => x.id === id); if (c) return c; } return null; },
  cover(b) {
    if (!b?.cover) return null;
    if (!this.covers.has(b.id)) this.covers.set(b.id, URL.createObjectURL(b.cover));
    return this.covers.get(b.id);
  },
  async saveCh(c) { await DB.put("chapters", { ...c }); },
  async saveBook(b) { b.updated = Date.now(); await DB.put("books", { ...b }); },
  async rebuild(bookId, starts) {
    const blocks = await DB.get("blocks", bookId);
    const old = new Map(this.chs(bookId).map((c) => [c.start, c]));
    starts = [...starts].sort((a, b) => a.start - b.start);
    const next = [];
    for (let i = 0; i < starts.length; i++) {
      const s = starts[i], end = i + 1 < starts.length ? starts[i + 1].start : blocks.length, o = old.get(s.start);
      const c = o ? { ...o } : { id: uid(), bookId, status: "idle", done: 0, total: 0, duration: 0, position: 0, completed: false };
      if (o && o.end !== end) { c.position = 0; c.completed = false; }
      Object.assign(c, { idx: i, title: s.title, start: s.start, end, included: s.included });
      next.push(c);
    }
    for (const o of old.values()) if (!next.find((c) => c.id === o.id)) await DB.del("chapters", o.id);
    for (const c of next) await this.saveCh(c);
    this.chapters.set(bookId, next);
    await this.refresh(bookId);
  },
  // recompute each chapter's signature; ready if audio with that signature exists
  async refresh(bookId) {
    const book = this.book(bookId), blocks = await DB.get("blocks", bookId);
    const first = this.chs(bookId).find((c) => c.included);
    for (const c of this.chs(bookId)) {
      const utts = planChapter(blocks, c.start, c.end, first && first.id === c.id ? bookIntro(book) : null);
      c.sig = await chapterSig(book, utts); c.total = utts.length;
      const a = await DB.get("audio", c.sig);
      if (a) Object.assign(c, { status: "ready", audioSig: c.sig, duration: a.duration, done: utts.length, error: null });
      else if (c.status === "ready" || (c.status === "error" && c.errSig !== c.sig)) Object.assign(c, { status: "idle", audioSig: null, duration: 0, done: 0 });
      await this.saveCh(c);
    }
  },
};
async function chapterSig(book, utts) {
  return sha1([book.voice, book.speed.toFixed(2), ASM, ...utts.map((u) => u.text + "|" + u.pause)].join("\n"));
}

/* ============================================================ import */
async function importFile(file) {
  const name = file.name || "book";
  const ext = name.split(".").pop().toLowerCase();
  let p;
  if (ext === "epub") p = await parseEpub(await JSZip.loadAsync(await file.arrayBuffer()));
  else if (ext === "txt") p = parseTxt(await file.text(), name);
  else throw new Error("Please choose an EPUB or a .txt file.");
  if (!p.blocks.length) throw new Error("No readable text was found in this file.");
  const id = uid();
  const book = {
    id, title: p.title, author: p.author, voice: "af_heart", speed: 1, created: Date.now(), source: name,
    cover: p.cover ? new Blob([p.cover], { type: p.coverExt === "png" ? "image/png" : "image/jpeg" }) : null,
    report: { identical: blockLetters(p.blocks) === p.rawLetters, letters: p.rawLetters.length, blocks: p.blocks.length, reflowed: p.reflowed },
  };
  await DB.put("blocks", p.blocks, id);
  await Lib.saveBook(book);
  Lib.books.push(book); Lib.chapters.set(id, []);
  await Lib.rebuild(id, p.chapters.map((c) => ({ start: c.start, title: c.title, included: c.included })));
  return id;
}

/* ============================================================ narration */
const Gen = {
  running: false, current: null, wake: null,
  queue() {
    const all = [];
    for (const l of Lib.chapters.values()) for (const c of l) if (c.status === "queued" || c.status === "generating") all.push(c);
    return all.sort((a, b) => (b.priority || 0) - (a.priority || 0) || (a.queuedAt || 0) - (b.queuedAt || 0) || a.idx - b.idx);
  },
  async enqueue(bookId, ids, priority = 0) {
    const t = Date.now();
    for (const c of Lib.chs(bookId)) {
      if (ids ? !ids.includes(c.id) : !c.included) continue;
      if (c.status === "idle" || c.status === "error") { Object.assign(c, { status: "queued", queuedAt: t + c.idx, priority, error: null }); await Lib.saveCh(c); }
    }
    this.kick();
  },
  async pause(bookId) {
    for (const c of Lib.chs(bookId)) if (c.status === "queued" || c.status === "generating") { c.status = "idle"; c.done = 0; await Lib.saveCh(c); }
    await Lib.refresh(bookId); UI.refresh();
  },
  async keepAwake(on) {
    try {
      if (on && !this.wake && "wakeLock" in navigator && document.visibilityState === "visible") {
        this.wake = await navigator.wakeLock.request("screen");
        this.wake.addEventListener("release", () => { this.wake = null; UI.status(); });
      } else if (!on && this.wake) { await this.wake.release(); this.wake = null; }
    } catch (_) { this.wake = null; }
  },
  async kick() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const c = this.queue()[0];
        if (!c) break;
        this.keepAwake(true);
        try {
          await Engine.load(Settings.variant());
        } catch (e) {
          c.status = "error"; c.error = e.message; c.errSig = c.sig; await Lib.saveCh(c); UI.refresh(); break;
        }
        this.current = c;
        try { await this.narrate(c); }
        catch (e) {
          if (e.message !== "cancelled") { c.status = "error"; c.error = e.message; c.errSig = c.sig; await Lib.saveCh(c); }
        }
        this.current = null; UI.refresh();
      }
    } finally { this.running = false; this.current = null; this.keepAwake(false); UI.status(); }
  },
  async narrate(c) {
    const book = Lib.book(c.bookId), blocks = await DB.get("blocks", c.bookId);
    const first = Lib.chs(c.bookId).find((x) => x.included);
    const utts = planChapter(blocks, c.start, c.end, first && first.id === c.id ? bookIntro(book) : null);
    const problems = verifyPlan(blocks, c.start, c.end, utts);
    if (problems.length) throw new Error("Text check failed before narration: " + problems.join("; "));
    const sig = await chapterSig(book, utts);
    Object.assign(c, { status: "generating", sig, total: utts.length, done: 0, error: null });
    await Lib.saveCh(c); UI.refresh();
    const existing = await DB.get("audio", sig);
    if (existing) { Object.assign(c, { status: "ready", audioSig: sig, duration: existing.duration, done: utts.length }); await Lib.saveCh(c); return; }
    const variant = Engine.variant, keys = [], levels = [];
    const stillWanted = () => { if (c.status !== "generating" || c.sig !== sig || !Lib.book(c.bookId)) throw new Error("cancelled"); };
    for (let i = 0; i < utts.length; i++) {
      stillWanted();
      const u = utts[i];
      const key = await sha1(`${variant}|${book.voice}|${book.speed.toFixed(2)}|${u.text}`);
      let rec = await DB.get("chunks", key);
      if (!rec) {
        const raw = await this.synthRetry(u.text, book);
        stillWanted();
        const t = trim(raw);
        rec = { pcm: toInt16(t), level: voicedRms(t) };
        await DB.put("chunks", rec, key);
      }
      keys.push(key); levels.push(rec.level);
      c.done = i + 1;
      if (i % 3 === 0 || i === utts.length - 1) await Lib.saveCh(c);
      UI.progress(c);
    }
    stillWanted();
    // stitch into one continuous recording
    const gains = gainsFor(levels);
    const enc = new Worker("./encoder-worker.js");
    let eid = 0; const ep = new Map();
    enc.onmessage = (e) => { const p = ep.get(e.data.id); ep.delete(e.data.id); e.data.ok ? p[0](e.data) : p[1](new Error(e.data.error)); };
    const ecall = (m, tr) => new Promise((res, rej) => { const id = ++eid; ep.set(id, [res, rej]); enc.postMessage({ ...m, id }, tr || []); });
    const lead = Math.round(SR * 0.6);
    let posn = lead; const starts = [];
    try {
      await ecall({ type: "begin", kbps: 64, lead });
      for (let i = 0; i < utts.length; i++) {
        const rec = await DB.get("chunks", keys[i]);
        if (!rec) throw new Error("A narrated passage went missing from storage; press Retry to remake it.");
        const pause = Math.round(SR * utts[i].pause / 1000);
        starts.push(posn / SR);
        posn += rec.pcm.length + pause;
        const pcm = rec.pcm.slice();
        await ecall({ type: "piece", pcm, gain: gains[i], pause }, [pcm.buffer]);
      }
      const done = await ecall({ type: "end" });
      const marks = [], seen = new Set();
      utts.forEach((u, i) => { if (!seen.has(u.block)) { seen.add(u.block); marks.push({ block: u.block, t: Math.round(starts[i] * 1000) / 1000 }); } });
      const duration = done.samples / SR;
      await DB.put("audio", { blob: done.blob, marks, duration, voice: book.voice, created: Date.now() }, sig);
      Object.assign(c, { status: "ready", audioSig: sig, duration, done: utts.length, error: null });
      await Lib.saveCh(c);
      for (const k of new Set(keys)) await DB.del("chunks", k);
    } finally { enc.terminate(); }
  },
  async synthRetry(text, book) {
    const simple = text.normalize("NFKD").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[—]/g, ", ").replace(/[–]/g, "-")
      .replace(/[^\p{L}\p{N} .,;:!?'"()%-]/gu, "").replace(/\s+/g, " ").trim();
    const variants = [text, text, simple, simple];
    let last;
    for (let a = 0; a < variants.length; a++) {
      try { return await Engine.synth(variants[a], book.voice, book.speed); }
      catch (e) {
        last = e;
        if (/restarted|crashed/.test(e.message)) await Engine.load(Settings.variant());
        await sleep(800 * (a + 1));
      }
    }
    throw new Error(`Could not narrate the passage “${text.slice(0, 80)}…” (${last?.message}). Nothing was skipped. Press Retry to continue from here.`);
  },
};

/* ============================================================ player */
const audio = $("#audio");
const P = {
  book: null, ch: null, url: null, pendingSeek: null, waitingFor: null, lastSave: 0, speed: 1, marks: [], panel: null,
  async open(bookId, chId, { autoplay = true, position = null } = {}) {
    const book = Lib.book(bookId), ch = Lib.ch(chId);
    if (!ch || ch.status !== "ready") { toast("This chapter hasn't been narrated yet."); return; }
    const a = await DB.get("audio", ch.audioSig);
    if (!a) { toast("This chapter's audio is missing. Narrate it again."); ch.status = "idle"; await Lib.saveCh(ch); return; }
    this.save(true);
    this.waitingFor = null; this.book = book; this.ch = ch; this.marks = a.marks;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(a.blob);
    this.pendingSeek = position ?? (ch.completed ? 0 : ch.position || 0);
    audio.src = this.url;
    audio.playbackRate = this.speed;
    $("#mini").hidden = false;
    this.session();
    this.render(true);
    if (autoplay) this.play();
    if (Full.open_) Full.build();
  },
  play() { audio.playbackRate = this.speed; const p = audio.play(); if (p) p.catch(() => {}); },
  toggle() { if (!this.ch) return; audio.paused ? this.play() : audio.pause(); },
  skip(d) { if (!this.ch) return; const dur = audio.duration || this.ch.duration; audio.currentTime = Math.min(Math.max(0, audio.currentTime + d), Math.max(0, dur - 0.25)); this.render(); },
  setSpeed(s) { this.speed = s; audio.playbackRate = s; Settings.v.playback = s; Settings.save(); this.render(true); },
  list() { return Lib.chs(this.book?.id).filter((c) => c.included); },
  neighbour(d) { const l = this.list(), i = l.findIndex((c) => c.id === this.ch?.id); return i < 0 ? null : l[i + d] || null; },
  go(d) {
    if (!this.ch) return;
    if (d < 0 && audio.currentTime > 4) { audio.currentTime = 0; return; }
    const n = this.neighbour(d); if (!n) return;
    if (n.status === "ready") this.open(this.book.id, n.id, { autoplay: true, position: 0 });
    else this.waitFor(n);
  },
  async waitFor(n) {
    this.waitingFor = n.id;
    if (n.status === "idle" || n.status === "error") await Gen.enqueue(n.bookId, [n.id], 1);
    toast(`“${n.title}” is being narrated. It will play when it's ready.`, 4500);
    const poll = () => {
      if (this.waitingFor !== n.id) return;
      if (n.status === "ready") { this.waitingFor = null; this.open(n.bookId, n.id, { autoplay: true, position: 0 }); return; }
      if (n.status === "error" || n.status === "idle") { this.waitingFor = null; this.render(true); return; }
      setTimeout(poll, 2000);
    };
    poll(); this.render(true);
  },
  save(force) {
    if (!this.ch || !isFinite(audio.currentTime) || this.pendingSeek != null) return;
    const now = Date.now();
    if (!force && now - this.lastSave < 5000) return;
    this.lastSave = now;
    this.ch.position = audio.currentTime;
    if (this.ch.duration && audio.currentTime >= this.ch.duration - 5) this.ch.completed = true;
    Lib.saveCh(this.ch).catch(() => {});
    this.book.lastChapter = this.ch.id; this.book.lastPlayed = now;
    Lib.saveBook(this.book).catch(() => {});
  },
  session() {
    if (!("mediaSession" in navigator) || !this.ch) return;
    try {
      const art = Lib.cover(this.book);
      navigator.mediaSession.metadata = new MediaMetadata({ title: this.ch.title, artist: this.book.author || "", album: this.book.title, artwork: art ? [{ src: art, sizes: "512x768", type: "image/jpeg" }] : [] });
      const set = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch (_) {} };
      set("play", () => this.play()); set("pause", () => audio.pause());
      set("seekbackward", () => this.skip(-15)); set("seekforward", () => this.skip(15));
      set("previoustrack", () => this.go(-1)); set("nexttrack", () => this.go(1));
      set("seekto", (e) => { audio.currentTime = e.seekTime; });
    } catch (_) {}
  },
  render(full) {
    if (!this.ch) return;
    const dur = isFinite(audio.duration) && audio.duration ? audio.duration : this.ch.duration;
    const t = audio.currentTime || 0, pct = dur ? (100 * t) / dur : 0;
    $("#mini-bar").style.width = pct + "%";
    $("#mini-play").innerHTML = icon(audio.paused ? "play" : "pause");
    $("#mini-play").setAttribute("aria-label", audio.paused ? "Play" : "Pause");
    if (full) {
      $("#mini-ch").textContent = this.ch.title; $("#mini-bk").textContent = this.book.title;
      const c = Lib.cover(this.book); const img = $("#mini-cover"); img.hidden = !c; if (c) img.src = c;
    }
    Full.update(t, dur, pct);
    try { if (dur && navigator.mediaSession?.setPositionState) navigator.mediaSession.setPositionState({ duration: dur, playbackRate: audio.playbackRate, position: Math.min(t, dur) }); } catch (_) {}
  },
};
audio.addEventListener("loadedmetadata", () => {
  if (P.pendingSeek != null) { audio.currentTime = Math.min(P.pendingSeek, Math.max(0, audio.duration - 1)); P.pendingSeek = null; }
  audio.playbackRate = P.speed; P.render(true);
});
let raf = false;
audio.addEventListener("timeupdate", () => { P.save(false); if (!raf) { raf = true; requestAnimationFrame(() => { raf = false; P.render(); }); } });
audio.addEventListener("play", () => P.render());
audio.addEventListener("pause", () => { P.save(true); P.render(); });
audio.addEventListener("seeked", () => { P.save(true); P.render(); });
audio.addEventListener("ratechange", () => { if (Math.abs(audio.playbackRate - P.speed) > 0.01) audio.playbackRate = P.speed; });
audio.addEventListener("ended", async () => {
  if (!P.ch) return;
  P.ch.completed = true; P.ch.position = P.ch.duration; await Lib.saveCh(P.ch);
  const n = P.neighbour(1);
  if (!n) { toast("You've reached the end of the book."); return; }
  if (n.status === "ready") P.open(P.book.id, n.id, { autoplay: true, position: 0 }); else P.waitFor(n);
});
addEventListener("pagehide", () => P.save(true));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) P.save(true);
  else if (Gen.running) Gen.keepAwake(true);
});
$("#mini-play").onclick = () => P.toggle();
$("#mini-back").innerHTML = icon("back");
$("#mini-back").onclick = () => P.skip(-15);
$("#mini-open").onclick = () => { location.hash = "player"; };

/* ============================================================ full player */
const Full = {
  open_: false, el: null, last: null, lock: 0, drag: false,
  open() { if (!P.ch) { location.hash = "library"; return; } this.open_ = true; this.build(); document.body.style.overflow = "hidden"; },
  close() { this.open_ = false; this.el?.remove(); this.el = null; document.body.style.overflow = ""; },
  build() {
    this.el?.remove();
    const b = P.book, ch = P.ch, l = P.list(), i = l.findIndex((c) => c.id === ch.id), cov = Lib.cover(b);
    const el = document.createElement("div");
    el.className = "fp";
    el.innerHTML = `
      <div class="fp-art" style="${cov ? `background-image:url('${cov}')` : ""}"></div>
      <div class="fp-in">
        <div class="fp-top"><button class="ib" id="fp-close" aria-label="Minimize player">${icon("down")}</button>
          <span class="muted" style="font-size:14px">Chapter ${i + 1} of ${l.length}</span><span style="width:44px"></span></div>
        <div class="fp-main ${P.panel ? "with" : ""}">
          ${P.panel ? "" : `<div class="fp-cover">${cov ? `<img src="${cov}" alt="">` : `<div class="ph">${esc(b.title)}</div>`}</div>`}
          <div class="fp-t"><h2>${esc(ch.title)}</h2><div class="muted">${esc(b.title)}${b.author ? " · " + esc(b.author) : ""}</div></div>
          ${P.panel ? `<div class="fp-panel" id="fp-panel"></div>` : ""}
        </div>
        <div class="fp-ctl">
          <input type="range" id="fp-seek" min="0" max="1000" value="0" aria-label="Seek">
          <div class="fp-times"><span id="fp-cur">0:00</span><span id="fp-left">-0:00</span></div>
          <div class="fp-btns">
            <button class="ib" id="fp-prev" aria-label="Previous chapter">${icon("prev")}</button>
            <button class="ib big" id="fp-back" aria-label="Back 15 seconds">${icon("back")}</button>
            <button class="ib play huge" id="fp-play" aria-label="Play">${icon("play")}</button>
            <button class="ib big" id="fp-fwd" aria-label="Forward 15 seconds">${icon("fwd")}</button>
            <button class="ib" id="fp-next" aria-label="Next chapter">${icon("next")}</button>
          </div>
          <div class="speeds" role="group" aria-label="Playback speed">${SPEEDS.map((s) => `<button data-sp="${s}" class="${s === P.speed ? "on" : ""}">${s}×</button>`).join("")}</div>
          <div class="fp-tabs"><button class="btn small ${P.panel === "chapters" ? "primary" : ""}" id="fp-chs">Chapters</button><button class="btn small ${P.panel === "text" ? "primary" : ""}" id="fp-txt">Follow text</button></div>
          <div class="waiting" id="fp-wait" hidden></div>
        </div>
      </div>`;
    document.body.appendChild(el); this.el = el;
    $("#fp-close", el).onclick = () => history.back();
    $("#fp-play", el).onclick = () => P.toggle();
    $("#fp-back", el).onclick = () => P.skip(-15);
    $("#fp-fwd", el).onclick = () => P.skip(15);
    $("#fp-prev", el).onclick = () => P.go(-1);
    $("#fp-next", el).onclick = () => P.go(1);
    $$("[data-sp]", el).forEach((b) => (b.onclick = () => { P.setSpeed(+b.dataset.sp); $$("[data-sp]", el).forEach((x) => x.classList.toggle("on", x === b)); }));
    $("#fp-chs", el).onclick = () => { P.panel = P.panel === "chapters" ? null : "chapters"; this.build(); };
    $("#fp-txt", el).onclick = () => { P.panel = P.panel === "text" ? null : "text"; this.build(); };
    const sk = $("#fp-seek", el);
    sk.addEventListener("input", () => { this.drag = true; const d = audio.duration || P.ch.duration; $("#fp-cur", el).textContent = fmt((sk.value / 1000) * d); sk.style.setProperty("--p", sk.value / 10 + "%"); });
    sk.addEventListener("change", () => { audio.currentTime = (sk.value / 1000) * (audio.duration || P.ch.duration); this.drag = false; });
    this.last = null;
    if (P.panel === "chapters") this.chapters();
    if (P.panel === "text") this.text();
    P.render(true);
  },
  chapters() {
    const box = $("#fp-panel", this.el);
    box.innerHTML = P.list().map((c, n) => `<button class="pch ${c.id === P.ch.id ? "cur" : ""}" data-c="${c.id}"><span class="faint">${n + 1}</span><span>${esc(c.title)}</span>
      <span class="d">${c.status === "ready" ? (c.completed ? "✓ " : "") + fmt(c.duration) : c.status === "generating" ? "narrating" : c.status === "queued" ? "queued" : "not narrated"}</span></button>`).join("");
    $$(".pch", box).forEach((b) => (b.onclick = () => { const c = Lib.ch(b.dataset.c); c.status === "ready" ? P.open(c.bookId, c.id, { autoplay: true }) : P.waitFor(c); }));
    $(".pch.cur", box)?.scrollIntoView({ block: "center" });
  },
  async text() {
    const box = $("#fp-panel", this.el); box.classList.add("follow");
    const blocks = await DB.get("blocks", P.book.id);
    const marks = new Map(P.marks.map((m) => [m.block, m.t]));
    box.innerHTML = blocks.slice(P.ch.start, P.ch.end).map((b, k) => { const i = P.ch.start + k;
      return `<p data-b="${i}" class="${b.type === "heading" ? "h" : ""}" ${marks.has(i) ? `data-t="${marks.get(i)}"` : ""}>${esc(b.text)}</p>`; }).join("");
    $$("p[data-t]", box).forEach((p) => (p.onclick = () => { audio.currentTime = +p.dataset.t + 0.01; P.play(); }));
    box.addEventListener("touchmove", () => (this.lock = Date.now()), { passive: true });
    box.addEventListener("wheel", () => (this.lock = Date.now()), { passive: true });
    this.last = null; this.follow(audio.currentTime);
  },
  follow(t) {
    if (!this.el || P.panel !== "text") return;
    let lo = 0, hi = P.marks.length - 1, cur = null;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (P.marks[m].t <= t + 0.05) { cur = P.marks[m].block; lo = m + 1; } else hi = m - 1; }
    if (cur === this.last) return;
    this.last = cur;
    $$("#fp-panel p.cur", this.el).forEach((p) => p.classList.remove("cur"));
    const p = $(`#fp-panel p[data-b="${cur}"]`, this.el);
    if (p) { p.classList.add("cur"); if (Date.now() - this.lock > 6000) p.scrollIntoView({ block: "center", behavior: "smooth" }); }
  },
  update(t, dur, pct) {
    if (!this.el) return;
    const pl = $("#fp-play", this.el); pl.innerHTML = icon(audio.paused ? "play" : "pause"); pl.setAttribute("aria-label", audio.paused ? "Play" : "Pause");
    if (!this.drag) { const s = $("#fp-seek", this.el); s.value = Math.round(pct * 10); s.style.setProperty("--p", pct + "%"); $("#fp-cur", this.el).textContent = fmt(t); }
    $("#fp-left", this.el).textContent = "-" + fmt((dur || 0) - t);
    const w = $("#fp-wait", this.el);
    if (P.waitingFor) { const c = Lib.ch(P.waitingFor); w.hidden = false; w.textContent = `Narrating “${c?.title}”. It will play automatically when ready.`; } else w.hidden = true;
    this.follow(t);
  },
};

/* ============================================================ views */
const view = $("#view");
const UI = {
  cur: null,
  refresh() { if (this.cur && !Full.open_) this.cur(); else this.status(); },
  status() {
    const el = $("#status"); let s = "";
    if (Engine.state === "download") s = `Downloading voice ${Math.round(Engine.progress * 100)}%`;
    else if (Engine.state === "init") s = "Starting voice…";
    else if (Gen.current) s = `Narrating · ${Math.round((100 * Gen.current.done) / Math.max(1, Gen.current.total))}%`;
    el.textContent = s;
    const g = $("#genbox"); if (g && this.genbox) g.innerHTML = this.genbox();
  },
  progress(c) {
    this.status();
    const row = document.querySelector(`[data-row="${c.id}"]`);
    if (row) { const b = $(".bar i", row), s = $(".st", row); if (b) b.style.width = (100 * c.done) / Math.max(1, c.total) + "%"; if (s) s.textContent = `Narrating ${Math.round((100 * c.done) / Math.max(1, c.total))}%`; }
  },
};

function coverEl(b, cls = "") {
  const c = Lib.cover(b);
  return c ? `<img class="${cls}" src="${c}" alt="">` : `<div class="ph ${cls}">${esc(b.title)}</div>`;
}

function viewLibrary() {
  UI.cur = viewLibrary; UI.genbox = null;
  const books = [...Lib.books].sort((a, b) => (b.lastPlayed || b.created) - (a.lastPlayed || a.created));
  const last = books.find((b) => b.lastChapter && Lib.ch(b.lastChapter)?.status === "ready");
  const lc = last && Lib.ch(last.lastChapter);
  view.innerHTML = `
    ${DB.mem ? `<div class="note" style="margin-top:16px;border-color:var(--err)">This browser isn't letting the app save anything, so your library will be lost when you close it. Open it in Chrome (not in incognito) and keep "site data" allowed for this site.</div>` : ""}
    ${lc ? `<section class="cont"><button class="cont-art" id="cont">${coverEl(last)}</button>
      <div><div class="kick">Continue listening</div><h2>${esc(last.title)}</h2><div class="muted small">${esc(lc.title)}</div>
      <div class="bar" style="margin:10px 0 4px"><i style="width:${(100 * lc.position) / Math.max(1, lc.duration)}%"></i></div>
      <div class="faint small">${fmt(lc.position)} of ${fmt(lc.duration)}</div></div></section>` : ""}
    <div class="lib-head"><h1>${books.length ? "Your library" : "Turn any book into an audiobook"}</h1>
      <button class="btn primary" id="add">Add a book</button></div>
    ${books.length ? `<div class="grid">${books.map((b) => {
      const chs = Lib.chs(b.id).filter((c) => c.included), ready = chs.filter((c) => c.status === "ready");
      const gen = chs.some((c) => c.status === "generating" || c.status === "queued");
      return `<a class="card" href="#book-${b.id}"><div class="cov">${coverEl(b)}</div><b>${esc(b.title)}</b><span class="muted small">${esc(b.author || "")}</span>
        <span class="faint small">${gen ? "Narrating · " : ""}${ready.length} of ${chs.length} chapters ready</span></a>`; }).join("")}</div>`
    : `<div class="empty">
        <p>Choose an EPUB or text file. The app finds the chapters, then reads the book aloud in a natural voice, right here on your phone.</p>
        <ol><li>Nothing is uploaded. The book, the voice and the audio stay on this phone.</li>
        <li>The voice (163 MB, or 92 MB on Standard quality) downloads once, the first time you narrate or play a voice sample. Use Wi-Fi.</li>
        <li>Narration is heavy work for a phone. Keep the app open on screen while it narrates. It also keeps going while you listen to a finished chapter.</li></ol></div>`}`;
  $("#add").onclick = () => $("#file").click();
  $("#cont") && ($("#cont").onclick = () => P.open(last.id, lc.id, { autoplay: true }));
}

$("#file").addEventListener("change", async () => {
  const f = $("#file").files[0]; $("#file").value = "";
  if (!f) return;
  view.innerHTML = `<div class="spin"></div><p class="muted" style="text-align:center">Reading “${esc(f.name)}” and finding its chapters…</p>`;
  try { const id = await importFile(f); sessionStorage.setItem("new-" + id, "1"); location.hash = "book-" + id; }
  catch (e) { toast(e.message, 6000); route(true); }
});

function chStatus(c) {
  if (!c.included) return `<span class="pill">Skipped</span>`;
  const pct = Math.round((100 * c.done) / Math.max(1, c.total));
  switch (c.status) {
    case "ready": return `<span class="pill ok">${c.completed ? icon("check") : fmt(c.duration)}</span><button class="ib sm" data-dl="${c.id}" aria-label="Save MP3 of ${esc(c.title)}">${icon("save")}</button>`;
    case "generating": return `<span class="pill acc st">Narrating ${pct}%</span>`;
    case "queued": return `<span class="pill acc">Queued</span>`;
    case "error": return `<button class="btn small" data-gen="${c.id}">Retry</button>`;
    default: return `<button class="btn small" data-gen="${c.id}">Narrate</button>`;
  }
}

function genbox(book) {
  const inc = Lib.chs(book.id).filter((c) => c.included);
  const active = inc.filter((c) => c.status === "queued" || c.status === "generating");
  if (!active.length && Engine.state !== "download" && Engine.state !== "init") return "";
  const left = active.reduce((s, c) => s + c.words * (1 - (c.status === "generating" ? c.done / Math.max(1, c.total) : 0)), 0);
  const tot = active.reduce((s, c) => s + c.words, 0);
  let line = "", pct = 100 * (1 - left / Math.max(1, tot));
  if (Engine.state === "download") { line = `Downloading the voice (once): ${Math.round(Engine.progress * 100)}%`; pct = 100 * Engine.progress; }
  else if (Engine.state === "init") line = "Starting the voice on this phone…";
  else {
    const eta = Engine.rate ? left / WPS / Engine.rate : null;
    line = `Narrating ${active.length} chapter${active.length > 1 ? "s" : ""} · ${Math.round(pct)}%` + (eta ? ` · about ${fmtLong(eta)} left` : "");
  }
  const speed = Engine.rate ? `This phone narrates at ${Engine.rate.toFixed(2)}× real time, using ${Engine.threads || 1} processor core${Engine.threads > 1 ? "s" : ""}.` : "";
  return `<div class="row"><b>${line}</b></div><div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div>
    <p class="small muted">${speed} ${Gen.wake ? "The screen will stay on while narrating." : "Keep this app open on screen. Narration pauses if you switch apps, unless a chapter is playing."}
    You can start listening as soon as the first chapter is ready.</p>`;
}

async function viewBook(id) {
  const book = Lib.book(id);
  if (!book) { location.hash = "library"; return; }
  UI.cur = () => viewBook(id);
  const blocks = await DB.get("blocks", id);
  const chs = Lib.chs(id);
  for (const c of chs) c.words = blocks.slice(c.start, c.end).reduce((s, b) => s + b.text.split(/\s+/).length, 0);
  UI.genbox = () => genbox(book);
  const inc = chs.filter((c) => c.included), ready = inc.filter((c) => c.status === "ready");
  const active = inc.some((c) => c.status === "queued" || c.status === "generating");
  const resume = book.lastChapter && Lib.ch(book.lastChapter)?.status === "ready" && Lib.ch(book.lastChapter);
  const words = inc.reduce((s, c) => s + c.words, 0);
  const isNew = sessionStorage.getItem("new-" + id); sessionStorage.removeItem("new-" + id);
  const r = book.report;
  view.innerHTML = `
    <section class="hero"><div class="cov">${coverEl(book)}</div><div>
      <h1>${esc(book.title)}</h1><div class="muted author">${esc(book.author || "Unknown author")}</div>
      <div class="stats small muted">${inc.length} chapters · ${words.toLocaleString()} words · ≈ ${fmtLong(words / WPS)} of audio · ${ready.length} of ${inc.length} narrated</div>
      <div class="acts">
        ${resume ? `<button class="btn primary" id="b-resume">${icon("play")} Continue</button>` : ready[0] ? `<button class="btn primary" id="b-start">${icon("play")} Listen</button>` : ""}
        ${active ? `<button class="btn" id="b-pause">Pause narration</button>` : ready.length < inc.length ? `<button class="btn ${ready[0] ? "" : "primary"}" id="b-gen">${ready.length ? "Narrate the rest" : "Narrate audiobook"}</button>` : ""}
        <button class="btn" id="b-set">Voice &amp; settings</button><a class="btn" href="#edit-${id}">Edit chapters</a>
      </div></div></section>
    ${isNew && r ? `<div class="note">${r.identical ? "Imported. Every letter of the book's text was carried over" : "Imported, but the text differs from the source in places"}${r.reflowed ? " (its pages were rebuilt into paragraphs)" : ""}. ${chs.length} sections found and ${inc.length} will be read aloud. The front matter and index are skipped. Change that under Edit chapters.</div>` : ""}
    <div class="genbox" id="genbox">${genbox(book)}</div>
    ${inc.some((c) => c.status === "error") ? `<div class="note" style="border-color:var(--err)"><b style="color:var(--err)">A chapter stopped.</b> Nothing was skipped. It stops at the passage that failed, and Retry continues from there.</div>` : ""}
    <h2 class="sect">Chapters</h2>
    <div class="chs">${chs.map((c) => `
      <div class="ch ${c.included ? "" : "off"} ${P.ch?.id === c.id ? "cur" : ""}" data-row="${c.id}">
        ${c.status === "ready" ? `<button class="ib play sm" data-play="${c.id}" aria-label="Play ${esc(c.title)}">${icon("play")}</button>` : `<span class="num">${c.included ? inc.indexOf(c) + 1 : "–"}</span>`}
        <div class="ch-t"><div>${esc(c.title)}</div><div class="small muted">${c.words.toLocaleString()} words
          ${c.status === "ready" && c.position > 1 && !c.completed ? ` · ${fmt(c.duration - c.position)} left` : ""}</div>
          ${c.status === "generating" ? `<div class="bar"><i style="width:${(100 * c.done) / Math.max(1, c.total)}%"></i></div>` : ""}
          ${c.status === "error" ? `<div class="small" style="color:var(--err)">${esc(c.error)}</div>` : ""}</div>
        <div class="ch-r">${chStatus(c)}</div></div>`).join("")}</div>`;
  const pick = (sel, f) => { const el = $(sel); if (el) el.onclick = f; };
  pick("#b-resume", () => P.open(id, resume.id, { autoplay: true }));
  pick("#b-start", () => P.open(id, ready[0].id, { autoplay: true, position: 0 }));
  pick("#b-gen", async () => { await Gen.enqueue(id, null); viewBook(id); });
  pick("#b-pause", async () => { await Gen.pause(id); toast("Narration paused. Finished chapters are kept."); });
  pick("#b-set", () => settings(book));
  $$("[data-play]").forEach((b) => (b.onclick = () => P.open(id, b.dataset.play, { autoplay: true })));
  $$("[data-gen]").forEach((b) => (b.onclick = async () => { b.disabled = true; await Gen.enqueue(id, [b.dataset.gen], 1); viewBook(id); }));
  $$("[data-dl]").forEach((b) => (b.onclick = () => saveMp3(book, Lib.ch(b.dataset.dl))));
}

async function saveMp3(book, c) {
  try {
    const a = await DB.get("audio", c.audioSig);
    const n = Lib.chs(book.id).filter((x) => x.included).indexOf(c) + 1;
    const name = `${book.title} - ${String(n).padStart(2, "0")} ${c.title}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").slice(0, 150) + ".mp3";
    const url = URL.createObjectURL(a.blob);
    const link = document.createElement("a");
    link.href = url; link.download = name; document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast("Saving to your Downloads folder.");
  } catch (e) { toast("Couldn't save the file: " + e.message); }
}

const VOICES = [
  ["af_heart", "Heart", "American · female", "A"], ["af_bella", "Bella", "American · female", "A-"], ["af_nicole", "Nicole", "American · female, soft", "B-"],
  ["af_aoede", "Aoede", "American · female", "C+"], ["af_kore", "Kore", "American · female", "C+"], ["af_sarah", "Sarah", "American · female", "C+"],
  ["am_michael", "Michael", "American · male", "C+"], ["am_fenrir", "Fenrir", "American · male", "C+"], ["am_puck", "Puck", "American · male", "C+"],
  ["bf_emma", "Emma", "British · female", "B-"], ["bf_isabella", "Isabella", "British · female", "C"], ["bm_george", "George", "British · male", "C"], ["bm_fable", "Fable", "British · male", "C"],
];
const SAMPLE = "Discovery of the self-image represents a breakthrough in psychology. Your self-image is the key to human personality and human behavior.";

function wav(int16) {
  const b = new ArrayBuffer(44 + int16.length * 2), v = new DataView(b);
  const w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + int16.length * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, int16.length * 2, true);
  new Int16Array(b, 44).set(int16);
  return new Blob([b], { type: "audio/wav" });
}

async function settings(book) {
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const readyN = Lib.chs(book.id).filter((c) => c.status === "ready").length;
  let sel = book.voice;
  const bg = document.createElement("div"); bg.className = "modal-bg";
  bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="Voice and settings">
    <h2>Voice &amp; settings</h2>
    <label class="f">Title<input id="s-title" value="${esc(book.title)}"></label>
    <label class="f">Author<input id="s-author" value="${esc(book.author)}"></label>
    <div class="f">Narrator. Tap ▶ to hear a sample (the first sample loads the voice).
      <div class="voices">${VOICES.map(([v, n, d, g]) => `<label class="voice ${v === sel ? "sel" : ""}"><input type="radio" name="v" value="${v}" ${v === sel ? "checked" : ""}>
        <span><b>${n}</b> <span class="muted small">${d}</span></span><span class="faint small">${g}</span>
        <button type="button" class="ib sm" data-sample="${v}" aria-label="Sample of ${n}">${icon("play")}</button></label>`).join("")}</div></div>
    <label class="f">Voice quality (all books)<select id="s-q">
      <option value="high" ${Settings.v.quality !== "standard" ? "selected" : ""}>High · 163 MB download, closest to the original voice</option>
      <option value="standard" ${Settings.v.quality === "standard" ? "selected" : ""}>Standard · 92 MB download, about 30% faster</option></select></label>
    <label class="f">Narration pace<select id="s-speed">${[0.85, 0.9, 0.95, 1, 1.05, 1.1].map((s) => `<option value="${s}" ${Math.abs(s - book.speed) < 0.001 ? "selected" : ""}>${s === 1 ? "1.0 (natural)" : s}</option>`).join("")}</select></label>
    ${readyN ? `<p class="small" style="color:var(--accent)">Changing the voice, pace, title or author changes the narration, so the ${readyN} finished chapter${readyN > 1 ? "s" : ""} will need narrating again. Switching back brings them back.</p>` : ""}
    ${est ? `<p class="small faint">Storage used by this app: ${Math.round((est.usage || 0) / 1e6)} MB${est.quota ? ` of ${Math.round(est.quota / 1e9)} GB available` : ""}.</p>` : ""}
    <div class="m-acts"><button class="btn" id="s-del" style="color:var(--err);margin-right:auto">Delete book</button><button class="btn" id="s-x">Cancel</button><button class="btn primary" id="s-ok">Save</button></div>
    <div id="s-confirm" hidden class="note" style="margin-top:12px">Delete “${esc(book.title)}” and all of its narrated audio from this phone? This can't be undone.
      <div class="m-acts"><button class="btn" id="s-no">Keep it</button><button class="btn primary" id="s-yes">Delete</button></div></div>
  </div>`;
  document.body.appendChild(bg);
  const sample = new Audio();
  const close = () => { sample.pause(); bg.remove(); };
  bg.onclick = (e) => { if (e.target === bg) close(); };
  $$("input[name=v]", bg).forEach((r) => (r.onchange = () => { sel = r.value; $$(".voice", bg).forEach((l) => l.classList.toggle("sel", l.contains(r))); }));
  $$("[data-sample]", bg).forEach((b) => (b.onclick = async (e) => {
    e.preventDefault();
    b.innerHTML = '<span class="spin" style="width:16px;height:16px;border-width:2px;margin:0"></span>';
    try {
      await Engine.load(Settings.variant());
      const a = await Engine.synth(SAMPLE, b.dataset.sample, +$("#s-speed", bg).value);
      sample.src = URL.createObjectURL(wav(toInt16(a)));
      await sample.play();
    } catch (err) { toast("Couldn't play a sample: " + err.message); }
    b.innerHTML = icon("play");
  }));
  $("#s-x", bg).onclick = close;
  $("#s-del", bg).onclick = () => { $("#s-confirm", bg).hidden = false; };
  $("#s-no", bg).onclick = () => { $("#s-confirm", bg).hidden = true; };
  $("#s-yes", bg).onclick = async () => {
    if (P.book?.id === book.id) { audio.pause(); audio.removeAttribute("src"); P.ch = null; $("#mini").hidden = true; }
    for (const c of Lib.chs(book.id)) { c.status = "idle"; if (c.audioSig) await DB.del("audio", c.audioSig); await DB.del("chapters", c.id); }
    await DB.del("blocks", book.id); await DB.del("books", book.id);
    Lib.books = Lib.books.filter((b) => b.id !== book.id); Lib.chapters.delete(book.id);
    close(); location.hash = "library";
  };
  $("#s-ok", bg).onclick = async () => {
    Settings.v.quality = $("#s-q", bg).value; await Settings.save();
    Object.assign(book, { title: $("#s-title", bg).value.trim() || book.title, author: $("#s-author", bg).value.trim(), voice: sel, speed: +$("#s-speed", bg).value });
    await Lib.saveBook(book); await Lib.refresh(book.id);
    close(); viewBook(book.id);
  };
}

async function viewEditor(id) {
  const book = Lib.book(id); if (!book) { location.hash = "library"; return; }
  UI.cur = null; UI.genbox = null;
  const blocks = await DB.get("blocks", id), chs = Lib.chs(id);
  for (const c of chs) c.words = blocks.slice(c.start, c.end).reduce((s, b) => s + b.text.split(/\s+/).length, 0);
  let h = `<a href="#book-${id}" class="muted small back">← ${esc(book.title)}</a><h1>Edit chapters</h1>
    <p class="muted">Each section is read aloud as its own chapter. Tap a paragraph to start a new chapter there. Use <b>Merge up</b> to join a chapter with the one before it, and untick <b>Read aloud</b> for sections to skip.</p>`;
  chs.forEach((c, n) => {
    h += `<div class="bd" id="c-${c.id}"><input data-title="${c.id}" value="${esc(c.title)}" aria-label="Chapter title">
      <label><input type="checkbox" data-inc="${c.id}" ${c.included ? "checked" : ""}> Read aloud</label>
      ${n ? `<button class="btn small" data-merge="${c.id}">Merge up</button>` : ""}<span class="faint small">${(c.words ?? 0).toLocaleString()} words</span></div>`;
    for (let i = c.start; i < c.end; i++) {
      const b = blocks[i];
      h += `<p class="blk ${b.type === "heading" ? "h" : b.type === "quote" ? "q" : ""}" ${i !== c.start ? `data-split="${i}" tabindex="0"` : ""}>${esc(b.text)}</p>`;
    }
  });
  view.innerHTML = h;
  const starts = () => Lib.chs(id).map((c) => ({ start: c.start, title: c.title, included: c.included }));
  const redo = async (s) => { const y = scrollY; await Lib.rebuild(id, s); await viewEditor(id); scrollTo(0, y); };
  $$("[data-title]").forEach((i) => (i.onchange = async () => { const c = Lib.ch(i.dataset.title); c.title = i.value.trim() || c.title; await Lib.saveCh(c); toast("Title saved"); }));
  $$("[data-inc]").forEach((cb) => (cb.onchange = async () => {
    const c = Lib.ch(cb.dataset.inc); c.included = cb.checked;
    if (!c.included && (c.status === "queued" || c.status === "generating")) c.status = "idle";
    await Lib.saveCh(c); await Lib.refresh(id); await viewEditor(id);
  }));
  $$("[data-merge]").forEach((b) => (b.onclick = () => redo(starts().filter((s) => s.start !== Lib.ch(b.dataset.merge).start))));
  $$("[data-split]").forEach((p) => (p.onclick = () => {
    const i = +p.dataset.split;
    if (p.querySelector(".split-ask")) return;
    const ask = document.createElement("span"); ask.className = "split-ask";
    ask.innerHTML = `<button class="btn small primary">Start a chapter here</button><button class="btn small">Cancel</button>`;
    p.appendChild(ask);
    const [yes, no] = ask.querySelectorAll("button");
    no.onclick = (e) => { e.stopPropagation(); ask.remove(); };
    yes.onclick = (e) => {
      e.stopPropagation();
      const parent = [...Lib.chs(id)].reverse().find((c) => c.start < i);
      redo([...starts(), { start: i, title: blocks[i].type === "heading" ? blocks[i].text.slice(0, 80) : parent.title + " (continued)", included: parent.included }]);
    };
  }));
}

/* ============================================================ router */
let lastHash = null;
async function route(force) {
  const h = location.hash.slice(1);
  if (h === "player") { Full.open(); return; }
  const was = Full.open_; if (was) Full.close();
  if (!force && was && h === lastHash) return;
  lastHash = h;
  let m;
  if ((m = h.match(/^book-(\w+)$/))) await viewBook(m[1]);
  else if ((m = h.match(/^edit-(\w+)$/))) await viewEditor(m[1]);
  else viewLibrary();
  scrollTo(0, 0);
  UI.status();
}
addEventListener("hashchange", () => route());

(async function boot() {
  await DB.open();
  await Settings.load();
  P.speed = Settings.v.playback || 1;
  try { await Lib.load(); } catch (e) { toast("Couldn't open your library: " + e.message); }
  // resume narration that was interrupted (page closed, phone restarted)
  for (const l of Lib.chapters.values()) for (const c of l) if (c.status === "generating") { c.status = "queued"; await Lib.saveCh(c); }
  const last = [...Lib.books].sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0))[0];
  if (last?.lastChapter && Lib.ch(last.lastChapter)?.status === "ready") await P.open(last.id, last.lastChapter, { autoplay: false });
  if (location.hash === "#player" && !P.ch) location.hash = "library";
  await route(true);
  if (Gen.queue().length) Gen.kick();
  setInterval(() => { if (Gen.running || Engine.state === "download") UI.status(); }, 1500);
})();
