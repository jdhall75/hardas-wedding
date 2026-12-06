// How a typed search lines up with a guest's name: the one copy of this logic, used by
//   - the Svelte seat finder (src/lib/guest/SeatSearch.svelte), imported as "#shared/seat-match.js"
//   - the old classic pages through /seat-view.js (admin preview), loaded from /shared/seat-match.js
// It's plain data in and out (no DOM), so both can render it their own way.

/** Same folding as the server: accents off, lower case. */
export const fold = (s) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

/**
 * Split a name into pieces, marking the start of each word that a typed word matches.
 *   segments("José García", "jo gar") ->
 *     [{text:"Jo",mark:true}, {text:"sé",mark:false}, {text:" ",mark:false},
 *      {text:"Gar",mark:true}, {text:"cía",mark:false}]
 * @param {string} name   the guest's name as stored
 * @param {string} query  what the guest typed
 * @returns {{ text: string, mark: boolean }[]}
 */
export function segments(name, query) {
  const out = [];
  const tokens = fold(query).split(/\s+/).filter(Boolean);
  for (const w of name.split(/(\s+|-)/)) {          // keep the separators as their own pieces
    const fw = fold(w).replace(/[^\p{L}\p{N}]/gu, "");
    const tok = tokens.find((t) => fw.startsWith(t));
    if (!tok) { if (w) out.push({ text: w, mark: false }); continue; }
    // walk the original characters until they cover tok.length folded letters/digits
    let n = 0, i = 0;
    while (i < w.length && n < tok.length) {
      if (/[\p{L}\p{N}]/u.test(fold(w[i]))) n++;
      i++;
    }
    out.push({ text: w.slice(0, i), mark: true });
    if (i < w.length) out.push({ text: w.slice(i), mark: false });
  }
  return out;
}

/** The seat card's lines for one guest (empty string = leave that line out). */
export function seatLines(g) {
  return {
    name: g.name || "",
    party: g.party || "",
    table: g.table || "",
    seat: g.seat ? `Seat ${g.seat}` : "",
    tablemates: g.tablemates?.length ? `Joining you: ${g.tablemates.join(", ")}` : "",
  };
}
