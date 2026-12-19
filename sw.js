// Service worker: (1) keeps the app available offline, (2) adds the headers that make the page
// "cross-origin isolated", which lets the voice use several processor cores (GitHub Pages can't set them).
const CACHE = "pocket-audiobooks-v1";
const FILES = ["./", "index.html", "app.js", "app.css", "book.js", "audio.js", "tts-worker.js", "encoder-worker.js",
  "jszip.min.js", "lamejs.iife.js", "phonemizer.js", "ort.wasm.min.mjs", "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm", "vocab.json", "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith("pocket-audiobooks-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function isolate(resp) {
  if (!resp || resp.status === 0 || resp.type === "opaque") return resp;
  const h = new Headers(resp.headers);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "credentialless");
  h.set("Cross-Origin-Resource-Policy", "cross-origin");
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return; // voice files, fonts: straight to the network
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then((r) => { if (r.ok) cache.put(req, r.clone()).catch(() => {}); return r; });
    if (hit) { net.catch(() => {}); return isolate(hit); }   // instant and offline; refreshed in the background
    try { return isolate(await net); }
    catch (_) { return new Response("Offline", { status: 503 }); }
  })());
});
