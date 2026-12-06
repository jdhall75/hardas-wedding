-- Themes: the hosts pick one look (colors, fonts, imagery) used on guest pages, email and,
-- later, print. The packs themselves live in code (static/shared/themes.js); the event stores
-- which one and an optional accent color.
ALTER TABLE events ADD COLUMN theme TEXT;          -- a theme id, NULL = the default ("forest")
ALTER TABLE events ADD COLUMN theme_accent TEXT;   -- '#rrggbb' replacing the pack's accent, or NULL
