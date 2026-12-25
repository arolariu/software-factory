<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { BrainstormOptionsDto, StartBrainstormDto } from '../../../../shared/slices/issues/brainstorm.js';
  import {
    BRAINSTORM_MAX_AGENTS, BRAINSTORM_MIN_AGENTS, BRAINSTORM_ROUNDS, BRAINSTORM_SLOTS,
  } from '../../../../shared/slices/issues/constants.js';
  import { brainstormTurns } from '../../../../shared/slices/issues/draft.js';
  import type { DraftIssueDto } from '../../../../shared/slices/issues/schemas.js';
  import type { ConnectionItemDto } from '../../../../shared/slices/repositories/schemas.js';
  import { useShell } from '../../../shell/context.js';
  import { accessProblem, problemCode } from '../../../shell/http/client.js';
  import { boardProblem, brainstormOptions, commandRejected, startBrainstorm, suggestBrainstormModel } from '../brainstorm-api.js';
  import { brainstormStarts, type BrainstormOrigin } from '../composer-drafts.svelte.js';
  import { COMPOSER_PROMPT_MAX_LENGTH } from '../constants.js';
  const { connection, origin, onClose, onStarted }: {
    connection: ConnectionItemDto;
    origin: BrainstormOrigin | undefined;
    onClose: () => void;
    onStarted: (id: string) => void;
  } = $props();
  const uid = $props.id();
  const shell = useShell();
  const starts = untrack(() => brainstormStarts(shell, connection));
  const seed = $derived<DraftIssueDto>(origin?.seed ?? { prompt: '' });
  let pending = $state.raw(starts.pending());
  const controller = new AbortController();
  const { signal } = controller;
  let busy = $state(false);
  let error = $state('');
  let revoked = $state(false);
  let options = $state.raw<BrainstormOptionsDto>();
  let idea = $state('');
  const counts = Array.from({ length: BRAINSTORM_MAX_AGENTS - BRAINSTORM_MIN_AGENTS + 1 }, (_, i) => i + BRAINSTORM_MIN_AGENTS);
  let agents = $state<number>(BRAINSTORM_MIN_AGENTS);
  let mainId = $state('');
  let otherId = $state('');
  let effort = $state('');
  let otherEffort = $state('');
  let cross = $state(false);
  let attempt: { input: string; requestId: string } | undefined;
  // Once it's sent, the request keeps the idea.
  let isSent = false;
  $effect(() => shell.guardLeave?.(() => !isSent && !!idea.trim() && idea.trim() !== (seed.prompt ?? '').trim()));

  const main = $derived(options?.models.find(m => m.id === mainId));
  const otherModels = $derived(options?.models.filter(m => main?.family && m.family && m.family !== main.family) ?? []);
  const other = $derived(otherModels.find(m => m.id === otherId));
  const suggested = $derived(suggestBrainstormModel(options?.models ?? []));
  const alternate = $derived(suggestBrainstormModel(otherModels));
  const effortUnavailable = $derived((effort && !main?.reasoning.includes(effort)) ||
    (cross && otherEffort && !other?.reasoning.includes(otherEffort)));
  const capacity = $derived(!!options && options.available >= agents);
  const turns = $derived(brainstormTurns(agents));
  const proposedSeed = $derived(draftSeed());
  const canStart = $derived(options?.availability.available && options.accountId && main && proposedSeed &&
    (!cross || other) && !effortUnavailable && capacity && !busy);

  function fail(problem: unknown, source?: 'repository') {
    if (signal.aborted) return;
    if (accessProblem(problem) || problemCode(problem) === 'NOT_FOUND') {
      revoked = true;
      controller.abort();
      options = undefined;
      idea = '';
      attempt = undefined;
    }
    error = boardProblem(problemCode(problem), source);
  }

  async function load(startError = '') {
    busy = true;
    error = startError;
    try {
      const result = await brainstormOptions(connection.id, signal);
      if (signal.aborted) return;
      options = result;
      if (!mainId) { mainId = suggested.id; effort = suggested.effort; }
      if (!otherId) { otherId = alternate.id; otherEffort = alternate.effort; }
    } catch (problem) { fail(problem, 'repository'); }
    finally { busy = false; }
  }

  function draftSeed(): StartBrainstormDto['seed'] | undefined {
    const prompt = idea.trim();
    const title = seed.title?.trim();
    const body = seed.body;
    const labels = seed.labels ?? [];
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
    const request = { ...config, requestId: attempt.requestId };
    starts.save(request, origin);
    isSent = true;
    await submit(request);
  }

  async function submit(input: StartBrainstormDto) {
    busy = true;
    error = '';
    try {
      const receipt = await startBrainstorm(connection.id, input, signal);
      if (signal.aborted) return;
      starts.settle(input.requestId, receipt.id);
      onStarted(receipt.id);
    } catch (problem) {
      if (signal.aborted) return;
      if (commandRejected(problem)) {
        starts.settle(input.requestId);
        pending = undefined;
        isSent = false;
      } else pending = input;
      fail(problem);
      if (!pending && !options && !revoked) await load(error);
    } finally { busy = false; }
  }

  async function startOver(input: StartBrainstormDto) {
    const confirmed = await shell.confirm?.({
      title: 'Abandon unconfirmed start?',
      message: 'The previous discussion may already be running. Check the session library before starting another one.',
      detail: 'This forgets the retry request. It does not stop a discussion or discard your draft.',
      cancelLabel: 'Keep request', confirmLabel: 'Abandon request', tone: 'danger',
    });
    if (!confirmed || signal.aborted || busy || pending !== input) return;
    starts.settle(input.requestId);
    pending = undefined;
    isSent = false;
    attempt = undefined;
    await load();
  }

  onMount(() => {
    // The unconfirmed request has the newest idea, unless the draft was changed since.
    const sent = pending?.seed.prompt;
    idea = (starts.isFrom(origin) && sent) || seed.prompt || sent || '';
    isSent = !!pending;
    if (!pending) void load();
    return () => { controller.abort(); };
  });
</script>

  <div class="content">
    {#if error}<p class="notice" role="alert">{error}</p>{/if}
    {#if revoked}
      <p class="muted">Reopen Brainstorms after restoring access.</p>
    {:else if pending}
      {@const request = pending}
      <p role="status">The previous start was not confirmed. Check your saved sessions or retry the same request. It will start work only if the factory did not accept it.</p>
      <div class="summary">
        <strong class="copy">{request.seed.prompt || request.seed.title || request.seed.body}</strong>
        <span>{`${request.agents} agents · ${request.primary.model}${request.secondary ? ` + ${request.secondary.model}` : ''} · up to ${brainstormTurns(request.agents).maximum * BRAINSTORM_ROUNDS} model turns`}</span>
      </div>
      <div class="actions">
        <button type="button" onclick={onClose}>Cancel</button>
        <button type="button" class="danger-action" disabled={busy} onclick={() => void startOver(request)}>Start over</button>
        <button type="button" class="primary" disabled={busy} onclick={() => void submit(request)}>Retry start</button>
      </div>
    {:else}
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
            <p>{`Across ${BRAINSTORM_ROUNDS} rounds: ${turns.normal * BRAINSTORM_ROUNDS} model turns normally, up to ${turns.maximum * BRAINSTORM_ROUNDS} with corrections.`}</p>
            {#if agents > BRAINSTORM_SLOTS}
              <p>{`Up to ${BRAINSTORM_SLOTS} agents work at once. Larger groups take longer and can use more credits.`}</p>
            {/if}
            <p>Leaving the page keeps the discussion running until agreement or the round limit.</p>
          </div>
        {/if}
      {:else if busy}
        <p role="status">Checking agents and available models…</p>
      {:else}
        {#if options && !options.availability.available}
          <p role="alert">{boardProblem(options.availability.reasonCode, 'repository')}</p>
        {/if}
        <button type="button" onclick={() => void load()}>Retry setup</button>
      {/if}
      <p class="muted">Copilot receives your draft and available repository context. More agents and higher effort can use more credits. The board stays private to this Factory.</p>
      <div class="actions">
        <button type="button" onclick={onClose}>Cancel</button>
        <button type="button" class="primary" disabled={!canStart} onclick={() => void start()}>Start brainstorming</button>
      </div>
    {/if}
  </div>

<style>
  .content { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); padding: var(--space-4) var(--space-5); }
  .actions { display: flex; flex-wrap: wrap; justify-content: end; gap: var(--space-2); }
  .models { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: var(--space-3); }
  .models > div { display: grid; gap: var(--space-1); }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  label, summary { font-size: var(--text-label); font-weight: 650; }
  textarea, select { min-inline-size: 0; font: inherit; }
  textarea { resize: vertical; }
  p { margin: 0; }
  .copy { white-space: pre-wrap; overflow-wrap: anywhere; }
  .summary { display: grid; gap: var(--space-1); padding: var(--space-3); background: var(--quiet); border-radius: var(--radius); }
  @media (max-width: 500px) { .models { grid-template-columns: minmax(0, 1fr); } }
</style>
