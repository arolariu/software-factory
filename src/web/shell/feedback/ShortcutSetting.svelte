<script lang="ts">
  import { shortcuts, type ShortcutMode } from '../ui/preferences.svelte.js';
  import { paletteShortcutLabel, isApplePlatform } from '../ui/keys.js';

  const { compact = false }: { compact?: boolean } = $props();

  type ShortcutKeyId = 'search' | 'scope' | 'go' | 'help' | 'palette';

  const options: readonly { value: ShortcutMode; title: string; label: string; summary: string }[] = [
    { value: 'on', title: 'On', label: 'On: press /, R, G and ? on their own', summary: 'Press /, R, G and ? on their own' },
    { value: 'modifier', title: 'Require Alt', label: 'Require Alt: hold Alt with each of them', summary: 'Hold Alt with each single-key shortcut' },
    { value: 'off', title: 'Off', label: `Off: only ${paletteShortcutLabel()}, and the keys inside lists, work`, summary: `Only ${paletteShortcutLabel()} and list keys stay active` },
  ];

  const entries: readonly { id: ShortcutKeyId; key: string; singleKey: boolean; action: string; detail: string }[] = [
    { id: 'search', key: '/', singleKey: true, action: 'Search pages and repositories', detail: 'Focuses quick search in the command palette' },
    { id: 'scope', key: 'R', singleKey: true, action: 'Choose repositories', detail: 'Opens the top-bar repository scope picker' },
    { id: 'go', key: 'G', singleKey: true, action: 'Go to a page', detail: 'Chord: press O (Overview), R (Runs), I (Issues), P (Pull requests), or N (Insights)' },
    { id: 'help', key: '?', singleKey: true, action: 'Show keyboard shortcuts', detail: 'Opens the full keyboard shortcuts reference dialog' },
    { id: 'palette', key: paletteShortcutLabel(), singleKey: false, action: 'Open the command palette', detail: 'Available unless the editor handles the shortcut' },
  ];

  let selectedId = $state<ShortcutKeyId>('search');
  const mode = $derived(shortcuts.mode);
  const selected = $derived(entries.find((entry) => entry.id === selectedId)!);

  function comboFor(entry: (typeof entries)[number]): string {
    if (!entry.singleKey) return entry.key;
    if (mode === 'modifier') return isApplePlatform() ? `⌥${entry.key}` : `Alt + ${entry.key}`;
    return entry.key;
  }

  function statusFor(entry: (typeof entries)[number]): { label: string; family: 'ready' | 'working' | 'waiting' } {
    if (!entry.singleKey) return { label: 'Always on', family: 'ready' };
    if (mode === 'off') return { label: 'Off', family: 'waiting' };
    if (mode === 'modifier') return { label: 'Alt + key', family: 'working' };
    return { label: 'Active', family: 'ready' };
  }
  function onSandboxKeydown(event: KeyboardEvent) {
    if (event.key === '/' || event.code === 'Slash') selectedId = event.shiftKey || event.key === '?' ? 'help' : 'search';
    else if (event.key === '?') selectedId = 'help';
    else if (event.key.toLowerCase() === 'r') selectedId = 'scope';
    else if (event.key.toLowerCase() === 'g') selectedId = 'go';
    else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      selectedId = 'palette';
    }
  }
</script>

<fieldset class="shortcut-setting" class:compact>
  <legend>{compact ? 'Single-key shortcuts' : 'Keyboard shortcuts'}</legend>
  {#if !compact}
  <div class="intro-row">
    <p class="muted intro">Single-key shortcuts help keyboard users, but speech input can trigger them by accident.</p>
    <span class="chip">Saved in this browser</span>
  </div>
  {/if}

  <div class="modes">
    {#each options as option (option.value)}
      <label class="mode-card" class:selected={mode === option.value}>
        <span class="mode-row">
          <input type="radio" name="shortcut-mode" value={option.value}
            checked={mode === option.value}
            aria-label={option.label}
            onchange={() => shortcuts.set(option.value)} />
          <span class="mode-title">{option.title}</span>
        </span>
        <span class="mode-desc">{option.summary}</span>
      </label>
    {/each}
  </div>

  {#if !compact}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div class="sandbox" role="region" aria-label="Interactive shortcut preview" onkeydown={onSandboxKeydown}>
    <div class="key-rack">
      {#each entries as entry (entry.id)}
        {@const disabledInMode = entry.singleKey && mode === 'off'}
        <button
          type="button"
          class="keycap-btn"
          class:active={selectedId === entry.id}
          class:dim={disabledInMode}
          aria-pressed={selectedId === entry.id}
          onclick={() => { selectedId = entry.id; }}
          onmouseenter={() => { selectedId = entry.id; }}
        >
          {#if entry.singleKey && mode === 'modifier'}<kbd class="mod">Alt</kbd><span class="plus" aria-hidden="true">+</span>{/if}
          <kbd>{entry.key}</kbd>
        </button>
      {/each}
    </div>
    <p class="readout" aria-live="polite">
      <kbd class="readout-key">{comboFor(selected)}</kbd>
      <span>
        <strong>{selected.action}</strong>
        {#if selected.singleKey && mode === 'off'}
          <span class="muted"> — disabled while single-key shortcuts are off.</span>
        {:else}
          <span class="muted"> — {selected.detail}</span>
        {/if}
      </span>
    </p>
  </div>

  <div class="ref-table" role="table" aria-label="Shortcut reference">
    <div class="ref-row ref-head" role="row">
      <span role="columnheader">Shortcut</span>
      <span role="columnheader">Action</span>
      <span role="columnheader">Status</span>
    </div>
    {#each entries as entry (entry.id)}
      {@const state = statusFor(entry)}
      <div class="ref-row" class:lit={selectedId === entry.id} role="row">
        <span role="cell" class="cell-key">
          {#if entry.singleKey && mode === 'modifier'}<kbd class="mini">Alt</kbd><span class="plus" aria-hidden="true">+</span>{/if}
          <kbd class="mini" class:dim={entry.singleKey && mode === 'off'}>{entry.key}</kbd>
        </span>
        <span role="cell" class="cell-action">
          <button type="button" class="row-select" onclick={() => { selectedId = entry.id; }}>
            <strong>{entry.action}</strong>
            <span class="muted detail">{entry.detail}</span>
          </button>
        </span>
        <span role="cell" class="cell-status">
          <span class="status" data-family={state.family}>{state.label}</span>
        </span>
      </div>
    {/each}
  </div>

  <p class="list-keys muted">
    <strong>In lists:</strong>
    <kbd class="mini">J</kbd> / <kbd class="mini">K</kbd> move rows ·
    <kbd class="mini">Enter</kbd> open ·
    <kbd class="mini">Space</kbd> inspect issue ·
    <kbd class="mini">Esc</kbd> close
  </p>
  {/if}
</fieldset>

<style>
  .shortcut-setting { display: grid; gap: var(--space-3); margin: 0; padding: 0; border: 0; min-inline-size: 0; }
  legend { padding: 0; margin-block-end: 2px; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .intro-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .intro { margin: 0; font-size: var(--text-body); }
  .modes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-3); }
  .mode-card {
    display: grid;
    gap: 2px;
    padding: var(--space-3) 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    cursor: pointer;
    transition: border-color var(--motion), background-color var(--motion);
  }
  .mode-card:hover { border-color: var(--stroke); background: var(--quiet); }
  .mode-card.selected { border-color: var(--action); background: var(--selection); }
  .mode-row { display: flex; align-items: center; gap: var(--space-2); color: var(--ink); font-weight: 700; }
  .mode-title { font-size: var(--text-body); }
  .mode-desc { color: var(--muted); font-size: var(--text-label); padding-inline-start: 22px; }
  .compact { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; }
  .compact legend { float: left; margin: 0; font-size: var(--text-body); }
  .compact .modes { display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .compact .mode-card { padding: var(--space-1) var(--space-3); background: var(--surface); }
  .compact .selected { background: var(--selection); color: var(--action-hover); }
  .compact .mode-card:focus-within { outline: 2px solid var(--link); outline-offset: 1px; }
  .compact .mode-desc { display: none; }
  input[type='radio'] { flex: none; inline-size: 15px; block-size: 15px; min-height: auto; margin: 0; padding: 0; accent-color: var(--action); }
  .sandbox {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-start;
    gap: var(--space-3) var(--space-4);
    padding: var(--space-3) 12px;
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    background: var(--canvas);
  }
  .key-rack { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .keycap-btn {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    min-height: 30px;
    padding: 3px 8px;
    border: 1px solid var(--stroke);
    border-bottom-width: 3px;
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    font-weight: 700;
    transition: transform var(--motion), border-color var(--motion), background-color var(--motion), opacity var(--motion);
  }
  .keycap-btn:hover { border-color: var(--action); background: var(--quiet); }
  .keycap-btn.active {
    border-color: var(--action);
    border-bottom-width: 2px;
    background: var(--selection);
    color: var(--action-hover);
    transform: translateY(1px);
  }
  .keycap-btn.dim { opacity: .52; border-style: dashed; }
  .keycap-btn kbd, .mini, .readout-key {
    font: var(--text-label)/1.2 var(--mono);
    font-weight: 700;
  }
  .keycap-btn .mod { color: var(--action); }
  .plus { color: var(--muted); font-size: var(--text-label); }
  .readout {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-2);
    margin: 0;
    font-size: var(--text-label);
    flex: 1 1 18rem;
  }
  .readout-key {
    padding: 1px 6px;
    border: 1px solid var(--action);
    border-radius: var(--radius);
    background: var(--selection);
    color: var(--action-hover);
  }
  .ref-table {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow: hidden;
    background: var(--surface);
  }
  .ref-row {
    display: grid;
    grid-template-columns: minmax(86px, 118px) minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-3);
    padding: 6px 10px;
    border-top: 1px solid var(--line);
    font-size: var(--text-label);
    transition: background-color var(--motion);
  }
  .ref-row:hover:not(.ref-head) { background: var(--canvas); }
  .ref-row.lit { background: var(--selection); }
  .ref-head {
    border-top: 0;
    background: var(--quiet);
    color: var(--muted);
    font-weight: 700;
  }
  .cell-key { display: inline-flex; align-items: center; gap: 3px; }
  .cell-action { min-inline-size: 0; }
  .row-select {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px var(--space-2);
    inline-size: 100%;
    min-height: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--ink);
    text-align: start;
    font-weight: 400;
  }
  .row-select:hover { background: transparent; }
  .row-select strong { color: var(--ink); font-size: var(--text-body); }
  .cell-status { justify-self: end; }
  .mini {
    display: inline-block;
    padding: 1px 6px;
    border: 1px solid var(--stroke);
    border-bottom-width: 2px;
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
  }
  .mini.dim { opacity: .55; border-style: dashed; }
  .list-keys {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    margin: 0;
    font-size: var(--text-label);
  }
  @media (max-width: 680px) {
    .modes { grid-template-columns: 1fr; }
    .readout { justify-content: flex-start; }
    .ref-row { grid-template-columns: minmax(72px, 92px) minmax(0, 1fr) auto; gap: var(--space-2); }
    .detail { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .mode-card, .keycap-btn, .ref-row { transition: none; }
    .keycap-btn.active { transform: none; }
  }
</style>

