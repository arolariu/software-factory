<script lang="ts">
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import {
    jobKey,
    publishedDraftLabel,
    type JobExecution,
    type ScheduledJob,
  } from '../model.js';
  import JobRunEvidence from './JobRunEvidence.svelte';

  const {
    uid,
    split,
    outputHeight,
    job,
    selectedRun,
    selectedRunNumber,
    busy,
    onFollowLatest,
    onResolveDraft,
  }: {
    uid: string;
    split: boolean;
    outputHeight: number;
    job: ScheduledJob;
    selectedRun: JobExecution;
    selectedRunNumber: number | null;
    busy: boolean;
    onFollowLatest: () => void;
    onResolveDraft: (run: JobExecution, draftId: string, resolution: 'published' | 'discarded') => void;
  } = $props();
</script>

<section class="pinned" id={`${uid}-output`} aria-label="Pinned output" style:block-size={split ? `${outputHeight}px` : undefined}>
  <div class="pin-head">
    <strong>{selectedRunNumber === null ? 'Following latest' : `Pinned #${selectedRun.number}`}</strong>
    {#if selectedRunNumber !== null}
      <button type="button" class="quiet-action" onclick={onFollowLatest}>Follow latest</button>
    {/if}
  </div>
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
                  disabled={busy}
                  onclick={() => onResolveDraft(selectedRun, draft.id, 'discarded')}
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
