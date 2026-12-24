<script lang="ts">
  import { onMount } from 'svelte';
  import { prefersReducedMotion } from 'svelte/motion';
  import type { BrainstormDetailDto, BrainstormPost } from '../../../../shared/slices/issues/brainstorm.js';
  import { tooltip } from '../../../shell/ui/tooltip.svelte.js';
  import { createHorizon } from '../brainstorm-horizon.js';

  let { board, post, label, still = $bindable(), onShow }: {
    board: BrainstormDetailDto;
    post: BrainstormPost | undefined;
    label: string;
    still: boolean | undefined;
    onShow: (post: BrainstormPost) => void;
  } = $props();
  let base: HTMLCanvasElement;
  let overlay: HTMLCanvasElement;
  let sky = $state.raw<ReturnType<typeof createHorizon>>();
  const count = $derived(board.roster.length);
  const active = $derived(board.state === 'discussing');
  const paused = $derived(still ?? prefersReducedMotion.current);
  let grouped = $state(0);
  let draining = $state(false);
  const history = $derived.by(() => {
    const latest = new Map<number, BrainstormPost>();
    const blockers = new Map<number, BrainstormPost>();
    const completed = new Set(board.posts.filter(p => p.kind === 'revision').map(p => p.round));
    for (const message of board.posts) {
      if (!message.peer) continue;
      latest.set(message.peer, message);
      // A revision clears consensus, but only a later vote from the same peer retires a blocker.
      if (message.version !== null || completed.has(message.round)) {
        if (message.kind === 'object') blockers.set(message.peer, message);
        if (message.kind === 'agree') blockers.delete(message.peer);
      }
    }
    return { latest, objections: [...blockers.values()] };
  });
  const objections = $derived(history.objections);
  const destination = $derived(post?.kind === 'agree' || post?.kind === 'object'
    ? post.version ? `Draft v${post.version}` : 'Idea' : post?.kind === 'proposal' ? 'Shared board' : 'All agents');

  function position(peer: number) {
    if (count === 3) return { x: peer === 3 ? '8%' : '4%', y: peer === 1 ? '24%' : peer === 2 ? '45%' : '70%' };
    if (count === 2) return { x: '4%', y: peer === 1 ? '35%' : '57%' };
    const inner = peer > 10;
    const rows = Math.ceil((Math.min(10, inner ? count - 10 : count) - (peer % 2 ? 0 : 1)) / 2);
    const row = Math.floor(((peer - 1) % 10) / 2);
    const arc = (2 * (row + .5) / rows - 1) ** 2;
    const fraction = (row + .5 + (count > 10 ? inner ? .21 : -.21 : 0)) / rows;
    const x = count > 10 ? `calc(2% + ${arc * 12}px + ${inner ? 'clamp(43px, 5.6vw, 74px)' : '0px'})` : `${3 + arc * 5}%`;
    return { x, y: `calc(10px + (100% - 52px) * ${fraction})` };
  }

  function showObjection() {
    const index = objections.findIndex(p => p.sequence === post?.sequence);
    onShow(objections[(index + 1) % objections.length]!);
  }

  onMount(() => {
    sky = createHorizon(base, overlay, count => grouped = count, value => draining = value);
    return () => sky?.destroy();
  });
  $effect(() => sky?.update(board.posts, post, active, !paused));
</script>

<section class="sky" class:small={count <= 3} class:dense={count > 6} class:numbered={count > 10}
  aria-label="Event horizon">
  <canvas bind:this={base} aria-hidden="true"></canvas>
  <canvas bind:this={overlay} aria-hidden="true"></canvas>
  {#each board.roster as agent (agent.peer)}
    {@const seat = position(agent.peer)}
    {@const message = history.latest.get(agent.peer)}
    {@const name = `Agent ${agent.peer} · ${agent.model}`}
    {@const step = board.progress?.steps.find(s => s.peer === agent.peer)}
    <button type="button" class="agent" class:right={agent.peer % 2 === 0} data-peer={agent.peer}
      data-status={step?.status}
      style:--offset={seat.x} style:--level={seat.y} aria-current={post?.peer === agent.peer}
      aria-label={`${name} · ${step ? `${step.status} · ` : ''}${message ? 'Show latest message' : 'No messages yet'}`}
      {@attach tooltip({ text: name, detail: step?.status ?? (message ? 'Show latest message' : 'No messages yet') })}
      disabled={!message} onclick={() => message && onShow(message)}>
      <span class="orb" aria-hidden="true">
        <span class="number">{agent.peer}</span>
        <svg viewBox="0 0 24 24">
          {#if agent.peer % 3 === 1}
            <circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.5"/>
          {:else if agent.peer % 3 === 2}
            <path d="m12 2 10 10-10 10L2 12Z M12 7l5 5-5 5-5-5Z"/>
          {:else}
            <path d="m12 3 10 17H2Z M12 11l3 5H9Z"/>
          {/if}
        </svg>
      </span>
      <span class="name"><strong>Agent {agent.peer}</strong><span>{agent.model}</span></span>
    </button>
  {/each}
  {#if grouped}<span class="grouped">{grouped} messages grouped</span>{/if}
  <div class="legend">
    {#if post}
      <span class="path">
        {post.peer ? `Agent ${post.peer}` : 'You'}
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>
        {destination}
        <span class="kind">{label}</span>
      </span>
    {/if}
    {#if objections.length}
      <button type="button" class="objection" onclick={showObjection}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0"/></svg>
        {objections.length === 1 ? 'View objection' : `Objections (${objections.length})`}
      </button>
    {/if}
    {#if sky === null}
      <span class="unavailable">Animation unavailable</span>
    {:else if active || draining}
      {@const action = paused ? 'Play animation' : 'Pause animation'}
      {#if paused && prefersReducedMotion.current}<span class="reduced">Reduced motion</span>{/if}
      <button type="button" class="motion" aria-label={action} {@attach tooltip(action)}
        onclick={() => still = !paused === prefersReducedMotion.current ? undefined : !paused}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d={paused ? 'm6 4 13 8-13 8Z' : 'M8 5v14M16 5v14'} stroke-width="2.5"/>
        </svg>
        <span>{action}</span>
      </button>
    {:else}
      <span class="idle">{board.state === 'paused' ? 'Discussion paused' : 'Agents stopped'}</span>
    {/if}
  </div>
</section>

<style>
  .sky {
    --night: #0c090b;
    --beam: #e6a5b9;
    grid-row: 1;
    position: relative;
    isolation: isolate;
    overflow: hidden;
    block-size: clamp(218px, 31dvh, 310px);
    background: var(--night);
    color: var(--surface);
    container-type: inline-size;
  }
  .dense { min-block-size: 244px; }
  canvas { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; z-index: -1; pointer-events: none; }
  svg { flex: none; inline-size: 16px; block-size: 16px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  button, button:disabled {
    display: flex; align-items: center; gap: var(--space-2);
    border: none; color: inherit; background: transparent;
    padding: var(--space-1); font-size: var(--text-label);
  }
  button:focus-visible { outline-color: var(--beam); }
  button:hover:not(:disabled), button:focus-visible { background: color-mix(in srgb, var(--surface) 12%, transparent); }
  .agent {
    position: absolute; inset-block-start: var(--level); inset-inline-start: var(--offset);
    transform: translateY(-50%); gap: var(--space-3); text-align: start; max-inline-size: 23%;
  }
  .right { inset-inline: auto var(--offset); flex-direction: row-reverse; text-align: end; }
  .orb {
    display: grid; place-items: center; flex: none; border-radius: 50%;
    inline-size: 31px; block-size: 31px;
    border: 1px solid color-mix(in srgb, var(--surface) 35%, transparent); background: #242123;
  }
  .orb svg { inline-size: 18px; block-size: 18px; }
  .agent[aria-current='true'] .orb { background: var(--beam); color: var(--night); border-color: var(--surface); }
  .agent[aria-current='true'] strong { color: var(--beam); }
  .agent[data-status='working'] .orb, .agent[data-status='correcting'] .orb {
    outline: 2px solid var(--beam); outline-offset: 3px;
  }
  .grouped { position: absolute; top: var(--space-2); left: 50%; transform: translateX(-50%);
    background: var(--night); border: 1px solid var(--beam); border-radius: var(--radius);
    padding: var(--space-1) var(--space-2); font-size: var(--text-label); white-space: nowrap; }
  .reduced, .idle { color: #d1cacc; font-weight: 400; }
  .name { min-inline-size: 0; line-height: 1.3; }
  .name strong { display: block; font-size: var(--text-section); font-weight: 670; }
  .name span { display: block; margin-block-start: 2px; font-weight: 400; color: #d1cacc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dense .agent { padding: 2px var(--space-1); block-size: 36px; }
  .dense .name strong { font-size: var(--text-body); }
  .dense .name span { line-height: 1; margin-block-start: 1px; }
  .dense .orb { inline-size: 28px; block-size: 28px; }
  .number, .numbered .name, .numbered .orb svg { display: none; }
  .numbered .number { display: block; font: var(--text-body)/1 var(--mono); font-weight: 600; }
  .numbered .agent { border-radius: 50%; padding: 2px; }
  .numbered .orb { inline-size: 31px; block-size: 31px; }
  .legend, .path { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-label); }
  .legend { position: absolute; inset: auto var(--space-4) var(--space-1); font-weight: 600; }
  .legend button { color: var(--beam); min-inline-size: var(--control); justify-content: center; }
  .path { margin-inline-end: auto; }
  .path svg, .kind { color: var(--beam); }
  .kind { margin-inline-start: var(--space-2); font-weight: 400; }
  .objection { text-decoration: underline; text-underline-offset: 3px; }
  @container (max-width: 660px) {
    .dense .agent { border-radius: 50%; padding: 2px; }
    .dense .name, .dense .orb svg { display: none; }
    .dense .number { display: block; font: var(--text-body)/1 var(--mono); font-weight: 600; }
    .dense .orb { inline-size: 30px; block-size: 30px; }
    .agent { max-inline-size: 27%; }
    .sky:not(.dense) .agent { flex-direction: column; gap: 3px; }
    .sky:not(.dense) .orb { inline-size: 26px; block-size: 26px; }
    .name strong { font-size: var(--text-label); }
    .name span, .kind { display: none; }
    .small .name span { display: block; }
    .small .agent { align-items: start; inset-inline-start: 2%; }
    .small .agent.right { align-items: end; inset-inline: auto 2%; inset-block-start: 31%; }
    .small [data-peer='3'] { inset-block-start: 66%; }
    .small .name { max-inline-size: 100%; }
    .legend { inset-inline: var(--space-2); }
    .path { gap: 2px; }
    .objection svg { display: none; }
    .motion span, .reduced, .idle { display: none; }
  }
  @container (max-width: 360px) {
    .legend { gap: 0; }
    .path { font-weight: 400; }
    .small .name span { display: none; }
    .unavailable { margin-inline-start: auto; }
  }
  @container discussion (max-height: 336px) {
    .sky { block-size: clamp(184px, 100cqh - 92px, 244px); min-block-size: 0; }
    .dense .agent { block-size: 26px; padding: 1px; }
    .dense .name, .dense .orb svg { display: none; }
    .dense .number { display: block; font: var(--text-label)/1 var(--mono); font-weight: 600; }
    .dense .orb { inline-size: 24px; block-size: 24px; }
    .agent[data-status='working'] .orb, .agent[data-status='correcting'] .orb { outline-offset: 0; }
  }
</style>
