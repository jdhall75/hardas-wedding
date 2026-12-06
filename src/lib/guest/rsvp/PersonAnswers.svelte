<!--
  One person's part of an RSVP: yes or no to each function, then (if they're coming to
  anything) a meal and dietary needs. Used for the invited people and for plus-ones;
  a plus-one also gets a name box and a Remove button.

  The parent owns the answers: bind:person={people[i]} so changes here update its $state.
  person = { key, name, attending: {<functionId>: true|false}, meal, dietary }
-->
<script>
  import { whenText } from "#shared/event-text.js";
  import { isComing } from "#shared/rsvp-text.js";

  /**
   * @type {{
   *   person: { key: string, name: string, attending: Record<string, boolean>, meal: string, dietary: string },
   *   functions: { id: number, name: string, startsAt: number | null }[],
   *   meals: string[],
   *   tz: string | null,
   *   plusOne?: boolean,          // a guest the household is bringing: name box + Remove
   *   onremove?: () => void,
   * }}
   */
  let { person = $bindable(), functions, meals, tz, plusOne = false, onremove } = $props();

  // Ids for labels and radio groups: `key` is the person's id, or "new-N" for a plus-one not saved yet
  const id = $derived(`p-${person.key}`);
  const coming = $derived(isComing(person.attending));

  /** "Yes to everything": one tap for a household going to every function. */
  function allYes() {
    for (const f of functions) person.attending[f.id] = true;
  }
</script>

<div class="person" role="group" aria-labelledby="{id}-name">
  {#if plusOne}
    <div class="guest-name">
      <label id="{id}-name" for="{id}-input" class="caps">Your guest's name</label>
      <div class="name-row">
        <input id="{id}-input" bind:value={person.name} required maxlength="120"
               autocomplete="name" autocapitalize="words" spellcheck="false" />
        <button type="button" class="link" onclick={onremove}>Remove</button>
      </div>
    </div>
  {:else}
    <h2 id="{id}-name" class="person-name">{person.name}</h2>
  {/if}

  {#each functions as f (f.id)}
    <fieldset class="answer">
      <legend>
        {#if f.id === 0}Will you join us?{:else}{f.name}{/if}
        {#if f.startsAt != null}<span class="when">{whenText(f.startsAt, tz)}</span>{/if}
      </legend>
      <!-- `required` on a radio group: the browser asks for one choice before sending -->
      <label class="choice">
        <input type="radio" name="{id}-f{f.id}" value={true} bind:group={person.attending[f.id]} required />
        <span>Joyfully accepts</span>
      </label>
      <label class="choice">
        <input type="radio" name="{id}-f{f.id}" value={false} bind:group={person.attending[f.id]} required />
        <span>Regretfully declines</span>
      </label>
    </fieldset>
  {/each}

  {#if functions.length > 1}
    <button type="button" class="link all-yes" onclick={allYes}>Yes to everything</button>
  {/if}

  {#if coming}
    {#if meals.length}
      <label class="caps" for="{id}-meal">Meal</label>
      <select id="{id}-meal" bind:value={person.meal} required>
        <option value="" disabled>Choose a meal</option>
        {#each meals as m (m)}<option value={m}>{m}</option>{/each}
      </select>
    {/if}
    <label class="caps" for="{id}-diet">Dietary needs or allergies</label>
    <input id="{id}-diet" bind:value={person.dietary} maxlength="200" placeholder="Optional" autocomplete="off" />
  {/if}
</div>

<style>
  .person { text-align: left; padding: 1.25rem 0; border-top: 1px solid color-mix(in srgb, var(--forest) 14%, transparent); }
  .person:first-child { border-top: 0; padding-top: 0; }
  .person-name { margin: 0 0 .75rem; font-family: var(--serif); font-weight: 600; font-size: 1.45rem; color: var(--forest-ink); }

  .answer { border: 0; margin: 0 0 1rem; padding: 0; min-width: 0; }
  .answer legend { padding: 0; margin-bottom: .5rem; font-size: 1.2rem; color: var(--forest-ink); }
  .when { display: block; font-size: 1rem; color: var(--forest); font-style: italic; }

  /* Two big tappable choices side by side; the radio itself is hidden but still focusable */
  .answer { display: grid; grid-template-columns: 1fr 1fr; gap: .5rem; }
  .answer legend { grid-column: 1 / -1; float: left; width: 100%; }
  .choice { position: relative; display: flex; align-items: center; justify-content: center; text-align: center;
            min-height: 52px; padding: .5rem .6rem; border: 1px solid var(--line); background: color-mix(in srgb, var(--card) 92%, transparent);
            color: var(--forest-ink); font-size: 1.1rem; line-height: 1.2; cursor: pointer; }
  .choice input { position: absolute; opacity: 0; inset: 0; margin: 0; cursor: pointer; }
  .choice:has(input:checked) { background: var(--forest); border-color: var(--forest); color: var(--cream); }
  .choice:has(input:focus-visible) { outline: 2px solid var(--forest); outline-offset: 2px; }

  .caps { display: block; margin: .9rem 0 .35rem; }
  select { width: 100%; min-height: 48px; font: inherit; font-size: 1.15rem; padding: .5rem .75rem;
           border: 1px solid var(--line); background: color-mix(in srgb, var(--card) 92%, transparent); color: var(--forest-ink); }

  .link { background: none; border: 0; padding: .4rem 0; font: inherit; font-size: 1.05rem; color: var(--forest);
          text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
  .all-yes { margin: -.25rem 0 .25rem; }

  .guest-name .caps { margin-top: 0; }
  .name-row { display: flex; gap: .75rem; align-items: center; margin-bottom: 1rem; }
  .name-row input { flex: 1; }
  /* typed answers read left to right like a form (the seat search box is centred on purpose) */
  input:not([type="radio"]) { text-align: left; }
</style>
