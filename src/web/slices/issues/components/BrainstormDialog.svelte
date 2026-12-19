<script lang="ts">
  import { onMount } from 'svelte';
  import type {
    BrainstormCommandDto, BrainstormDetailDto, BrainstormOptionsDto, BrainstormSummaryDto, StartBrainstormDto,
  } from '../../../../shared/slices/issues/brainstorm.js';
  import {
    BRAINSTORM_MAX_AGENTS, BRAINSTORM_MIN_AGENTS, BRAINSTORM_ROUNDS, BRAINSTORM_SLOTS,
  } from '../../../../shared/slices/issues/constants.js';
  import type { DraftIssueDto, IssueCreatedDto } from '../../../../shared/slices/issues/schemas.js';
  import { accessProblem, PortalReadError, problemCode } from '../../../shell/http/client.js';
  import DialogShell from '../../../shell/feedback/DialogShell.svelte';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import type { Connection } from '../../workbench/scope-sync.js';
  import { fetchIssueDetail } from '../api.js';
  import {
    boardProblem, boardStatuses, brainstormOptions, listBrainstorms, readBoard, sendBrainstormCommand,
    startBrainstorm, suggestBrainstormModel, watchBoard, type BoardCommandOutcome,
  } from '../brainstorm-api.js';
  import { COMPOSER_PROMPT_MAX_LENGTH } from '../constants.js';
  import BrainstormBoard from './BrainstormBoard.svelte';

  const { connection, targets, seed, lifetime, onClose, onStarted, onPublished, onRepository }: {
    connection: Connection;
    targets: readonly Connection[];
    seed?: DraftIssueDto | undefined;
    lifetime: AbortSignal;
    onClose: () => void;
    onStarted: ((id: string) => void) | undefined;
    onPublished: (connection: Connection, boardId: string, result?: IssueCreatedDto) => void;
    onRepository: (connection: Connection) => void;
  } = $props();
  const uid = $props.id();
  const controller = new AbortController();
  const signal = $derived(AbortSignal.any([controller.signal, lifetime]));
  let busy = $state(false);
  let error = $state('');
  let revoked = $state(false);
  let options = $state.raw<BrainstormOptionsDto>();
  let history = $state.raw<BrainstormSummaryDto[]>([]);
  let cursor = $state<string | null>(null);
  let board = $state.raw<BrainstormDetailDto>();
  let idea = $state('');
  const counts = Array.from({ length: BRAINSTORM_MAX_AGENTS - BRAINSTORM_MIN_AGENTS + 1 }, (_, i) => i + BRAINSTORM_MIN_AGENTS);
  let agents = $state<number>(BRAINSTORM_MIN_AGENTS);
  let mainId = $state('');
  let otherId = $state('');
  let effort = $state('');
  let otherEffort = $state('');
  let cross = $state(false);
  let polling = $state(false);
  let stale = $state(false);
  let attempt: { input: string; requestId: string } | undefined;
  let stopWatching: (() => void) | undefined;
  let publishRequested = false;
  let reading: Promise<void> | undefined;
  let dirty = false;

  const main = $derived(options?.models.find(m => m.id === mainId));
  const otherModels = $derived(options?.models.filter(m => main?.family && m.family && m.family !== main.family) ?? []);
  const other = $derived(otherModels.find(m => m.id === otherId));
  const suggested = $derived(suggestBrainstormModel(options?.models ?? []));
  const alternate = $derived(suggestBrainstormModel(otherModels));
  const effortUnavailable = $derived((effort && !main?.reasoning.includes(effort)) ||
    (cross && otherEffort && !other?.reasoning.includes(otherEffort)));
  const capacity = $derived(!!options && options.available >= agents);
  const maxTurns = $derived((2 * agents + 1) * BRAINSTORM_ROUNDS);
  const proposedSeed = $derived(draftSeed());
  const canStart = $derived(options?.availability.available && options.accountId && main && proposedSeed &&
    (!cross || other) && !effortUnavailable && capacity && !busy);

  function fail(problem: unknown, source?: 'repository') {
    if (signal.aborted) return;
    if (accessProblem(problem) || problemCode(problem) === 'NOT_FOUND') {
      revoked = true;
      controller.abort();
      board = undefined;
      history = [];
      options = undefined;
      idea = '';
      attempt = undefined;
    }
    error = boardProblem(problemCode(problem), source);
  }

  async function load(more = false) {
    busy = true;
    error = '';
    try {
      if (seed) {
        const result = await brainstormOptions(connection.id, signal);
        if (signal.aborted) return;
        options = result;
        if (!mainId) { mainId = suggested.id; effort = suggested.effort; }
        if (!otherId) { otherId = alternate.id; otherEffort = alternate.effort; }
      } else {
        const result = await listBrainstorms(connection.id, more ? cursor : null, signal);
        if (signal.aborted) return;
        history = more ? [...history, ...result.items.filter(item => !history.some(old => old.id === item.id))] : result.items;
        cursor = result.nextCursor;
      }
    } catch (problem) { fail(problem, 'repository'); }
    finally { busy = false; }
  }

  async function refresh(key: string) {
    if (board?.publication) return;
    if (reading) { dirty = true; return reading; }
    reading = (async () => {
      do {
        dirty = false;
        const next = await readBoard(connection.id, key, signal, board);
        if (signal.aborted) return;
        if (stale) { error = ''; stale = false; }
        board = next;
        if (next.publication) {
          stopWatching?.();
          polling = false;
          error = '';
          let result: IssueCreatedDto | undefined;
          if (publishRequested) {
            publishRequested = false;
            try {
              const { issue, description } = await fetchIssueDetail(connection.id, next.publication.key, signal);
              result = { issue, description };
            } catch (problem) {
              if (accessProblem(problem)) throw problem;
              error = 'The issue was created. Sync the repository to refresh the Issues list.';
            }
          }
          if (!signal.aborted) onPublished(connection, next.id, result);
          return;
        }
      } while (dirty && !signal.aborted);
    })().finally(() => { reading = undefined; });
    return reading;
  }

  async function enter(key: string) {
    await refresh(key);
    if (signal.aborted || !board || board.publication) return;
    stopWatching?.();
    stopWatching = watchBoard(connection.id, key, board.sequence,
      () => refresh(key), signal, () => { polling = true; }, problem => { stale = true; fail(problem); });
  }

  async function openSaved(key: string) {
    busy = true;
    error = '';
    try { await enter(key); }
    catch (problem) { fail(problem, 'repository'); }
    finally { busy = false; }
  }

  function draftSeed(): StartBrainstormDto['seed'] | undefined {
    const prompt = idea.trim();
    const title = seed?.title?.trim();
    const body = seed?.body;
    const labels = seed?.labels ?? [];
    if (prompt) return { prompt, ...(title && { title }), ...(body && { body }), labels };
    if (title) return { title, ...(body && { body }), labels };
    if (body?.trim()) return { body, labels };
    return undefined;
  }

  async function start() {
    if (!proposedSeed || !canStart || !options?.accountId || !main) return;
    const config = {
      accountId: options.accountId, agents, seed: proposedSeed,
      ...(connection.generation !== undefined && { expectedGeneration: connection.generation }),
      primary: { model: main.id, ...(effort && { reasoningEffort: effort }) },
      ...(cross && other && { secondary: { model: other.id, ...(otherEffort && { reasoningEffort: otherEffort }) } }),
    };
    const fingerprint = JSON.stringify(config);
    if (attempt?.input !== fingerprint) attempt = { input: fingerprint, requestId: crypto.randomUUID() };
    busy = true;
    error = '';
    try {
      const receipt = await startBrainstorm(connection.id, { ...config, requestId: attempt.requestId }, signal);
      if (signal.aborted) return;
      onStarted?.(receipt.id);
      await enter(receipt.id);
    } catch (problem) { fail(problem); }
    finally { busy = false; }
  }

  async function command(input: BrainstormCommandDto): Promise<BoardCommandOutcome> {
    if (!board || busy) return 'rejected';
    const key = board.id;
    let accepted = false;
    busy = true;
    error = '';
    publishRequested = input.action === 'approve' || input.action === 'recheck';
    try {
      await sendBrainstormCommand(connection.id, key, input, signal);
      accepted = true;
      if (!signal.aborted) await refresh(key);
      return 'accepted';
    } catch (problem) {
      if (board?.publication && !accessProblem(problem)) return 'accepted';
      fail(problem);
      if (board && !signal.aborted) await refresh(key).catch(fail);
      if (accepted) return 'accepted';
      return problem instanceof PortalReadError && problem.status < 500 && problem.status !== 408 && problem.status !== 429
        ? 'rejected' : 'uncertain';
    } finally { busy = false; }
  }

  onMount(() => {
    idea = seed?.prompt ?? '';
    void load();
    return () => { controller.abort(); };
  });
</script>

{#snippet setupActions()}
  <button type="button" onclick={onClose}>Cancel</button>
  <button type="button" class="primary" disabled={!canStart} onclick={() => void start()}>Start brainstorming</button>
{/snippet}

{#snippet topic()}<span class="topic">{board?.title}</span>{/snippet}

<DialogShell open title={board ? topic : seed ? 'Brainstorm with AI' : 'Brainstorms'}
  subtitle={`${board ? 'Brainstorm with AI · ' : ''}${connection.name} · ${connection.provider === 'local_git' ? 'Classic Git' : 'GitHub'}`}
  width={board ? '1060px' : '660px'} height={board?.posts.length ? '840px' : undefined}
  {onClose} {...(!revoked && seed && !board ? { footer: setupActions } : {})}>
  <div class="content" class:discussion={!!board}>
    {#if error}<p class="notice" role="alert">{error}</p>{/if}
    {#if revoked}
      <p class="muted">Reopen Brainstorms after restoring access.</p>
    {:else if board}
      {#if polling}<p class="muted" role="status">Live updates disconnected. Checking every five seconds.</p>{/if}
      <BrainstormBoard {board} busy={busy || stale} local={connection.provider === 'local_git'} onCommand={command} />
    {:else if seed}
      <label for={`${uid}-idea`}>What are you exploring?</label>
      <textarea id={`${uid}-idea`} rows="3" bind:value={idea} maxlength={COMPOSER_PROMPT_MAX_LENGTH}
        placeholder="Describe the idea, question, or problem…" disabled={busy}></textarea>
      {#if seed.title || seed.body || seed.labels?.length}
        <details><summary>Also include the current draft</summary>
          <strong>{seed.title}</strong><p class="copy">{seed.body}</p><p>{seed.labels?.join(', ')}</p>
        </details>
      {/if}
      {#if options?.availability.available}
        <div class="row">
          <label for={`${uid}-agents`}>Agents</label>
          <select id={`${uid}-agents`} bind:value={agents} disabled={busy}>
            {#each counts as count}
              <option value={count}>{count}</option>
            {/each}
          </select>
          <span class="muted" data-numeric>{`${options.available} of ${options.total} agents available`}</span>
          <button class="quiet-action" type="button" disabled={busy} onclick={() => void load()}>Refresh availability</button>
        </div>
        {#if !capacity}<p role="status" class="muted">{boardProblem('BRAINSTORM_BUSY')}</p>{/if}
        <div class="models">
          <div><label for={`${uid}-model`}>Model</label>
            <select id={`${uid}-model`} value={mainId} disabled={busy} onchange={e => {
              mainId = e.currentTarget.value; effort = '';
              if (!other) { otherId = alternate.id; otherEffort = alternate.effort; }
            }}>
              {#if !main}<option value="">Choose an available model</option>{/if}
              {#each options.models as m}<option value={m.id}>{m.name}</option>{/each}
            </select>
          </div>
          <div><label for={`${uid}-effort`}>Reasoning effort</label>
            <select id={`${uid}-effort`} bind:value={effort} disabled={busy || (!effort && !main?.reasoning.length)}>
              <option value="">Model default</option>
              {#each main?.reasoning ?? [] as choice}<option>{choice}</option>{/each}
            </select>
          </div>
        </div>
        <label class="row"><input type="checkbox" disabled={busy || (!cross && !otherModels.length)} bind:checked={cross} />
          Include a second model family</label>
        {#if !otherModels.length}
          <p class="muted">A second enabled, recognizable model family is needed for cross-family review.</p>
        {/if}
        {#if cross}
          <div class="models">
            <div><label for={`${uid}-other`}>Second model</label>
              <select id={`${uid}-other`} bind:value={otherId} onchange={() => { otherEffort = ''; }} disabled={busy}>
                {#if !other}<option value="">Choose an available model</option>{/if}
                {#each otherModels as m}<option value={m.id}>{m.name}</option>{/each}
              </select>
            </div>
            <div><label for={`${uid}-other-effort`}>Second reasoning effort</label>
              <select id={`${uid}-other-effort`} bind:value={otherEffort} disabled={busy || (!otherEffort && !other?.reasoning.length)}>
                <option value="">Model default</option>
                {#each other?.reasoning ?? [] as choice}<option>{choice}</option>{/each}
              </select>
            </div>
          </div>
        {/if}
        {#if effortUnavailable}
          <p role="alert">A selected reasoning effort is no longer available. Choose a supported effort or Model default.</p>
        {/if}
        {#if main && (!cross || other)}
          <div class="summary">
            <strong>{cross && other ? `${Math.ceil(agents / 2)} × ${main.name} + ${Math.floor(agents / 2)} × ${other.name}` : `${agents} × ${main.name}`}</strong>
            {#if !suggested.priced}
              <p>No complete token prices are available. Check the model and effort before starting.</p>
            {:else if main.id === suggested.id}
              <p>Suggested using published prices for 4 input tokens per output token. Actual cost varies.</p>
            {/if}
            {#if cross && suggested.priced && !alternate.priced}
              <p>No complete token prices are available for a second family.</p>
            {/if}
            <p>{`Everyone proposes and reviews. Up to ${maxTurns} model turns across ${BRAINSTORM_ROUNDS} rounds.`}</p>
            {#if agents > BRAINSTORM_SLOTS}
              <p>{`Up to ${BRAINSTORM_SLOTS} agents work at once. Larger groups take longer and can use more credits.`}</p>
            {/if}
            <p>Closing this dialog keeps the discussion going until agreement or the round limit.</p>
          </div>
        {/if}
      {:else if busy}
        <p role="status">Checking agents and available models…</p>
      {:else}
        {#if options}<p role="alert">{boardProblem(options.availability.available ? undefined : options.availability.reasonCode, 'repository')}</p>{/if}
        <button type="button" onclick={() => void load()}>Retry setup</button>
      {/if}
      <p class="muted">Copilot receives your draft and available repository context. More agents and higher effort can use more credits. The board stays private to this Factory.</p>
    {:else}
      {#if targets.length > 1}
        <label for={`${uid}-repo`}>Repository</label>
        <select id={`${uid}-repo`} value={connection.id} onchange={e => onRepository(targets.find(t => t.id === e.currentTarget.value)!)}>
          {#each targets as target}<option value={target.id}>{target.name}</option>{/each}
        </select>
      {/if}
      <p class="muted">Reopen a discussion without starting more work. Archived brainstorms are not repository issues.</p>
      <div class="history">
        {#each history as item (item.id)}
          <button class="saved" type="button" disabled={busy} onclick={() => void openSaved(item.id)}>
            <span>{item.title}</span><StatusChip status={boardStatuses[item.state]} />
            <time datetime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time>
          </button>
        {/each}
      </div>
      {#if busy}<p role="status">Loading brainstorms…</p>
      {:else if error}<button type="button" onclick={() => void load()}>Retry</button>
      {:else if !history.length}<p>No brainstorms yet. Open New work item and choose Brainstorm with AI.</p>
      {:else if cursor}<button type="button" onclick={() => void load(true)}>Load more</button>{/if}
    {/if}
  </div>
</DialogShell>

<style>
  .content { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); padding: var(--space-4) var(--space-5); }
  .discussion { display: flex; flex-direction: column; block-size: 100%; padding: 0; }
  .discussion > p { margin: var(--space-3) var(--space-5) 0; }
  .topic {
    font-size: var(--text-title); font-weight: 680; line-height: 1.25; letter-spacing: -.02em;
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden;
  }
  @media (max-width: 680px) {
    .topic { font-size: var(--text-decision); }
  }
  .models { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: var(--space-3); }
  .models > div { display: grid; gap: var(--space-1); }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  label, summary { font-size: var(--text-label); font-weight: 650; }
  textarea, select { min-inline-size: 0; font: inherit; }
  textarea { resize: vertical; }
  p { margin: 0; }
  .copy { white-space: pre-wrap; }
  .summary { display: grid; gap: var(--space-1); padding: var(--space-3); background: var(--quiet); border-radius: var(--radius); }
  .history { display: grid; }
  .saved { display: flex; gap: var(--space-2); flex-wrap: wrap; align-items: center; padding: var(--space-3) 0; border: 0; border-top: 1px solid var(--line); border-radius: 0; text-align: start; }
  .saved > span { flex: 1 1 18ch; }
  time { color: var(--muted); font-size: var(--text-label); }
  @media (max-width: 500px) { .models { grid-template-columns: minmax(0, 1fr); } }
</style>
