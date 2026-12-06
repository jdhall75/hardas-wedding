// Themes: one definition of an event's look, used everywhere the guest sees it.
//
//   guest pages -> themeVars(): CSS variables set on the page (src/lib/guest/theme.svelte.js)
//   email       -> emailStyle(): inline-style values with email-safe fonts (src/lib/server/email.js)
//   print       -> (planned) the same tokens as print CSS
//
// THE RULE: nothing that guests see hardcodes a color, font or image. It reads the theme.
// Need a style value the theme lacks? Add a token here, to every pack, rather than a literal.
//
// Shared (static/shared) so the server, the guest pages and the admin all apply the same
// rules. Pure: no DOM, no D1.

/** Colors every pack defines. paper = page background, card = raised panels, accent = buttons
 *  and small caps, ink = body text, muted = quiet detail, line = borders. */
export const COLOR_TOKENS = ["paper", "paperDeep", "card", "accent", "ink", "muted", "line"];

const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

/**
 * The packs. fonts.script is the display face ("Kindly reply", names); fonts.serif is the body.
 * Both are web (CSS) stacks. fonts.email* are what email clients can show: they mostly ignore web
 * fonts, so these are system fonts. imagery: blooms = the watercolor corner art on guest pages;
 * emailHeader = an absolute-able path to a header image in email (none yet: the art we have is
 * too heavy for an inbox; a pack with a light one sets it).
 */
export const THEMES = {
  forest: {
    name: "Forest & Cream",
    about: "Deep green on warm cream, with script lettering and watercolor leaves.",
    colors: { paper: "#f6f1e7", paperDeep: "#ede5d3", card: "#fbf8f1", accent: "#2f4a34", ink: "#1f3324", muted: "#7d9474", line: "#d8cfbb" },
    fonts: {
      script: '"Pinyon Script", "Snell Roundhand", "Edwardian Script ITC", cursive',
      serif: '"Cormorant Garamond", "Cormorant", Garamond, Georgia, serif',
      emailDisplay: "Georgia, 'Times New Roman', serif",
      emailBody: "Georgia, 'Times New Roman', serif",
    },
    imagery: { blooms: true, emailHeader: null },
  },
  blush: {
    name: "Blush & Rose",
    about: "Dusty rose and soft pink with the same script lettering. Quiet, no artwork.",
    colors: { paper: "#fbf1ef", paperDeep: "#f3dedb", card: "#fff8f6", accent: "#8a3b4a", ink: "#4a1f28", muted: "#b07a82", line: "#e6cfca" },
    fonts: {
      script: '"Pinyon Script", "Snell Roundhand", "Edwardian Script ITC", cursive',
      serif: '"Cormorant Garamond", "Cormorant", Garamond, Georgia, serif',
      emailDisplay: "Georgia, 'Times New Roman', serif",
      emailBody: "Georgia, 'Times New Roman', serif",
    },
    imagery: { blooms: false, emailHeader: null },
  },
  modern: {
    name: "Modern Slate",
    about: "Cool grey and navy in a clean sans-serif. Nothing decorative.",
    colors: { paper: "#f4f5f7", paperDeep: "#e6e8ec", card: "#ffffff", accent: "#1f3a5f", ink: "#14202e", muted: "#6b7a8c", line: "#d3d8df" },
    fonts: { script: SANS, serif: SANS, emailDisplay: "Helvetica, Arial, sans-serif", emailBody: "Helvetica, Arial, sans-serif" },
    imagery: { blooms: false, emailHeader: null },
  },
};

export const DEFAULT_THEME = "forest";

// ---- color math (for checking an accent the hosts pick is readable) ----

const HEX = /^#[0-9a-f]{6}$/;
const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** WCAG contrast ratio of two #rrggbb colors (1 to 21). */
export function contrast(a, b) {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The hosts' choice from the admin: {theme, accent}. The accent is used as button color
 * (white text on it) and as small text on the page, so it has to read well on both.
 * @returns {{choice: {theme: string, accent: string|null}} | {error: string}}
 */
export function cleanThemeChoice(body) {
  const id = body?.theme == null || body.theme === "" ? DEFAULT_THEME : String(body.theme);
  if (!THEMES[id]) return { error: "Pick one of the listed themes." };
  const raw = String(body?.accent ?? "").trim().toLowerCase();
  if (!raw) return { choice: { theme: id, accent: null } };
  if (!HEX.test(raw)) return { error: "The accent color should look like #2f4a34." };
  const paper = THEMES[id].colors.paper;
  if (contrast(raw, "#ffffff") < 4.5 || contrast(raw, paper) < 4.5) {
    return { error: "That accent is too light to read on the page and on buttons. Pick a darker one." };
  }
  return { choice: { theme: id, accent: raw } };
}

/**
 * A pack with the event's accent applied. Unknown or missing ids give the default pack,
 * so an old link or a retired theme never breaks a page.
 * @returns {{id: string, name: string, colors: object, fonts: object, imagery: object}}
 */
export function resolveTheme(id, accent = null) {
  const key = THEMES[id] ? id : DEFAULT_THEME;
  const pack = THEMES[key];
  const colors = { ...pack.colors, ...(accent && HEX.test(accent) ? { accent } : {}) };
  return { id: key, name: pack.name, colors, fonts: pack.fonts, imagery: pack.imagery };
}

/** The CSS variables styles.css defines, for a resolved theme (guest pages set these). */
export function themeVars(t) {
  const c = t.colors;
  return {
    "--cream": c.paper, "--cream-deep": c.paperDeep, "--card": c.card,
    "--forest": c.accent, "--forest-ink": c.ink, "--sage": c.muted, "--line": c.line,
    "--script": t.fonts.script, "--serif": t.fonts.serif,
  };
}

/** What email needs from a resolved theme: colors and system fonts, nothing a client will drop. */
export function emailStyle(t) {
  const c = t.colors;
  return {
    paper: c.paper, card: c.card, ink: c.ink, accent: c.accent, muted: c.muted, line: c.line,
    display: t.fonts.emailDisplay, body: t.fonts.emailBody, header: t.imagery.emailHeader,
  };
}

/** The packs as the picker lists them. */
export const themeChoices = () =>
  Object.entries(THEMES).map(([id, p]) => ({ id, name: p.name, about: p.about, colors: p.colors, fonts: p.fonts }));
