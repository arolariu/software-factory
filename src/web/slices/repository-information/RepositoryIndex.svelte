<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
  import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
  import type { InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
  import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
  import { accessProblem } from '../../shell/http/client.js';
  import { cancelIndex, readIndex, recheckIndex, startIndex } from './api.js';

  let { connection, confirm, busy }: {
    connection: ConnectionItemDto;
    confirm: ((request: ConfirmRequest) => Promise<boolean>) | undefined;
    busy: boolean;
  } = $props();
  const controller = new AbortController();
  const { signal } = controller;
  const states = { current: 'Current', stale: 'Out of date', not_indexed: 'Not indexed', empty: 'No eligible evidence', blocked: 'Blocked' };
  const phases = { idle: '', reading: 'Reading repository', extracting: 'Indexing files',
    verifying: 'Verifying revisions', publishing: 'Publishing index', reconciling: 'Checking publication' };
  const messages = {
    ACCESS_DENIED: 'Check repository permissions and reconnect before indexing.',
    ADOPTION_REQUIRED: 'An existing index needs verification before this factory can use it.',
    INCOMPATIBLE: 'This index uses an unsupported format. Re-index with the factory that published it or update this factory.',
    FOREIGN_BRANCH: 'The branch could not be verified. Check its contents before rechecking.',
    BRANCH_DELETED: 'The index branch is missing. Restore the verified branch, then recheck.',
    BRANCH_OCCUPIED: 'Switch away from the information branch in all worktrees, then try again.',
    PUSH_REFUSED: 'GitHub refused the update. Check branch rules, signing requirements and write access, then recheck the index.',
    CACHE_UNAVAILABLE: 'Refresh the local copy. Check Git, repository access and free space, then recheck the index.',
    SOURCE_CHANGED: 'The source changed. Review the latest revision before retrying.',
    HEAD_CHANGED: 'The index changed. Recheck before continuing.',
    LIMIT_EXCEEDED: 'The repository exceeds the indexing limits. Reduce eligible content before retrying.',
    UNVERIFIED: 'Publication is unconfirmed. Recheck the branch before starting another operation.',
    CANCELLED: 'Indexing cancelled. No changes were published.',
    TIMEOUT: 'Indexing timed out. Recheck the branch before retrying.',
    FAILED: 'Indexing failed. Check repository access and recheck the branch.',
  };
  const labels = { adopt: 'Verify and adopt', index: 'Index repository', reindex: 'Re-index repository' };
  let status = $state.raw<InformationStatusDto>();
  let error = $state('');
  let pending = $state(false);
  let cancelRequest = $state<string>();
  const cancelling = $derived(!!cancelRequest && cancelRequest === status?.operationId);
  let heading: HTMLElement;
  let timer: ReturnType<typeof setTimeout>;
  let version = 0;
  const active = $derived(pending || !!status?.operationId);
  const publishing = $derived(status?.phase === 'publishing' || status?.phase === 'reconciling');
  const action = $derived(status?.reason === 'ADOPTION_REQUIRED' ? 'adopt' :
    status?.state === 'not_indexed' ? 'index' : 'reindex');
  const available = $derived(status && (status.state !== 'blocked' || action === 'adopt') &&
    status.reason !== 'ACCESS_DENIED' && status.reason !== 'UNVERIFIED' && !error);

  function failed(cause: unknown) {
    error = accessProblem(cause) ? messages.ACCESS_DENIED : 'Could not check the repository index. Recheck to see its latest state.';
  }
  function accept(next: InformationStatusDto) {
    if (next.generation !== (connection.generation ?? status?.generation ?? next.generation)) {
      error = 'This connection changed. Reload Settings to review the new connection.';
      clearTimeout(timer);
      return;
    }
    status = next;
    error = '';
    schedule();
  }
  function schedule() {
    clearTimeout(timer);
    if (active && !signal.aborted) timer = setTimeout(() => void load(), 1500);
  }
  async function load(recheck = false) {
    const ticket = ++version;
    try {
      const next = await (recheck ? recheckIndex : readIndex)(connection.id, signal);
      if (signal.aborted || ticket !== version) return;
      accept(next);
    } catch (cause) {
      if (!signal.aborted && ticket === version) failed(cause);
    }
  }
  onMount(() => {
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  });

  function confirmation(current: InformationStatusDto, intent: keyof typeof labels): ConfirmRequest {
    const { source, head, audit } = current;
    const adopting = intent === 'adopt';
    return {
      title: `${labels[intent]}?`, confirmLabel: labels[intent], cancelLabel: 'Cancel',
      message: adopting ? 'Verify the existing index against committed files. This does not change Git history.' :
        'Everyone with repository access can read the derived terms, links and declarations in Git history.' +
        (connection.provider === 'github' && connection.host === 'github.com'
          ? ' The first index and large updates use unsigned Git commits.' : ''),
      detail: `${connection.name}: ${source?.ref} at ${source?.commit}. Target: ${INFORMATION_BRANCH}` +
        (head ? ` at ${head}` : '') + (adopting && audit ? `. ${audit.lastIndexedBy.name}, ${audit.lastIndexedAt}` : '') +
        (audit && audit.source.ref !== source?.ref ? `. Previous source: ${audit.source.ref}.` : ''),
    };
  }
  async function start() {
    if (!status?.source || !confirm || active || busy) return;
    const { source, head, generation } = status;
    const intent = action;
    const accepted = await confirm(confirmation(status, intent));
    if (!accepted || signal.aborted || busy || active) return;
    pending = true;
    schedule();
    try {
      const result = await startIndex(connection.id, { generation, requestId: crypto.randomUUID(), action: intent,
        expectedHead: head, expectedSource: source }, signal);
      if (!signal.aborted) accept(result);
    } catch (cause) {
      if (!signal.aborted) failed(cause);
    } finally {
      version++;
      pending = false;
      cancelRequest = undefined;
      schedule();
      await tick();
      if (!signal.aborted && document.activeElement === document.body) heading.focus();
    }
  }
  async function cancel() {
    if (!status?.operationId || cancelling || publishing) return;
    const id = status.operationId;
    cancelRequest = id;
    try {
      const next = await cancelIndex(connection.id, id, signal);
      if (status?.operationId === id && !signal.aborted) accept(next);
    } catch (cause) {
      if (!signal.aborted && status?.operationId === id) { cancelRequest = undefined; failed(cause); }
    }
  }
</script>

<div class="index" role="group" aria-label={`Repository index for ${connection.name}`}>
  <div class="row">
    <strong tabindex="-1" bind:this={heading}>Repository index</strong>
    <span role="status" aria-atomic="true">
      {#if error}{error}
      {:else if active}
        {publishing ? 'Publishing index. Cancellation is no longer possible.' : cancelling ? 'Cancelling' :
          status?.operationId ? phases[status.phase] : 'Starting indexing'}
        {#if status?.total} {status.done}/{status.total}{/if}
      {:else if status}
        {status.reason === 'ADOPTION_REQUIRED' ? 'Existing index' : states[status.state]}
        {#if status.reason === 'LIMIT_EXCEEDED' && status.limit}
          {status.limit.resource}: {status.limit.actual.toLocaleString()} {status.limit.unit}
          exceeds the limit of {status.limit.maximum.toLocaleString()}. Reduce eligible content and retry.
        {:else if status.reason} {messages[status.reason]}{/if}
      {:else}Checking index{/if}
    </span>
    <div class="actions">
      {#if active && !error}
        {#if !publishing}
          <button type="button" disabled={!status?.operationId || cancelling} onclick={cancel}>Cancel indexing</button>
        {/if}
      {:else}
        {#if available}
          <button type="button" aria-haspopup="dialog" disabled={busy || !confirm} onclick={start}>{labels[action]}</button>
        {/if}
        {#if status || error}
          <button type="button" disabled={busy} aria-label={`Recheck repository index for ${connection.name}`}
            onclick={() => void load(true)}>Recheck index</button>
        {/if}
      {/if}
    </div>
  </div>
  {#if status && !error && !active}
    {#if status.source}
      <p>Source: <code>{status.source.ref}</code> at <code>{status.source.commit.slice(0, 10)}</code></p>
    {/if}
    {#if status.audit}
      <p>Indexed <code>{status.audit.source.commit.slice(0, 10)}</code> by {status.audit.lastIndexedBy.name}
        on <time datetime={status.audit.lastIndexedAt}>{new Date(status.audit.lastIndexedAt).toLocaleString()}</time>.
        Index: <code>{status.head?.slice(0, 10)}</code></p>
    {/if}
    {#if status.counts}
      <p>{status.counts.files} files, {status.counts.sections} sections, {status.counts.symbols} declarations,
        {status.counts.references} links, {status.counts.skipped} skipped</p>
    {/if}
  {/if}
</div>

<style>
  .index { display: grid; gap: 4px; padding: 7px 10px; background: var(--canvas); border-radius: var(--radius); overflow-wrap: anywhere; }
  .row, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .actions { margin-inline-start: auto; }
  p { margin: 0; font-size: var(--text-label); }
</style>
