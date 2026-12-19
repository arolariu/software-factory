<script lang="ts">
  import { HIDDEN_CHARACTER_REGEX } from '../../../shared/slices/agents/constants.js';
  import NoticeBanner from '../../shell/ui/NoticeBanner.svelte';
  import { hiddenCharactersLabel } from './api.js';

  const { text, problems, strip, escapedHidden = 0 }: {
    text: string; problems: string[]; strip: (pattern: RegExp) => void; escapedHidden?: number | undefined;
  } = $props();
  const hidden = $derived.by(() => {
    const lines: number[] = [];
    let count = 0;
    for (const [index, line] of text.split('\n').entries()) {
      const matches = line.match(HIDDEN_CHARACTER_REGEX);
      if (matches) { count += matches.length; lines.push(index + 1); }
    }
    return { lines, count };
  });
</script>

{#if problems.length}
  <NoticeBanner title="Check frontmatter">
    {#each problems as problem}<p>{problem}</p>{/each}
  </NoticeBanner>
{/if}
{#if escapedHidden}
  <NoticeBanner message={`${hiddenCharactersLabel(escapedHidden)} in YAML escapes.`} />
{/if}
{#if hidden.count}
  <NoticeBanner message={`${hiddenCharactersLabel(hidden.count)} on ${hidden.lines.length === 1 ? 'line' : 'lines'} ${hidden.lines.join(', ')}.`}
    actionLabel="Strip hidden characters" onAction={() => strip(HIDDEN_CHARACTER_REGEX)} />
{/if}
