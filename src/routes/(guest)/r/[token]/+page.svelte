<!--
  A household's RSVP: /r/<token>, the personal link in their invitation (email or QR on a card).

  The token is the only key: no event slug, no sign-in. It reads and saves through
  /api/rsvp/<token> (src/lib/server/rsvps.js), which only ever touches this household.

  Two views:
    - the form: each person answers each function, picks a meal, notes dietary needs;
      plus-ones if the hosts allowed any; a note to the hosts.
    - the summary: what they answered, with "Change your reply" until the reply-by day ends.
  A household that has already replied lands on the summary.
-->
<script>
  import { onMount, tick } from "svelte";
  import { page } from "$app/state";
  import Blooms from "#lib/guest/Blooms.svelte";
  import { guestTheme } from "#lib/guest/theme.svelte.js";
  import PersonAnswers from "#lib/guest/rsvp/PersonAnswers.svelte";
  import { titleOf, hostsOf, dayText } from "#shared/event-text.js";
  import { answerText, isComing } from "#shared/rsvp-text.js";

  const token = page.params.token;
  const api = `/api/rsvp/${encodeURIComponent(token)}`;

  // ---- what the server said ----
  /** @type {any} */ let s = $state.raw(null);   // GET /api/rsvp/<token>; see state() in rsvps.js
  let loadError = $state("");

  // ---- the form (a copy of the answers, edited here and sent on Save) ----
  let people = $state([]);       // invited by the hosts
  let plusOnes = $state([]);     // guests the household is bringing
  let note = $state("");
  let editing = $state(false);
  let saving = $state(false);
  let error = $state("");
  let justSaved = $state(false);
  let newKey = 0;                // keys for plus-ones not saved yet ("new-1", "new-2", …)

  const info = $derived(s?.event ?? null);
  const functions = $derived(s?.functions ?? []);
  const everyone = $derived(s?.people ?? []);   // as saved, for the summary

  /** Copy a server answer into the form. Answers the household hasn't given stay undefined. */
  const formPerson = (p) => ({ key: String(p.id), id: p.id, name: p.name, attending: { ...p.attending }, meal: p.meal, dietary: p.dietary });

  guestTheme.init(null);          // this page has only the token, so there's no cached theme to paint early

  function take(json) {
    s = json;
    guestTheme.use(json.event?.theme);
    people = json.people.filter((p) => p.kind !== "plus_one").map(formPerson);
    plusOnes = json.people.filter((p) => p.kind === "plus_one").map(formPerson);
    note = json.note;
  }

  onMount(async () => {
    try {
      const res = await fetch(api);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { loadError = j.error ?? "Something went wrong. Please try again."; return; }
      take(j);
      editing = !j.repliedAt && !j.closed;   // first visit: straight to the form
    } catch {
      loadError = "Couldn't reach the RSVP. Check your connection and try again.";
    }
  });

  function addGuest() {
    plusOnes.push({ key: `new-${++newKey}`, id: null, name: "", attending: {}, meal: "", dietary: "" });
  }

  /** The body POST /api/rsvp/<token> expects (see cleanRsvp in src/lib/server/rsvp.js). */
  const replyBody = () => ({
    people: people.map(({ id, attending, meal, dietary }) => ({ id, attending, meal, dietary })),
    plusOnes: plusOnes.map(({ id, name, attending, meal, dietary }) => ({ id, name, attending, meal, dietary })),
    note,
  });

  async function send(e) {
    e.preventDefault();
    error = "";
    saving = true;
    try {
      const res = await fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(replyBody()) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        error = j.error ?? "Your reply didn't save. Please try again.";
        if (j.closed) s = { ...s, closed: true };
        return;
      }
      take(j);
      editing = false;
      justSaved = true;           // the summary appears and focusThanks moves focus to it
    } catch {
      error = "Couldn't reach the RSVP. Check your connection and try again.";
    } finally {
      saving = false;
    }
  }

  async function change() {
    take(s);                      // start from what was saved
    editing = true;
    justSaved = false;
    await tick();
    window.scrollTo({ top: 0 });
  }

  /**
   * Attachment on the summary: right after a save, move focus to it (screen readers hear
   * "Thank you…") and bring its top into view. On a plain visit it leaves focus alone.
   * @param {HTMLElement} el
   */
  function focusThanks(el) {
    if (!justSaved) return;
    el.focus();
    el.scrollIntoView({ block: "start" });
  }
</script>

<svelte:head>
  <title>{info ? `RSVP · ${titleOf(info)}` : "RSVP"}</title>
  <!-- the link is personal: don't send it to other sites, and keep it out of search engines -->
  <meta name="referrer" content="no-referrer" />
  <meta name="robots" content="noindex" />
</svelte:head>

<Blooms />

<main>
  {#if loadError}
    <section class="panel panel-note" role="alert">{loadError}</section>
  {:else if s}
    <section class="panel rsvp-head">
      <header>
        <p class="script kindly">Kindly reply</p>
        <h1 class="event-title">{titleOf(info)}</h1>
      </header>
      <p class="for">{s.household.name}</p>
      {#if s.deadline && !s.closed}<p class="by">Please reply by {dayText(s.deadline)}</p>{/if}
    </section>

    {#if editing}
      <form class="panel panel-body" onsubmit={send}>
        {#each people as _, i (people[i].key)}
          <PersonAnswers bind:person={people[i]} {functions} meals={s.meals} tz={info.tz} />
        {/each}

        {#each plusOnes as _, i (plusOnes[i].key)}
          <PersonAnswers bind:person={plusOnes[i]} {functions} meals={s.meals} tz={info.tz} plusOne
                         onremove={() => plusOnes.splice(i, 1)} />
        {/each}

        {#if s.household.plusOnes > 0}
          <div class="plus">
            <p>You're welcome to bring {s.household.plusOnes === 1 ? "a guest" : `up to ${s.household.plusOnes} guests`}.</p>
            {#if plusOnes.length < s.household.plusOnes}
              <button type="button" class="outline" onclick={addGuest}>Add a guest</button>
            {/if}
          </div>
        {/if}

        <label class="caps note-label" for="note">A note for {hostsOf(info)}</label>
        <textarea id="note" bind:value={note} rows="3" maxlength="1000" placeholder="Optional"></textarea>

        {#if error}<p class="error" role="alert">{error}</p>{/if}
        <button type="submit" class="send" disabled={saving}>{saving ? "Sending…" : "Send reply"}</button>
      </form>
    {:else}
      <section class="panel panel-body summary" tabindex="-1" {@attach focusThanks} aria-live="polite">
        {#if !s.repliedAt}
          <!-- closed before they replied -->
          <p class="lead">Replies closed after {dayText(s.deadline)}.</p>
          <p>Please get in touch with {hostsOf(info)} directly.</p>
        {:else}
          <p class="lead">{justSaved ? "Thank you! Your reply is saved." : "Your reply"}</p>
          <ul>
            {#each everyone as p (p.id)}
              <li>
                <span class="who">{p.name}</span>
                <span class="what">{answerText(p.attending, functions)}{isComing(p.attending) && p.meal ? ` · ${p.meal}` : ""}</span>
              </li>
            {/each}
          </ul>
          {#if s.note}<p class="your-note">“{s.note}”</p>{/if}
          {#if s.closed}
            <p class="small">Replies have closed. To change anything, please contact {hostsOf(info)}.</p>
          {:else}
            <button type="button" class="outline" onclick={change}>Change your reply</button>
            {#if s.deadline}<p class="small">You can change it until {dayText(s.deadline)}.</p>{/if}
          {/if}
        {/if}
      </section>
    {/if}
  {/if}
</main>

<style>
  main { width: min(100%, 32rem); }
  .rsvp-head { margin-bottom: 1.25rem; text-align: center; }
  .rsvp-head header { margin-bottom: 1rem; }
  .kindly { font-size: 3.4rem; margin: 0; }
  .event-title { margin: .5rem 0 0; font-family: var(--serif); font-weight: 600; font-size: 1.6rem; color: var(--forest-ink); text-wrap: balance; }
  .for { margin: 0; font-family: var(--serif); font-size: 1.35rem; color: var(--forest-ink); }
  .by { margin: .35rem 0 0; font-style: italic; color: var(--forest); font-size: 1.1rem; }

  form { display: block; }
  .plus { text-align: left; padding: 1.25rem 0 .25rem; border-top: 1px solid color-mix(in srgb, var(--forest) 14%, transparent); }
  .plus p { margin: 0 0 .75rem; font-size: 1.15rem; color: var(--forest-ink); }

  .note-label { display: block; text-align: left; margin: 1.5rem 0 .35rem; }
  textarea { text-align: left; width: 100%; box-sizing: border-box; font: inherit; font-size: 1.15rem; padding: .7rem .9rem;
             border: 1px solid var(--line); background: color-mix(in srgb, var(--card) 92%, transparent); color: var(--forest-ink); }

  .outline { min-height: 48px; padding: .6rem 1.2rem; font: inherit; font-size: 1.1rem; cursor: pointer;
             border: 1px solid var(--forest); background: color-mix(in srgb, var(--card) 90%, transparent); color: var(--forest); }
  .send { width: 100%; margin-top: 1.25rem; min-height: 54px; font: inherit; font-size: 1.25rem; cursor: pointer;
          border: 1px solid var(--forest); background: var(--forest); color: var(--cream); }
  .send:disabled { opacity: .6; }
  .error { margin: 1rem 0 0; color: #8a2c2c; font-size: 1.1rem; text-align: left; }

  .summary { text-align: center; outline: none; }
  .lead { margin: 0 0 1rem; font-family: var(--serif); font-size: 1.5rem; color: var(--forest-ink); }
  .summary ul { list-style: none; margin: 0 0 1.25rem; padding: 0; text-align: left; }
  .summary li { padding: .6rem 0; border-top: 1px solid color-mix(in srgb, var(--forest) 12%, transparent); }
  .summary li:first-child { border-top: 0; }
  .who { display: block; font-size: 1.2rem; font-weight: 600; color: var(--forest-ink); }
  .what { display: block; font-size: 1.1rem; color: var(--forest); }
  .your-note { font-style: italic; margin: 0 0 1.25rem; color: var(--forest-ink); }
  .small { font-size: 1rem; color: var(--forest); margin: .75rem 0 0; }
</style>
