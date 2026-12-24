<script lang="ts">
  import { extractMarkdownHeadings } from './markdown.js';

  const { markdown, container, minHeadings = 3 }: {
    markdown: string; container?: HTMLElement | null; minHeadings?: number;
  } = $props();
  const uid = $props.id();
  const headings = $derived(extractMarkdownHeadings(markdown));
  let outline = $state<HTMLDetailsElement>();
  let origin = $state<number>();
  let current = $state(0);

  $effect(() => {
    origin = undefined;
    current = 0;
    if (!container || headings.length < minHeadings) return;
    const nodes = [...container.querySelectorAll<HTMLElement>('h1,h2,h3')];
    nodes.forEach((node, i) => {
      node.id = `${uid}-heading-${i}`;
      node.tabIndex = -1;
    });
    const parents: HTMLElement[] = [];
    for (let node = container.parentElement; node; node = node.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(node).overflowY)) parents.push(node);
    }
    let frame = 0;
    function update() {
      frame = 0;
      const top = Math.max(0, ...parents.map((node) => node.getBoundingClientRect().top + node.clientTop));
      current = Math.max(0, nodes.findLastIndex((heading) => heading.getBoundingClientRect().top <= top + 1));
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(container);
    document.addEventListener('scroll', schedule, true);
    const back = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || origin === undefined || !nodes.includes(event.target as HTMLElement)) return;
      event.preventDefault();
      returnToOutline();
    };
    const body = container;
    body.addEventListener('keydown', back);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener('scroll', schedule, true);
      body.removeEventListener('keydown', back);
    };
  });

  function jump(index: number) {
    const heading = container?.querySelectorAll<HTMLElement>('h1,h2,h3')[index];
    if (!heading) return;
    origin = current = index;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'start' });
  }

  function returnToOutline() {
    if (origin === undefined || !outline) return;
    outline.open = true;
    outline.querySelectorAll('button')[origin]?.focus();
    origin = undefined;
  }
</script>

{#if headings.length >= minHeadings}
  <details bind:this={outline}>
    <summary>Jump to section</summary>
    {#each headings as heading, index (heading.id)}
      <button class="quiet-action" type="button" style:padding-inline-start={`${heading.level}em`}
        aria-current={current === index ? 'location' : undefined} aria-controls={`${uid}-heading-${index}`}
        onclick={() => jump(index)}>{heading.text}</button>
    {/each}
  </details>
  {#if origin !== undefined}
    <button type="button" class="quiet-action" onclick={returnToOutline}>Return to outline <kbd>Esc</kbd></button>
  {/if}
{/if}

<style>
  details { background: var(--quiet); padding: var(--space-2) var(--space-3); }
  summary { cursor: pointer; font-weight: 600; }
  button { display: block; text-align: start; overflow-wrap: anywhere; }
  button[aria-current] { background: var(--selection); color: var(--action-hover); font-weight: 600; }
</style>
