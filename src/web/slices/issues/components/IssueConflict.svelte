<script lang="ts">
  import CopyButton from '../../../shell/ui/CopyButton.svelte';
  import LineChanges from '../../../shell/ui/LineChanges.svelte';
  import { changedFields, reconcileEdit, type Field, type Values } from '../edit-values.js';

  const { original, mine, latest, editable, readOnly, onApply, onCancel }: {
    original: Values; mine: Values; latest: Values; editable: readonly Field[]; readOnly: boolean;
    onApply: (next: Values) => void; onCancel: () => void;
  } = $props();
  const uid = $props.id();
  const review = $derived(reconcileEdit(original, mine, latest, editable));
  const fields = $derived([...new Set([...changedFields(original, mine), ...changedFields(original, latest)])]);
  const names = { title: 'Title', description: 'Description', labels: 'Labels', assignees: 'Assignees' };
  let choice = $state<Partial<Record<Field, 'mine' | 'latest'>>>({});
  const ready = $derived([...review.conflicts, ...review.unavailable].every((key) => choice[key]));
  const text = (values: Values, key: Field) => {
    const value = values[key];
    return typeof value === 'string' ? value : value.join(', ');
  };

  function apply() {
    if (!ready || readOnly) return;
    const next = { ...review.proposed };
    for (const key of review.conflicts) {
      if (choice[key] !== 'mine') continue;
      if (key === 'labels' || key === 'assignees') next[key] = [...mine[key]];
      else next[key] = mine[key];
    }
    onApply(next);
  }
</script>

<section aria-label="Compare issue edits">
  <h3>Compare issue edits</h3>
  {#if !readOnly}
    <p>Review the differences. Your choices update this editor only. Save separately to send them.</p>
  {:else}
    <p role="status">This issue is closed or no longer editable. Copy your edits before leaving.</p>
  {/if}
  {#each fields as key (key)}
    {@const unavailable = review.unavailable.includes(key)}
    <fieldset>
      <legend>{names[key]}</legend>
      <div class="versions">
        <div>Original<pre>{text(original, key) || 'Empty'}</pre></div>
        <div>Mine<pre>{text(mine, key) || 'Empty'}</pre></div>
        <div>Latest<pre>{text(latest, key) || 'Empty'}</pre></div>
      </div>
      {#if key === 'description' && mine.description !== latest.description}
        <LineChanges before={mine.description} after={latest.description} label="My description compared with latest" />
      {/if}
      {#if !readOnly}
        {#if unavailable}
          <p>This field, format or selection is no longer available. Copy your version before continuing.</p>
          <label><input type="checkbox" checked={choice[key] === 'latest'}
            onchange={(e) => { if (e.currentTarget.checked) choice[key] = 'latest'; else delete choice[key]; }} /> Drop my {key} change</label>
        {:else if review.conflicts.includes(key)}
          <label><input type="radio" name={`${uid}-${key}`} value="mine" bind:group={choice[key]} /> Keep mine</label>
          <label><input type="radio" name={`${uid}-${key}`} value="latest" bind:group={choice[key]} /> Use latest</label>
        {:else}
          <p class="muted">Keeping: {text(review.proposed, key) || 'Empty'}</p>
        {/if}
      {/if}
    </fieldset>
  {/each}
  <div class="actions">
    <button type="button" onclick={onCancel}>Back to my edits</button>
    <CopyButton label="Copy my edits" text={() => changedFields(original, mine).map((key) => `${names[key]}: ${text(mine, key)}`).join('\n\n')} />
    {#if !readOnly}<button type="button" disabled={!ready} onclick={apply}>Use reviewed values</button>{/if}
  </div>
</section>

<style>
  section, fieldset { display: grid; gap: var(--space-2); min-inline-size: 0; }
  fieldset { margin: 0; border: 1px solid var(--line); padding: var(--space-3); }
  legend { font-weight: 600; }
  .versions { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: var(--space-2); }
  p, pre { margin: 0; }
  pre { padding: var(--space-2); white-space: pre-wrap; overflow-wrap: anywhere; background: var(--quiet); max-block-size: 14rem; overflow: auto; }
  label, .actions { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
</style>
