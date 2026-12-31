<script module lang="ts">
  import type { PackSelectionDto } from '../../../shared/slices/repository-information/schemas.js';

  export type PackActivity = 'review' | PackSelectionDto['action'] | null;
</script>

<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import type { InformationDefaultsDto } from '../../../shared/slices/repository-information/configuration.js';
  import type { PackProgressDto, PackReviewDto, PackStorageDto } from '../../../shared/slices/repository-information/schemas.js';
  import { cancelDownload, readProgress, reviewPack, startPack } from './api.js';
  import PackSummary from './PackSummary.svelte';
  import { packProblems, size } from './settings.js';

  let { storage, catalog, names, disabled, inspect, inspecting, storageMessage, reviewSignal, active = $bindable(null) }: {
    storage: PackStorageDto | undefined;
    catalog: InformationDefaultsDto['catalog'];
    names: ReadonlyMap<string, string>;
    disabled: boolean;
    inspect: () => Promise<void>;
    inspecting: boolean;
    storageMessage: string;
    reviewSignal: AbortSignal;
    active: PackActivity;
  } = $props();
  const controller = new AbortController();
  const { signal } = controller;
  const states = { installed: 'Installed', partial: 'Partial', invalid: 'Damaged', missing: 'Not installed' };
  const entries = $derived([...catalog.formats, ...catalog.models]);
  let selection = $state.raw<PackSelectionDto>();
  let review = $state.raw<PackReviewDto>();
  let progress = $state.raw<PackProgressDto>();
  let message = $state('');
  let retry = $state(false);
  let cancelling = $state(false);
  let expiry: ReturnType<typeof setTimeout>;
  let poll: ReturnType<typeof setTimeout>;
  let trigger: HTMLButtonElement;
  let heading = $state<HTMLElement>();
  const removing = $derived(selection?.action === 'remove');
  const blocked = $derived(disabled || !!active || inspecting);
  const previous = $derived(storage?.packs.find(pack => pack.id === selection?.packId));
  const canRetry = $derived(retry && previous && !previous.busy &&
    (removing ? previous.state !== 'missing' : canDownload(previous)));
  onDestroy(() => {
    controller.abort();
    clearTimeout(expiry);
    clearTimeout(poll);
  });

  function label(id: string) { return entries.find(item => item.id === id)?.label ?? id; }
  function affected(ids: string[]) {
    return ids.map(id => names.get(id) ?? id).join(', ') || 'None';
  }
  function eligible(id: string) {
    return catalog.formats.some(item => item.id === id) || catalog.models.some(item => item.id === id && item.ready);
  }
  function canDownload(pack: PackStorageDto['packs'][number]) {
    return eligible(pack.id) && (pack.state === 'missing' || pack.state === 'partial');
  }
  function failed(detail: string) {
    message = detail;
    review = undefined;
    retry = true;
    active = null;
  }
  $effect.pre(() => {
    void reviewSignal;
    untrack(() => {
      if (active !== 'review') return;
      clearTimeout(expiry);
      review = undefined;
      active = null;
      message = 'Repository connections changed. Review the affected repositories again.';
    });
  });
  async function plan(input: PackSelectionDto, button: HTMLButtonElement) {
    const request = reviewSignal;
    trigger = button;
    selection = input;
    active = 'review';
    retry = false;
    message = 'Checking local files…';
    try {
      const next = await reviewPack(input, request);
      if (request.aborted) return;
      if ('reason' in next) { failed(next.reason === 'CANCELLED' ? 'Review cancelled.' : packProblems[next.reason]); return; }
      if (next.packId !== input.packId || next.action !== input.action || next.expiresAt <= Date.now()) {
        failed(packProblems.PACK_REVIEW_CHANGED);
        return;
      }
      review = next;
      message = '';
      expiry = setTimeout(() => failed(packProblems.PACK_REVIEW_CHANGED), next.expiresAt - Date.now());
      await tick();
      heading?.focus();
    } catch { if (!request.aborted) failed('Could not review this pack. Refresh storage and check access.'); }
  }
  async function dismiss() {
    clearTimeout(expiry);
    review = undefined;
    active = null;
    await tick();
    trigger.focus();
  }
  async function pollProgress(id: string) {
    // Status exists only while active. A 409 can race the authoritative POST response.
    const next = await readProgress(id, signal).catch(() => undefined);
    if (signal.aborted || progress?.requestId !== id) return;
    if (next?.requestId === id) progress = next;
    poll = setTimeout(() => void pollProgress(id), 1000);
  }
  async function cancel(id: string) {
    cancelling = true;
    message = 'Cancelling download…';
    try { await cancelDownload(id, signal); }
    catch {
      if (progress?.requestId !== id) return;
      cancelling = false;
      message = 'Could not confirm cancellation. Check progress and try again.';
    }
  }
  async function run(current: PackReviewDto) {
    clearTimeout(expiry);
    if (current.expiresAt <= Date.now()) { failed(packProblems.PACK_REVIEW_CHANGED); return; }
    review = undefined;
    active = current.action;
    const requestId = crypto.randomUUID();
    const total = current.plan.files.filter(file => file.installed === removing).length;
    progress = { version: current.version, state: removing ? 'removing' : 'downloading', requestId, done: 0, total };
    poll = setTimeout(() => void pollProgress(requestId), 1000);
    try {
      const result = await startPack({ version: current.version, requestId, digest: current.digest }, signal);
      if (signal.aborted) return;
      if ('reason' in result) {
        const interrupted = removing
          ? 'Removal interrupted. Some files may already be deleted. Check the refreshed storage and review removal again.'
          : 'Download cancelled. Verified files are kept.';
        failed(result.reason === 'CANCELLED' ? interrupted : packProblems[result.reason]);
      } else if (result.requestId !== requestId || result.state !== 'confirmed') failed(packProblems.PACK_REVIEW_CHANGED);
      else message = removing ? 'Removal complete.' : 'Download complete.';
    } catch {
      if (!signal.aborted) failed('Operation unconfirmed. Check access and review the refreshed storage before retrying.');
    } finally {
      clearTimeout(poll);
      progress = undefined;
      cancelling = false;
      if (!signal.aborted) {
        active = null;
        await inspect();
      }
    }
  }
</script>

<details>
  <summary><strong>Pack storage</strong></summary>
  <p>Verified files stay on this factory. Packs can share files, never folder approvals.
    Downloads and removals do not index a repository.</p>
  {#if storage}
    <p>{`${storage.storageBytes.toLocaleString()} bytes used of ${size(storage.maxStorageBytes)} ·
      Languages: ${size(storage.languageBytes)} of ${size(storage.maxLanguageBytes)}. Shared files count once.`}</p>
  {/if}
  {#if disabled}<p>Finish editing settings before reviewing storage changes.</p>{/if}
  <div role="status" aria-atomic="true">
    {#if inspecting}Checking storage…{:else if !storage}{storageMessage}{/if}
    {#if progress}
      <p>{`${removing ? 'Removing' : 'Downloading'} ${label(selection!.packId)} · ${progress.done}/${progress.total} files`}</p>
    {/if}
    {#if message}<p>{message}</p>{/if}
  </div>
  <div class="actions">
    {#if progress && !removing}
      <button type="button" disabled={cancelling} onclick={() => cancel(progress!.requestId)}>Cancel download</button>
    {:else if !active}
      <button type="button" disabled={inspecting} onclick={inspect}>Refresh storage</button>
      {#if canRetry}
        <button type="button" disabled={blocked} onclick={() => plan(selection!, trigger)}>Retry pack review</button>
      {/if}
    {/if}
  </div>
  {#if review}
    {@const current = review}
    <section aria-label={removing ? 'Review pack removal' : 'Review pack download'}>
      <h3 bind:this={heading} tabindex="-1">{removing ? 'Review pack removal' : 'Review pack download'}</h3>
      <div class="columns">
        <div>
          <p>{`Affected repositories: ${affected(current.affected)}`}</p>
          <p>{`Shared with: ${current.sharedWith.map(label).join(', ') || 'None'}`}</p>
          {#if removing}
            <p>Removing shared files can leave other packs incomplete. An interrupted removal may already have deleted files.</p>
          {/if}
          <p>Expires <time datetime={new Date(current.expiresAt).toISOString()}>{new Date(current.expiresAt).toLocaleString()}</time></p>
        </div>
        <PackSummary plan={current.plan} {removing} />
      </div>
      <div class="actions">
        <button type="button" onclick={dismiss}>Cancel pack review</button>
        {#if removing || current.plan.missingBytes}
          <button type="button" class:primary={!removing} class:danger-solid={removing} disabled={disabled}
            onclick={() => run(current)}>{removing ? 'Remove installed files' : 'Download missing files'}</button>
        {/if}
      </div>
    </section>
  {/if}
  {#each storage?.packs ?? [] as pack (pack.id)}
    {@const name = label(pack.id)}
    <div class="pack">
      <div>
        <strong>{name}</strong>
        <p>{`${states[pack.state]} · ${size(pack.installedBytes)}${pack.busy ? ' · In use' : ''}`}</p>
        <p class="muted">{`Affected repositories: ${affected(pack.affected)}`}</p>
      </div>
      <div class="actions">
        {#if canDownload(pack)}
          <button type="button" disabled={blocked || pack.busy} aria-label={`Review download for ${name}`}
            onclick={event => plan({ version: storage!.version, packId: pack.id, action: 'download' }, event.currentTarget)}>
            Review download
          </button>
        {:else if !eligible(pack.id)}<span class="muted">Not available for download</span>{/if}
        {#if pack.state !== 'missing'}
          <button type="button" disabled={blocked || pack.busy} aria-label={`Review removal for ${name}`}
            onclick={event => plan({ version: storage!.version, packId: pack.id, action: 'remove' }, event.currentTarget)}>
            Review removal
          </button>
        {/if}
      </div>
    </div>
  {/each}
</details>

<style>
  details { margin-block-start: var(--space-5); border-block-start: 1px solid var(--line); font-variant-numeric: tabular-nums; }
  summary { cursor: pointer; padding-block: var(--space-4); font-size: var(--text-section); }
  summary:hover { background: var(--quiet); }
  summary:focus-visible { outline: 2px solid var(--link); }
  p { max-inline-size: 68ch; margin: var(--space-1) 0; }
  h3 { font-size: var(--text-section); margin: var(--space-4) 0 var(--space-2); }
  .pack, .actions { display: flex; gap: var(--space-2); flex-wrap: wrap; align-items: center; }
  .pack { justify-content: space-between; padding-block: var(--space-3); border-block-start: 1px solid var(--line); }
  .actions { margin-block: var(--space-3); justify-content: end; }
  .muted { font-size: var(--text-label); }
  .columns { display: grid; gap: var(--space-3); grid-template-columns: minmax(0, 1fr); }
  @container (min-width: 48rem) {
    .columns { grid-template-columns: minmax(0, 1fr) minmax(15rem, 40%); }
  }
</style>
