// Shared form pieces for the admin editors (Manage guests, Invite list).
// Builds labelled inputs from a small spec so every editor looks and behaves the same.
// Classic script: sets window.AdminForm.
"use strict";

window.AdminForm = (() => {
  /**
   * Labelled inputs in a two-column grid (.guest-fields).
   * spec: [[key, label, options], ...] where options may have
   *   required, maxLength, wide (span both columns), list (datalist id), placeholder,
   *   type ("email", "tel", "number"), inputmode, autocapitalize, autocomplete, min, max,
   *   lines (a textarea, one value per line; read() returns an array).
   * values: the starting values by key (an array for `lines` fields).
   * prefix: makes the element ids unique ("gl-edit" -> "gl-edit-name").
   * Returns { box, read, inputs }.
   */
  function fields(spec, values = {}, prefix) {
    const box = document.createElement("div");
    box.className = "guest-fields";
    const inputs = {};
    for (const [key, label, opt = {}] of spec) {
      const wrap = document.createElement("div");
      if (opt.wide) wrap.className = "wide";
      const lab = document.createElement("label");
      lab.className = "caps";
      lab.htmlFor = `${prefix}-${key}`;
      lab.textContent = label;
      const input = document.createElement(opt.lines ? "textarea" : "input");
      input.id = `${prefix}-${key}`;
      if (opt.lines) { input.rows = opt.lines; input.value = (values[key] ?? []).join("\n"); }
      else { input.type = opt.type ?? "text"; input.value = values[key] ?? ""; }
      input.required = !!opt.required;
      if (opt.maxLength) input.maxLength = opt.maxLength;
      if (opt.placeholder) input.placeholder = opt.placeholder;
      if (opt.min !== undefined) input.min = opt.min;
      if (opt.max !== undefined) input.max = opt.max;
      if (opt.inputmode) input.inputMode = opt.inputmode;
      input.autocomplete = opt.autocomplete ?? "off";   // the host is typing other people's details, not their own
      input.spellcheck = false;
      if (opt.autocapitalize) input.setAttribute("autocapitalize", opt.autocapitalize);
      if (opt.list) input.setAttribute("list", opt.list);
      inputs[key] = input;
      wrap.append(lab, input);
      box.append(wrap);
    }
    const read = () => Object.fromEntries(spec.map(([key, , opt = {}]) => {
      const v = inputs[key].value;
      return [key, opt.lines ? v.split("\n").map((s) => s.trim()).filter(Boolean) : v.trim()];
    }));
    return { box, read, inputs };
  }

  /** A paragraph under a form for the server's reason when a save is refused. */
  function errorLine() {
    const p = document.createElement("p");
    p.className = "guest-err";
    p.setAttribute("role", "alert");
    return p;
  }

  function button(text, cls, type = "button") {
    const b = document.createElement("button");
    b.type = type; b.textContent = text;
    if (cls) b.className = cls;
    return b;
  }

  return { fields, errorLine, button };
})();
