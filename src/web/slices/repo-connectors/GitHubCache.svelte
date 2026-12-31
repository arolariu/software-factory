<script lang="ts">
  import { onMount } from 'svelte';
  import type { GitHubCacheStatusDto } from '../../../shared/slices/repositories/schemas.js';
  import { readPortal, sendStore } from '../../shell/http/client.js';

  let { id, generation, busy }: { id: string; generation: number; busy: boolean } = $props();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let status = $state.raw<GitHubCacheStatusDto>();
  let error = $state('');
  let loading = $state(false);
  async function load(refresh = false) {
    const url = `/api/connections/${encodeURIComponent(id)}/github-cache`;
    const { signal } = controller;
    loading = true;
    try {
      const next = refresh ? await sendStore<GitHubCacheStatusDto>(url, 'POST', { generation }, signal)
        : await readPortal<GitHubCacheStatusDto>(url, signal);
      if (signal.aborted) return;
      if (!next || next.generation !== generation) {
        error = 'The connection changed. Reload Repositories.';
        return;
      }
      status = next;
      error = '';
      if (next.state === 'preparing') timer = setTimeout(() => void load(), 1500);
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
  <span aria-live="polite">
    Local copy:
    {#if error}{error}
    {:else if !status}Checking
    {:else if status.state === 'preparing'}Downloading Git history
    {:else if status.state === 'idle'}Not downloaded
    {:else if status.state === 'failed'}
      {status.problem === 'CACHE_FULL' ? 'Check disk space and the 2 GiB repository limit.' : 'Download failed. Check Git, network and repository access.'}
    {:else if status.information === 'failed'}Source ready. The index branch could not be downloaded.
    {:else}Ready{status.information === 'ready' ? ' with index branch' : ''}
    {/if}
  </span>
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
