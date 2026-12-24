<script lang="ts">
  import { repositoryLabel } from '../../../shared/core/repository-label.js';
  import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
  import { icons } from '../ui/icons.js';
  import { overflowTooltip, pinPanel } from '../ui/tooltip.svelte.js';
  import type { RepoPulseCount } from '../shell-pulse.svelte.js';

  let { connections, scope, open = $bindable(false), onChoose, checking = new Set(), onCheckAccess = () => {}, shortcut = null, repoCounts }: {
    connections: readonly ConnectionItemDto[] | null;
    scope: string | null;
    open?: boolean;
    onChoose: (repoId: string | null) => void;
    checking?: ReadonlySet<string>;
    onCheckAccess?: (connectionId: string) => void;
    shortcut?: string | null;
    repoCounts?: ReadonlyMap<string, RepoPulseCount>;
  } = $props();
  const uid = $props.id();
  const providers: Record<ConnectionItemDto['provider'], string> = { github: 'GitHub', azure_devops: 'Azure DevOps', local_git: 'Classic Git' };
  // A scope the connections don't list, while they're unknown or after it's gone, shows as All repositories.
  const current = $derived(connections?.find((connection) => connection.repoId === scope) ?? null);
  let root: HTMLDivElement;
  let trigger: HTMLButtonElement;
  let popover: HTMLDivElement;
  let filter = $state<HTMLInputElement>();
  let query = $state('');
  let needsOnly = $state(false);
  const searchable = $derived((connections?.length ?? 0) >= 6);
  const term = $derived(searchable && open ? query.trim().toLowerCase() : '');
  const counts = (repo: ConnectionItemDto) => repo.state === 'connected' && repo.access === 'checked' ? repoCounts?.get(repo.repoId) : undefined;
  const visible = $derived((connections ?? []).filter((repo) => repositoryLabel(repo).toLowerCase().includes(term)
    && (!needsOnly || counts(repo)?.needsYou)));

  $effect(() => {
    if (!open) { query = ''; needsOnly = false; return; }
    const release = pinPanel(popover, trigger);
    (filter ?? popover.querySelector<HTMLElement>('[aria-current="true"]'))?.focus();
    return release;
  });

  function close() {
    open = false;
    trigger.focus();
  }

  function choose(repoId: string | null) {
    onChoose(repoId);
    close();
  }

  function keys(event: KeyboardEvent) {
    if (!open) return;
    if (event.key === 'Escape') close();
    else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && popover.contains(event.target as Node)) {
      event.preventDefault();
      const options = [...popover.querySelectorAll<HTMLElement>('.option')];
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const at = options.indexOf(event.target as HTMLElement);
      const from = at < 0 && step < 0 ? options.length : at;
      options[(from + step + options.length) % options.length]?.focus();
    }
  }

  function clickOutside(event: MouseEvent) {
    if (open && !root.contains(event.target as Node)) close();
  }

  // Focus that moves on to a control outside, by Tab or a click, closes it and stays there.
  function focusOutside(event: FocusEvent) {
    const next = event.target as HTMLElement;
    if (open && next.tabIndex >= 0 && !root.contains(next)) open = false;
  }
</script>

<svelte:window onkeydown={keys} />
<svelte:document onclick={clickOutside} onfocusin={focusOutside} />

{#snippet option(connection: ConnectionItemDto | null)}
  {@const count = connection ? counts(connection) : undefined}
  {@const workload = count ? `${count.needsYou} ${count.needsYou === 1 ? 'needs' : 'need'} you / ${count.inFlight} in flight`
    : connection?.access === 'unchecked' ? 'Unchecked' : connection?.state === 'connected' && repoCounts ? 'Counts unavailable' : null}
  <button class="option" type="button" aria-current={connection === current ? 'true' : undefined}
    aria-describedby={workload && connection ? `${uid}-${connection.id}` : undefined}
    onclick={() => choose(connection?.repoId ?? null)}>
    <span class="check">
      {#if connection === current}
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.check} vector-effect="non-scaling-stroke" /></svg>
      {/if}
    </span>
    {#if connection}
      <span class="mark" class:square={connection.provider === 'azure_devops'} aria-hidden="true"></span>
      <span class="repository">
        <span class="name">{repositoryLabel(connection)}<span class="provider">{` · ${providers[connection.provider]}`}</span></span>
        {#if workload}
          <span class="badge" id={`${uid}-${connection.id}`} aria-hidden="true"
            data-attention={!!count?.needsYou} data-decision={count?.hasDecision}>{workload}</span>
        {/if}
      </span>
    {:else}
      <span class="name">All repositories</span>
    {/if}
  </button>
{/snippet}

<div class="picker" bind:this={root}>
  <button class="trigger" class:narrowed={current !== null} type="button" bind:this={trigger}
    aria-haspopup="dialog" aria-expanded={open} aria-controls={`${uid}-scope`} onclick={() => { open = !open; }}
    {@attach overflowTooltip()}>
    <span class="label" data-overflow>{current ? repositoryLabel(current) : 'All repositories'}</span>
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.chevron} vector-effect="non-scaling-stroke" /></svg>
  </button>
  <div class="popover" id={`${uid}-scope`} role="dialog" aria-label="Repository scope" tabindex="-1" hidden={!open} bind:this={popover}>
    <div class="head">
      <p class="heading">Show work from</p>
      {#if shortcut}<kbd class="hint">{shortcut}</kbd>{/if}
    </div>
    {#if searchable}<input bind:this={filter} type="search" aria-label="Filter repositories" placeholder="Filter repositories" bind:value={query} />{/if}
    {#if connections?.length && repoCounts}
      <label class="attention"><input type="checkbox" bind:checked={needsOnly} /> Only repositories needing me</label>
      {#if needsOnly && connections.some((repo) => !counts(repo))}
        <p class="muted">Counts unavailable for some repositories. Only checked matches are shown.</p>
      {/if}
    {/if}
    {#if (term || needsOnly) && !visible.length}<p class="muted" role="status">No repositories match.</p>{/if}
    <ul>
      {#if !term && !needsOnly}<li>{@render option(null)}</li>{/if}
      {#each visible as connection (connection.id)}
        <li>
          {@render option(connection)}
          {#if connection.state === 'needs_auth'}
            <a class="state" href="/settings" aria-label={`Reconnect ${repositoryLabel(connection)}`}>Reconnect</a>
          {:else if connection.state === 'removing'}
            <span class="state removing">Removing</span>
          {:else if connection.access === 'unchecked'}
            {@const busy = checking.has(connection.id)}
            <button class="check-access" type="button" disabled={busy}
              aria-label={`Check access to ${repositoryLabel(connection)}`}
              onclick={() => onCheckAccess(connection.id)}>{busy ? 'Checking…' : 'Check access'}</button>
          {/if}
        </li>
      {/each}
    </ul>
    <div class="foot">
      <a class="connect" href="/settings">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.plus} vector-effect="non-scaling-stroke" /></svg>
        Connect a repository
      </a>
    </div>
  </div>
</div>

<style>
  .picker { min-inline-size: 0; max-inline-size: 240px; }
  input[type=search] { inline-size: 100%; margin-block: var(--space-1); }
  .attention { display: flex; align-items: center; gap: var(--space-2); min-block-size: var(--control); font-size: var(--text-label); }
  .repository { display: flex; flex: 1; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 2px var(--space-2); min-inline-size: 0; }
  .badge { padding-inline: var(--space-1); border-radius: var(--radius); font-size: var(--text-label); color: var(--muted); overflow-wrap: anywhere; }
  .badge[data-attention=true] { border: 1px solid var(--stroke); color: var(--ink); }
  .badge[data-decision=true] { background: var(--amber-fill); border-color: transparent; color: var(--amber-ink); }
  .trigger { display: flex; align-items: center; gap: var(--space-2); max-inline-size: 100%; transition: background-color var(--motion), border-color var(--motion), color var(--motion); }
  .trigger.narrowed { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .label { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  svg { flex: none; inline-size: 16px; block-size: 16px; }
  /* Below 768 CSS px the picker isn't positioned, so the popover spans the window, under the trigger. */
  .popover {
    position: absolute;
    z-index: 3;
    inset-inline: var(--space-3);
    max-inline-size: 340px;
    max-block-size: 70%;
    position-try-fallbacks: --scope-edge;
    margin-block-start: var(--space-1);
    overflow-y: auto;
    padding: var(--space-2);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    box-shadow: 0 8px 24px color-mix(in srgb, var(--ink) 16%, transparent);
  }
  @position-try --scope-edge { inset-inline: auto var(--space-3); }
  .head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-1) var(--space-3); }
  .heading { margin: 0; color: var(--muted); font-size: var(--text-label); font-weight: 650; line-height: 1.4; }
  .hint { padding: 1px var(--space-1); border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); color: var(--muted); font: var(--text-label)/1.2 var(--mono); }
  ul { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
  li { display: flex; align-items: center; gap: var(--space-2); border-radius: var(--radius); transition: background-color var(--motion); }
  li:hover, li:has(> [aria-current='true']) { background: var(--selection); }
  .option { display: flex; flex: 1; align-items: center; gap: var(--space-3); min-inline-size: 0; padding: var(--space-1) var(--space-3); border: 0; background: transparent; color: var(--ink); font-weight: 400; text-align: start; }
  .option[aria-current='true'] { color: var(--action-hover); font-weight: 600; }
  .check { display: grid; flex: none; place-items: center; inline-size: 16px; block-size: 16px; }
  .mark { flex: none; inline-size: 10px; block-size: 10px; border-radius: 50%; background: var(--ink); }
  .mark.square { border-radius: 2px; background: var(--blue-mark); }
  .name { min-inline-size: 0; overflow-wrap: anywhere; }
  .provider { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .state { display: inline-flex; flex: none; align-items: center; min-block-size: var(--target); padding-inline-end: var(--space-3); }
  .check-access { flex: none; min-block-size: var(--target); margin-inline-end: var(--space-2); padding: 0 var(--space-3); font-size: var(--text-label); }
  .removing { color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .foot { margin-block-start: var(--space-2); padding-block-start: var(--space-2); border-block-start: 1px solid var(--line); }
  .connect { display: flex; align-items: center; gap: var(--space-3); min-block-size: var(--control); padding-inline: var(--space-3); border-radius: var(--radius); color: var(--ink); text-decoration: none; transition: background-color var(--motion); }
  .connect:hover { background: var(--selection); }
  .connect svg { color: var(--muted); }
  @media (min-width: 768px) {
    .picker { position: relative; }
    .popover { inset-inline: 0 auto; inline-size: 340px; }
  }
  @media (prefers-reduced-motion: reduce) { .trigger, li, .connect { transition: none; } }
</style>
