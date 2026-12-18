<script lang="ts">
  import type { createShellPulse } from '../shell-pulse.svelte.js';
  import NoticeBanner from '../ui/NoticeBanner.svelte';
  import CopyButton from '../ui/CopyButton.svelte';

  const { pulse, reload, refresh }: {
    pulse: ReturnType<typeof createShellPulse>; reload: () => void; refresh: () => void;
  } = $props();
</script>

{#if pulse.offline}
  <NoticeBanner message="Browser is offline. Reconnect to save changes." />
{:else if pulse.serverUnreachable}
  <NoticeBanner message="The factory is restarting or unavailable." actionLabel="Retry now" onAction={pulse.checkHealth} />
{/if}
{#if pulse.buildUpdateAvailable}
  <NoticeBanner variant="status" message="A newer factory build is running." actionLabel="Reload when ready"
    onAction={reload} onDismiss={pulse.dismissUpdate} />
{/if}
{#if pulse.authRescue}
  <NoticeBanner message="Your write was not confirmed. Check your sign-in and the saved record before trying again."
    actionLabel="Check session" onAction={refresh} onDismiss={pulse.dismissAuthRescue}>
    {#if pulse.authRescue.unsavedText}
      <CopyButton text={pulse.authRescue.unsavedText} label="Copy unsaved text" quiet />
    {/if}
    <a href="/settings" target="_blank" rel="noopener noreferrer">Open sign-in in a new tab</a>
  </NoticeBanner>
{/if}
