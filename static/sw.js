// Service worker: makes the camera installable and keeps the app shell available
// on weak venue signal. API calls always go to the network (never cached).
//
// Cloudflare serves /x.html as a redirect to /x. A browser refuses to load a
// page from a cached *redirected* response, so this worker caches only the
// clean URLs and never hands a redirect back to a navigation.
const VERSION = "v42";
const SHELL = `shell-${VERSION}`;
const ASSETS = [
  "/camera", "/camera.css", "/camera.js", "/overlays.js", "/art/toast-glasses.webp", "/encoder.js", "/photos.js",
  "/share", "/share.js", "/exif.js", "/gallery.js", "/name-combo.js", "/name-combo.css", "/share.css", "/nav.css",
  "/", "/styles.css", "/event-info.js", "/seat-view.js", "/shared/seat-match.js", "/shared/event-text.js", "/slideshow.css",
  "/gallery", "/guest-gallery.js", "/sw-update.js",
  "/art/bloom/top-left-800.webp", "/art/bloom/bottom-right-800.webp",
  "/fonts/pinyon-script-latin-400-normal.woff2",
  "/fonts/cormorant-garamond-latin-400-normal.woff2",
  "/icons/icon-192.png", "/icons/icon-512.png", "/icons/favicon-64.png",
];

/** Copy a response so it no longer carries the redirected flag. */
async function clean(res) {
  if (!res || !res.redirected) return res;
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await Promise.all(ASSETS.map(async (path) => {
      try {
        const res = await fetch(path, { cache: "no-cache" });
        if (res.ok) await cache.put(path, await clean(res));
      } catch {}
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

/** /camera.html -> /camera, /index.html -> / (matches what Cloudflare serves). */
function canonical(pathname) {
  if (pathname === "/index.html") return "/";
  return pathname.endsWith(".html") ? pathname.slice(0, -5) : pathname;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  // Admin console: always straight from the network, page and files alike. It isn't used
  // offline, and a fresh page with yesterday's cached CSS shows the new parts unstyled.
  const from = req.referrer ? new URL(req.referrer).pathname : "";
  if (url.pathname.startsWith("/admin") || from.startsWith("/admin") || url.pathname.startsWith("/super") || from.startsWith("/super")) return;   // /super: the owner's settings

  // Pages: network first (always the latest deploy); cache only when offline.
  // Redirects pass straight through to the browser, never via the cache.
  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok && !res.redirected) {
          (await caches.open(SHELL)).put(canonical(url.pathname), res.clone());
        }
        return res;
      } catch {
        const cached = await (await caches.open(SHELL)).match(canonical(url.pathname));
        return (await clean(cached)) || new Response("You're offline. Reconnect and try again.", {
          status: 503, headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
    })());
    return;
  }

  // Static files: instant from cache, refreshed in the background.
  e.respondWith((async () => {
    const cache = await caches.open(SHELL);
    const cached = await cache.match(url.pathname);
    const network = fetch(req)
      .then(async (res) => {
        if (res.ok && res.type === "basic") await cache.put(url.pathname, await clean(res.clone()));
        return res;
      })
      .catch(() => null);
    return (await clean(cached)) || (await network) || new Response("", { status: 504 });
  })());
});
