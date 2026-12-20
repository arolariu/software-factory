<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { BrainstormCommandDto, BrainstormDetailDto, BrainstormWorkspaceDto } from '../../../shared/slices/issues/brainstorm.js';
  import { useShell } from '../../shell/context.js';
  import { accessProblem, problemCode } from '../../shell/http/client.js';
  import { bindRouteRead, type Source } from '../../shell/http/route-read.svelte.js';
  import { brainstormingPath, narrowed } from '../../shell/routing/routes.js';
  import { fetchIssueDetail } from './api.js';
  import { boardProblem, commandRejected, readBoard, sendBrainstormCommand, watchBoard, type BoardCommandOutcome } from './brainstorm-api.js';
  import { brainstormStarts, rememberPublication, retirePublishedDraft } from './composer-drafts.svelte.js';
  import BrainstormBoard from './components/BrainstormBoard.svelte';

  const { read }: { read: Source<BrainstormWorkspaceDto> } = $props();
  const shell = useShell();
  const controller = new AbortController();
  const { signal } = controller;
  let binding = $state.raw<Omit<BrainstormWorkspaceDto, 'board'>>();
  let board = $state.raw<BrainstormDetailDto>();
  let busy = $state(false), polling = $state(false), stale = $state(false), revoked = $state(false);
  let error = $state(''), confirmation = $state(''), editing = $state(false), name = $state('');
  let reading: Promise<void> | undefined;
  let dirty = false, publishRequested = false, handled = false;
  let stopWatching: (() => void) | undefined;
  const connection = $derived(shell.connections?.find(c => c.id === binding?.connectionId && c.repoId === binding.repoId &&
    c.access === 'checked' && c.state === 'connected' && (c.generation === undefined || c.generation === binding.generation)));
  const title = $derived(board && connection ? board.displayName ?? board.title : 'Brainstorm');
  const canRename = $derived(board && connection && !['published', 'publishing', 'uncertain'].includes(board.state));
  const route = bindRouteRead('factory:brainstorm', () => read, outcome => {
    if (signal.aborted) return;
    if (!outcome.ok) { fail(outcome.error); return; }
    const { board: detail, ...target } = outcome.value;
    error = '';
    binding = target;
    board = detail;
  });

  function fail(problem: unknown) {
    if (signal.aborted) return;
    if (accessProblem(problem) || problemCode(problem) === 'NOT_FOUND') {
      revoked = true;
      controller.abort();
      board = undefined;
      binding = undefined;
      confirmation = '';
    }
    error = boardProblem(problemCode(problem));
  }

  async function published() {
    if (handled || !board?.publication || !connection) return;
    handled = true;
    stopWatching?.();
    polling = false;
    error = '';
    const target = connection, { id, publication } = board;
    // The receipt is authoritative even if navigation cancels the optional issue refresh.
    retirePublishedDraft(shell, target, id);
    if (publishRequested) {
      publishRequested = false;
      try {
        const detail = await fetchIssueDetail(target.id, publication.key, signal);
        if (signal.aborted) return;
        if (detail.issue.key !== publication.key) throw new Error('Unexpected issue');
        rememberPublication(shell, target, detail);
        confirmation = `Created work item #${publication.key} in ${target.name}.`;
        shell.refreshSummary?.();
      } catch (problem) {
        if (accessProblem(problem)) { fail(problem); return; }
        error = 'The issue was created. Sync the repository to refresh the Issues list.';
      }
    }
  }

  async function refresh() {
    if (!board || !connection || board.publication || signal.aborted) return;
    if (reading) { dirty = true; return reading; }
    const target = connection.id, key = board.id;
    let previous = board;
    reading = (async () => {
      do {
        dirty = false;
        previous = await readBoard(target, key, signal, previous);
        if (signal.aborted) return;
        if (stale) { error = ''; stale = false; }
        board = previous;
        if (previous.publication) { await published(); return; }
      } while (dirty && !signal.aborted);
    })().finally(() => { reading = undefined; });
    return reading;
  }

  $effect(() => {
    if (!canRename) editing = false;
    if (!board || signal.aborted || !connection) return;
    if (binding?.startRequestId) brainstormStarts(shell, connection).settle(binding.startRequestId, board.id);
    if (board.publication) { void published(); return; }
    stopWatching ??= watchBoard(connection.id, board.id, board.sequence, refresh, signal,
      () => { polling = true; }, problem => { stale = true; fail(problem); });
  });
  onDestroy(() => controller.abort());

  async function command(input: BrainstormCommandDto): Promise<BoardCommandOutcome> {
    if (!board || !connection || busy || signal.aborted) return 'rejected';
    let accepted = false;
    busy = true;
    error = '';
    publishRequested = input.action === 'approve' || input.action === 'recheck';
    try {
      await sendBrainstormCommand(connection.id, board.id, input, signal);
      accepted = true;
      await refresh();
      return 'accepted';
    } catch (problem) {
      if (board?.publication && !accessProblem(problem)) return 'accepted';
      fail(problem);
      if (board && !signal.aborted) await refresh().catch(fail);
      if (accepted) return 'accepted';
      return commandRejected(problem) ? 'rejected' : 'uncertain';
    } finally { busy = false; }
  }
  async function rename() {
    if (!board || !canRename || !name.trim()) return;
    if (await command({ action: 'rename', requestId: crypto.randomUUID(), expectedSequence: board.sequence, name: name.trim() }) === 'accepted') {
      editing = false;
    }
  }
</script>

<div class="session">
  <header>
    <div class="heading">
      <a href={narrowed(brainstormingPath, shell.scope)}>Brainstorming</a>
      {#if connection}<span class="muted">{connection.name}</span>{/if}
    </div>
    <button type="button" class="quiet-action" onclick={() => shell.navigate(narrowed('/issues', shell.scope))}>Back to issues</button>
    {#if editing && canRename}
      <form onsubmit={e => { e.preventDefault(); void rename(); }}>
        <input aria-label="Session name" bind:value={name} maxlength="256" />
        <button class="primary" disabled={busy || !name.trim()}>Save name</button>
        <button type="button" onclick={() => editing = false}>Cancel</button>
      </form>
    {:else}
      <h1>{title}</h1>
      {#if canRename}
        <button type="button" class="quiet-action" disabled={busy} onclick={() => {
          name = title; editing = true;
        }}>Rename</button>
      {/if}
    {/if}
  </header>
  {#if error}<p class="notice" role="alert">{error}</p>{/if}
  {#if revoked}
    <p>Reopen Brainstorms after restoring access.</p>
  {:else if binding && !shell.connections && shell.connectionsFailed}
    <p role="alert" class="notice">Could not load repositories to verify access to this discussion.</p>
    <button type="button" onclick={() => void shell.refreshSession?.()}>Retry</button>
  {:else if binding && shell.connections && !connection}
    <p>Reopen Brainstorms after restoring access to the original repository.</p>
  {:else if board && connection}
    {#if polling}<p class="muted" role="status">Live updates disconnected. Checking every five seconds.</p>{/if}
    {#if confirmation}<p role="status" class="notice">{confirmation}</p>{/if}
    <div class="sheet discussion">
      <BrainstormBoard {board} connectionId={connection.id} onLost={fail}
        busy={busy || stale} local={connection.provider === 'local_git'} onCommand={command} />
    </div>
  {:else if error}
    <button type="button" onclick={() => void route.refresh()}>Retry</button>
  {:else}
    <p role="status">Loading discussion…</p>
  {/if}
</div>

<style>
  .session { display: flex; flex-direction: column; block-size: calc(100dvh - 80px); gap: var(--space-2); }
  header { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: var(--space-1) var(--space-3); }
  .heading, form { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); align-items: center; }
  .heading { font-size: var(--text-label); }
  .heading > span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  header > button { justify-self: end; }
  h1 { margin: 0; font-size: var(--text-title); line-height: 1.25; letter-spacing: -.02em; overflow-wrap: anywhere;
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  form { grid-column: 1 / -1; }
  input { flex: auto; min-inline-size: 0; }
  p { margin: 0; }
  .discussion { display: flex; flex-direction: column; flex: auto; min-block-size: 0; padding: 0; }
  @media (max-width: 680px) {
    h1 { font-size: var(--text-decision); }
    .heading { flex-wrap: nowrap; }
    .session { block-size: calc(100dvh - 92px); }
  }
</style>
