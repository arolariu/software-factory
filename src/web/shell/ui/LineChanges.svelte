<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import { DEFAULT_DIFF_CONTEXT_LINES as context } from '../../../shared/core/constants.js';
  import { lineDiff, type DiffLine } from '../../../shared/core/line-diff.js';

  const { before, after, label }: { before: string; after: string; label: string } = $props();
  const changes = $derived(lineDiff(before, after));
  const expanded = new SvelteSet<number>();
  $effect.pre(() => { void changes; expanded.clear(); });

  function wordRange(before: string, after: string) {
    const tokens = (value: string) => value.match(/[\p{L}\p{N}_]+|\s+|./gu) ?? [];
    const a = tokens(before), b = tokens(after);
    let prefix = 0, start = 0, oldEnd = before.length, newEnd = after.length;
    while (start < a.length && a[start] === b[start]) prefix += a[start++]!.length;
    let i = a.length, j = b.length;
    while (i > start && j > start && a[i - 1] === b[j - 1]) {
      oldEnd -= a[--i]!.length;
      newEnd -= b[--j]!.length;
    }
    return { prefix, oldEnd, newEnd };
  }

  type Row = (DiffLine & { start?: number; end?: number }) | { kind: 'fold'; index: number; count: number };
  function rows(lines: DiffLine[]) {
    const result: Row[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!, next = lines[i + 1];
      if (line.kind === 'removed' && next?.kind === 'added' &&
          lines[i - 1]?.kind !== 'removed' && lines[i + 2]?.kind !== 'added') {
        const { prefix, oldEnd, newEnd } = wordRange(line.text, next.text);
        result.push({ ...line, start: prefix, end: oldEnd }, { ...next, start: prefix, end: newEnd });
        i++;
      } else if (line.kind === 'same') {
        let end = i + 1;
        while (lines[end]?.kind === 'same') end++;
        const from = i === 0 ? i : i + context;
        const to = end === lines.length ? end : end - context;
        if (to - from > 1 && !expanded.has(from)) {
          result.push(...lines.slice(i, from), { kind: 'fold', index: from, count: to - from }, ...lines.slice(to, end));
        } else result.push(...lines.slice(i, end));
        i = end - 1;
      } else result.push(line);
    }
    return result;
  }
</script>

{#if changes === null}
  <p class="muted">{label} is too long to compare here. Review the full text before saving.</p>
{:else if changes.some((line) => line.kind !== 'same')}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard-scrollable comparison.) -->
  <div role="region" aria-label={label} tabindex="0">
    {#each rows(changes) as line}
      {#if line.kind === 'fold'}
        <button type="button" class="quiet-action" onclick={() => expanded.add(line.index)}>Show {line.count} unchanged lines</button>
      {:else}
        <span data-kind={line.kind}>{line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}{#if line.start !== undefined && line.end !== line.start}{line.text.slice(0, line.start)}<mark>{line.text.slice(line.start, line.end)}</mark>{line.text.slice(line.end)}{:else}{line.text}{/if}</span>
      {/if}
    {/each}
  </div>
{:else}
  <p class="muted">No line changes.</p>
{/if}

<style>
  div { border: 1px solid var(--line); max-block-size: 40vh; overflow: auto; font: var(--text-label)/1.6 var(--mono); }
  span { display: block; padding-inline: var(--space-3); white-space: pre-wrap; overflow-wrap: anywhere; }
  mark { background: transparent; color: inherit; font-weight: 700; text-decoration: underline; }
  button { inline-size: 100%; font-family: var(--font-ui); }
  [data-kind=added] { background: var(--green-fill); color: var(--green-ink); }
  [data-kind=removed] { background: var(--red-fill); color: var(--red-ink); }
</style>
