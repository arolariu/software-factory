<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { PullBranchesDto, PullCommandDto, PullRecheckDto, PullReviewDto } from '../../../shared/slices/pull-requests/schemas.js';
  import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
  import { problemCode } from '../../shell/http/client.js';
  import { useShell } from '../../shell/context.js';
  import { pullClient } from './api.js';

  let { connections, pullKey, changed, cancel, linked = false, expired = false }: {
    connections: ConnectionItemDto[];
    pullKey?: string;
    linked?: boolean;
    expired?: boolean;
    changed: (id: string, message: string) => Promise<void>;
    cancel?: () => void;
  } = $props();
  const lifetime = new AbortController();
  const shell = useShell();
  let id = $state('');
  let review = $state.raw<PullReviewDto>();
  let choices = $state.raw<PullBranchesDto>();
  let busy = $state(false);
  let error = $state('');
  let title = $state('');
  let body = $state('');
  let source = $state('');
  let draft = $state(false);
  let editing = $state(false);
  let confirm = $state<'merge' | 'close' | 'reopen'>();
  let pending = $state.raw<PullCommandDto | PullRecheckDto>();
  const local = $derived(connections.find(c => c.id === id)?.provider === 'local_git');
  const client = $derived(pullClient(id, lifetime.signal, pullKey));

  export function draftConnection() { return dirty() ? id : undefined; }

  export function dirty() {
    if (pending) return true;
    if (!pullKey) return !!(title || body || source || draft);
    return editing && (title !== review?.title || body !== review?.body);
  }

  onDestroy(() => lifetime.abort());
  onMount(() => {
    id = connections[0]!.id;
    if (!pullKey || linked) void load();
    return shell.guardLeave?.(dirty);
  });

  function failure(reason: unknown) {
    switch (problemCode(reason)) {
      case 'LOCAL_GIT_CHECKED_OUT': return 'Switch every checkout off the target branch, then try again.';
      case 'PULL_SOURCE_RETENTION_REQUIRED': return 'Check that automatic source branch deletion is disabled in GitHub repository settings.';
      case 'INVALID_REQUEST': return 'GitHub refused this change. Check branch rules, permissions and required checks before retrying.';
      case 'PULL_HEAD_CHANGED': case 'LOCAL_GIT_CHANGED': return 'The pull request or a branch changed. Refresh and review both commits again.';
      case 'ACTION_UNAVAILABLE': return 'Check for conflicts, an existing pull request or a run that controls this branch.';
      case 'PULL_WRITE_UNCERTAIN': return 'GitHub did not confirm the change. Recheck the same request before doing anything else.';
      case 'PULL_NOT_SENT': return 'No pending change was recorded. Refresh and check the pull request before retrying.';
      case 'REQUEST_ID_REUSED': return 'This request belongs to a different change. Check the repository before starting over.';
      default: return 'Could not verify this pull request. Check repository access and retry.';
    }
  }

  async function load() {
    if (busy) return;
    busy = true;
    confirm = undefined;
    error = '';
    review = undefined;
    choices = undefined;
    source = '';
    editing = false;
    pending = undefined;
    try {
      if (pullKey) review = await client.review(pullKey);
      else choices = await client.branches();
      const generation = review?.generation ?? choices?.generation;
      if (!local && generation) pending = await client.pending(generation);
    } catch (reason) { error = failure(reason); }
    finally { busy = false; }
  }

  async function selectSource(value: string) {
    source = value;
    if (local || !choices) return;
    busy = true;
    error = '';
    try { pending = await client.pending(choices.generation, source); }
    catch (reason) { error = failure(reason); source = ''; }
    finally { busy = false; }
  }

  function edit(pr: PullReviewDto) {
    title = pr.title;
    body = pr.body;
    editing = true;
    confirm = undefined;
  }

  function update(action: 'ready' | 'edit' | 'merge' | 'close' | 'reopen') {
    if (!review || (action !== 'ready' && action !== 'edit' && action !== confirm)) return;
    const { key, head, base, revision, generation } = review;
    const pins = { key, head, base, revision, generation, requestId: crypto.randomUUID() };
    void submit(action === 'edit' ? { ...pins, action, title, body } : { ...pins, action, confirmed: true });
  }

  function create() {
    if (!choices || !source || !title.trim()) return;
    const { generation, target } = choices;
    void submit({ action: 'create', generation, target, source, title, body, draft, requestId: crypto.randomUUID() });
  }

  function resultVerb(command: PullCommandDto | PullRecheckDto) {
    if (!pullKey) return 'Created';
    return 'action' in command && command.action === 'merge' ? 'Merged' : 'Updated';
  }

  async function submit(command: PullCommandDto | PullRecheckDto) {
    if (busy || expired) return;
    const rechecking = !!pending;
    busy = true;
    confirm = undefined;
    error = '';
    pending = local ? command : { requestId: command.requestId, generation: command.generation };
    try {
      const result = local && 'action' in command ? await client.local(command) : await client.hosted(command);
      if (!result) throw new Error('Missing pull request receipt');
      client.clear(command);
      if (lifetime.signal.aborted) return;
      pending = undefined;
      void changed(id, `${resultVerb(command)} pull request #${result.key}.`);
    } catch (reason) {
      error = failure(reason);
      const code = problemCode(reason);
      if (code === 'PULL_NOT_SENT' || (!rechecking && code && code !== 'PULL_WRITE_UNCERTAIN')) {
        client.clear(command);
        pending = undefined;
      }
      return;
    } finally { busy = false; }
    if (pullKey) await load();
  }
</script>

<section class:sheet={!pullKey} aria-label={pullKey ? 'Review pull request' : 'New pull request'} aria-busy={busy}>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if expired}<p role="status">The snapshot expired. Copy your changes before cancelling and syncing.</p>{/if}
  {#if pending && !busy && !expired}
    <div><button type="button" onclick={() => pending && void submit(pending)}>Recheck request</button></div>
  {/if}
  <fieldset disabled={busy || (!!pending && (!!pullKey || local))}>
    {#if !pullKey}
      <div class="actions">
        <label>Repository
          <select disabled={expired} value={id} onchange={event => { id = event.currentTarget.value; void load(); }}>
            {#each connections as c (c.id)}<option value={c.id}>{c.name}</option>{/each}
          </select>
        </label>
        {#if choices}
          <label>Source branch
            <select disabled={expired} value={source} onchange={event => void selectSource(event.currentTarget.value)}>
              <option value="">Select a branch</option>
              {#each choices.sources as ref (ref)}<option value={ref}>{ref}</option>{/each}
            </select>
          </label>
          <span>Into <code>{choices.target}</code></span>
        {:else if error}<button type="button" onclick={() => void load()}>Retry branches</button>{/if}
      </div>
      {#if choices && !choices.sources.length}<p>Create a source branch with new commits first.</p>{/if}
      {#if choices && !choices.complete}<p>Only the first 1,000 branches were checked.</p>{/if}
    {/if}
    {#if editing || !pullKey}
      <label>PR title<input bind:value={title} maxlength="256" disabled={!!pending} /></label>
      <label>Description (Markdown)<textarea rows="4" bind:value={body} maxlength="65536" disabled={!!pending}></textarea></label>
      <div class="actions">
        {#if !pullKey}
          <label class="check"><input type="checkbox" bind:checked={draft} disabled={!!pending} /> Create as draft</label>
          <button class="primary" type="button" disabled={expired || !!pending || !source || !title.trim()} onclick={create}>Create pull request</button>
          <button type="button" onclick={cancel}>Cancel</button>
        {:else}
          <button class="primary" type="button" disabled={expired || !title.trim()} onclick={() => update('edit')}>Save changes</button>
          <button type="button" onclick={() => { editing = false; }}>Cancel</button>
        {/if}
      </div>
    {:else if review && !expired}
      <div class="actions">
        <strong>{review.title}</strong>
        <span>{review.state === 'merged' ? 'Merged' : review.state === 'closed' ? 'Closed' : review.draft ? 'Draft' : 'Open'}</span>
        <button type="button" onclick={() => void load()}>Refresh review</button>
      </div>
      <p class="description">{review.body}</p>
      <p><code>{review.source} ({review.head.slice(0, 10)})</code> into <code>{review.target} ({review.base.slice(0, 10)})</code></p>
      <pre aria-label="Changes">{review.diff || 'No text changes'}</pre>
      {#if !review.complete}<p role="alert">The diff is incomplete. Review the remaining files {local ? 'in Git' : 'on GitHub'}.</p>{/if}
      {#if confirm}
        {#if confirm === 'merge'}
          <p>Merge <code>{review.head}</code> into <strong>{review.target}</strong> at <code>{review.base}</code>?</p>
          {#if !local}<p>GitHub checks the source commit but the target can move before the merge.</p>{/if}
        {/if}
        <div class="actions">
          <button class="primary" type="button" onclick={() => confirm && update(confirm)}>Confirm {confirm}</button>
          <button type="button" onclick={() => { confirm = undefined; }}>Cancel</button>
        </div>
      {:else if review.state === 'open'}
        <div class="actions">
          <button type="button" onclick={() => review && edit(review)}>Edit pull request</button>
          {#if review.draft}
            <button type="button" onclick={() => update('ready')}>Mark ready</button>
          {:else}
            <button class="primary" type="button" disabled={!review.complete} onclick={() => { confirm = 'merge'; }}>Merge pull request</button>
          {/if}
          <button type="button" onclick={() => { confirm = 'close'; }}>Close pull request</button>
        </div>
      {:else if review.state === 'closed'}
        <div><button type="button" onclick={() => { confirm = 'reopen'; }}>Reopen pull request</button></div>
      {/if}
    {:else if !expired}
      <div><button type="button" onclick={() => void load()}>Review changes</button></div>
    {/if}
  </fieldset>
  {#if busy}<span class="muted" role="status">Checking repository…</span>{/if}
</section>

<style>
  section, fieldset, label { display: grid; gap: var(--space-2); min-inline-size: 0; }
  .sheet { padding: var(--space-4); }
  fieldset { margin: 0; padding: 0; border: 0; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
  .actions, .check { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
  .actions:has(select) { align-items: end; }
  input, textarea, select { min-inline-size: 0; max-inline-size: 100%; }
  p, strong, code { margin: 0; overflow-wrap: anywhere; white-space: normal; }
  .description { white-space: pre-wrap; }
  .description:empty { display: none; }
  pre { margin: 0; max-block-size: 45vh; overflow: auto; padding: var(--space-3); border: 1px solid var(--line); font: var(--text-label)/1.5 var(--mono); }
</style>
