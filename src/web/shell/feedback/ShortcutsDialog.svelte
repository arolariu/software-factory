<script lang="ts">
  import { useShell } from '../context.js';
  import { desktopCommands } from '../ui/desktop-keys.js';
  import { shortcuts } from '../ui/preferences.svelte.js';
  import ShortcutSetting from './ShortcutSetting.svelte';
  import DialogShell from './DialogShell.svelte';
  import { goTargets, paletteShortcutLabel, primaryKeyLabel, singleKeyLabel, submitKeyLabel } from '../ui/keys.js';
  import { railEntries, type Route } from '../routing/routes.js';

  let { open = $bindable(false), route, hash }: { open?: boolean; route?: Route | undefined; hash?: string } = $props();

  const { platform } = useShell().desktop;
  const mode = $derived(shortcuts.mode);
  const key = (ch: string) => singleKeyLabel(ch, mode);
  const pageKeys = $derived.by(() => {
    const hints: [action: string, primary: string, alternative?: string][] = [];
    if (!route) return hints;
    const { page } = route;
    if (mode !== 'off') {
      if (page === 'issues') hints.push(['New work item', key('N'), key('C')], ['Sync issues', key('S')]);
      if (page === 'pull-requests') hints.push(['Sync pull requests', key('S')]);
      if (page === 'runs') hints.push(['Toggle run selection', key('X')]);
      if (page === 'run-detail' && hash === '#files') hints.push(['Previous or next changed file (when available)', key('['), key(']')]);
    }

    // List navigation is scoped to a focused row, not the single-key policy.
    if (['overview', 'runs', 'issues', 'pull-requests'].includes(page)) {
      hints.push(['Move between rows', 'J', 'K'], ['Open the row', 'Enter']);
      if (page === 'runs') hints.push(['Clear run selection', 'Esc']);
      else if (page !== 'overview') {
        hints.push(['Toggle row details', 'Space'], ['Close row details', 'Esc']);
      }
    }
    if (page === 'issues') {
      hints.push(['Create or save (editor only)', submitKeyLabel],
        ['Bold or italic (Markdown only)', primaryKeyLabel('B'), primaryKeyLabel('I')],
        ['Insert link (Markdown only)', primaryKeyLabel('K')]);
    } else if (page === 'run-detail') {
      hints.push(['Submit feedback (editor only)', submitKeyLabel]);
    } else if (['jobs', 'agents', 'plugins', 'skills', 'mcp-servers'].includes(page)) {
      hints.push(['Save (editor only)', primaryKeyLabel('S')]);
    }
    return hints;
  });
</script>

<DialogShell bind:open title="Keyboard shortcuts" width="680px">
  <div class="mode"><ShortcutSetting compact /></div>
  <div class="body">
    {#if pageKeys.length}
      <section>
        <h3>On this page</h3>
        <dl>
          {#each pageKeys as [action, primary, alternative]}
            <div><dt>{action}</dt><dd><kbd>{primary}</kbd>{#if alternative}{' or '}<kbd>{alternative}</kbd>{/if}</dd></div>
          {/each}
        </dl>
      </section>
    {/if}
    <section>
      <h3>In the portal</h3>
      <dl>
        <div>
          <dt>{route?.page === 'issues' ? 'Open the command palette outside Markdown' : 'Open the command palette'}</dt>
          <dd><kbd>{paletteShortcutLabel()}</kbd></dd>
        </div>
        {#if mode === 'off'}
          <div><dt class="muted">Single-key shortcuts are off.</dt><dd></dd></div>
        {:else}
          <div><dt>{route ? 'Search pages and repositories' : 'Search pages'}</dt><dd><kbd>{key('/')}</kbd></dd></div>
          {#if route}<div><dt>Choose repositories</dt><dd><kbd>{key('R')}</kbd></dd></div>{/if}
          <div><dt>Show these shortcuts</dt><dd><kbd>{key('?')}</kbd></dd></div>
        {/if}
      </dl>
    </section>
  </div>
  {#if mode !== 'off'}
    <section class="pages">
      <h3>Go to a page</h3>
      <dl>
        {#each Object.entries(goTargets) as [code, rail]}
          <div><dt>{railEntries.find((item) => item.id === rail)?.label}</dt><dd><kbd>{key('G')}</kbd> then <kbd>{key(code.slice(3))}</kbd></dd></div>
        {/each}
      </dl>
    </section>
  {/if}
  {#if platform}
    <section class="pages">
      <h3>In the app</h3>
      <dl>
        {#each desktopCommands(platform).filter(({ keys }) => keys) as { label, keys }}
          <div><dt>{label}</dt><dd><kbd>{keys}</kbd></dd></div>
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
  .body section:only-child { grid-column: 1 / -1; }
  .body section + section { border-inline-start: 1px solid var(--line); }
  .pages { border-top: 1px solid var(--line); }
  @media (min-width: 621px) {
    .pages dl { grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: var(--space-5); }
    .pages dl div:nth-child(2) { border-block-start: 0; }
  }
  dl { display: grid; margin: 0; }
  dl div { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: baseline; gap: var(--space-3); padding-block: var(--space-2); }
  dl div + div { border-block-start: 1px solid var(--line); }
  dt { margin: 0; }
  dd { margin: 0; color: var(--muted); }
  kbd {
    white-space: nowrap;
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
