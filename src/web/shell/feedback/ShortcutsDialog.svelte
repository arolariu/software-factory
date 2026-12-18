<script lang="ts">
  import { shortcuts } from '../ui/preferences.svelte.js';
  import ShortcutSetting from './ShortcutSetting.svelte';
  import DialogShell from './DialogShell.svelte';
  import { goTargets, paletteShortcutLabel, singleKeyLabel } from '../ui/keys.js';
  import { railEntries } from '../routing/routes.js';

  let { open = $bindable(false) }: { open?: boolean } = $props();

  const mode = $derived(shortcuts.mode);
  const key = (ch: string) => singleKeyLabel(ch, mode);
  const goKey = $derived(`${key('G')} then ${key('O')}, R, I, P or N`);

</script>

<DialogShell bind:open title="Keyboard shortcuts" width="680px">
  <div class="mode"><ShortcutSetting compact /></div>
  <div class="body">
    <section>
    <h3>In the portal</h3>
    <dl>
      <div><dt>Open the command palette</dt><dd><kbd>{paletteShortcutLabel()}</kbd></dd></div>
      {#if mode === 'off'}
        <div><dt class="muted">Single-key shortcuts are off.</dt><dd></dd></div>
      {:else}
        <div><dt>Search pages and repositories</dt><dd><kbd>{key('/')}</kbd></dd></div>
        <div><dt>Choose repositories</dt><dd><kbd>{key('R')}</kbd></dd></div>
        <div><dt>Show these shortcuts</dt><dd><kbd>{key('?')}</kbd></dd></div>
        <div><dt>New work item in Issues</dt><dd><kbd>{key('N')}</kbd> or <kbd>{key('C')}</kbd></dd></div>
        <div><dt>Sync Issues or Pull requests</dt><dd><kbd>{key('S')}</kbd></dd></div>
        <div><dt>Toggle run selection</dt><dd><kbd>{key('X')}</kbd></dd></div>
        <div><dt>Previous or next changed file</dt><dd><kbd>{key('[')}</kbd> <kbd>{key(']')}</kbd></dd></div>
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
        {#each Object.entries(goTargets) as [code, rail]}
          <div><dt>{railEntries.find((item) => item.id === rail)?.label}</dt><dd><kbd>{key('G')}</kbd> then <kbd>{key(code.slice(3))}</kbd></dd></div>
        {/each}
      </dl>
    </section>
  {/if}
  <p class="foot muted">Saved in this browser. Single-key shortcuts are inactive in text fields.</p>
</DialogShell>

<style>
  h3 { margin: 0 0 var(--space-2); font-size: var(--text-section); font-weight: 650; }
  .body { display: grid; grid-template-columns: 1fr 1fr; }
  .mode, section { padding: var(--space-4) var(--space-5); }
  .mode { background: var(--canvas); border-bottom: 1px solid var(--line); }
  .body section + section { border-inline-start: 1px solid var(--line); }
  .pages { border-top: 1px solid var(--line); }
  @media (min-width: 621px) {
    .pages dl { grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: var(--space-5); }
  }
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
