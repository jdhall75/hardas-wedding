// What a guest sees when finding their seat: the name suggestions and the seat card.
// Shared by the guest page (app.js) and the admin preview (admin-preview.js), so the
// preview is exactly what guests get.
//   SeatView.option(guest, query, index) -> <li role="option"> for a suggestion list
//   SeatView.card()                      -> the seat card's contents (append once)
//   SeatView.fill(root, guest)           -> put one guest's seating into that card
// Loaded as a module (<script type="module">) so it can share /shared/seat-match.js
// with the Svelte seat finder. It still sets the global SeatView for the classic scripts.
import { fold, segments, seatLines } from "/shared/seat-match.js";

const SeatView = (() => {
  /** A name with each typed word's prefix in <mark> (the matching itself is in seat-match.js). */
  function highlight(name, q) {
    const frag = document.createDocumentFragment();
    for (const { text, mark } of segments(name, q)) {
      if (!mark) { frag.append(text); continue; }
      const m = document.createElement("mark");
      m.textContent = text;
      frag.append(m);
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
    const l = seatLines(g);
    set(".guest-name", l.name);
    set(".party", l.party);
    set(".table-name", l.table);
    set(".seat", l.seat);
    set(".tablemates", l.tablemates);
  }

  return { fold, highlight, option, card, fill };
})();
globalThis.SeatView = SeatView;
