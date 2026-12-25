<script lang="ts">
  import { onMount } from 'svelte';
  import type { DesktopSettings, DesktopSettingsView } from '../../../../shared/core/desktop.js';
  import { useShell } from '../../../shell/context.js';
  import {
    fileManager, readDesktopSettings, revealInFiles, saveDesktopSettings, type DesktopPlatform,
  } from '../../../shell/desktop.js';
  import { logUiEvent } from '../../../shell/telemetry/logger.js';
  import NoticeBanner from '../../../shell/ui/NoticeBanner.svelte';
  import { MANAGEMENT_TELEMETRY_COMPONENT } from '../constants.js';

  const { platform }: { platform: DesktopPlatform } = $props();
  const shell = useShell();
  const files = $derived(fileManager[platform]);

  let settings = $state.raw<DesktopSettingsView>();
  let failed = $state(false);
  let saving = false;

  // Leaving the tab doesn't stop a change on its way.
  const timeLimit = () => AbortSignal.timeout(30_000);

  async function load() {
    failed = false;
    try { settings = await readDesktopSettings(timeLimit()); } catch { failed = true; }
  }

  onMount(() => { void load(); });

  /** One change at a time, or two quick ones could arrive in the wrong order. A disabled switch would lose the focus. */
  function waitForSave(event: MouseEvent) {
    if (saving) event.preventDefault();
  }

  async function save(name: keyof DesktopSettings, input: HTMLInputElement) {
    saving = true;
    try {
      settings = await saveDesktopSettings({ [name]: input.checked }, timeLimit());
    } catch (error) {
      logUiEvent('error', 'UI_SETTINGS_SAVE_FAILED', { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT }, error);
      shell.notifyToast({ kind: 'error', message: 'That setting was not saved. Try again.' });
    }
    // The app has the last word.
    input.checked = settings![name];
    saving = false;
  }

  async function reveal(target: 'data' | 'logs') {
    try {
      await revealInFiles({ target }, timeLimit());
    } catch {
      shell.notifyToast({ kind: 'error', message: `Could not show the folder in ${files}.` });
    }
  }
</script>

{#snippet choice(name: keyof DesktopSettings, label: string, hint?: string)}
  <div>
    <label>
      <input type="checkbox" checked={settings![name]} aria-describedby={hint && `desktop-${name}-hint`}
        onclick={waitForSave} onchange={(event) => void save(name, event.currentTarget)} />
      {label}
    </label>
    {#if hint}<p class="hint" id={`desktop-${name}-hint`}>{hint}</p>{/if}
  </div>
{/snippet}

{#snippet show(target: 'data' | 'logs')}
  <button type="button" aria-describedby={`desktop-${target}`} onclick={() => void reveal(target)}>Show in {files}</button>
{/snippet}

<div id="panel-desktop" role="tabpanel" aria-labelledby="settings-tab-desktop">
  {#if settings}
    <div class="band" role="group" aria-labelledby="desktop-notifications">
      <h2 id="desktop-notifications">Notifications</h2>
      {@render choice('notifyWaiting', 'Notify me when something needs me')}
      {@render choice('notifyFailed', 'Notify me when a run or job fails')}
      {@render choice('notifyFinished', 'Notify me when a run or job finishes')}
    </div>
    <div class="band" role="group" aria-labelledby="desktop-computer">
      <h2 id="desktop-computer">This computer</h2>
      {@render choice('startAtLogin', 'Start when I sign in to my computer',
        platform === 'macos' ? 'The app has to be in the Applications folder.' : undefined)}
      {@render choice('keepAwake', 'Keep the computer awake while a local session runs',
        `The screen can still turn off, and closing the lid still sleeps.${platform === 'windows' ? ' On battery, Windows may go to sleep too.' : ''}`)}
    </div>
    <div class="band" role="group" aria-labelledby="desktop-about">
      <h2 id="desktop-about">About</h2>
      <dl>
        <dt>Version</dt>
        <dd>Software Factory {settings.version}</dd>
        <dt id="desktop-data">Data folder</dt>
        <dd><code>{settings.dataFolder}</code> {@render show('data')}</dd>
        <dt id="desktop-logs">Logs</dt>
        <dd><span><code>telemetry</code> in the data folder</span> {@render show('logs')}</dd>
      </dl>
    </div>
  {:else if failed}
    <NoticeBanner variant="alert" message="Could not read the app's settings." actionLabel="Try again" onAction={() => void load()} />
  {:else}
    <p class="band hint" role="status">Reading the app's settings…</p>
  {/if}
</div>

<style>
  .band { display: grid; gap: var(--space-2); margin: 0; padding: 12px 14px; border-top: 1px solid var(--line); }
  .band:first-child { border-top: 0; }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.35; }
  label { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
  input { inline-size: 15px; block-size: 15px; min-height: auto; margin: 0; accent-color: var(--action); }
  .hint { color: var(--muted); font-size: var(--text-label); }
  label + .hint { margin: 2px 0 0; padding-inline-start: 23px; }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: center; gap: var(--space-2) var(--space-4); margin: 0; }
  dt { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  dd { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); margin: 0; }
  code { font-family: var(--mono); }
  @media (max-width: 560px) {
    .band { padding: 10px 11px; }
    dl { grid-template-columns: minmax(0, 1fr); gap: 2px; }
    dd { margin-block-end: var(--space-2); }
  }
</style>