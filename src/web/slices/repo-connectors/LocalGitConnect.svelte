<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { clock } from '../../shell/ui/clock.svelte.js';
  import type { LocalInspectionDto, LocalSelectionsDto } from '../../../shared/slices/repo-connectors/local-git.js';
  import { connectLocal, inspectLocal, listLocalSelections, localGitProblem, pickLocal } from './local-git.js';

  let { disabled, onConnected, reconnect, trigger = $bindable() }: {
    disabled: boolean;
    onConnected: (id: string) => Promise<void>;
    reconnect?: { id: string; name: string };
    trigger?: HTMLButtonElement | undefined;
  } = $props();
  const uid = $props.id();
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());
  let region: HTMLDivElement;
  let open = $state(false);
  let busy = $state(false);
  let message = $state('');
  let problem = $state('');
  let selections = $state<LocalSelectionsDto>();
  let selectionId = $state('');
  let preview = $state<LocalInspectionDto>();
  let requestId = '';
  let connecting = $state(false);
  const now = $derived(open && selections?.items.length ? clock.now : 0);
  const expired = $derived(!!selectionId && !selectionValid(selectionId, now));
  const expiryMessage = $derived(selections?.native ? 'Registration expired. Choose the folder again.'
    : 'Registration expired. Register the repository again and refresh the list.');
  $effect.pre(() => { if (expired && !connecting) preview = undefined; });

  function selectionValid(id: string, time: number) {
    return !!selections?.items.some((item) => item.id === id && item.expiresAt > time);
  }

  function timeLeft(expiresAt: number) {
    const seconds = Math.ceil((expiresAt - now) / 1000);
    if (seconds <= 0) return 'Expired';
    return `${seconds >= 60 ? `${Math.floor(seconds / 60)}m ` : ''}${seconds % 60}s remaining`;
  }

  async function perform(work: () => Promise<void>) {
    if (busy || disabled) return;
    busy = true;
    problem = '';
    message = '';
    try { await work(); }
    catch (error) { if (!lifetime.signal.aborted) problem = localGitProblem(error); }
    finally {
      busy = false;
      if (!open) {
        await tick();
        if (!lifetime.signal.aborted) trigger?.focus();
      }
    }
  }

  function reload() {
    selectionId = '';
    preview = undefined;
    return perform(async () => { selections = await listLocalSelections(lifetime.signal); });
  }

  async function show() {
    if (busy) return;
    open = true;
    await tick();
    if (lifetime.signal.aborted) return;
    region.focus();
    await reload();
  }

  function close() {
    open = false;
    preview = undefined;
    if (!busy) trigger?.focus();
  }

  function inspect(id: string, target?: string) {
    preview = undefined;
    selectionId = id;
    if (!id || !selectionValid(id, Date.now())) return;
    void perform(async () => {
      const result = await inspectLocal(id, lifetime.signal, target);
      if (id !== selectionId || !selectionValid(id, Date.now())) return;
      preview = result;
      requestId = crypto.randomUUID();
    });
  }

  function pick() {
    void perform(async () => {
      const result = await pickLocal(lifetime.signal);
      if (!result) return;
      preview = undefined;
      selectionId = result.selectionId;
      selections = await listLocalSelections(lifetime.signal);
      if (!selectionValid(selectionId, Date.now())) return;
      const inspected = await inspectLocal(selectionId, lifetime.signal);
      if (!selectionValid(selectionId, Date.now())) return;
      preview = inspected;
      requestId = crypto.randomUUID();
    });
  }

  function confirm() {
    const reviewed = preview;
    if (!reviewed?.targetSha || !reviewed.suggestedBranch || !selectionId) return;
    if (!selectionValid(selectionId, Date.now())) { preview = undefined; problem = expiryMessage; return; }
    const { suggestedBranch, targetSha } = reviewed;
    void perform(async () => {
      connecting = true;
      let id: string;
      try {
        const result = await connectLocal({
          requestId, selectionId, targetBranch: suggestedBranch, expectedTargetSha: targetSha,
          expectedArtifactHead: reviewed.artifactHead, confirmed: true, ...(reconnect && { connectionId: reconnect.id }),
        }, lifetime.signal, () => selectionValid(selectionId, Date.now()));
        id = result.connectionId;
      } finally { connecting = false; }
      if (lifetime.signal.aborted) return;
      message = `${reviewed.label} connected on ${suggestedBranch}.`;
      preview = undefined;
      try { await onConnected(id); }
      catch { problem = 'Connected, but the repository list could not refresh. Reload Repositories.'; return; }
      if (!lifetime.signal.aborted) close();
    });
  }
</script>

<div class="classic">
  <div class="row">
    <button type="button" bind:this={trigger} aria-expanded={open} aria-controls={uid}
      disabled={disabled || busy} onclick={() => open ? close() : void show()}>{reconnect ? `Reconnect ${reconnect.name}` : 'Classic Git'}</button>
    {#if !reconnect}<span class="muted">Use a repository on the factory host.</span>{/if}
  </div>
  <div class="selection" bind:this={region} id={uid} tabindex="-1" hidden={!open} aria-busy={busy}>
    {#if reconnect}<strong>Reconnect {reconnect.name}</strong>{/if}
    {#if selections}
      {#if !selections.native && !preview}
        <p>From the repository root on this host, run <code>node /path/to/dist/server/main.js register-local-repo</code>.
          Refresh this list within 10 minutes.</p>
      {/if}
      <div class="row">
        {#if selections.native}
          <button type="button" disabled={busy || disabled} onclick={pick}>Choose folder</button>
        {/if}
        {#if selections.items.length}
          <label>Registered repository
            <select value={selectionId} disabled={busy || disabled} onchange={(event) => inspect(event.currentTarget.value)}>
              <option value="">Choose repository</option>
              {#each selections.items as item (item.id)}
                <option value={item.id} disabled={item.expiresAt <= now}>{item.label}{selections.items.length > 1 ? ` · ${timeLeft(item.expiresAt)}` : ''}</option>
              {/each}
            </select>
          </label>
          {@const current = selections.items.find((item) => item.id === selectionId) ?? (selections.items.length === 1 ? selections.items[0] : undefined)}
          {#if current && !connecting}<span class="muted" data-numeric>{timeLeft(current.expiresAt)}</span>{/if}
        {:else if !selections.native}
          <span class="muted">No registered repositories.</span>
        {/if}
        <button type="button" disabled={busy || disabled} onclick={() => void reload()}>Refresh list</button>
      </div>
    {/if}
    {#if expired && !connecting}<p role="status">{expiryMessage}</p>{/if}
    {#if preview && (!expired || connecting)}
      <div class="row">
        <label>Target branch
          <select value={preview.suggestedBranch ?? ''} disabled={busy || disabled}
            onchange={(event) => inspect(selectionId, event.currentTarget.value)}>
            <option value="" disabled>Choose branch</option>
            {#each preview.branches as branch (branch)}<option value={branch}>{branch}</option>{/each}
          </select>
        </label>
        {#if preview.targetSha}<code title={preview.targetSha}>{preview.targetSha.slice(0, 8)}</code>{/if}
        <span class="muted">{preview.bare ? 'Bare repository' : 'Committed files only'}</span>
      </div>
      <p>Connect only a trusted project. Factory-managed runs use a separate clone, but shell commands run on this host without a sandbox.</p>
      {#if preview.artifactBranch}
        <div class="row"><strong>Artifact branch</strong> <code>{preview.artifactBranch}</code></div>
      {/if}
      <p>
        {#if preview.artifactHead}
          Adopt the unsigned tracker at <code title={preview.artifactHead}>{preview.artifactHead.slice(0, 8)}</code>.
          Imported runs stay read-only.
        {:else}
          Connecting creates this separate branch.
        {/if}
        Anyone with that branch can read issues, comments, decisions and reviews.
      </p>
      <div class="row">
        <button type="button" class="primary" onclick={confirm} disabled={disabled || busy || !preview.targetSha || !preview.suggestedBranch}>
          {preview.artifactHead ? `Adopt tracker and ${reconnect ? 'reconnect' : 'connect'}` : 'Connect Classic Git'}
        </button>
        <button type="button" disabled={busy} onclick={close}>Cancel</button>
      </div>
    {/if}
    {#if busy}<span class="muted" role="status">{connecting ? 'Connecting repository…' : 'Checking repository…'}</span>{/if}
    {#if problem}<p role="alert" class="problem">{problem}</p>{/if}
  </div>
  {#if message}<p role="status">{message}</p>{/if}
</div>

<style>
  .classic, .selection:not([hidden]) { display: grid; gap: var(--space-3); min-width: 0; }
  .classic { font-size: var(--text-label); margin-block: var(--space-3); }
  .selection { padding: var(--space-3); background: var(--canvas); border: 1px solid var(--line); border-radius: var(--radius); }
  .row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
  label { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); font-weight: 600; max-inline-size: 100%; }
  select { max-inline-size: 100%; }
  code { overflow-wrap: anywhere; }
  p { margin: 0; max-inline-size: 75ch; overflow-wrap: anywhere; }
  .problem { color: var(--red-ink); }
</style>
