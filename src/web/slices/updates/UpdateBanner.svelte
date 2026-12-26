<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import type { UpdateDto } from '../../../shared/slices/updates/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { readDesktopUpdate, startDesktopUpdate, type DesktopUpdateView } from '../../shell/desktop.js';
  import { logUiEvent } from '../../shell/telemetry/logger.js';
  import CopyButton from '../../shell/ui/CopyButton.svelte';
  import NoticeBanner from '../../shell/ui/NoticeBanner.svelte';
  import { checkUpdateNow, readUpdate } from './api.js';
  import { UPDATE_APP_RETRY_MS, UPDATE_FIRST_CHECK_RETRY_MS, UPDATE_POLL_MS, UPDATE_REFRESH_MS, UPDATE_REQUEST_MS, UPDATE_TELEMETRY_COMPONENT } from './constants.js';
  import { dismiss, forgetDismissed, readDismissed, reasonText, shouldShow } from './model.js';

  /** `desktop` is true in the desktop app, which can install the update itself. */
  const { desktop }: { desktop: boolean } = $props();
  const shell = useShell();

  const lifetime = new AbortController();
  const limit = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(UPDATE_REQUEST_MS)]);
  const attrs = { 'ui.component': UPDATE_TELEMETRY_COMPONENT };

  let update = $state.raw<UpdateDto | null>(null);
  let dismissed = $state<string | null>(readDismissed());
  let app = $state.raw<DesktopUpdateView | null>(null);
  let showCommand = $state(false);
  let starting = false;
  /** The app's answer was unreadable once already, which the log needs to hear only once. */
  let unreadable = false;
  /** Counts the reads and the checks that found something, so that a read that a check overtook can't undo it. */
  let asked = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstCheck: ReturnType<typeof setTimeout> | undefined;

  const shown = $derived(update !== null && shouldShow(update, dismissed));
  const byApp = $derived(desktop && update?.kind === 'desktop');
  const failed = $derived(app?.state === 'failed');
  const progress = $derived.by(() => {
    switch (app?.state) {
      case 'downloading': return `Downloading… ${app.percent}%`;
      case 'asking': return 'Downloaded. Answer the question in the app to install it.';
      case 'installing': return 'Installing… The app starts again when it is done.';
      default: return null;
    }
  });
  const action = $derived.by(() => {
    if (progress) return null;
    if (update?.kind === 'web') return showCommand ? null : { label: 'Show command', run: () => { showCommand = true; } };
    if (!byApp || !app) return null;
    if (failed) return { label: 'Try again', run: () => void install() };
    return app.reason === undefined && app.state === 'idle' ? { label: 'Download & install', run: () => void install() } : null;
  });

  async function load() {
    const read = ++asked;
    try {
      const found = await readUpdate(limit());
      // The server may have answered it before a check that has ended since.
      if (read === asked) update = found;
    } catch (error) {
      if (!lifetime.signal.aborted) logUiEvent('warn', 'UI_UPDATE_READ_FAILED', attrs, error);
    }
  }

  /** Asks the server to look now. The banner shows what it found, also a release that the owner put off before. */
  export async function check(): Promise<UpdateDto> {
    const found = await checkUpdateNow(limit());
    asked++;
    update = found;
    if (found.available) {
      forgetDismissed();
      dismissed = null;
    }
    return found;
  }

  function followProgress() {
    clearTimeout(timer);
    if (lifetime.signal.aborted) return;
    const underWay = app && (app.state === 'downloading' || app.state === 'asking' || app.state === 'installing');
    if (underWay) timer = setTimeout(() => void follow(), UPDATE_POLL_MS);
    // An app that hasn't answered yet is asked again, so that the button comes once the server is back.
    else if (app === null && shown && byApp) timer = setTimeout(() => void follow(), UPDATE_APP_RETRY_MS);
  }

  async function follow() {
    try {
      app = await readDesktopUpdate(limit());
    } catch (error) {
      if (lifetime.signal.aborted) return;
      // The server stops while the app installs, and the last answer stays until it is back.
      if (app === null && !unreadable) logUiEvent('warn', 'UI_UPDATE_APP_UNREADABLE', attrs, error);
      unreadable = true;
    }
    followProgress();
  }

  async function install() {
    if (!update?.latest || starting) return;
    starting = true;
    try {
      app = await startDesktopUpdate(update.latest, limit());
      followProgress();
    } catch (error) {
      if (lifetime.signal.aborted) return;
      logUiEvent('error', 'UI_UPDATE_START_FAILED', attrs, error);
      shell.notifyToast({ kind: 'error', message: 'The update could not be started. Try again.' });
    } finally {
      starting = false;
    }
  }

  function later() {
    if (!update?.latest) return;
    dismiss(update.latest);
    dismissed = update.latest;
  }

  // It asks the app where it is when the banner first shows, because the page may have been left in the middle of it.
  $effect(() => {
    if (shown && byApp) untrack(() => void follow());
  });

  onMount(() => {
    void load().then(() => {
      // The server has not made its first check yet, and the window of the desktop app opens before it does.
      if (update?.checkedAt === null && !lifetime.signal.aborted) firstCheck = setTimeout(() => void load(), UPDATE_FIRST_CHECK_RETRY_MS);
    });
    const refresh = setInterval(() => void load(), UPDATE_REFRESH_MS);
    return () => clearInterval(refresh);
  });

  onDestroy(() => {
    lifetime.abort();
    clearTimeout(timer);
    clearTimeout(firstCheck);
  });
</script>

{#if update && shown}
  <div class="update">
    <NoticeBanner variant="status" message={progress ?? `Version ${update.latest} is available. You have ${update.current}.`}
      dismissLabel="Later" {...action && { actionLabel: action.label, onAction: action.run }} {...!progress && { onDismiss: later }}>
      {#if !progress}
        {#if app?.reason}<p>{reasonText(app.reason)}</p>{/if}
        {#if update.releaseUrl}
          <a href={update.releaseUrl} target="_blank" rel="noopener noreferrer">{failed ? 'Download from the release page' : "What's new"}</a>
        {/if}
        {#if showCommand && update.command}
          <ol>
            <li>Stop the factory server.</li>
            <li>In your checkout, run <code>{update.command}</code> <CopyButton text={update.command} label="Copy command" quiet /></li>
            <li>Start the server again. It upgrades its data on the next start, after a backup.</li>
          </ol>
        {/if}
      {/if}
    </NoticeBanner>
  </div>
{/if}

<style>
  .update { margin-block-end: var(--space-2); }
  ol { margin: var(--space-2) 0 0; padding-inline-start: var(--space-5); }
  code { font-family: var(--mono); }
</style>
