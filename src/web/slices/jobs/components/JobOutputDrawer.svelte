<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { JobDto, JobExecutionDto } from '../../../../shared/slices/jobs/schemas.js';
  import type { JobRunDraft } from '../../../../shared/slices/jobs/yaml-schema.js';
  import { useShell } from '../../../shell/context.js';
  import { discardJobPrompt } from '../job-confirmations.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import {
    jobKey,
    publishedDraftLabel,
  } from '../model.js';
  import JobComparison from './JobComparison.svelte';
  import JobRunEvidence from './JobRunEvidence.svelte';

  let {
    uid,
    split,
    outputHeight,
    job,
    selectedRun,
    selectedRunNumber = $bindable(),
    unavailable,
    busy,
    syncing,
    onResolveDraft,
  }: {
    uid: string;
    split: boolean;
    outputHeight: number;
    job: JobDto;
    selectedRun: JobExecutionDto;
    selectedRunNumber: number | null;
    unavailable: boolean;
    busy: boolean;
    syncing: boolean;
    onResolveDraft: (run: JobExecutionDto, draftId: string, resolution: 'published' | 'discarded', guard?: () => void) => Promise<void>;
  } = $props();
  const shell = useShell();
  const stale = $derived(syncing || unavailable);
  const identity = $derived(JSON.stringify([jobKey(job), job.repositoryId, job.targetRepo, job.currentVersion,
    selectedRunNumber, selectedRun.number, selectedRun.runKey, selectedRun.version]));
  const selection = $derived({ identity, owner: shell.drafts, access: shell.accessVersion });
  const pin = $derived(JSON.stringify([jobKey(job), job.repositoryId, selectedRunNumber, selectedRun.runKey, shell.accessVersion]));
  const latest = $derived(job.executions.at(-1));
  let comparison = $state.raw<{ pin: string; pinned: JobExecutionDto; latest: JobExecutionDto }>();
  $effect.pre(() => {
    if (comparison && (unavailable || comparison.pin !== pin || selectedRunNumber === null)) comparison = undefined;
  });

  function compare() {
    if (stale || !latest || selectedRunNumber === null || selectedRun.runKey === latest.runKey) return;
    comparison = { pin, pinned: comparison?.pinned ?? $state.snapshot(selectedRun), latest: $state.snapshot(latest) };
  }
  let retired = false;
  let message = $state('');
  let heading: HTMLElement;
  onDestroy(() => { retired = true; });

  async function discard(draft: JobRunDraft) {
    if (busy || stale || draft.status !== 'pending') return;
    message = '';
    const reviewed = selection, snapshot = JSON.stringify(draft);
    const store = shell.drafts.forConnection(job.connectionId);
    const valid = () => !retired && !stale && reviewed === selection && shell.drafts.forConnection(job.connectionId) === store &&
      selectedRun.drafts.some((item) => item.id === draft.id && item.status === 'pending' && JSON.stringify(item) === snapshot);
    if (!await shell.confirm?.(discardJobPrompt(job, selectedRun, draft)) || retired) return;
    if (busy || !valid()) { message = 'The selected draft or access changed. Review the output again.'; return; }
    await onResolveDraft(selectedRun, draft.id, 'discarded', () => {
      if (!valid()) throw new DOMException('Draft changed before dispatch', 'AbortError');
    });
    await tick();
    if (!retired && document.activeElement === document.body) heading.focus();
  }
</script>

<section class="pinned" id={`${uid}-output`} aria-label="Pinned output" style:block-size={split ? `${outputHeight}px` : undefined}>
  <div class="pin-head">
    <strong tabindex="-1" bind:this={heading}>{selectedRunNumber === null ? 'Following latest' : `Pinned #${selectedRun.number}`}</strong>
    {#if selectedRunNumber !== null}
      {#if comparison}
        {#if latest && latest.runKey !== comparison.latest.runKey}
          <button type="button" disabled={stale} onclick={compare}>Update comparison</button>
        {/if}
        <button type="button" class="quiet-action" onclick={() => comparison = undefined}>Close comparison</button>
      {:else if !unavailable && latest && latest.runKey !== selectedRun.runKey}
        <button type="button" disabled={stale} onclick={compare}>Compare with latest</button>
      {/if}
      <button type="button" class="quiet-action" onclick={() => selectedRunNumber = null}>Follow latest</button>
    {/if}
  </div>
  {#if message}<p role="alert">{message}</p>{/if}
  {#if comparison}
    <JobComparison pinned={comparison.pinned} latest={comparison.latest} />
  {/if}
  {#key `${jobKey(job)}:${selectedRun.number}`}<JobRunEvidence {job} execution={selectedRun} />{/key}
  {#if selectedRun.drafts.length > 0}
    <ul class="draft-list">
      {#each selectedRun.drafts as draft (draft.id)}
        <li class="draft-item" data-status={draft.status}>
          <div class="draft-top">
            <span class="chip mono">{draft.kind === 'pr' ? 'Draft PR' : 'Draft issue'}</span>
            <strong>{draft.title}</strong>
          </div>
          <p class="muted">{draft.summary}</p>
          <div class="draft-foot">
            <span class="mono muted">{job.targetRepo}</span>
            {#if draft.status === 'pending'}
              <div class="foot-actions">
                <button
                  type="button"
                  class="primary"
                  disabled={busy}
                  onclick={() => onResolveDraft(selectedRun, draft.id, 'published')}
                >
                  Publish to GitHub
                </button>
                <button
                  type="button"
                  disabled={busy || stale}
                  onclick={() => void discard(draft)}
                >
                  Discard
                </button>
              </div>
            {:else if draft.status === 'publishing'}
              <div class="foot-actions">
                <StatusChip status={{ family: 'working', label: 'Publishing…' }} />
              </div>
            {:else}
              <div class="foot-actions">
                {#if draft.status === 'published' && draft.publishedUrl}
                  <a href={draft.publishedUrl} target="_blank" rel="noopener noreferrer">
                    {publishedDraftLabel(draft)}
                  </a>
                {/if}
                <StatusChip
                  status={{
                    family: draft.status === 'published' ? 'ready' : 'waiting',
                    label: draft.status === 'published' ? 'Published' : 'Discarded',
                  }}
                />
              </div>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {:else if !selectedRun.output?.reportMarkdown}
    <p class="muted">No staged work items or pull requests were produced by this execution.</p>
  {/if}
</section>

<style>
  .pinned {
    overflow: auto;
    display: grid;
    align-content: start;
    gap: var(--space-3);
    background: var(--canvas);
    padding: 0 var(--space-4) var(--space-3);
  }
  .pin-head {
    position: sticky;
    top: 0;
    background: var(--canvas);
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    justify-content: space-between;
    align-items: center;
    min-block-size: 30px;
    border-bottom: 1px solid var(--line);
  }
  .draft-list {
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .draft-item {
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .draft-item:not(:first-child) { border-block-start: 1px solid var(--line); }
  .draft-top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .draft-item p { margin: 0; }
  .draft-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .foot-actions { display: flex; gap: var(--space-2); }
  .mono { font-family: var(--mono); }
</style>
