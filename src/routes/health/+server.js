// GET /health: a tiny SvelteKit endpoint, handy for checking a deploy is live
// (and SvelteKit needs at least one route to build while the pages are still static).
import { json } from "@sveltejs/kit";

export function GET() {
  return json({ ok: true, app: "hostlane" });
}
