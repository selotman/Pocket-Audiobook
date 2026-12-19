// Book import and narration planning (runs in the browser; also testable in Node).
// EPUB/TXT -> ordered text blocks + chapters, then text -> speech chunks with planned pauses.
// Handles "PDF reflow" EPUBs (every printed line a <p>) by stitching lines back into paragraphs.

const HEADING_SIZE = { h1: 2.0, h2: 1.5, h3: 1.25, h4: 1.1, h5: 1.0, h6: 1.0 };
const BLOCK_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd", "pre", "figcaption"]);
const CONTAINERS = new Set(["div", "section", "article", "aside", "header", "footer", "body", "main", "figure", "ul", "ol", "dl", "table", "tbody", "tr", "td", "nav"]);
const TERMINAL = /[.!?…:;]["'”’)\]]*$/;
const LETTERS = /\p{L}/gu;

const tag = (el) => (el.localName || el.tagName || "").toLowerCase().replace(/^.*:/, "");
const isUpper = (s) => s === s.toUpperCase() && s !== s.toLowerCase();
const pyTitle = (s) => s.toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
const letters = (s) => (s.match(LETTERS) || []).join("").toLowerCase();
const words = (s) => s.split(/\s+/).filter(Boolean);

// ------------------------------------------------------------------ cleanup
export function vocabFromLines(lines) {
  const c = new Map();
  const inc = (k) => c.set(k, (c.get(k) || 0) + 1);
  for (const ln of lines) {
    const toks = words(ln);
    for (const t of toks.slice(0, -1)) {
      for (const w of t.match(/[A-Za-z]+(?:-[A-Za-z]+)*/g) || []) {
        const lw = w.toLowerCase();
        inc(lw);
        for (const part of w.split("-")) inc(part.toLowerCase());
        if (w.includes("-")) inc("<hy>" + lw);
      }
    }
  }
  return c;
}
const V = (vocab, k) => (vocab && vocab.get(k)) || 0;

function joinHyphen(left, right, vocab) {
  const lw = left.match(/([A-Za-z]+)-$/), rw = right.match(/^([A-Za-z]+)/);
  if (!lw || !rw) return left + right;
  const a = lw[1].toLowerCase(), b = rw[1].toLowerCase();
  if (V(vocab, `<hy>${a}-${b}`)) return left + right;
  if (V(vocab, a + b)) return left.slice(0, -1) + right;
  if (/^[A-Z]/.test(right)) return left + right;
  if (V(vocab, a) && V(vocab, b) && a.length > 1) return left + right;
  return left.slice(0, -1) + right;
}

export function joinLines(lines, vocab) {
  let out = "";
  for (let ln of lines) {
    ln = ln.trim();
    if (!ln) continue;
    if (!out) out = ln;
    else if (/[A-Za-z]-$/.test(out) && /^[A-Za-z]/.test(ln)) out = joinHyphen(out, ln, vocab);
    else if (/[—–/]$/.test(out)) out = out + ln;
    else out = out + " " + ln;
  }
  return cleanText(out, vocab);
}

export function cleanText(s, vocab = null) {
  s = s.replace(/[\u00ad\u200b\ufeff]/g, "");
  s = s.replace(/[ \t\r\n\u00a0\u2009\u202f]+/g, " ");
  s = s.replace(/ +([,.;:!?…’”)\]])/g, "$1");
  s = s.replace(/([“(\[]) +/g, "$1");
  s = s.replace(/([A-Za-z])- ([A-Z])/g, "$1-$2");
  if (vocab) s = s.replace(/\b([a-z]+)- ([a-z]+)\b/g, (m, a, b) => (V(vocab, `<hy>${a.toLowerCase()}-${b.toLowerCase()}`) ? `${a}-${b}` : m));
  return s.trim();
}

const STOP = new Set(`a about above after again against all am an and any are as at be because been before being below between
both but by can could did do does doing down during each few for from further had has have having he her
here hers herself him himself his how if in into is it its itself just know like little man many may me men might
more most must my myself never no nor not now of off on once only or other our ours ourselves out over own
same say see she should so some such than that the their theirs them themselves then there these they this
those through to too under until up very was we well were what when where which while who whom why will
with would you your yours yourself yourselves believe think am felt feel found have wanted want did had once`.split(/\s+/));

export function fixDropCap(s, vocab = null) {
  const m = s.match(/^([“"‘']?)([A-Z]) ([a-z][a-z’']*)([\s\S]*)$/);
  if (!m) return s;
  const [, q, cap, rest, tail] = m;
  if (cap === "A" || cap === "I") {
    if (STOP.has(rest) || rest.length <= 2 || V(vocab, rest.toLowerCase()) > 0) return s;
  }
  return `${q}${cap}${rest}${tail}`;
}

// ------------------------------------------------------------------ CSS
function parseCss(css, rules) {
  for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const props = m[2];
    let size = null;
    const fs = props.match(/font-size\s*:\s*([\d.]+)(em|%|rem)/);
    if (fs) { const v = parseFloat(fs[1]); size = fs[2] === "%" ? v / 100 : v; }
    const bold = /font-weight\s*:\s*(bold|[6-9]00)/.test(props);
    const italic = /font-style\s*:\s*italic/.test(props);
    for (const sel of m[1].split(",")) {
      const cm = sel.trim().match(/\.([\w-]+)\s*$/);
      if (!cm) continue;
      const r = rules[cm[1]] || (rules[cm[1]] = {});
      if (size) r.size = size;
      if (bold) r.bold = true;
      if (italic) r.italic = true;
    }
  }
  return rules;
}
const classes = (el) => (el.getAttribute && el.getAttribute("class") || "").split(/\s+/).filter(Boolean);

function styleOf(el, css) {
  let size = 1.0, bold = false, italic = false;
  for (const c of classes(el)) {
    const r = css[c] || {};
    size *= r.size || 1.0;
    bold = bold || !!r.bold;
    italic = italic || !!r.italic;
  }
  const st = (el.getAttribute && el.getAttribute("style")) || "";
  const fs = st.match(/font-size\s*:\s*([\d.]+)(em|%)/);
  if (fs) { const v = parseFloat(fs[1]); size *= fs[2] === "%" ? v / 100 : v; }
  const t = tag(el);
  if (t === "b" || t === "strong" || /font-weight\s*:\s*bold/.test(st)) bold = true;
  if (t === "i" || t === "em") italic = true;
  return [size, bold, italic];
}

// ------------------------------------------------------------------ lines
function lineFrom(el, css, src) {
  let chars = 0, wsize = 0, wbold = 0, wital = 0;
  const parts = [];
  let [bs, bb, bi] = styleOf(el, css);
  const t = tag(el);
  if (HEADING_SIZE[t]) { bs *= HEADING_SIZE[t]; bb = true; }
  const walk = (node, size, bold, ital) => {
    for (const ch of node.childNodes) {
      if (ch.nodeType === 3) {
        const s = ch.nodeValue;
        parts.push(s);
        const n = s.trim().length;
        chars += n; wsize += size * n; wbold += bold ? n : 0; wital += ital ? n : 0;
      } else if (ch.nodeType === 1) {
        const ct = tag(ch);
        if (ct === "script" || ct === "style") continue;
        if (ct === "br") { parts.push(" "); continue; }
        const [s, b, i] = styleOf(ch, css);
        walk(ch, size * s, bold || b, ital || i);
      }
    }
  };
  walk(el, bs, bb, bi);
  const text = parts.join("").replace(/\s+/g, " ").trim();
  const ids = [el, ...el.querySelectorAll("*")].map((x) => x.getAttribute("id")).filter(Boolean);
  const cls = classes(el).join(" ") || t;
  if (!chars) return { text: "", tag: t, cls, size: 1, bold: 0, italic: 0, src, ids, blank: true };
  return { text, tag: t, cls, size: wsize / chars, bold: wbold / chars, italic: wital / chars, src, ids, blank: false };
}

function hasBlockDescendant(el) {
  for (const d of el.querySelectorAll("*")) { const t = tag(d); if (BLOCK_TAGS.has(t) || t === "div" || t === "blockquote") return true; }
  return false;
}

function extractLines(doc, css, src) {
  const body = doc.body || doc.documentElement;
  const out = [];
  const visit = (node, inQuote) => {
    for (const ch of node.children) {
      const t = tag(ch);
      if (t === "script" || t === "style" || t === "head") continue;
      if (BLOCK_TAGS.has(t)) {
        const ln = lineFrom(ch, css, src);
        if (inQuote && ln.tag === "p") ln.tag = "blockquote";
        out.push(ln);
      } else if (t === "blockquote") visit(ch, true);
      else if (CONTAINERS.has(t)) {
        if (hasBlockDescendant(ch)) visit(ch, inQuote);
        else { const ln = lineFrom(ch, css, src); if (!ln.blank) out.push(ln); }
      } else if (t === "img" || t === "svg") continue;
      else { const ln = lineFrom(ch, css, src); if (!ln.blank) out.push(ln); }
    }
  };
  visit(body, false);
  return out;
}

// ------------------------------------------------------------------ reflow
function isReflow(lines, generator) {
  if (generator.toLowerCase().includes("pdf")) return true;
  const body = lines.filter((l) => !l.blank && (l.tag === "p" || l.tag === "blockquote"));
  if (body.length < 50) return false;
  const w = body.reduce((s, l) => s + words(l.text).length, 0) / body.length;
  const un = body.filter((l) => !TERMINAL.test(l.text)).length / body.length;
  return w < 16 && un > 0.45;
}
function bodySize(lines) {
  const c = new Map();
  for (const l of lines) if (!l.blank) { const k = Math.round(l.size * 100) / 100; c.set(k, (c.get(k) || 0) + l.text.length); }
  let best = 1.0, n = -1;
  for (const [k, v] of c) if (v > n) { best = k; n = v; }
  return best;
}
function headingLevel(l, body) {
  if (l.blank || l.text.length > 160) return 0;
  if (HEADING_SIZE[l.tag]) return l.tag === "h1" || l.tag === "h2" ? 1 : 2;
  const rel = body ? l.size / body : 1;
  const w = words(l.text).length;
  if (rel >= 1.3) return 1;
  if (rel >= 1.08 && w <= 20) return 2;
  if (l.bold > 0.95 && w <= 12 && !/[.,;]$/.test(l.text)) return 3;
  return 0;
}

function rebuildReflow(lines, vocab) {
  const bsz = bodySize(lines);
  const group = (l) => (l.size / bsz < 0.92 ? "small" : "body");
  const stats = new Map(), counts = new Map();
  let prev = null;
  for (const l of lines) {
    if (l.blank) { prev = null; continue; }
    if (!headingLevel(l, bsz) && l.bold < 0.5) {
      const g = group(l);
      const cm = counts.get(g) || new Map(); cm.set(l.cls, (cm.get(l.cls) || 0) + 1); counts.set(g, cm);
      if (prev && group(prev) === g) {
        const k = g + "\u0000" + l.cls, s = stats.get(k) || [0, 0];
        s[1]++; if (TERMINAL.test(prev.text)) s[0]++; stats.set(k, s);
      }
    }
    prev = l;
  }
  const common = {};
  for (const [g, cm] of counts) { let best = null, n = -1; for (const [k, v] of cm) if (v > n) { best = k; n = v; } common[g] = best; }
  const startClasses = new Set();
  for (const [k, [t, n]] of stats) { const [g, c] = k.split("\u0000"); if (n >= 4 && c !== common[g] && t / n >= 0.7) startClasses.add(k); }

  const rawLv = lines.map((l) => headingLevel(l, bsz));
  const N = lines.length;
  for (let i = 0; i < N - 1; i++) {
    const l = lines[i], nx = lines[i + 1];
    if (rawLv[i] && !nx.blank && /^\p{Ll}/u.test(nx.text) && !TERMINAL.test(l.text)) { rawLv[i] = 0; l.size = nx.size; }
  }
  for (let i = 0; i < N;) {
    if ((rawLv[i] === 1 || rawLv[i] === 2) && !HEADING_SIZE[lines[i].tag]) {
      let j = i;
      while (j + 1 < N && (rawLv[j + 1] === 1 || rawLv[j + 1] === 2) && !lines[j + 1].blank && Math.abs(lines[j + 1].size - lines[i].size) < 0.05) j++;
      const run = j - i + 1;
      if (run > 3 || (run >= 2 && words(lines.slice(i, j + 1).map((l) => l.text).join(" ")).length > 30)) for (let k = i; k <= j; k++) rawLv[k] = -1;
      i = j + 1;
    } else i++;
  }
  const levels = lines.map((l, n) => {
    let lv = Math.max(rawLv[n], 0);
    if (lv === 3) {
      const before = n === 0 || lines[n - 1].blank;
      const after = n + 1 >= N || lines[n + 1].blank || [1, 2].includes(headingLevel(lines[n + 1], bsz));
      if (!(before && after)) lv = 0;
    }
    return lv;
  });

  const blocks = [];
  let cur = [], meta = null, curSize = 1.0;
  const flush = () => {
    if (cur.length) blocks.push({ type: meta.type, text: joinLines(cur, vocab), src: meta.src, ids: meta.ids, level: meta.level });
    cur = []; meta = null;
  };
  prev = null;
  lines.forEach((l, n) => {
    if (l.blank) { if (meta && meta.type !== "heading") flush(); prev = null; return; }
    const lvl = levels[n];
    const isQuote = (group(l) === "small" || l.tag === "blockquote") && !lvl;
    const type = lvl ? "heading" : isQuote ? "quote" : "para";
    let nb = false;
    if (!meta) nb = true;
    else if (type !== meta.type || l.src !== meta.src) nb = true;
    else if (type === "heading") {
      const ws = cur[cur.length - 1].split(/[\s—–-]+/).filter(Boolean);
      const lastWord = ws.length ? ws[ws.length - 1] : "";
      const wrapped = prev !== null || /^\p{Ll}/u.test(lastWord) || /[—–]$/.test(cur[cur.length - 1]);
      nb = lvl !== meta.level || Math.abs(l.size - curSize) > 0.05 || !wrapped || TERMINAL.test(cur[cur.length - 1]) || cur.length >= 3;
    } else if (l.bold > 0.9 && prev && prev.bold > 0.9) nb = false;
    else if (startClasses.has(group(l) + "\u0000" + l.cls)) nb = true;
    else if (prev === null) nb = true;
    if (nb) { flush(); meta = { type, src: l.src, ids: [...l.ids], level: lvl }; curSize = l.size; }
    else meta.ids.push(...l.ids);
    cur.push(l.text);
    prev = l;
  });
  flush();
  return blocks;
}

function rebuildNormal(lines) {
  const bsz = bodySize(lines);
  return lines.filter((l) => !l.blank).map((l) => {
    const lvl = headingLevel(l, bsz);
    return { type: lvl ? "heading" : l.tag === "blockquote" ? "quote" : "para", text: cleanText(l.text), src: l.src, ids: [...l.ids], level: lvl };
  });
}

function repairSplits(blocks, vocab) {
  const out = [];
  for (const b of blocks) {
    const p = out[out.length - 1];
    if (p && p.type === b.type && b.type !== "heading" && p.src === b.src && !TERMINAL.test(p.text)
      && !/[—”"]$/.test(p.text) && /^\p{Ll}/u.test(b.text)) {
      p.text = joinLines([p.text, b.text], vocab); p.ids.push(...b.ids); continue;
    }
    out.push(b);
  }
  return out;
}

// ------------------------------------------------------------------ package
const normPath = (p) => { const out = []; for (const s of p.split("/")) { if (s === "..") out.pop(); else if (s && s !== ".") out.push(s); } return out.join("/"); };
const dirname = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const resolve = (base, href) => normPath((dirname(base) ? dirname(base) + "/" : "") + decodeURIComponent(href.split("#")[0]));
const byLocal = (root, name) => [...root.querySelectorAll("*")].filter((e) => tag(e) === name.toLowerCase());
const textOf = (el, sep = "") => {
  const parts = []; const w = (n) => { for (const c of n.childNodes) { if (c.nodeType === 3) parts.push(c.nodeValue); else if (c.nodeType === 1) w(c); } };
  w(el); return parts.join(sep).replace(/\s+/g, " ").trim();
};

export const EXCLUDE_TITLES = /^\s*(index|contents|table of contents|copyright|also by|praise for|other books|about the (author|publisher)|notes?|endnotes|bibliography|references|cover|title page)\b/i;

export async function parseEpub(zip, DOMParserImpl = globalThis.DOMParser) {
  const dp = new DOMParserImpl();
  const read = async (name) => { const f = zip.file(name); if (!f) throw new Error("missing " + name); return f.async("string"); };
  const readBin = async (name) => { const f = zip.file(name); return f ? f.async("uint8array") : null; };
  const xml = (s) => dp.parseFromString(s, "text/xml");
  const html = (s) => dp.parseFromString(s, "text/html");

  const container = xml(await read("META-INF/container.xml"));
  const opfPath = byLocal(container, "rootfile")[0].getAttribute("full-path");
  const opf = xml(await read(opfPath));
  const manifest = new Map();
  for (const it of byLocal(opf, "item")) if (it.getAttribute("id") && it.getAttribute("href")) manifest.set(it.getAttribute("id"), it);
  const spine = byLocal(opf, "itemref").map((r) => manifest.get(r.getAttribute("idref"))).filter(Boolean);
  const attr = (el, a) => el.getAttribute(a) || "";

  const titleEl = byLocal(opf, "title")[0];
  const title = titleEl ? textOf(titleEl) : "Untitled";
  let author = byLocal(opf, "creator").map((c) => textOf(c)).find((c) => c && !["unknown", "anonymous"].includes(c.toLowerCase())) || "";

  // cover
  let cover = null, coverExt = "jpg", cid = null;
  const metaCover = byLocal(opf, "meta").find((m) => attr(m, "name") === "cover");
  if (metaCover && manifest.has(attr(metaCover, "content"))) cid = attr(metaCover, "content");
  if (!cid) for (const [k, i] of manifest) if (attr(i, "properties").includes("cover-image")) { cid = k; break; }
  if (!cid) for (const [k, i] of manifest) if ((k + attr(i, "href")).toLowerCase().includes("cover") && attr(i, "media-type").startsWith("image/")) { cid = k; break; }
  if (cid) { const p = resolve(opfPath, attr(manifest.get(cid), "href")); cover = await readBin(p); coverExt = p.split(".").pop().toLowerCase(); }

  const css = {};
  for (const i of manifest.values()) if (attr(i, "media-type") === "text/css") { try { parseCss(await read(resolve(opfPath, attr(i, "href"))), css); } catch (_) {} }

  const lines = [], rawLetters = [], spineFiles = [];
  let generator = "";
  for (const item of spine) {
    if (!attr(item, "media-type").includes("html")) continue;
    const fpath = resolve(opfPath, attr(item, "href"));
    let raw;
    try { raw = await read(fpath); } catch (_) { continue; }
    spineFiles.push(fpath);
    const doc = html(raw);
    for (const g of doc.querySelectorAll("meta[name=generator]")) generator += " " + (g.getAttribute("content") || "");
    for (const st of doc.querySelectorAll("style")) parseCss(st.textContent, css);
    const fl = extractLines(doc, css, fpath);
    lines.push(...fl);
    rawLetters.push(letters(fl.map((l) => l.text).join(" ")));
  }
  const reflowed = isReflow(lines, generator);

  if (reflowed) {
    const items = spine.filter((i) => attr(i, "media-type").includes("html") && !attr(i, "href").toLowerCase().includes("titlepage")).slice(0, 2);
    for (const item of items) {
      const fpath = resolve(opfPath, attr(item, "href"));
      let doc; try { doc = html(await read(fpath)); } catch (_) { continue; }
      const img = doc.querySelector("img") || doc.querySelector("image");
      const src = img && (img.getAttribute("src") || img.getAttribute("xlink:href") || img.getAttribute("href"));
      const data = src ? await readBin(resolve(fpath, src)) : null;
      if (data && data.length > 40000) { cover = data; coverExt = src.split(".").pop().toLowerCase(); break; }
    }
  }

  const vocab = vocabFromLines(lines.filter((l) => !l.blank).map((l) => l.text));
  let blocks = reflowed ? rebuildReflow(lines, vocab) : rebuildNormal(lines);
  for (const b of blocks) if (b.type !== "heading") b.text = fixDropCap(b.text, vocab);
  blocks = blocks.filter((b) => b.text.trim());
  if (reflowed) blocks = repairSplits(blocks, vocab);

  // chapters from the table of contents
  const firstOfFile = new Map(), idTo = new Map();
  blocks.forEach((b, i) => { if (!firstOfFile.has(b.src)) firstOfFile.set(b.src, i); for (const id of b.ids) { const k = b.src + "#" + id; if (!idTo.has(k)) idTo.set(k, i); } });
  const fileOrder = new Map(spineFiles.map((f, n) => [f, n]));
  const fileStart = (f) => {
    if (firstOfFile.has(f)) return firstOfFile.get(f);
    const n = fileOrder.get(f); if (n === undefined) return null;
    for (const g of spineFiles.slice(n + 1)) if (firstOfFile.has(g)) return firstOfFile.get(g);
    return null;
  };
  const entries = await tocEntries(zip, opfPath, manifest, read, xml, html);
  let chapters = [], last = -1;
  for (const [t, f, frag] of entries) {
    if ((t.match(LETTERS) || []).length < 3) continue;
    let pos = frag ? idTo.get(f + "#" + frag) : undefined;
    if (pos === undefined || pos === null) pos = fileStart(f);
    if (pos === null || pos === undefined || pos <= last) continue;
    chapters.push({ title: t, start: pos }); last = pos;
  }
  if (chapters.length < 2) chapters = chaptersFromHeadings(blocks);
  if (chapters.length) {
    const lastStart = chapters[chapters.length - 1].start;
    const lastFileN = fileOrder.get(blocks[lastStart].src) || 0;
    const seen = new Set();
    for (let i = lastStart + 1; i < blocks.length; i++) {
      const b = blocks[i];
      if (seen.has(b.src) || (fileOrder.get(b.src) || 0) <= lastFileN) continue;
      seen.add(b.src);
      if (firstOfFile.get(b.src) === i && b.type === "heading") chapters.push({ title: isUpper(b.text) ? pyTitle(b.text) : b.text, start: i });
    }
  }
  if (chapters.length && chapters[0].start > 0) chapters.unshift({ title: "Front matter", start: 0 });
  if (!chapters.length) chapters = [{ title, start: 0 }];
  let afterIndex = false;
  for (const c of chapters) {
    const ex = c.title === "Front matter" || EXCLUDE_TITLES.test(c.title) || afterIndex;
    if (/^\s*index\b/i.test(c.title)) afterIndex = true;
    c.included = !ex;
  }
  if (!author) author = authorFromFront(blocks.slice(0, chapters.length > 1 ? chapters[1].start : 30), title);
  return {
    title, author, cover, coverExt, reflowed, rawLetters: rawLetters.join(""),
    blocks: blocks.map((b) => ({ type: b.type, text: b.text, level: b.level })), chapters,
  };
}

async function tocEntries(zip, opfPath, manifest, read, xml, html) {
  const entries = [];
  const attr = (el, a) => el.getAttribute(a) || "";
  const items = [...manifest.values()];
  const navItem = items.find((i) => attr(i, "properties").split(/\s+/).includes("nav"));
  const ncxItem = items.find((i) => attr(i, "media-type") === "application/x-dtbncx+xml");
  if (ncxItem) {
    const path = resolve(opfPath, attr(ncxItem, "href"));
    const ncx = xml(await read(path));
    const navMap = byLocal(ncx, "navMap")[0];
    const walk = (node, depth) => {
      for (const np of [...node.children].filter((c) => tag(c) === "navpoint")) {
        const label = [...np.children].find((c) => tag(c) === "navlabel");
        const t = label ? textOf(label, " ") : "";
        const content = [...np.children].find((c) => tag(c) === "content");
        if (content && content.getAttribute("src")) {
          const src = content.getAttribute("src");
          entries.push([t, resolve(path, src), src.includes("#") ? src.split("#")[1] : "", depth]);
        }
        if (depth < 2) walk(np, depth + 1);
      }
    };
    if (navMap) walk(navMap, 1);
  } else if (navItem) {
    const path = resolve(opfPath, attr(navItem, "href"));
    const nav = html(await read(path));
    const toc = nav.querySelector('nav[epub\\:type="toc"]') || nav.querySelector("nav");
    const walk = (ol, depth) => {
      for (const li of [...ol.children].filter((c) => tag(c) === "li")) {
        const a = li.querySelector("a");
        if (a && a.getAttribute("href")) { const h = a.getAttribute("href"); entries.push([textOf(a, " "), resolve(path, h), h.includes("#") ? h.split("#")[1] : "", depth]); }
        const sub = li.querySelector("ol");
        if (sub && depth < 2) walk(sub, depth + 1);
      }
    };
    const ol = toc && toc.querySelector("ol");
    if (ol) walk(ol, 1);
  }
  let top = entries.filter((e) => e[3] === 1);
  if (top.length < 3) top = entries;
  return top.map(([t, f, fr]) => [t, f, fr]);
}

function chaptersFromHeadings(blocks) {
  const lv = blocks.filter((b) => b.type === "heading").map((b) => b.level);
  if (!lv.length) return [];
  const top = Math.min(...lv);
  return blocks.map((b, i) => [b, i]).filter(([b]) => b.type === "heading" && b.level === top).map(([b, i]) => ({ title: isUpper(b.text) ? pyTitle(b.text) : b.text, start: i }));
}

function authorFromFront(blocks, title) {
  const tw = new Set((title.toLowerCase().match(/\w+/g) || []));
  for (const b of blocks.slice(0, 40)) {
    const t = b.text.trim();
    const m = t.match(/^(?:by\s+)?([A-Z][\w.'-]+(?:\s+[A-Z][\w.'-]+){1,3})(?:,\s*[A-Z][A-Za-z. ,]{1,25})?$/);
    if (!m) continue;
    const name = m[1];
    const ws = name.toLowerCase().match(/\w+/g) || [];
    if (ws.some((w) => tw.has(w)) || (isUpper(name) && name.length > 30)) continue;
    if (["press", "publish", "edition", "updated", "expanded", "books", "copyright"].some((w) => name.toLowerCase().includes(w))) continue;
    return isUpper(name) ? pyTitle(name) : name;
  }
  return "";
}

// ------------------------------------------------------------------ TXT
const CHAPTER_RE = /^\s*((chapter|part|book|section)\s+([0-9ivxlcdm]+|[a-z-]+)\b.*|prologue|epilogue|introduction|preface|foreword|afterword|acknowledg?ments)\s*$/i;
export function parseTxt(text, filename) {
  text = text.replace(/\r\n?/g, "\n");
  const paras = text.split(/\n\s*\n/).filter((p) => p.trim());
  const vocab = vocabFromLines(paras.flatMap((p) => p.split("\n")));
  const blocks = paras.map((p) => {
    const pl = p.split("\n").map((l) => l.trim()).filter(Boolean);
    const j = joinLines(pl, vocab);
    const h = pl.length === 1 && j.length < 90 && (CHAPTER_RE.test(j) || (isUpper(j) && words(j).length <= 10));
    return { type: h ? "heading" : "para", text: j, level: h ? 1 : 0 };
  });
  const tt = (s) => (isUpper(s) ? pyTitle(s) : s);
  let chapters = blocks.map((b, i) => [b, i]).filter(([b]) => b.type === "heading" && CHAPTER_RE.test(b.text)).map(([b, i]) => ({ title: tt(b.text), start: i }));
  if (!chapters.length) chapters = blocks.map((b, i) => [b, i]).filter(([b]) => b.type === "heading").map(([b, i]) => ({ title: tt(b.text), start: i }));
  if (chapters.length && chapters[0].start > 0) chapters.unshift({ title: "Opening", start: 0 });
  if (!chapters.length) chapters = [{ title: "Full text", start: 0 }];
  for (const c of chapters) c.included = !EXCLUDE_TITLES.test(c.title);
  const name = filename.replace(/\.[^.]+$/, "");
  const m = name.match(/(.+?)\s+-\s+(.+)/);
  return { title: (m ? m[1] : name).trim(), author: m ? m[2].trim() : "", cover: null, coverExt: "jpg", reflowed: false,
    rawLetters: letters(text), blocks, chapters };
}

export const blockLetters = (blocks) => letters(blocks.map((b) => b.text).join(" "));

// ================================================================== speech
const NUM = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const ORD = new Map(NUM.map((w, i) => [w, i]));
TENS.forEach((t, i) => { if (t !== "_") ORD.set(t, i * 10); });

function sayNumber(n) {
  if (n < 20) return NUM[n];
  if (n < 100) { const t = Math.floor(n / 10), u = n % 10; return TENS[t] + (u ? "-" + NUM[u] : ""); }
  if (n < 1000) { const h = Math.floor(n / 100), r = n % 100; return NUM[h] + " hundred" + (r ? " " + sayNumber(r) : ""); }
  const th = Math.floor(n / 1000), r = n % 1000; return sayNumber(th) + " thousand" + (r ? " " + sayNumber(r) : "");
}
function sayYear(y) {
  if (y >= 2000 && y <= 2009) return "two thousand" + (y > 2000 ? " " + NUM[y - 2000] : "");
  const hi = Math.floor(y / 100), lo = y % 100;
  if (lo === 0) return sayNumber(hi) + " hundred";
  if (lo < 10) return sayNumber(hi) + " oh " + NUM[lo];
  return sayNumber(hi) + " " + sayNumber(lo);
}
function decade(m, y) {
  y = parseInt(y, 10); const hi = Math.floor(y / 100), lo = y % 100;
  return lo ? sayNumber(hi) + " " + sayNumber(lo).replace(/y$/, "ies") : sayNumber(hi) + " hundreds";
}
const ABBREV = [
  [/\bDr\.(?=\s+[A-Z])/g, "Doctor"], [/\bDrs\.(?=\s+[A-Z])/g, "Doctors"], [/\bMr\.(?=\s+[A-Z])/g, "Mister"],
  [/\bMrs\.(?=\s+[A-Z])/g, "Missus"], [/\bMs\.(?=\s+[A-Z])/g, "Miz"], [/\bSt\.(?=\s+[A-Z])/g, "Saint"],
  [/\bProf\.(?=\s+[A-Z])/g, "Professor"], [/\bGen\.(?=\s+[A-Z])/g, "General"], [/\bSen\.(?=\s+[A-Z])/g, "Senator"],
  [/\bRev\.(?=\s+[A-Z])/g, "Reverend"], [/\bJr\./g, "Junior"], [/\bSr\./g, "Senior"], [/\bvs\./g, "versus"],
  [/\bviz\./g, "namely"], [/\bcf\./g, "compare"], [/\be\.g\.,?/g, "for example,"], [/\bi\.e\.,?/g, "that is,"],
  [/\bet al\./g, "and others"], [/\betc\.(?=\s+[a-z])/g, "et cetera"], [/\betc\./g, "et cetera."],
  [/\bNo\.\s?(?=\d)/g, "number "], [/\bpp?\.\s?(?=\d)/g, "page "], [/\bca\.\s?(?=\d)/g, "circa "],
  [/\ba\.m\./g, "A M"], [/\bp\.m\./g, "P M"],
];

export function toSpeech(text) {
  let s = text.replace(/[*†‡]/g, "");
  s = s.replace(/\s*[▪•●◦■]\s*(.)/g, (m, ch, off, str) => (!str.slice(0, off).trim() ? ch : (/\p{Lu}/u.test(ch) ? ". " : ", ") + ch));
  s = s.replace(/\.\s*\.(?!\.)/g, ".");
  for (const [re, rep] of ABBREV) s = s.replace(re, rep);
  s = s.replace(/\b((?:[A-Z]\.){2,})/g, (m, g) => g.replace(/\./g, "").split("").join(" ") + " ");
  s = s.replace(/\b(1[1-9]\d0|20[0-9]0)['’]?s\b/g, decade);
  s = s.replace(/(?<![\d,.$£€])\b(1[1-9]\d\d|20\d\d)\b(?![\d,]|\.\d|%)/g, (m, y) => sayYear(parseInt(y, 10)));
  s = s.replace(/\b([\w-]+)\.(com|org|net|edu|gov|io)\b/g, "$1 dot $2");
  s = s.replace(/\b[\w.]+@([\w-]+)/g, (m) => m.replace("@", " at "));
  s = s.replace(/&/g, " and ");
  s = s.replace(/\[(.*?)\]/g, "($1)");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/ +([,.;:!?])/g, "$1");
  return s;
}

export function headingSpeech(text, first) {
  let t = text.replace(/\s+/g, " ").trim();
  const word = t.toLowerCase().replace(/^[.:]+|[.:]+$/g, "");
  if (first) {
    const m = word.match(/^(?:chapter\s+)?(\d{1,3}|[a-z-]+(?:\s[a-z-]+)?)$/);
    if (m) {
      const w = m[1];
      if (/^\d+$/.test(w)) return `Chapter ${sayNumber(parseInt(w, 10))}.`;
      const parts = w.replace(/-/g, " ").split(" ").filter(Boolean);
      if (parts.length && parts.every((p) => ORD.has(p))) return `Chapter ${pyTitle(w.replace(/-/g, " "))}.`;
    }
  }
  const up = (t.match(/\p{Lu}/gu) || []).length, al = (t.match(/\p{L}/gu) || []).length;
  if (isUpper(t) || up > 0.7 * al) { t = t.toLowerCase(); t = t.slice(0, 1).toUpperCase() + t.slice(1); t = t.replace(/\bi\b/g, "I"); }
  t = toSpeech(t);
  if (!/[.!?…]$/.test(t)) t = t.replace(/[:;,]+$/, "") + ".";
  return t;
}

const SENT_SPLIT = /(?<=[.!?…])(["'”’)\]]*)\s+(?=["'“‘(\[]*[A-Z0-9])/g;
const SOFT_MAX = 300, HARD_MAX = 380;
export const PAUSE = { sentence: 380, clause: 160, paragraph: 750, before_heading: 1300, after_subheading: 750,
  chapter_label: 650, chapter_title: 1900, book_intro: 2200, chapter_end: 1800 };

function splitSentences(s) {
  const parts = []; let last = 0;
  for (const m of s.matchAll(SENT_SPLIT)) { parts.push(s.slice(last, m.index) + m[1]); last = m.index + m[0].length; }
  parts.push(s.slice(last));
  return parts.map((p) => p.trim()).filter(Boolean);
}
function splitLong(sentence) {
  if (sentence.length <= HARD_MAX) return [sentence];
  const out = []; let cur = "";
  for (const piece of sentence.split(/(?<=[,;:—–])\s*/)) {
    if (cur && cur.length + piece.length + 1 > SOFT_MAX) { out.push(cur.trim()); cur = piece; }
    else cur = cur && !/[—–]$/.test(cur) ? cur + " " + piece : cur + piece;
  }
  if (cur.trim()) out.push(cur.trim());
  const fin = [];
  for (let p of out) {
    while (p.length > HARD_MAX) {
      let cut = p.lastIndexOf(" ", SOFT_MAX - 1);
      cut = cut > 50 ? cut : SOFT_MAX;
      fin.push(p.slice(0, cut).trim()); p = p.slice(cut).trim();
    }
    fin.push(p);
  }
  return fin;
}
function chunkBlock(sp) {
  const sents = [];
  for (const s of splitSentences(sp)) { const pcs = splitLong(s); pcs.forEach((p, i) => sents.push([p, i < pcs.length - 1 ? "clause" : "sentence"])); }
  const chunks = []; let cur = "", cj = "sentence";
  for (const [t, j] of sents) {
    if (cur && (cur.length + 1 + t.length > SOFT_MAX || cj === "clause")) { chunks.push([cur, cj]); cur = t; }
    else cur = cur ? cur + " " + t : t;
    cj = j;
  }
  if (cur) chunks.push([cur, cj]);
  return chunks;
}

export function planChapter(blocks, start, end, intro = null) {
  const u = [];
  if (intro) u.push({ text: intro, block: -1, pause: PAUSE.book_intro, kind: "intro" });
  let leading = true, nLead = 0;
  for (let bi = start; bi < end; bi++) {
    const b = blocks[bi];
    if (b.skip) continue;
    if (b.type === "heading") {
      if (leading) { u.push({ text: headingSpeech(b.text, nLead === 0), block: bi, pause: PAUSE.chapter_label, kind: "heading" }); nLead++; }
      else {
        if (u.length) u[u.length - 1].pause = Math.max(u[u.length - 1].pause, PAUSE.before_heading);
        u.push({ text: headingSpeech(b.text, false), block: bi, pause: PAUSE.after_subheading, kind: "heading" });
      }
      continue;
    }
    if (leading) { if (nLead && u.length) u[u.length - 1].pause = PAUSE.chapter_title; leading = false; }
    const sp = toSpeech(b.text);
    if (!sp) continue;
    const ch = chunkBlock(sp);
    ch.forEach(([t, j], i) => u.push({ text: t, block: bi, pause: i === ch.length - 1 ? PAUSE.paragraph : PAUSE[j], kind: b.type }));
  }
  if (u.length) u[u.length - 1].pause = PAUSE.chapter_end;
  return u;
}

export function verifyPlan(blocks, start, end, u) {
  const problems = [], by = new Map(), order = [];
  const norm = (s) => s.replace(/\s+/g, "");
  for (const x of u) { if (x.block < 0) continue; if (!by.has(x.block)) { order.push(x.block); by.set(x.block, []); } by.get(x.block).push(x.text); }
  const expected = [];
  for (let i = start; i < end; i++) if (!blocks[i].skip && blocks[i].text.trim()) expected.push(i);
  if (order.join() !== expected.join()) problems.push("paragraph coverage mismatch");
  for (const bi of order) {
    if (blocks[bi].type === "heading") continue;
    if (norm(by.get(bi).join(" ")) !== norm(toSpeech(blocks[bi].text))) problems.push(`paragraph ${bi} not fully covered`);
  }
  return problems;
}

export function bookIntro(book) {
  const t = (book.title || "").replace(/\s*\((.*?)\)\s*/g, ", $1").replace(/^[,\s]+|[,\s]+$/g, "");
  return book.author ? `${t}. Written by ${book.author}.` : `${t}.`;
}
