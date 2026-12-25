<script lang="ts">
  import { HIDDEN_CHARACTER_PATTERN } from '../../../shared/core/hidden-characters.js';
  import NoticeBanner from '../../shell/ui/NoticeBanner.svelte';
  import { hiddenCharactersLabel } from './api.js';

  interface Field { id: string; label: string; text: string; update: (text: string) => void }
  const { fields, problems, saving, escapedHidden = 0 }: {
    fields: Field[]; problems: string[]; saving: boolean; escapedHidden?: number | undefined;
  } = $props();
  const hits = $derived.by(() => {
    const result = [];
    for (const field of fields) {
      // DOM selection offsets use LF even for a CRLF source. Keep the original for Undo.
      let start = 0;
      for (const [index, line] of field.text.replace(/\r\n?/g, '\n').split('\n').entries()) {
        for (const match of line.matchAll(HIDDEN_CHARACTER_PATTERN)) {
          result.push({ field, line, number: index + 1, column: match.index + 1, offset: start + match.index, char: match[0] });
        }
        start += line.length + 1;
      }
    }
    return result;
  });
  const code = (char: string) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
  const pageSize = 6;
  let start = $state(0);
  const visible = $derived(hits.slice(start, start + pageSize));
  const first = $derived(hits[0]);
  const oneLine = $derived(first && hits.every((hit) => hit.number === first.number && hit.field === first.field));
  let preview = $state(false);
  let undo = $state.raw<{ id: string; before: string; after: string }[]>();
  const canUndo = $derived(undo && !saving && undo.length === fields.length &&
    undo.every((item, i) => item.id === fields[i]!.id && item.after === fields[i]!.text));

  $effect(() => {
    if (!canUndo) undo = undefined;
  });
  $effect(() => {
    // A different source must be reviewed afresh.
    void hits;
    preview = false;
    start = 0;
  });

  function jump(hit: (typeof hits)[number]) {
    const input = document.getElementById(hit.field.id);
    if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
      input.focus();
      input.setSelectionRange(hit.offset, hit.offset + hit.char.length);
    }
  }

  function strip() {
    undo = fields.map(({ id, text }) => ({ id, before: text, after: text.replace(HIDDEN_CHARACTER_PATTERN, '') }));
    undo.forEach(({ after }, i) => fields[i]!.update(after));
  }

  function undoStrip() {
    if (canUndo) undo?.forEach(({ before }, i) => fields[i]!.update(before));
    undo = undefined;
  }
</script>

{#if problems.length}
  <NoticeBanner title="Check frontmatter">
    {#each problems as problem}<p>{problem}</p>{/each}
  </NoticeBanner>
{/if}
{#if escapedHidden}
  <NoticeBanner message={`${hiddenCharactersLabel(escapedHidden)} in YAML escapes.`} />
{/if}
{#if hits.length}
  <NoticeBanner message={`${hiddenCharactersLabel(hits.length)}${oneLine ? ` on line ${first!.number}` : ''}.`}>
    <div class="locations">
      {#each visible as hit}
        <button type="button" disabled={saving} onclick={() => jump(hit)}>
          Go to {code(hit.char)} · {hit.field.label}, line {hit.number}:{hit.column}
        </button>
      {/each}
      {#if start}<button type="button" onclick={() => start -= pageSize}>Previous locations</button>{/if}
      {#if start + pageSize < hits.length}<button type="button" onclick={() => start += pageSize}>More locations</button>{/if}
    </div>
    {#if preview}
      {#each visible as hit, i}
        {#if hit.field !== visible[i - 1]?.field || hit.number !== visible[i - 1]?.number}
          <div class="preview">
            <del>{hit.line.replace(HIDDEN_CHARACTER_PATTERN, (char) => `[${code(char)}]`)}</del>
            <ins>{hit.line.replace(HIDDEN_CHARACTER_PATTERN, '')}</ins>
          </div>
        {/if}
      {/each}
      <p>Remove all {hiddenCharactersLabel(hits.length)} from this draft?</p>
      <button type="button" onclick={() => preview = false}>Cancel</button>
      <button type="button" disabled={saving} onclick={strip}>Strip hidden characters</button>
    {:else}
      <button type="button" disabled={saving} onclick={() => preview = true}>Preview removal</button>
    {/if}
  </NoticeBanner>
{:else if canUndo}
  <NoticeBanner message="Removed hidden characters from this draft." actionLabel="Undo removal" onAction={undoStrip} />
{/if}

<style>
  .locations { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-block: var(--space-2); }
  .preview { max-block-size: 12rem; overflow: auto; white-space: pre-wrap; font-family: var(--mono); }
  del, ins { display: block; text-decoration: none; }
  del { background: var(--danger-surface); }
  ins { background: var(--selection); }
</style>
