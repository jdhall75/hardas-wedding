// Pick up a new deploy on the first open instead of the second.
// The service worker (sw.js) serves scripts from the phone's saved copy and fetches the
// new version in the background. When that new version takes over, this reloads the page
// once, but only when it can't interrupt anyone:
//   - in the first few seconds after the page opened, or
//   - when the app comes back to the front (switching apps, unlocking the phone),
// and never while the page says it's busy (window.appBusy(): a photo still saving,
// photos selected, a photo open).
"use strict";

(() => {
  if (!("serviceWorker" in navigator)) return;
  const sw = navigator.serviceWorker;
  const hadController = !!sw.controller;     // first visit: the page is already the latest
  const openedAt = Date.now();
  const FRESH_MS = 8000;
  let pending = false;

  const busy = () => { try { return !!window.appBusy?.(); } catch { return false; } };

  function reloadIfQuiet(reason) {
    if (!pending || busy()) return false;
    // Belt and braces: never reload twice for the same version
    try {
      const key = "sw.reloadedAt";
      if (Date.now() - Number(sessionStorage.getItem(key) || 0) < 30000) return false;
      sessionStorage.setItem(key, String(Date.now()));
    } catch {}
    console.info("new version, reloading:", reason);
    location.reload();
    return true;
  }

  sw.addEventListener("controllerchange", () => {
    if (!hadController) return;
    pending = true;
    // Still in the first few seconds: reload now (or as soon as a save finishes)
    const tryFresh = () => {
      if (reloadIfQuiet("fresh")) return;
      if (Date.now() - openedAt < FRESH_MS) setTimeout(tryFresh, 500);
    };
    if (Date.now() - openedAt < FRESH_MS) tryFresh();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    reloadIfQuiet("foreground");
    // Long-open pages (installed camera, kiosk tablets): look for a new deploy now
    sw.getRegistration().then((r) => r?.update()).catch(() => {});
  });

  sw.register("/sw.js").catch(() => {});
})();
