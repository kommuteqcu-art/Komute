// Komute service worker: lets the website and the Android app open and work without internet.
// - the page, its scripts, styles, route data and fonts are saved the first time you are online
// - map pieces you looked at (or saved with "Save map for offline") stay on the device
// - the server is still asked first for everything that changes (plans, search, sign-in)
const V = new URL(self.location.href).searchParams.get("v") || "0";
const SHELL = "komute-shell-" + V, TILES = "komute-tiles", DATA = "komute-data";
const EXTRA = ["/", "/js/offline/plan-core.js", "/js/offline/transit.js", "/manifest.webmanifest", "/assets/favicon.svg",
  "/assets/logo-full.png", "/assets/logo-icon.png", "/assets/icon-192.png", "/assets/icon-512.png", "/assets/qcu-seal.webp", "/assets/google-signin.png"];
const THIRD = ["cdn.jsdelivr.net", "unpkg.com", "fonts.googleapis.com", "fonts.gstatic.com"];
const MAPHOSTS = ["tiles.openfreemap.org", "server.arcgisonline.com"];
const JSON_API = ["/api/qc-boundary", "/api/map-config", "/api/transit-points"];

async function put(cache, url) {
  try {
    let res;
    try { res = await fetch(new Request(url, { cache: "reload" })); } catch { res = await fetch(new Request(url, { mode: "no-cors" })); }
    if (res && (res.ok || res.type === "opaque")) { await cache.put(url, res.clone()); return res; }
  } catch { /* skip this file */ }
  return null;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    const home = await put(cache, "/");
    const urls = new Set(EXTRA);
    if (home) {
      const html = await home.clone().text();
      for (const m of html.matchAll(/<(script|link|img)\b[^>]*>/gi)) {
        const tag = m[0];
        const attr = /\b(?:src|href)="([^"]+)"/i.exec(tag);
        if (!attr) continue;
        if (/^<link/i.test(tag) && !/rel="(?:stylesheet|icon|apple-touch-icon|manifest)"/i.test(tag)) continue;
        if (/^(?:#|mailto:|tel:|data:|komute:|javascript:)/i.test(attr[1])) continue;
        const u = new URL(attr[1].replace(/&amp;/g, "&"), self.location.origin + "/");
        if (u.origin === self.location.origin || THIRD.includes(u.hostname)) urls.add(u.href);
      }
    }
    await Promise.all([...urls].filter((u) => u !== self.location.origin + "/" && u !== "/").map((u) => put(cache, u)));
    // fonts and icon files that the saved style sheets point to
    for (const u of urls) {
      if (!/\.css(\?|$)|fonts\.googleapis\.com/.test(u)) continue;
      const hit = await cache.match(u); if (!hit || hit.type === "opaque") continue;
      const css = await hit.text();
      const more = [...css.matchAll(/url\(([^)]+)\)/g)].map((x) => x[1].replace(/["']/g, "").trim()).filter((x) => !x.startsWith("data:"));
      await Promise.all(more.map((x) => put(cache, new URL(x, u).href)));
    }
    await caches.open(DATA);
    await put(await caches.open(DATA), "/api/qc-boundary");
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("komute-shell-") && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

async function trim(cacheName, max) {
  const cache = await caches.open(cacheName), keys = await cache.keys();
  if (keys.length > max) await Promise.all(keys.slice(0, keys.length - max + 200).map((k) => cache.delete(k)));
}

async function networkFirst(request, cacheName, ms, fallbackKey) {
  const cache = await caches.open(cacheName);
  try {
    const res = await Promise.race([fetch(request), new Promise((_, no) => setTimeout(() => no(new Error("slow")), ms))]);
    if (res && res.ok) cache.put(fallbackKey || request, res.clone());
    return res;
  } catch (e) {
    const hit = await cache.match(fallbackKey || request, { ignoreSearch: !!fallbackKey });
    if (hit) return hit;
    throw e;
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  const fresh = fetch(request).then((res) => { if (res && (res.ok || res.type === "opaque")) cache.put(request, res.clone()); return res; }).catch(() => null);
  if (hit) return hit;
  const res = await fresh;
  if (res) return res;
  return new Response("", { status: 504, statusText: "Offline" });
}

async function cacheFirst(request, cacheName, limit) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res && (res.ok || res.type === "opaque")) { cache.put(request, res.clone()); if (limit) trim(cacheName, limit); }
  return res;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith("/api/")) {
      if (JSON_API.includes(url.pathname)) event.respondWith(networkFirst(req, DATA, 8000, url.pathname));
      return;
    }
    if (url.pathname.startsWith("/downloads/") || url.pathname === "/auth/callback" || url.pathname === "/health" || url.pathname === "/sw.js") return;
    if (req.mode === "navigate") { event.respondWith(networkFirst(req, SHELL, 6000, url.pathname === "/" || url.pathname === "/index.html" ? "/" : undefined)); return; }
    event.respondWith(staleWhileRevalidate(req, SHELL));
    return;
  }
  if (MAPHOSTS.includes(url.hostname)) {
    if (url.pathname.startsWith("/styles/")) event.respondWith(staleWhileRevalidate(req, TILES));
    else event.respondWith(cacheFirst(req, TILES, 4000));
    return;
  }
  if (THIRD.includes(url.hostname)) event.respondWith(cacheFirst(req, SHELL));
});
