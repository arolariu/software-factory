<script lang="ts">
  import { extractMarkdownHeadings } from './markdown.js';

  const { markdown, container, minHeadings = 3 }: {
    markdown: string; container?: HTMLElement | null; minHeadings?: number;
  } = $props();
  const uid = $props.id();
  const headings = $derived(extractMarkdownHeadings(markdown));

  function jump(index: number) {
    const heading = container?.querySelectorAll<HTMLElement>('h1,h2,h3')[index];
    if (!heading) return;
    heading.id = `${uid}-${headings[index]!.id}`;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'start' });
  }
</script>

{#if headings.length >= minHeadings}
  <details>
    <summary>Jump to section</summary>
    {#each headings as heading, index (heading.id)}
      <button class="quiet-action" type="button" style:padding-inline-start={`${heading.level}em`}
        onclick={() => jump(index)}>{heading.text}</button>
    {/each}
  </details>
{/if}

<style>
  details { background: var(--quiet); padding: var(--space-2) var(--space-3); }
  summary { cursor: pointer; font-weight: 600; }
  button { display: block; text-align: start; overflow-wrap: anywhere; }
</style>
