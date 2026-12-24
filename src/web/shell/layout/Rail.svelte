<script module lang="ts">
  /** Numeric or status count badge displayed alongside a rail link. */
  export interface RailBadge { text: string; label?: string; tone?: 'decision' | 'action' | 'muted' }
</script>

<script lang="ts">
  import type { BuildDto } from '../../../shared/core/schemas.js';
  import { railEntries, type RailEntry, type RailId, type Route } from '../routing/routes.js';
  import { icons } from '../ui/icons.js';
  import { overflowTooltip, tooltip } from '../ui/tooltip.svelte.js';
  import PopoverCard from '../ui/PopoverCard.svelte';
  import CopyButton from '../ui/CopyButton.svelte';
  import { exactUtc } from '../ui/when.js';
  import When from '../ui/When.svelte';
  import RailCredits from './RailCredits.svelte';
  import type { CopilotCredits } from './rail-credits.js';

  const { route, hrefs, build, open, onClose, onShortcuts, summary = null, badges = {}, credits = null, creditsLoading = false,
    collapsed = false, onToggleCollapse }: {
    route: Route; hrefs: Record<RailId, string>; build: BuildDto | null; open: boolean; onClose: () => void;
    summary?: string | null; badges?: Partial<Record<RailId, RailBadge>>;
    credits?: CopilotCredits | null; creditsLoading?: boolean;
    onShortcuts: () => void;
    collapsed?: boolean; onToggleCollapse?: () => void;
  } = $props();
  const uid = $props.id();
  const work = railEntries.filter((entry) => entry.group === 'work' && !entry.parent);
  const issuePages = railEntries.filter((entry) => entry.parent === 'issues');
  const factory = railEntries.filter((entry) => entry.group === 'factory');
  let issuesExpanded = $derived(route.rail === 'brainstorming');
  let rail: HTMLDivElement;

  $effect(() => {
    if (open) rail.querySelector<HTMLElement>('nav a')?.focus();
  });
</script>

<svelte:window onkeydown={(event) => { if (open && event.key === 'Escape') onClose(); }} />

{#snippet link({ id, label, icon }: RailEntry)}
  {@const badge = badges[id]}
  <li class:branch={id === 'issues'}>
    <a href={hrefs[id]} aria-current={route.rail === id ? 'page' : undefined}
      {@attach collapsed || badge?.label ? tooltip({ text: badge ? `${label}: ${badge.text} ${badge.label ?? ''}` : label, placement: 'right' }) : overflowTooltip(() => label)}>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons[icon]} vector-effect="non-scaling-stroke" /></svg>
      <span class="nav-label" data-overflow>{label}</span>
      {#if badge}
        <span class="badge" data-tone={badge.tone ?? 'muted'} data-numeric>
          {#if badge.tone === 'decision' || badge.tone === 'action'}<span aria-hidden="true">! </span>{/if}
          <span>{badge.text}</span>
          {#if badge.label}<span class="sr-only">{` ${badge.label}`}</span>{/if}
        </span>
      {/if}
    </a>
    {#if id === 'issues'}
      {@const action = issuesExpanded ? 'Collapse Issues' : 'Expand Issues'}
      <button type="button" class="quiet-action row-toggle" aria-label={action}
        aria-expanded={issuesExpanded} aria-controls={`${uid}-issues`}
        onclick={() => issuesExpanded = !issuesExpanded} {@attach tooltip(action)}>
        <svg class="disclosure" aria-hidden="true" viewBox="0 0 24 24"><path d={icons.chevron} /></svg>
      </button>
      <ul id={`${uid}-issues`} aria-label={label} hidden={!issuesExpanded}>
        {#if issuesExpanded}
          {#each issuePages as child (child.id)}{@render link(child)}{/each}
        {/if}
      </ul>
    {/if}
  </li>
{/snippet}

<div id="rail" class="rail" class:open class:collapsed bind:this={rail}>
  <div class="brand">
    <svg viewBox="0 0 32 32" class="mark" aria-hidden="true">
      <path fill="currentColor" d="M2 9 16 1l14 8-14 8zM2 12l6 3.5V28l-6-3.5zM10 17l6 3.5V31l-6-3.5z" />
      <path fill="var(--blue-ink)" d="M18 19l12-7v6l-12 7z" />
      <circle cx="26" cy="24.5" r="3" fill="currentColor" />
    </svg>
    <span>Software Factory</span>
    {#if onToggleCollapse}
      <button type="button" class="collapse" aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
        aria-expanded={!collapsed} onclick={onToggleCollapse} {@attach tooltip(collapsed ? 'Expand navigation' : 'Collapse navigation')}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d={collapsed ? icons.expand : icons.collapse} /></svg>
      </button>
    {/if}
  </div>
  <nav aria-label="Factory">
    <ul>
      {#each work as entry (entry.id)}{@render link(entry)}{/each}
    </ul>
    <p class="group" id={`${uid}-factory`}>Factory</p>
    <ul aria-labelledby={`${uid}-factory`}>
      {#each factory as entry (entry.id)}{@render link(entry)}{/each}
    </ul>
  </nav>
  <footer>
    <div class="build-label">
      {#if build?.revision || build?.builtAt}
        <PopoverCard label="Build provenance">
          {#if build.revision}
            <code>{build.revision}</code>
            <CopyButton text={build.revision} label="Copy revision" />
            {#if build.runUrl}
              <a target="_blank" rel="noopener noreferrer" href={`https://github.com/arolariu/software-factory/commit/${build.revision}`}>Open commit on GitHub</a>
            {/if}
          {/if}
          {#if build.builtAt}<span>{exactUtc(build.builtAt)}</span>{/if}
          {#if build.runUrl}<a target="_blank" rel="noopener noreferrer" href={build.runUrl}>Open build on GitHub</a>{/if}
          {#if summary}<span>{summary}</span>{/if}
        </PopoverCard>
      {:else}Build provenance{/if}
    </div>
    <div class="build-details">
      {#if build?.revision && build.runUrl}
        <a target="_blank" rel="noopener noreferrer" href={`https://github.com/arolariu/software-factory/commit/${build.revision}`}>{build.revision.slice(0, 7)}</a>
      {:else if build?.revision}
        <span>{build.revision.slice(0, 7)}</span>
      {/if}
      {#if build?.builtAt && build.runUrl}
        <a target="_blank" rel="noopener noreferrer" href={build.runUrl}><When at={build.builtAt} ago /></a>
      {:else if build?.builtAt}
        <When at={build.builtAt} ago />
      {:else}
        <span>Build provenance unavailable</span>
      {/if}
    </div>
    {#if summary}<p class="summary">{summary}</p>{/if}
    <RailCredits balance={credits} loading={creditsLoading} insightsHref={hrefs.insights} />
    <button class="quiet-action shortcuts" type="button" aria-haspopup="dialog" onclick={onShortcuts}
      {@attach collapsed ? tooltip('Keyboard shortcuts') : undefined}>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d={icons.keyboard} /></svg>
      <span>Keyboard shortcuts</span>
    </button>
  </footer>
</div>
{#if open}<div class="backdrop" aria-hidden="true" onclick={onClose}></div>{/if}

<style>
  .rail {
    grid-row: 1 / -1;
    position: sticky;
    inset-block-start: 0;
    display: flex;
    flex-direction: column;
    block-size: 100dvh;
    overflow-y: auto;
    padding: 10px var(--space-3);
    background: var(--rail);
    border-inline-end: 1px solid var(--line);
  }
  .brand { display: flex; align-items: center; gap: var(--space-3); min-block-size: 30px; margin-block-end: 10px; padding-inline: var(--space-2); font-size: var(--text-section); font-weight: 700; }
  .mark { inline-size: 28px; block-size: 28px; color: var(--action); }
  .collapse { display: none; margin-inline-start: auto; padding: 0; min-inline-size: 24px; background: transparent; border: 0; }
  .branch { display: grid; grid-template-columns: minmax(0, 1fr) 30px; align-items: center; }
  .branch > ul { grid-column: 1 / -1; margin-inline-start: calc(var(--space-3) + 8px); padding-inline-start: var(--space-3); border-inline-start: 1px solid var(--line); }
  .branch .row-toggle { padding: 0; }
  .branch .disclosure { margin: 0; }
  @media (min-width: 768px) {
    .collapse { display: inline-grid; place-content: center; }
    .rail.collapsed { inline-size: 48px; padding-inline: var(--space-2); }
    .collapsed .brand, .collapsed footer { display: flex; justify-content: center; padding-inline: 0; }
    .collapsed .collapse { margin: 0; }
    .collapsed .brand > :not(button), .collapsed footer > :global(:not(button)), .collapsed .group { display: none; }
    .collapsed .nav-label, .collapsed .badge span, .collapsed .shortcuts span { position: absolute; inline-size: 1px; block-size: 1px; clip-path: inset(50%); overflow: hidden; }
    .collapsed nav a { position: relative; justify-content: center; }
    .collapsed .branch { grid-template-columns: minmax(0, 1fr); }
    .collapsed .branch > ul { padding: 0; margin: 0; border: 0; }
    .collapsed .row-toggle { min-height: var(--target); }
    .collapsed nav ul + p + ul { border-top: 1px solid var(--line); margin-top: var(--space-3); padding-top: var(--space-3); }
    .collapsed .badge { position: absolute; inset: 1px 1px auto auto; padding: 0; inline-size: 7px; block-size: 7px; background: var(--slate-mark); border-radius: 50%; }
    .collapsed .badge[data-tone=decision] { background: var(--amber-mark); }
    .collapsed .badge[data-tone=action] { background: var(--surface); border-color: var(--ink); }
  }
  .shortcuts { border-radius: 0; border-block-start: 1px solid var(--line); justify-content: start; padding-inline: 0; color: var(--muted); font-size: var(--text-label); }
  ul { margin: 0; padding: 0; list-style: none; }
  nav a { display: flex; align-items: center; gap: var(--space-3); min-block-size: 30px; padding-inline: var(--space-3); border-radius: var(--radius); color: var(--ink); text-decoration: none; transition: background-color var(--motion); }
  .nav-label { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge {
    margin-inline-start: auto;
    padding: 0 6px;
    border-radius: var(--radius);
    font-size: var(--text-label);
    font-weight: 650;
    line-height: 1.4;
    color: var(--muted);
  }
  .badge[data-tone='decision'] { background: var(--amber-fill); color: var(--amber-ink); }
  .badge[data-tone='action'] { border: 1px solid var(--stroke); background: var(--surface); color: var(--ink); }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  nav a:hover { background: var(--selection); }
  nav a[aria-current] { background: var(--selection); color: var(--action-hover); font-weight: 650; }
  svg { flex: none; inline-size: 16px; block-size: 16px; color: var(--muted); }
  [aria-current] svg { color: inherit; }
  .group { margin: var(--space-4) var(--space-3) var(--space-1); padding-block-start: var(--space-3); border-top: 1px solid var(--line); color: var(--muted); font-size: var(--text-label); font-weight: 650; line-height: 1.4; }
  footer { display: grid; gap: var(--space-1); margin-block-start: auto; padding: var(--space-2) var(--space-3); }
  .build-label { color: var(--muted); font-size: var(--text-label); font-weight: 650; line-height: 1.4; }
  .build-details { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); color: var(--muted); font: var(--text-label)/1.4 var(--mono); overflow-wrap: anywhere; }
  .summary { margin: var(--space-1) 0 0; color: var(--muted); font-size: var(--text-label); line-height: 1.4; }
  .backdrop { display: none; }
  @media (max-width: 767.98px) {
    .rail { display: none; }
    .rail.open { display: flex; position: fixed; inset-block: 0; inset-inline-start: 0; z-index: 3; inline-size: 208px; block-size: auto; box-shadow: 0 0 24px color-mix(in srgb, var(--ink) 24%, transparent); }
    .backdrop { display: block; position: fixed; inset: 0; z-index: 2; background: color-mix(in srgb, var(--ink) 16%, transparent); }
  }
  @media (prefers-reduced-motion: reduce) { nav a { transition: none; } }
</style>
