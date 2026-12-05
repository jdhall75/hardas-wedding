// "Your name" autocomplete for photo credits (camera + share page): suggests full
// names from the guest list so photos aren't credited to just "Raj". Guests can
// still type a name that isn't on the list (plus-ones, children).
// NameCombo.attach(input, { event, token, onPick(name) })
"use strict";

const NameCombo = (() => {
  let uid = 0;

  function attach(input, { event, token, onPick = () => {} }) {
    if (!input || !event || !token) return;
    const n = ++uid;
    const wrap = document.createElement("div");
    wrap.className = "name-combo";
    input.replaceWith(wrap);
    const list = document.createElement("ul");
    list.id = `name-list-${n}`;
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "Names from the guest list");
    list.hidden = true;
    wrap.append(input, list);
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", list.id);
    input.autocomplete = "off";
    input.setAttribute("autocapitalize", "words");
    input.spellcheck = false;

    let names = [], active = -1, timer, ctrl, last = "";

    function render() {
      active = -1;
      input.removeAttribute("aria-activedescendant");
      list.replaceChildren(...names.map((name, i) => {
        const li = document.createElement("li");
        li.id = `name-opt-${n}-${i}`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", "false");
        li.textContent = name;
        return li;
      }));
      const open = names.length > 0 && document.activeElement === input;
      list.hidden = !open;
      input.setAttribute("aria-expanded", String(open));
    }
    function close() { names = []; render(); }
    function pick(name) {
      input.value = name;
      last = name;
      close();
      onPick(name);
    }
    function setActive(i) {
      const opts = list.children;
      if (!opts.length) return;
      active = (i + opts.length) % opts.length;
      [...opts].forEach((o, j) => o.setAttribute("aria-selected", String(j === active)));
      input.setAttribute("aria-activedescendant", opts[active].id);
      opts[active].scrollIntoView({ block: "nearest" });
    }

    async function lookup(q) {
      ctrl?.abort();
      ctrl = new AbortController();
      try {
        const r = await fetch(`/api/names?e=${encodeURIComponent(event)}&q=${encodeURIComponent(q)}`,
          { headers: { "x-guest-token": token }, signal: ctrl.signal });
        if (!r.ok) return;
        const j = await r.json();
        if (input.value.trim() !== q) return;
        // nothing to suggest once they've typed (or picked) an exact name
        names = (j.names || []).filter((x) => x.toLowerCase() !== q.toLowerCase());
        render();
      } catch {}
    }

    input.addEventListener("input", () => {
      const q = input.value.trim();
      clearTimeout(timer);
      if (q === last) return;
      last = q;
      if (q.replace(/\s/g, "").length < 2) return close();
      timer = setTimeout(() => lookup(q), 150);
    });
    input.addEventListener("keydown", (e) => {
      if (list.hidden) return;
      if (e.key === "ArrowDown") { e.preventDefault(); setActive(active + 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); setActive(active - 1); }
      else if (e.key === "Enter" && active >= 0) { e.preventDefault(); pick(names[active]); }
      else if (e.key === "Escape") { e.preventDefault(); close(); }
    });
    input.addEventListener("blur", () => setTimeout(() => { list.hidden = true; input.setAttribute("aria-expanded", "false"); }, 150));
    input.addEventListener("focus", () => { if (names.length) render(); });
    // pointerdown so the tap lands before the input's blur closes the list
    list.addEventListener("pointerdown", (e) => {
      const li = e.target.closest('[role="option"]');
      if (!li) return;
      e.preventDefault();
      pick(li.textContent);
    });
  }

  return { attach };
})();
