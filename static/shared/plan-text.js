// Wording and small rules for the seating plan, shared by the server, the admin page and the
// tests (and anything later that prints place cards).

const NUMBERED = /^table\s+(\d+)$/i;

/** The next name to offer for a new table: "Table 7" after "Table 6", or "Table 1" for none. */
export function nextTableName(existing) {
  let max = 0;
  for (const t of existing) {
    const m = NUMBERED.exec(String(t).trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `Table ${max + 1}`;
}

/** "3 of 4 seats". */
export const fillText = (count, size) => `${count} of ${size} seats`;

/** Seats still open at a table: its size less everyone seated there (numbered or not). */
export const freeSeats = (table) => Math.max(0, table.size - table.seated);

/** Tables with room for `n` more people, so a household can be offered only where it fits together. */
export const tablesFitting = (tables, n) => tables.filter((t) => freeSeats(t) >= n);

/** The people of a household who aren't seated yet. */
export const unseated = (household) => household.people.filter((p) => !p.table);
