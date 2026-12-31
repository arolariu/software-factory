<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack, type Snippet } from 'svelte';
  import { repositoryLabel } from '../../../shared/core/repository-label.js';
  import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
  import type { InformationConfigurationDto, InformationDefaultsDto, InformationImpactDto,
    InformationOverrideDto } from '../../../shared/slices/repository-information/configuration.js';
  import type { PackStorageDto } from '../../../shared/slices/repository-information/schemas.js';
  import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
  import { accessProblem, PortalReadError } from '../../shell/http/client.js';
  import { connectionBinding } from '../../shell/routing/access.js';
  import { previewDefaults, readConfiguration, readDefaults, readStorage, saveConfiguration, saveDefaults } from './api.js';
  import InformationFields from './InformationFields.svelte';
  import PackStorage, { type PackActivity } from './PackStorage.svelte';
  import RepositoryIndex from './RepositoryIndex.svelte';
  import { packProblems, resolved, sameSettings, size, validation } from './settings.js';

  let { connection, connections, confirm, busy }: {
    connection?: ConnectionItemDto;
    connections: readonly ConnectionItemDto[];
    confirm: ((request: ConfirmRequest) => Promise<boolean>) | undefined;
    busy: boolean;
  } = $props();
  type Snapshot = InformationConfigurationDto | InformationDefaultsDto;
  const controller = new AbortController();
  const { signal } = controller;
  const names = $derived(new Map(connections.map(item => [item.id, repositoryLabel(item)])));
  const bindings = $derived(!connection && JSON.stringify(connections.map(connectionBinding).sort()));
  let reviewSignal = $state.raw<AbortSignal>();
  let saved = $state.raw<Snapshot>();
  let draft = $state.raw<InformationOverrideDto>({});
  let impact = $state.raw<InformationImpactDto>();
  let storage = $state.raw<PackStorageDto>();
  let storageMessage = $state('');
  let inspecting = $state(false);
  let packActive = $state<PackActivity>(null);
  let inspection = 0;
  let pending = $state<'settings' | 'preview' | null>('settings');
  let conflict = $state(false);
  let message = $state('');
  let error = $state('');
  let revision = $state(0);
  let index = $state<ReturnType<typeof RepositoryIndex>>();
  let saveButton = $state<HTMLButtonElement>();
  const local = $derived(saved && 'override' in saved ? saved : undefined);
  const original = $derived(saved && ('override' in saved ? saved.override : saved.settings));
  const dirty = $derived(!!original && !sameSettings(original, draft));
  const value = $derived(saved && resolved(local?.defaults ?? saved.catalog.release, draft));
  const invalid = $derived(saved && value && validation(value, saved.catalog));
  const locked = $derived(busy || !!pending || !!packActive);
  const cannotSave = $derived(!dirty || !!invalid || locked || conflict);
  const rebuild = $derived(local && value && (value.model !== local.effective.model ||
    JSON.stringify(value.formats) !== JSON.stringify(local.effective.formats)));
  const estimates = $derived.by(() => {
    const { formats, models } = saved!.catalog;
    const selection = value!;
    const files = [...formats.filter(pack => pack.bytes && (!selection.formats || selection.formats.includes(pack.id))),
      ...models.filter(item => item.id === selection.model)];
    return files.map(item => {
      const pack = storage?.packs.find(pack => pack.id === item.id);
      const installed = pack && pack.state !== 'invalid' ? pack.installedBytes : 0;
      return { ...item, missing: Math.max(0, item.bytes - installed) };
    });
  });
  const estimate = $derived(size(estimates.reduce((total, pack) => total + pack.missing, 0)));

  export function unsaved() { return dirty; }
  export function discard() {
    if (original && dirty) update(original);
  }
  export function downloading() { return packActive === 'download'; }
  function update(next: InformationOverrideDto) {
    draft = next;
    impact = undefined;
    message = '';
    if (!conflict) error = '';
  }
  function stale() {
    conflict = true;
    impact = undefined;
    error = 'Settings or repository access changed. Reload settings and review your changes again.';
  }
  function accept(next: Snapshot) {
    if (connection && (!('override' in next) || next.connectionId !== connection.id ||
      (connection.generation && next.generation !== connection.generation) || (local && local.binding !== next.binding))) {
      stale();
      return false;
    }
    if (!next.catalog) throw new Error('Missing catalog');
    conflict = false;
    saved = next;
    update('override' in next ? next.override : next.settings);
    return true;
  }
  function failed(cause: unknown) {
    impact = undefined;
    if (cause instanceof PortalReadError && cause.status === 409) stale();
    else if (accessProblem(cause)) error = 'Check access and sign in again before reloading settings.';
    else if (cause instanceof PortalReadError && cause.status === 400) {
      error = 'Check channel weights and model limits, including overrides on repositories that inherit these settings.';
    } else error = 'Could not confirm Information settings. Check your connection and reload settings.';
  }
  async function inspect() {
    const ticket = ++inspection;
    inspecting = true;
    const result = await readStorage(signal).catch(() => undefined);
    if (signal.aborted || ticket !== inspection) return;
    inspecting = false;
    storage = result && 'packs' in result ? result : undefined;
    storageMessage = result && 'reason' in result && result.reason !== 'CANCELLED'
      ? packProblems[result.reason] : 'Cannot check storage. Check access and refresh storage.';
  }
  // Affected IDs belong to one set of bindings, not to names looked up after a reconnect.
  $effect.pre(() => {
    if (!bindings) return;
    reviewSignal = getAbortSignal();
    untrack(() => {
      if (!saved) return;
      impact = undefined;
      if (pending === 'preview') pending = null;
      storage = undefined;
      void inspect();
    });
  });
  async function load() {
    pending = 'settings';
    try {
      const next = await (connection ? readConfiguration(connection.id, signal) : readDefaults(signal));
      if (!signal.aborted && accept(next)) void inspect();
    } catch (cause) { if (!signal.aborted) failed(cause); }
    finally { pending = null; }
  }
  onMount(() => {
    void load();
    return () => controller.abort();
  });
  async function reload() {
    if (dirty && !await confirm?.({ title: 'Discard changes?', message: 'Reloading replaces your edits with the saved settings.',
      confirmLabel: 'Discard changes', cancelLabel: 'Keep editing' })) return;
    if (signal.aborted) return;
    revision++;
    await load();
  }
  async function verify(request: AbortSignal) {
    const current = local!;
    const next = await readConfiguration(current.connectionId, request);
    if (request.aborted) return false;
    if (next.connectionId === current.connectionId && next.binding === current.binding && next.generation === current.generation &&
      next.revision === current.revision && next.defaultsRevision === current.defaultsRevision) return true;
    stale();
    return false;
  }
  async function save() {
    if (!saved || !value || cannotSave) return;
    const proposal = { version: saved.version, expectedRevision: saved.revision, settings: value };
    pending = !local && !impact ? 'preview' : 'settings';
    const request = pending === 'preview' ? reviewSignal! : signal;
    error = '';
    try {
      if (pending === 'preview') {
        const review = await previewDefaults(proposal, request);
        if (!request.aborted) impact = review;
        return;
      }
      const requestId = crypto.randomUUID();
      const next = local ? await saveConfiguration(local.connectionId, { requestId, version: local.version,
        expectedRevision: local.revision, defaultsRevision: local.defaultsRevision, binding: local.binding, override: draft }, signal)
        : await saveDefaults({ ...proposal, requestId, previewDigest: impact!.digest }, signal);
      if (signal.aborted) return;
      savedChanges(next);
    } catch (cause) { if (!request.aborted) failed(cause); }
    finally {
      if (!request.aborted) {
        pending = null;
        await tick();
        if (impact) saveButton?.focus();
      }
    }
  }
  function savedChanges(next: Snapshot) {
    const needsIndex = rebuild;
    if (!accept(next)) return;
    if (needsIndex) revision++;
    else index?.resetReview();
    message = needsIndex ? 'Settings saved. Review folders to rebuild the index.' : 'Settings saved.';
    if (!connection || needsIndex) void inspect();
  }
</script>

{#snippet editor(actions?: Snippet, title = 'Index estimate')}
  {#if saved && value}
    <div class="columns">
      <fieldset disabled={locked} aria-label={connection ? 'Repository settings' : 'Factory defaults'}>
        <InformationFields catalog={saved.catalog} {value} {draft} factory={!connection} {update} />
      </fieldset>
      <aside aria-label="Information costs">
        <h3>{title}</h3>
        <p>Estimated download and storage for all enabled formats.</p>
        <dl>
          {#each estimates as item (item.id)}
            <div><dt>{item.label}</dt><dd>{item.missing ? size(item.missing) : 'Reuse'}</dd></div>
          {/each}
          <div class="total"><dt>Up to</dt><dd>{estimate}</dd></div>
        </dl>
        {#if !storage}<p>Full sizes shown until local storage can be checked.</p>{/if}
        <p>Review folders for exact costs and licenses. Fast drafting needs no packs.</p>
        {#if connection}<p>Manage packs in Factory defaults.</p>{/if}
      </aside>
    </div>
    {#if impact}
      <section aria-label="Affected repositories">
        <h3>Affected repositories</h3>
        {#each impact.affected as change (change.connectionId)}
          <p>{names.get(change.connectionId) ?? change.connectionId}:
            {change.rebuild ? 'Re-index required' : 'Applies to the next search'}</p>
        {:else}<p>No existing repository changes.</p>{/each}
      </section>
    {/if}
  {/if}
  <div aria-live="polite" class="notice">
    {#if pending}{saved ? 'Checking settings…' : 'Loading Information settings…'}
    {:else if error}<span class="error">{error}</span>
    {:else if invalid}<span class="error">{invalid}</span>
    {:else if dirty}
      {#if !connection}Review the impact before saving. Disabling a format clears its folder approvals.
      {:else if rebuild}Re-index required. Disabling a format clears its folder approvals.
      {:else}Applies to the next search. No re-index required.{/if}
    {:else}{message || 'Saving settings never downloads packs or approves folders.'}{/if}
  </div>
  <div class="controls">
    {#if error}<button type="button" disabled={locked} onclick={reload}>Reload settings</button>{/if}
    {#if saved && original}
      {#if dirty}<button type="button" disabled={locked} onclick={() => update(original!)}>Discard changes</button>{/if}
      {#if connection && Object.keys(draft).length}
        <button type="button" disabled={locked} onclick={() => update({})}>Reset all to Factory defaults</button>
      {:else if !connection && !sameSettings(draft, saved.catalog.release)}
        <button type="button" disabled={locked} onclick={() => update(saved!.catalog.release)}>Reset to release defaults</button>
      {/if}
      <button type="button" class:primary={!connection} bind:this={saveButton}
        disabled={cannotSave} onclick={save}>
        {connection ? 'Save settings' : impact ? 'Save Factory defaults' : 'Review impact'}
      </button>
    {/if}
    {#if actions}
      {#if value && !dirty}<span class="short">{`Up to ${estimate}`}</span>{/if}
      {@render actions()}
    {/if}
  </div>
{/snippet}

<div class="settings">
  {#if connection}
    {#key JSON.stringify([revision, connectionBinding(connection)])}
      <RepositoryIndex bind:this={index} {connection} {confirm} {editor} {verify} formats={local?.catalog.formats ?? []}
        busy={locked || !local || conflict || dirty || !!invalid} onComplete={inspect} />
    {/key}
  {:else}
    <h2>Factory defaults</h2>
    <p>These Information settings apply wherever a repository has no override.</p>
    {@render editor()}
    {#if saved && reviewSignal}
      <PackStorage catalog={saved.catalog} {storage} {names} {inspect} {inspecting} {storageMessage} {reviewSignal}
        disabled={busy || !!pending || dirty || conflict} bind:active={packActive} />
    {/if}
  {/if}
</div>

<style>
  .settings { container-type: inline-size; overflow-wrap: anywhere; }
  h2 { font-size: var(--text-decision); margin: 0; }
  h3 { font-size: var(--text-section); margin: 0; }
  p { margin: var(--space-2) 0; max-inline-size: 70ch; }
  .columns { display: grid; grid-template-columns: minmax(0, 1fr) minmax(15rem, 32%); margin-block: var(--space-3); }
  fieldset { min-inline-size: 0; border: 0; padding: 0 var(--space-5) 0 0; margin: 0; }
  aside { align-self: start; position: sticky; inset-block-start: var(--space-2); padding: var(--space-4);
    background: var(--quiet); min-inline-size: 0; font-variant-numeric: tabular-nums; }
  aside p, .notice, .short { color: var(--muted); font-size: var(--text-label); }
  dl { margin-block: var(--space-3); }
  dl div { display: flex; justify-content: space-between; gap: var(--space-2); padding-block: 1px; }
  dd { margin: 0; white-space: nowrap; font-weight: 600; }
  dl .total { color: var(--action); font-weight: 650; margin-block-start: var(--space-2);
    padding-block-start: var(--space-2); border-block-start: 1px solid var(--stroke); }
  .notice { margin-block: var(--space-1); }
  .error { color: var(--danger); }
  .controls { display: flex; align-items: center; justify-content: end; flex-wrap: wrap; gap: var(--space-2); }
  .short { display: none; }
  @container (max-width: 48rem) {
    .columns { grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
    fieldset { padding: 0; }
    aside { position: static; }
    .short { display: inline; }
    .controls { justify-content: start; }
  }
</style>
