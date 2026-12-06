// Admin: "Look". The hosts pick a theme (colors, fonts, artwork) and optionally an accent
// color; guest pages and emails use it (print will too). The packs and the rules are in
// static/shared/themes.js, loaded as a module so this page applies the same rules as the
// server: the sample below is built with the same themeVars() the guest pages use, and the
// accent is checked with the same cleanThemeChoice() the server enforces.
// Uses $, call from admin.html.
"use strict";

(async () => {
  const T = await import("/shared/themes.js");
  const form = $("look-form"), status = $("look-status"), list = $("look-options");
  const accentIn = $("look-accent"), accentNote = $("look-accent-note"), reset = $("look-accent-reset");
  const preview = $("look-preview"), save = $("look-save");
  let theme = T.DEFAULT_THEME;
  let accent = null;           // null = the theme's own accent

  /** The options: a radio per theme with its colors and a line about it. Built once. */
  function buildOptions() {
    for (const c of T.themeChoices()) {
      const label = document.createElement("label");
      label.className = "look-option";
      const radio = document.createElement("input");
      radio.type = "radio"; radio.name = "look-theme"; radio.value = c.id;
      const sw = document.createElement("span");
      sw.className = "look-swatch"; sw.setAttribute("aria-hidden", "true");
      for (const k of ["paper", "accent", "ink", "muted"]) {
        const dot = document.createElement("span"); dot.style.background = c.colors[k]; sw.append(dot);
      }
      const text = document.createElement("span");
      const name = document.createElement("strong"); name.textContent = c.name;
      const about = document.createElement("span"); about.className = "look-about"; about.textContent = c.about;
      text.append(name, about);
      label.append(radio, sw, text);
      list.append(label);
      radio.addEventListener("change", () => { theme = c.id; render(); });
    }
  }

  /** Redraws the sample, the accent control and the Save button for the current choice. */
  function render() {
    for (const r of list.querySelectorAll("input")) r.checked = r.value === theme;
    const { choice, error } = T.cleanThemeChoice({ theme, accent });
    const t = T.resolveTheme(theme, accent && !error ? accent : null);
    // the sample wears the theme exactly as a guest page would
    for (const [k, v] of Object.entries(T.themeVars(t))) preview.style.setProperty(k, v);
    preview.dataset.art = t.imagery.blooms ? "leaves" : "none";
    accentIn.value = accent ?? T.THEMES[theme].colors.accent;
    accentNote.textContent = error ?? (accent ? `Using ${accent} instead of ${T.THEMES[theme].name}'s own.` : "The theme's own accent.");
    accentNote.classList.toggle("bad", !!error);
    reset.hidden = !accent;
    save.disabled = !!error;
  }

  async function load() {
    status.textContent = "";
    if (!list.children.length) buildOptions();
    const j = await call("GET", "theme");
    if (!j) return;
    theme = j.theme; accent = j.accent;
    render();
  }

  accentIn.addEventListener("input", () => { accent = accentIn.value; render(); });
  reset.addEventListener("click", () => { accent = null; render(); accentIn.focus(); });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const j = await call("PUT", "theme", { theme, accent }, null, {}, { onError: (t) => (status.textContent = t) });
    if (!j) return;
    theme = j.theme; accent = j.accent; render();
    status.textContent = "Saved. Guest pages use it the next time they open, and emails from the next send.";
  });

  document.addEventListener("admin:event", load);
  // the page's first "admin:event" can fire before this module finished loading
  if (Admin.event) load();
})();
