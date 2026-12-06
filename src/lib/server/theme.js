// The event's chosen theme: which pack and an optional accent color. The packs and the
// rules for applying them are in static/shared/themes.js; this file only stores the choice.
//
//   GET /api/admin/theme?e=   -> {theme, accent}
//   PUT /api/admin/theme?e=   {theme, accent} -> the same, saved
import { json } from "./util.js";
import { cleanThemeChoice, DEFAULT_THEME, THEMES } from "#shared/themes.js";

/** {theme, accent} from an events row (theme, theme_accent columns). */
export const themeOf = (row) => ({
  theme: THEMES[row?.theme] ? row.theme : DEFAULT_THEME,
  accent: row?.theme_accent ?? null,
});

export async function getTheme(db, event) {
  return themeOf(await db.prepare("SELECT theme, theme_accent FROM events WHERE event = ?1").bind(event).first());
}

export async function putTheme(request, db, event) {
  const { choice, error } = cleanThemeChoice(await request.json().catch(() => null));
  if (error) return json({ error }, 400);
  const r = await db.prepare("UPDATE events SET theme = ?2, theme_accent = ?3 WHERE event = ?1")
    .bind(event, choice.theme === DEFAULT_THEME ? null : choice.theme, choice.accent).run();
  if (!r.meta.changes) return json({ error: "Name the event first (Event details)." }, 400);
  return json(await getTheme(db, event));
}
