<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
  import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
  import type { InformationDiscoveryDto, InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
  import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
  import { accessProblem, problemCode } from '../../shell/http/client.js';
  import { cancelIndex, discoverIndex, readIndex, recheckIndex, startIndex } from './api.js';

  let { connection, confirm, busy }: {
    connection: ConnectionItemDto;
    confirm: ((request: ConfirmRequest) => Promise<boolean>) | undefined;
    busy: boolean;
  } = $props();
  const controller = new AbortController();
  const { signal } = controller;
  const states = { current: 'Current', stale: 'Out of date', not_indexed: 'Not indexed', empty: 'No eligible evidence', blocked: 'Blocked' };
  const phases = { idle: '', reading: 'Reading repository', extracting: 'Indexing files', embedding: 'Encoding evidence locally',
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
    MODEL_UNAVAILABLE: 'The offline model is unavailable. Nothing was published. On a Windows host, install or repair the Microsoft Visual C++ v14 Redistributable (x64) and restart the factory. If needed, reinstall the factory. Review and retry.',
    SOURCE_CHANGED: 'The source changed. Review the latest revision before retrying.',
    HEAD_CHANGED: 'The index changed. Recheck before continuing.',
    LIMIT_EXCEEDED: 'The repository exceeds the indexing limits. Reduce eligible content before retrying.',
    UNVERIFIED: 'Publication is unconfirmed. Recheck the branch before starting another operation.',
    CANCELLED: 'Indexing cancelled. No changes were published.',
    TIMEOUT: 'Indexing timed out. Recheck the branch before retrying.',
    FAILED: 'Indexing failed. Check repository access and recheck the branch.',
  };
  const labels = { adopt: 'Verify and adopt', index: 'Index repository', reindex: 'Re-index repository' };
  const formats = { markdown: 'Markdown', typescript: 'TypeScript', tsx: 'TSX', csharp: 'C#',
    javascript: 'JavaScript', python: 'Python', go: 'Go', rust: 'Rust', java: 'Java' };
  type Group = InformationDiscoveryDto['groups'][number];
  let review = $state.raw<InformationDiscoveryDto>();
  let loading = $state.raw<AbortController>();
  let chosen = $state.raw(new Map<number, Group>());
  const visited = new Set<number>();
  const files = $derived([...chosen.values()].reduce((sum, group) => sum + group.files, 0));
  const bytes = $derived([...chosen.values()].reduce((sum, group) => sum + group.bytes, 0));
  const oversized = $derived(files > 5000 || bytes > 64 * 1024 ** 2);
  const offset = $derived(review?.groups[0]?.position ?? 0);
  let reviewButton = $state<HTMLButtonElement>();
  let selectButton = $state<HTMLButtonElement>();
  let closeButton = $state<HTMLButtonElement>();
  let submitButton = $state<HTMLButtonElement>();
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
  const available = $derived(status?.source && (status.state !== 'blocked' || action === 'adopt') &&
    status.reason !== 'ACCESS_DENIED' && status.reason !== 'UNVERIFIED' && !error);
  const ready = $derived(!loading && !busy && !active && !oversized && chosen.size > 0 && !!review);

  function count(value: number, noun: string) {
    return `${value.toLocaleString()} ${noun}${value === 1 ? '' : 's'}`;
  }
  function summary({ files, sections, symbols, references, skipped, coverage, vectors }: NonNullable<InformationStatusDto['counts']>) {
    const links = count(references, 'link') + (coverage
      ? ` (${coverage.resolved} resolved, ${coverage.missing} missing, ${coverage.ambiguous} ambiguous, ${coverage.unsupported} unsupported)`
      : '');
    const omitted = `${skipped} skipped` + (coverage ? ` (${coverage.malformed} malformed)` : '');
    const parts = [count(files, 'file'), count(sections, 'section'), count(symbols, 'declaration'), links, omitted];
    if (vectors) parts.push(count(vectors.sections, 'passage vector'), count(vectors.symbols, 'declaration vector'));
    return parts.join(', ');
  }

  function failed(cause: unknown) {
    error = accessProblem(cause) ? messages.ACCESS_DENIED : problemCode(cause) === 'ACTION_UNAVAILABLE'
      ? 'The review expired or the repository changed. Recheck the index and review again.'
      : 'Could not check the repository index. Recheck to see its latest state.';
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

  function choose(groups: Group[], checked: boolean) {
    const next = new Map(chosen);
    for (const group of groups) {
      if (checked) next.set(group.position, group);
      else next.delete(group.position);
    }
    chosen = next;
  }
  function resetReview() {
    loading?.abort();
    loading = undefined;
    review = undefined;
    chosen = new Map();
    visited.clear();
  }
  async function closeReview() {
    resetReview();
    await tick();
    reviewButton?.focus();
  }
  function matches(page: InformationDiscoveryDto) {
    return status?.generation === page.generation && status.head === page.head &&
      status.source?.ref === page.source.ref && status.source.commit === page.source.commit &&
      (!review || review.fingerprint === page.fingerprint);
  }
  async function finishPage() {
    loading = undefined;
    if (error) resetReview();
    await tick();
    if (!signal.aborted && document.activeElement === document.body) {
      (error ? heading : review?.groups.length ? selectButton : closeButton)?.focus();
    }
  }
  async function discover(start?: number) {
    if (loading || busy || !available) return;
    version++;
    loading = new AbortController();
    const request = AbortSignal.any([signal, loading.signal]);
    const page = review && start !== undefined ? { fingerprint: review.fingerprint, offset: start } : undefined;
    try {
      const next = await discoverIndex(connection.id, request, page);
      if (request.aborted) return;
      if ('reason' in next) {
        const limit = next.limit;
        error = limit ? `${limit.resource}: ${limit.actual.toLocaleString()} ${limit.unit} exceeds the limit of ` +
          `${limit.maximum.toLocaleString()}. Reduce eligible content and retry.` : messages[next.reason];
      } else if (!matches(next)) {
        error = 'The repository or connection changed. Recheck the index and review again.';
      } else {
        const offset = start ?? 0;
        if (!visited.has(offset)) {
          choose(next.groups.filter(group => group.approved), true);
          visited.add(offset);
        }
        review = next;
      }
    } catch (cause) {
      if (!request.aborted) failed(cause);
    } finally {
      if (!request.aborted) await finishPage();
    }
  }

  function confirmation(current: InformationStatusDto, intent: keyof typeof labels): ConfirmRequest {
    const { source, head, audit } = current;
    const adopting = intent === 'adopt';
    return {
      title: `${labels[intent]}?`, confirmLabel: labels[intent], cancelLabel: 'Cancel',
      message: 'Only the selected groups will be saved locally, even if this operation fails or is cancelled. ' +
        (adopting ? 'Verification requires the exact original groups, including groups with only skipped files. This does not change Git history.' :
        'Everyone with repository access can read the derived terms, vectors, links and declarations in Git history.' +
        (connection.provider === 'github' && connection.host === 'github.com'
          ? ' The first index and large updates use unsigned Git commits.' : '')),
      detail: `${count(chosen.size, 'group')}, ${count(files, 'file')}. ${connection.name}: ${source?.ref} at ${source?.commit}. Target: ${INFORMATION_BRANCH}` +
        (head ? ` at ${head}` : '') + (adopting && audit ? `. ${audit.lastIndexedBy.name}, ${audit.lastIndexedAt}` : '') +
        (audit && audit.source.ref !== source?.ref ? `. Previous source: ${audit.source.ref}.` : ''),
    };
  }
  async function start() {
    if (!status?.source || !confirm || !ready || !review) return;
    const { source, head, generation } = status;
    const discovery = review.fingerprint;
    const selected = [...chosen.keys()].sort((a, b) => a - b);
    const intent = action;
    const accepted = await confirm(confirmation(status, intent));
    if (signal.aborted || !ready || discovery !== review?.fingerprint) return;
    if (!accepted) { submitButton?.focus(); return; }
    resetReview();
    pending = true;
    schedule();
    try {
      const result = await startIndex(connection.id, { generation, requestId: crypto.randomUUID(), action: intent,
        discovery, selected, expectedHead: head, expectedSource: source }, signal);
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
      {:else if loading}Checking folders and formats
      {:else if review}
        {#if !review.groups.length}
          No eligible folders or formats found. Nothing will be published.
        {:else}
          {`${count(chosen.size, 'group')} selected, ${count(files, 'file')}, ${count(bytes, 'byte')}.`}
          {#if oversized}Choose fewer groups. The limit is 5,000 files and 64 MiB.
          {:else if !chosen.size}Choose at least one group to continue.{/if}
        {/if}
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
      {#if loading || review}
        <button type="button" bind:this={closeButton} onclick={closeReview}>Cancel review</button>
      {:else if active && !error}
        {#if !publishing}
          <button type="button" disabled={!status?.operationId || cancelling} onclick={cancel}>Cancel indexing</button>
        {/if}
      {:else}
        {#if available}
          <button type="button" bind:this={reviewButton} disabled={busy || !confirm} onclick={() => discover()}>
            Review folders and formats
          </button>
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
    {#if status.counts && !review}
      <p>{summary(status.counts)}</p>
    {/if}
  {/if}
  {#if review && !loading}
    <p>{review.skipped.toLocaleString()} skipped before review. Ignored, unsupported and oversized files are excluded.
      Files that fail text or safety checks won’t be indexed.</p>
    {#if review.oversized}
      <p>Excluded {review.oversized.count.toLocaleString()} oversized {review.oversized.count === 1 ? 'file' : 'files'}.
        Largest: {review.oversized.largestBytes.toLocaleString()} bytes.
        Limit: {review.oversized.maximumBytes.toLocaleString()} bytes per file.</p>
    {/if}
    {#if review.groups.length}
      <p>Saved choices include future files of the same format directly in that folder, not subfolders.
        New groups start unchecked. Only checked groups on pages you visit will be saved.
        Everyone with repository access can read published terms, vectors, links and declarations in Git history.</p>
      <div class="row">
        <button type="button" bind:this={selectButton} onclick={() => choose(review!.groups, true)}>Select this page</button>
        <button type="button" onclick={() => choose(review!.groups, false)}>Clear this page</button>
        {#if offset || review.nextOffset}
          <span>Page {1 + offset / 100}</span>
          <div class="actions">
            <button type="button" disabled={!offset} onclick={() => discover(offset - 100)}>Previous page</button>
            <button type="button" disabled={!review.nextOffset} onclick={() => discover(review!.nextOffset!)}>Next page</button>
          </div>
        {/if}
      </div>
      <fieldset>
        <legend>Discovered folders and formats</legend>
        {#each review.groups as group (group.position)}
          <label>
            <input type="checkbox" checked={chosen.has(group.position)}
              onchange={event => choose([group], event.currentTarget.checked)} />
            <span><bdi>{group.directory === '.' ? 'Repository root' : `./${group.directory}`}</bdi> · {formats[group.format]}</span>
            <span class="size">{`${count(group.files, 'file')}, ${count(group.bytes, 'byte')}`}</span>
          </label>
        {/each}
      </fieldset>
      <div class="row">
        {#if action === 'adopt'}<p>Choose the groups in the existing index. Verification does not change Git history.</p>{/if}
        <button type="button" class="primary" bind:this={submitButton} aria-haspopup="dialog"
          disabled={!ready || !confirm} onclick={start}>{labels[action]}</button>
      </div>
    {/if}
  {/if}
</div>

<style>
  .index {
    display: grid; gap: 4px; padding: 7px 10px; background: var(--canvas); border-radius: var(--radius);
    overflow-wrap: anywhere; container-type: inline-size;
  }
  .row, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .actions { margin-inline-start: auto; }
  p { margin: 0; font-size: var(--text-label); }
  fieldset {
    min-inline-size: 0; max-block-size: 36vh; overflow-y: auto; margin: 4px 0; padding: 0;
    border: 0; background: var(--surface); scrollbar-color: var(--stroke) var(--quiet);
  }
  legend { padding: 4px 8px; font-weight: 600; }
  label {
    display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center;
    gap: var(--space-3); padding: 4px 8px; border-top: 1px solid var(--line); cursor: pointer;
  }
  label:hover { background: var(--quiet); }
  label:has(:checked) { background: var(--selection); }
  input { margin: 0; min-height: 16px; inline-size: 16px; accent-color: var(--action); }
  bdi { font-family: var(--mono); white-space: pre-wrap; }
  .size { font-variant-numeric: tabular-nums; color: var(--muted); font-size: var(--text-label); }
  @container (max-width: 28rem) {
    label { grid-template-columns: auto minmax(0, 1fr); row-gap: 0; }
    .size { grid-column: 2; }
  }
</style>
