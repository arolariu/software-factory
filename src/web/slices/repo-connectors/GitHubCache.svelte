<script lang="ts">
  import { onMount } from 'svelte';
  import type { GitHubCacheStatusDto } from '../../../shared/slices/repositories/schemas.js';
  import { readPortal, sendStore } from '../../shell/http/client.js';
  import SourceObservation, { refreshProblems } from './SourceObservation.svelte';

  let { id, generation, busy }: { id: string; generation: number; busy: boolean } = $props();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let status = $state.raw<GitHubCacheStatusDto>();
  let error = $state('');
  let loading = $state(false);
  async function load(refresh = false) {
    clearTimeout(timer);
    const url = `/api/connections/${encodeURIComponent(id)}/github-cache`;
    const { signal } = controller;
    loading = true;
    try {
      const next = refresh ? await sendStore<GitHubCacheStatusDto>(url, 'POST', { generation }, signal)
        : await readPortal<GitHubCacheStatusDto>(url, signal);
      if (signal.aborted) return;
      if (!next || next.generation !== generation) {
        error = 'The connection changed. Reload Settings.';
        return;
      }
      status = next;
      error = '';
      timer = setTimeout(() => void load(), next.state === 'preparing' ? 1500 : 30_000);
    } catch {
      if (!signal.aborted) error = 'Could not check the local copy. Check access and reopen this panel.';
    } finally { loading = false; }
  }
  onMount(() => {
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  });
</script>

<div class="copy">
  <span role="status">
    Local copy:
    {#if error}{error}
    {:else if !status}Checking
    {:else if status.state === 'preparing'}{status.verified ? 'Refreshing Git history' : 'Downloading Git history'}
    {:else if status.state === 'idle'}No local copy available
    {:else if status.state === 'failed'}
      {status.verified ? 'Stale. Refresh failed.' : 'Download failed.'}
      {refreshProblems[status.problem ?? 'FETCH_FAILED']}
    {:else if status.information === 'failed'}Source ready. The index branch could not be downloaded.
    {:else}Ready{status.information === 'ready' ? ' with index branch' : ''}
    {/if}
  </span>
  {#if !error && status?.verified}
    <SourceObservation source={status.verified} label="Last verified" />
  {/if}
  {#if !error && status && status.state !== 'preparing'}
    <button type="button" disabled={loading || busy} onclick={() => void load(true)}>
      {status.state === 'failed' || status.information === 'failed' ? 'Retry download' :
        status.state === 'idle' ? 'Download repository' : 'Refresh local copy'}
    </button>
  {/if}
</div>

<style>
  .copy { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
</style>
