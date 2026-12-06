// What a guest sees when finding their seat: the name suggestions and the seat card.
// Shared by the guest page (app.js) and the admin preview (admin-preview.js), so the
// preview is exactly what guests get.
//   SeatView.option(guest, query, index) -> <li role="option"> for a suggestion list
//   SeatView.card()                      -> the seat card's contents (append once)
//   SeatView.fill(root, guest)           -> put one guest's seating into that card
"use strict";

const SeatView = (() => {
  /** Same folding as the server, used only to highlight the matched part. */
  const fold = (s) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

  /** A name with each typed word's prefix in <mark>. */
  function highlight(name, q) {
    const frag = document.createDocumentFragment();
    const tokens = fold(q).split(/\s+/).filter(Boolean);
    for (const w of name.split(/(\s+|-)/)) {          // keep separators
      const fw = fold(w).replace(/[^\p{L}\p{N}]/gu, "");
      const tok = tokens.find((t) => fw.startsWith(t));
      if (!tok) { frag.append(w); continue; }
      // walk original chars until we've covered tok.length folded alnum chars
      let n = 0, i = 0;
      while (i < w.length && n < tok.length) {
        if (/[\p{L}\p{N}]/u.test(fold(w[i]))) n++;
        i++;
      }
      const m = document.createElement("mark");
      m.textContent = w.slice(0, i);
      frag.append(m, w.slice(i));
    }
    return frag;
  }

  function option(g, q, i, idPrefix = "opt") {
    const li = document.createElement("li");
    li.id = `${idPrefix}-${i}`;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", "false");
    li.dataset.index = i;
    const name = document.createElement("span");
    name.className = "nm";
    name.append(highlight(g.name, q));
    const tbl = document.createElement("span");
    tbl.className = "tbl";
    tbl.textContent = g.table;
    li.append(name, tbl);
    return li;
  }

  function card() {
    const t = document.createElement("template");
    t.innerHTML = `
      <p class="guest-name"></p>
      <p class="party" hidden></p>
      <p class="caps label">you are seated at</p>
      <p class="table-name"></p>
      <p class="seat"></p>
      <hr class="rule" aria-hidden="true">
      <p class="tablemates"></p>`;
    return t.content;
  }

  function fill(root, g) {
    const set = (sel, text) => {
      const el = root.querySelector(sel);
      el.textContent = text || "";
      el.hidden = !text;
    };
    set(".guest-name", g.name);
    set(".party", g.party);
    set(".table-name", g.table);
    set(".seat", g.seat ? `Seat ${g.seat}` : "");
    set(".tablemates", g.tablemates?.length ? `Joining you: ${g.tablemates.join(", ")}` : "");
  }

  return { fold, highlight, option, card, fill };
})();
