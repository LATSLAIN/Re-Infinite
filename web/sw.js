// Re:Zero INFINITY Story Viewer — service worker (app shell offline cache).
// Media under .../assets/ is intentionally NOT cached (large, user-extracted).
// Paths are relative so the same worker works at / (local) and /viewer/ (Pages).
const CACHE = "re0-story-shell-v9";
const SHELL = [
  "./", "./styles.css", "./js/app.js", "./js/player.js",
  "./data/beats.json", "./data/chapters.json", "./data/assets.json",
  "./data/version.json",
  "./data/i18n/zh.json", "./data/i18n/en.json", "./data/i18n/jp.json",
  "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes("/assets/")) return; // user media: network only
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if (res && res.ok) {
        const ct = res.headers.get("content-type") || "";
        if (!ct.startsWith("audio/")) cache.put(req, res.clone());
      }
      return res;
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === "navigate") {
        const shell = await cache.match("./");
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
