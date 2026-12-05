// Service worker: makes the camera installable and keeps the app shell available
// on weak venue signal. API calls always go to the network (never cached).
const VERSION = "v3";
const SHELL = `shell-${VERSION}`;
const ASSETS = [
  "/camera.html", "/camera.css", "/camera.js", "/encoder.js",
  "/", "/index.html", "/styles.css", "/app.js",
  "/fonts/pinyon-script-latin-400-normal.woff2",
  "/fonts/cormorant-garamond-latin-400-normal.woff2",
  "/icons/icon-192.png", "/icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;

  // Stale-while-revalidate: instant from cache, refreshed in the background.
  // Pages are matched without their query (?e=&token=) so one cached copy serves every link.
  e.respondWith((async () => {
    const cache = await caches.open(SHELL);
    const cached = await cache.match(e.request, { ignoreSearch: true });
    const network = fetch(e.request)
      .then((res) => {
        if (res.ok && res.type === "basic") cache.put(url.pathname, res.clone());
        return res;
      })
      .catch(() => null);
    return cached || (await network) || new Response("Offline", { status: 503 });
  })());
});
