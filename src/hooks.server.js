// Server hooks: SvelteKit calls `handle` for every request that reaches the Worker
// (static files in static/ are answered by Cloudflare before we get here).
//
// The JSON API (/api/*) is still the hand-written router from before the move, in
// src/lib/server/api.js. We hand those requests straight to it, unchanged, so the
// API, its tests and the D1/R2 data behave exactly as they did. Pages can later
// call the same functions directly instead of going over HTTP.
import { env } from "cloudflare:workers"; // the bindings from wrangler.toml: DB, PHOTOS, secrets
// "#lib/..." is a Node subpath import (see "imports" in package.json) for src/lib/.
// SvelteKit 3 uses it in place of the older "$lib" alias.
import api from "#lib/server/api.js";

/** @type {import('@sveltejs/kit').Handle} */
export async function handle({ event, resolve }) {
  if (event.url.pathname.startsWith("/api/")) {
    return api.fetch(event.request, env);
  }
  return resolve(event); // everything else: SvelteKit's own pages
}
