<script lang="ts">
  import { COMPOSER_BODY_MAX_LENGTH } from '../constants.js';
  import { draftParts, type Field } from '../edit-values.js';

  type Draft = { title: string; body: string; labels: readonly string[] };
  const { current, sourceBody, suggestion, html = false, disabled, onApply, onCancel }: {
    current: Draft; sourceBody: string; suggestion: Partial<Draft>; html?: boolean; disabled: boolean;
    onApply: (fields: ReadonlySet<Field>, body: string) => void; onCancel: () => void;
  } = $props();
  let title = $state(true), description = $state(true), labels = $state(true), replace = $state(false);
  const selected = $derived.by(() => {
    const fields = new Set<Field>();
    if (title && suggestion.title !== undefined) fields.add('title');
    if (description && suggestion.body !== undefined) fields.add('description');
    if (labels && suggestion.labels !== undefined) fields.add('labels');
    return fields;
  });
  const omitted = $derived(draftParts(sourceBody).omitted);
  const changed = $derived(current.body !== sourceBody && (!!omitted || !!draftParts(current.body).omitted));
  const body = $derived((suggestion.body ?? '') + (replace || html ? '' : omitted));
  const blocked = $derived(selected.has('description') &&
    (changed || body.length > COMPOSER_BODY_MAX_LENGTH || (html && !!omitted && !replace)));
</script>

<section class="sheet" aria-label="Review AI draft">
  <h3>Review AI draft</h3>
  {#if suggestion.title !== undefined}
    <label><input type="checkbox" bind:checked={title} /> Apply title</label>
    <p>Current title: {current.title}</p><p>Suggested title: {suggestion.title}</p>
  {/if}
  {#if suggestion.body !== undefined}
    <label><input type="checkbox" bind:checked={description} /> Apply description</label>
    {#if changed}
      <p role="alert">The description changed since generation. Keep your edits or generate a new suggestion.</p>
    {:else if omitted}
      <p>The last {omitted.length} characters were not sent to AI.
        {html ? 'HTML must be replaced in full or kept unchanged.' : 'They will be kept unless you replace the entire description.'}</p>
      <label><input type="checkbox" bind:checked={replace} disabled={!description} /> Replace the entire description, including the omitted text</label>
    {/if}
    <p>Current description:</p><pre>{current.body}</pre>
    <p>Suggested description:</p><pre>{body}</pre>
    {#if description && body.length > COMPOSER_BODY_MAX_LENGTH}
      <p role="alert">The result exceeds {COMPOSER_BODY_MAX_LENGTH} characters. Keep the original description or review a full replacement.</p>
    {/if}
  {/if}
  {#if suggestion.labels}
    <label><input type="checkbox" bind:checked={labels} /> Apply labels</label>
    <p>Current labels: {current.labels.join(', ') || 'None'}</p>
    <p>Suggested labels: {suggestion.labels.join(', ') || 'None'}</p>
  {/if}
  <div>
    <button type="button" onclick={onCancel}>Keep editing</button>
    <button type="button" onclick={() => { if (!blocked) onApply(selected, body); }}
      disabled={disabled || !selected.size || blocked}>Apply reviewed draft</button>
  </div>
</section>

<style>
  section { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); padding: var(--space-3); overflow-wrap: anywhere; }
  label, div { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
  label { font-weight: 600; }
  p, pre { margin: 0; }
  pre { padding: var(--space-2); background: var(--quiet); white-space: pre-wrap; max-block-size: 12rem; overflow: auto; }
  [role='alert'] { color: var(--red-ink); }
</style>
