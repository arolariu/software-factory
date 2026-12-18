<script lang="ts">
  import { untrack } from 'svelte';
  import { matchCommands, type Command } from '../routing/commands.js';
  import { trackAction } from '../telemetry/actions.js';
  import { icons } from '../ui/icons.js';

  let { open = $bindable(false), commands, onRun }: {
    open?: boolean;
    commands: readonly Command[];
    onRun: (command: Command) => void | Promise<void>;
  } = $props();

  const uid = $props.id();
  const groupOrder: readonly Command['group'][] = ['Pages', 'Needs You', 'Runs', 'Repositories', 'Actions', 'Settings sections'];
  let dialog: HTMLDialogElement;
  let input: HTMLInputElement;
  let query = $state('');
  let activeId = $state<string | null>(null);
  let previousFocus: HTMLElement | null = null;

  const matched = $derived(matchCommands(commands, query));
  const grouped = $derived.by(() => {
    let index = 0;
    return groupOrder
      .map((name) => ({
        name,
        items: matched
          .filter((command) => command.group === name)
          .map((command) => ({ command, index: index++ })),
      }))
      .filter(({ items }) => items.length > 0);
  });
  const ordered = $derived(grouped.flatMap(({ items }) => items.map(({ command }) => command)));
  const activeIndex = $derived(ordered.findIndex((command) => command.id === activeId));
  const activeCommand = $derived(ordered[activeIndex]);
  const optionId = (index: number) => `${uid}-opt-${index}`;
  const statusText = $derived(
    ordered.length === 0 ? 'No results' : ordered.length === 1 ? '1 result' : `${ordered.length} results`,
  );

  function changeQuery(value: string) {
    query = value;
    activeId = ordered[0]?.id ?? null;
  }

  $effect(() => {
    if (open) {
      if (!dialog.open) {
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        untrack(() => changeQuery(''));
        dialog.showModal();
      }
      input.focus();
    } else if (dialog.open) {
      dialog.close();
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      previousFocus = null;
    }
  });

  $effect(() => {
    if (!open) return;
    if (!activeCommand) activeId = null;
    else document.getElementById(optionId(activeIndex))?.scrollIntoView({ block: 'nearest' });
  });

  function run(command: Command) {
    open = false;
    void trackAction('ui.action.palette.execute', {
      'ui.component': 'CommandPalette',
      'operation.name': command.action.kind,
    }, () => onRun(command));
  }

  function onInputKey(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (['Home', 'End', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      if (!ordered.length) return;
      let index: number;
      if (event.key === 'Home') index = 0;
      else if (event.key === 'End') index = ordered.length - 1;
      else if (event.key === 'ArrowDown') index = (activeIndex + 1) % ordered.length;
      else index = activeIndex <= 0 ? ordered.length - 1 : activeIndex - 1;
      activeId = ordered[index]!.id;
    } else if (event.key === 'Enter' && activeCommand) {
      event.preventDefault();
      run(activeCommand);
    }
  }
</script>

<dialog bind:this={dialog} aria-label="Command palette"
  oncancel={(event) => { event.preventDefault(); open = false; }}
  onclick={(event) => { if (event.target === dialog) open = false; }}>
  <div class="frame">
    <div class="search-row">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.search} vector-effect="non-scaling-stroke" /></svg>
      <input bind:this={input} type="text" autocomplete="off" spellcheck="false"
        aria-label="Go to a page or repository"
        aria-describedby={`${uid}-help`}
        placeholder="Pages, runs, repositories or actions…"
        role="combobox"
        aria-expanded="true"
        aria-controls={`${uid}-list`}
        aria-autocomplete="list"
        aria-activedescendant={activeCommand ? optionId(activeIndex) : undefined}
        bind:value={() => query, changeQuery}
        onkeydown={onInputKey} />
    </div>
    <div class="search-help muted">
      <strong role="status" data-numeric>{statusText}</strong>
      <span id={`${uid}-help`}>Start with <strong>run:</strong> for runs and Needs You, <strong>repo:</strong> for repositories or <strong>&gt;</strong> for actions.</span>
    </div>
    <div class="list" id={`${uid}-list`} role="listbox" aria-label="Commands">
      {#each grouped as { name, items } (name)}
        <div class="group" role="group" aria-label={name}>
          <p class="group-label">{name}</p>
          {#each items as { command, index } (command.id)}
            <button type="button" class="item" id={optionId(index)} role="option" tabindex="-1"
              aria-selected={index === activeIndex}
              onmousemove={() => { activeId = command.id; }}
              onclick={() => run(command)}>
              <span class="label">{command.label}</span>
              {#if command.shortcut}<kbd aria-hidden="true">{command.shortcut}</kbd>{/if}
              {#if command.detail}<span class="detail muted">{command.detail}</span>{/if}
            </button>
          {/each}
        </div>
      {/each}
    </div>
  </div>
</dialog>

<style>
  dialog {
    inline-size: min(560px, calc(100vw - 16px));
    max-block-size: min(520px, 80vh);
    padding: 0;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    box-shadow: 0 12px 32px color-mix(in srgb, var(--ink) 20%, transparent);
  }
  dialog::backdrop { background: color-mix(in srgb, var(--ink) 18%, transparent); }
  .frame { display: flex; flex-direction: column; max-block-size: min(520px, 80vh); }
  .search-row { display: flex; align-items: center; gap: var(--space-3); padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  .search-row svg { flex: none; inline-size: 16px; block-size: 16px; color: var(--muted); }
  .search-row input { flex: 1; min-inline-size: 0; border: 0; padding: var(--space-1); background: transparent; font-size: var(--text-body); }
  .search-help { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-1) var(--space-3); padding: var(--space-1) var(--space-4); border-block-end: 1px solid var(--line); background: var(--quiet); font-size: var(--text-label); }
  .list { overflow-y: auto; padding: var(--space-2); }
  .group + .group { margin-block-start: var(--space-2); padding-block-start: var(--space-2); border-block-start: 1px solid var(--line); }
  .group-label { margin: 0; padding: var(--space-1) var(--space-3); color: var(--muted); font-size: var(--text-label); font-weight: 650; line-height: 1.4; }
  .item { display: flex; inline-size: 100%; align-items: center; justify-content: space-between; gap: var(--space-3); min-block-size: var(--control); padding: var(--space-1) var(--space-3); border: 0; border-radius: var(--radius); background: transparent; color: var(--ink); font-weight: 400; text-align: start; cursor: pointer; }
  .item:hover { background: var(--selection); }
  .item[aria-selected='true'] { background: var(--selection); color: var(--action-hover); font-weight: 600; }
  .label { min-inline-size: 0; overflow-wrap: anywhere; }
  .detail, kbd { max-inline-size: 45%; overflow-wrap: anywhere; font-size: var(--text-label); }
</style>
