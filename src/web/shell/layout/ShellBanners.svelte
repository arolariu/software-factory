<script module lang="ts">
  import type { DraftArea } from '../context.js';

  export interface ReloadWork { areas: readonly DraftArea[]; reasons: readonly string[] }
</script>

<script lang="ts">
  import { useShell } from '../context.js';
  import ReloadReview from '../feedback/ReloadReview.svelte';
  import type { createShellPulse } from '../shell-pulse.svelte.js';
  import NoticeBanner from '../ui/NoticeBanner.svelte';
  import CopyButton from '../ui/CopyButton.svelte';

  let { pulse, reload, refresh, stageLabel = String, pendingReasons = () => [], review = $bindable(null), busy = false }: {
    pulse: ReturnType<typeof createShellPulse>; reload: () => void; refresh: () => void;
    stageLabel?: (stage: string) => string;
    pendingReasons?: () => readonly string[]; review?: ReloadWork | null; busy?: boolean;
  } = $props();
  const shell = useShell();
  const reasons = () => [...new Set(pendingReasons())];
  const work = (): ReloadWork => ({ areas: shell.drafts.areas(), reasons: reasons() });

  // The offer of a new build can go away. The app's own reload can't.
  let forBuild = $state(false);
  const isOver = $derived(forBuild && !pulse.buildUpdateAvailable);

  /** Reloads the page, and shows drafts first if there are any. */
  export function requestReload(build = false) {
    if (busy || review) return;
    forBuild = build;
    const pending = work();
    if (pending.areas.length || pending.reasons.length) review = pending;
    else reload();
  }

  function acceptReload() {
    const reviewed = review;
    review = null;
    if (!reviewed || busy || isOver) return;
    if (JSON.stringify(work()) !== JSON.stringify(reviewed)) {
      shell.notifyToast({ kind: 'error', message: 'Your unsaved work changed. Review drafts again before reloading.' });
      return;
    }
    reload();
  }

  $effect(() => { if (isOver) review = null; });
</script>

{#if pulse.authRescue}
  <NoticeBanner message="Your write was not confirmed. Check your sign-in and the saved record before trying again."
    actionLabel="Check session" onAction={refresh} onDismiss={pulse.dismissAuthRescue}>
    {#if pulse.authRescue.unsavedText}
      <CopyButton text={pulse.authRescue.unsavedText} label="Copy unsaved text" quiet />
    {/if}
    <a href="/settings" target="_blank" rel="noopener noreferrer">Open sign-in{shell.desktop.platform ? '' : ' in a new tab'}</a>
  </NoticeBanner>
{/if}
{#if pulse.offline}
  <NoticeBanner message="Browser is offline. Reconnect to save changes." />
{:else if pulse.serverUnreachable}
  <NoticeBanner message="The factory is restarting or unavailable." actionLabel="Retry now" onAction={pulse.checkHealth} />
{/if}
{#if pulse.buildUpdateAvailable}
  <div class="build">
    <NoticeBanner variant="status" message="New build available." actionLabel="Reload when ready"
      onAction={() => requestReload(true)} onDismiss={pulse.dismissUpdate} />
  </div>
{/if}
{#if review}
  <ReloadReview areas={review.areas} reasons={reasons()} onStay={() => { review = null; }} onReload={acceptReload} />
{/if}

{#if pulse.awayChanges.length}
  <NoticeBanner onDismiss={pulse.dismissAway}>
    <details>
      <summary>While you were away ({pulse.awayChanges.length})</summary>
      <p>Changes between two checks{pulse.awayPartial ? ' · partial coverage' : ''}. Only runs seen in both are shown.</p>
      <ul>
        {#each pulse.awayChanges as { run, kind } (run.runId)}
          <li><a href={run.href}>{run.repoName} #{run.workItemKey}</a> · {kind === 'pending' ? 'New request' : stageLabel(run.stage!)}</li>
        {/each}
      </ul>
    </details>
  </NoticeBanner>
{/if}

<style>
  summary { cursor: pointer; font-weight: 600; }
  ul { max-block-size: 25dvh; overflow-y: auto; padding-inline-start: var(--space-5); }
  .build :global(.notice) { padding-block: var(--space-1); gap: var(--space-2); }
</style>
