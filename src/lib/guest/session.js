// Which event a guest is at, and their guest token.
//
// Guests arrive from the venue QR code: /?e=<event>&token=<token>. The token is the
// guest's key to the event's API (sent as the x-guest-token header). We remember it
// per event in localStorage, so a refresh or a link without it still works, and take
// it out of the address bar so a casual screenshot or copied link doesn't share it.
//
// Browser-only: these pages turn off server rendering (src/routes/(guest)/+layout.js).

const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const set = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const tokenKey = (event) => `seating.token.${event || "_default"}`;

/**
 * Read the event and token for this page.
 * @param {URL} url  the page's URL (page.url from $app/state)
 * @returns {{ event: string, token: string, urlWithoutToken: URL | null }}
 *   urlWithoutToken: set when the token was in the URL; the caller replaces the address with it.
 */
export function readSession(url) {
  const event = url.searchParams.get("e") || "";
  const fromUrl = url.searchParams.get("token");
  if (fromUrl) {
    set(tokenKey(event), fromUrl);
    const clean = new URL(url);
    clean.searchParams.delete("token");
    return { event, token: fromUrl, urlWithoutToken: clean };
  }
  return { event, token: get(tokenKey(event)) || "", urlWithoutToken: null };
}

/** The token stopped working (rotated by the hosts): forget it. */
export function forgetToken(event) {
  try { localStorage.removeItem(tokenKey(event)); } catch {}
}

/** Remember the last event opened, for pages opened without ?e= (camera from the home screen). */
export function rememberEvent(event) { set("seating.lastEvent", event); }

/**
 * fetch() for the guest API: adds the token, returns the parsed JSON.
 * Throws GuestLocked on 403 (bad or old token), Error on other failures.
 */
export class GuestLocked extends Error {}
export async function guestApi(path, token, init = {}) {
  const res = await fetch(path, { ...init, headers: { ...init.headers, "x-guest-token": token } });
  if (res.status === 403) throw new GuestLocked("token refused");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
