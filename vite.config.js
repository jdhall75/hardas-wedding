// Build config for Hostlane (SvelteKit 3: the Kit config lives here, not in svelte.config.js).
//
// How the pieces fit:
//   - `sveltekit()` turns src/routes/ into pages and endpoints.
//   - `adapter()` packages the result as one Cloudflare Worker plus static assets,
//     using the Worker name, D1 and R2 bindings from wrangler.toml.
//   - Files in static/ are served as-is by Cloudflare's asset layer, before the
//     Worker runs. During the move, the old pages (share.html, camera.html, ...) live
//     there and keep working until each one is ported to a Svelte route.
import { defineConfig } from "vite";
import { sveltekit } from "@sveltejs/kit/vite";
import adapter from "@sveltejs/adapter-cloudflare";

export default defineConfig({
  plugins: [sveltekit({ adapter: adapter() })],
});
