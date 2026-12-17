<script lang="ts">
  import { shortcuts } from '../ui/preferences.svelte.js';
  import ShortcutSetting from './ShortcutSetting.svelte';

  let { open = $bindable(false) }: { open?: boolean } = $props();
  let dialog: HTMLDialogElement;
  let closeButton: HTMLButtonElement;
  let previousFocus: HTMLElement | null = null;

  const mode = $derived(shortcuts.mode);
  const key = (ch: string) => mode === 'modifier' ? `Alt ${ch}` : ch;
  const goKey = $derived(mode === 'modifier' ? 'Alt G then Alt O, R, I, P or N' : 'G then O, R, I, P or N');

  $effect(() => {
    if (open) {
      if (!dialog.open) {
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dialog.showModal();
      }
      closeButton.focus();
    } else if (dialog.open) {
      dialog.close();
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      previousFocus = null;
    }
  });
</script>

<dialog bind:this={dialog} aria-labelledby="shortcuts-heading"
  oncancel={(event) => { event.preventDefault(); open = false; }}
  onclick={(event) => { if (event.target === dialog) open = false; }}>
  <div class="head">
    <h2 id="shortcuts-heading">Keyboard shortcuts</h2>
    <button type="button" bind:this={closeButton} onclick={() => { open = false; }}>Close</button>
  </div>
  <div class="mode"><ShortcutSetting compact /></div>
  <div class="body">
    <section>
    <h3>In the portal</h3>
    <dl>
      <div><dt>Open the command palette</dt><dd><kbd>Ctrl K</kbd></dd></div>
      {#if mode === 'off'}
        <div><dt class="muted">Single-key shortcuts are off.</dt><dd></dd></div>
      {:else}
        <div><dt>Search pages and repositories</dt><dd><kbd>{key('/')}</kbd></dd></div>
        <div><dt>Choose repositories</dt><dd><kbd>{key('R')}</kbd></dd></div>
        <div><dt>Show these shortcuts</dt><dd><kbd>{key('?')}</kbd></dd></div>
      {/if}
    </dl>
    </section>
    <section>
    <h3>In lists</h3>
    <dl>
      <div><dt>Move between rows</dt><dd><kbd>J</kbd> and <kbd>K</kbd></dd></div>
      <div><dt>Open the row</dt><dd><kbd>Enter</kbd></dd></div>
      <div><dt>Open an issue in place</dt><dd><kbd>Space</kbd></dd></div>
      <div><dt>Close it</dt><dd><kbd>Esc</kbd></dd></div>
    </dl>
    </section>
  </div>
  {#if mode !== 'off'}
    <section class="pages">
      <h3>Go to a page</h3>
      <span class="key-sequence">{goKey}</span>
      <dl>
        {#each [['Overview', 'O'], ['Runs', 'R'], ['Issues', 'I'], ['Pull requests', 'P'], ['Insights', 'N']] as [name, letter]}
          <div><dt>{name}</dt><dd><kbd>{key('G')}</kbd> then <kbd>{key(letter!)}</kbd></dd></div>
        {/each}
      </dl>
    </section>
  {/if}
  <p class="foot muted">Saved in this browser. Single-key shortcuts are inactive in text fields.</p>
</dialog>

<style>
  dialog {
    inline-size: min(680px, calc(100vw - 24px));
    max-block-size: 85vh;
    padding: 0;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    box-shadow: 0 12px 32px color-mix(in srgb, var(--ink) 20%, transparent);
  }
  dialog::backdrop { background: color-mix(in srgb, var(--ink) 18%, transparent); }
  .head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-4) var(--space-5); border-block-end: 1px solid var(--line); }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  h3 { margin: 0 0 var(--space-2); font-size: var(--text-section); font-weight: 650; }
  .body { display: grid; grid-template-columns: 1fr 1fr; }
  .mode, section { padding: var(--space-4) var(--space-5); }
  .mode { background: var(--canvas); border-bottom: 1px solid var(--line); }
  .body section + section { border-inline-start: 1px solid var(--line); }
  .pages { border-top: 1px solid var(--line); }
  .key-sequence { color: var(--muted); font-size: var(--text-label); }
  dl { display: grid; margin: 0; }
  dl div { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-2) var(--space-4); padding-block: var(--space-2); }
  dl div + div { border-block-start: 1px solid var(--line); }
  dt { margin: 0; }
  dd { margin: 0; color: var(--muted); }
  kbd {
    padding: 1px var(--space-2);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--ink);
    font: var(--text-label)/1.3 var(--mono);
  }
  .foot { margin: 0; padding: var(--space-3) var(--space-5); border-block-start: 1px solid var(--line); background: var(--canvas); font-size: var(--text-label); }
  @media (max-width: 620px) {
    .body { grid-template-columns: 1fr; }
    .body section + section { border-inline-start: none; border-top: 1px solid var(--line); }
  }
</style>
