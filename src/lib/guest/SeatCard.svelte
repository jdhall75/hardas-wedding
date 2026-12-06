<!--
  The seat card a guest sees: name, party, table, seat, tablemates.
  The wording comes from seatLines() in static/shared/seat-match.js, the same rules the
  admin preview (seat-view.js) uses. Class names match styles.css.
-->
<script>
  import { seatLines } from "#shared/seat-match.js";

  /** @type {{ guest: object }} */
  let { guest } = $props();

  // $derived: recomputed whenever `guest` changes (props can change after mount)
  const l = $derived(seatLines(guest));
</script>

{#if l.name}<p class="guest-name">{l.name}</p>{/if}
{#if l.party}<p class="party">{l.party}</p>{/if}
<p class="caps label">you are seated at</p>
{#if l.table}<p class="table-name">{l.table}</p>{/if}
{#if l.seat}<p class="seat">{l.seat}</p>{/if}
<hr class="rule" aria-hidden="true" />
{#if l.tablemates}<p class="tablemates">{l.tablemates}</p>{/if}
