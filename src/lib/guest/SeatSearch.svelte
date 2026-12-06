<!--
  "Find your seat": type a name and pick it from the list.

  An accessible combobox (ARIA 1.2 pattern): the input owns a listbox of matches;
  arrow keys move through them, Enter picks, Escape closes. Matches come from
  /api/search as the guest types (debounced, older requests cancelled).

  Props
    event, token   which event, and the guest's key to its API
    functionId     whose seating chart to search (0 = the main list)
    onlocked()     the token was refused: the page shows "scan the QR code"
    onpicked(g)    a guest was picked and their card is ready (`guest` is set)
    guest          (bindable) the guest picked, with tablemates; null while searching.
                   The page shows the seat card for it (SeatCard.svelte) and the
                   search box hides meanwhile.
  Methods (call through bind:this)
    reset()        back to an empty search (the page calls it when the seating chart changes)
    isBusy()       someone is mid-search or reading their card (no reloads then)
    blur()         drop the on-screen keyboard
    focus()
-->
<script>
  import { segments } from "#shared/seat-match.js";
  import { guestApi, GuestLocked } from "./session.js";

  const MIN_CHARS = 2;     // letters typed before we search
  const DEBOUNCE_MS = 150; // wait for a pause in typing

  /** @type {{ event: string, token: string, functionId?: number,
   *            onlocked?: () => void,
   *            onpicked?: (g: object) => void, guest?: object | null }} */
  let {
    event,
    token,
    functionId = 0,
    onlocked = () => {},
    onpicked = () => {},
    guest = $bindable(null),
  } = $props();

  // ---- state ($state = the screen updates when these change) ----
  let query = $state("");
  let items = $state.raw([]);      // matches; .raw: replaced whole, never mutated
  let open = $state(false);        // is the list showing
  let active = $state(-1);         // highlighted match (keyboard)
  let notFound = $state(false);    // "we can't find that name"
  let shownFor = $state("");       // the query `items` answer (highlights match it, not later typing)

  /** @type {HTMLInputElement | undefined} */
  let input = $state();            // the text box (bind:this below)

  // ---- searching ----
  let timer, inflight, lastQuery = "";

  function onInput() {
    clearTimeout(timer);
    timer = setTimeout(search, DEBOUNCE_MS);
  }

  async function search() {
    const q = query.trim();
    if (q === lastQuery) return;
    lastQuery = q;
    if (q.replace(/\s/g, "").length < MIN_CHARS) return show([], q);
    inflight?.abort();
    inflight = new AbortController();
    try {
      const enc = encodeURIComponent;
      const j = await guestApi(`/api/search?e=${enc(event)}&q=${enc(q)}&f=${functionId}`, token, { signal: inflight.signal });
      if (query.trim() === q) show(j.results ?? [], q);   // ignore answers to an older query
    } catch (err) {
      if (err instanceof GuestLocked) return onlocked();
      if (err.name !== "AbortError") console.warn("search failed", err);
    }
  }

  function show(results, q) {
    items = results;
    shownFor = q;
    active = -1;
    open = results.length > 0;
    notFound = q.replace(/\s/g, "").length >= MIN_CHARS && !open;
  }

  function close() { open = false; active = -1; }

  function move(step) {
    if (!items.length) return;
    open = true;
    active = (active + step + items.length) % items.length;
    // keep the highlighted option in view in a long list
    queueMicrotask(() => document.getElementById(`opt-${active}`)?.scrollIntoView({ block: "nearest" }));
  }

  function onKeyDown(e) {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Escape") close();
    else if (e.key === "Enter") {
      e.preventDefault();
      // Enter picks the highlighted match, or the only one
      const i = active >= 0 ? active : items.length === 1 ? 0 : -1;
      if (i >= 0) pick(items[i].id);
    }
  }

  async function pick(id) {
    close();
    input?.blur();            // drop the on-screen keyboard
    try {
      guest = await guestApi(`/api/guest/${id}?e=${encodeURIComponent(event)}&f=${functionId}`, token);
      notFound = false;
      onpicked(guest);
    } catch (err) {
      if (err instanceof GuestLocked) return onlocked();
      console.warn("lookup failed", err);
      notFound = true;
    }
  }

  // ---- methods for the page ----
  export function reset(focusAfter = true) {
    query = ""; lastQuery = "";
    show([], "");
    close();
    guest = null;
    if (focusAfter) queueMicrotask(() => input?.focus());
  }
  export function isBusy() { return !!query.trim() || !!guest; }
  export function blur() { input?.blur(); }
  export function focus() { input?.focus(); }
</script>

{#if !guest}
  <div class="combo">
    <label for="name-input" class="caps">Find your seat</label>
    <input
      id="name-input"
      type="text"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls="suggestions"
      aria-activedescendant={active >= 0 ? `opt-${active}` : undefined}
      autocomplete="off"
      autocapitalize="words"
      spellcheck="false"
      enterkeyhint="search"
      placeholder="Start typing your name"
      bind:this={input}
      bind:value={query}
      oninput={onInput}
      onkeydown={onKeyDown}
      onblur={() => setTimeout(close, 150)}
      onfocus={() => { if (items.length) open = true; }}
    />
    <ul id="suggestions" role="listbox" hidden={!open}>
      {#each items as g, i (g.id)}
        <!-- pointerdown, not click: it lands before the input's blur closes the list.
             Inside: the name in pieces, typed parts in <mark> (pieces never reorder, so
             their position is a fine key). -->
        <li
          id="opt-{i}"
          role="option"
          aria-selected={i === active}
          onpointerdown={(e) => { e.preventDefault(); pick(g.id); }}
        >
          <span class="nm">{#each segments(g.name, shownFor) as s, j (j)}{#if s.mark}<mark>{s.text}</mark>{:else}{s.text}{/if}{/each}</span>
          <span class="tbl">{g.table}</span>
        </li>
      {/each}
    </ul>
  </div>
{/if}

{#if notFound}
  <p id="help" class="help">We can't find that name. Please see the host table, and we'll take care of you.</p>
{/if}
