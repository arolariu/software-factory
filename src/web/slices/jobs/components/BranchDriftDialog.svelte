<script lang="ts">
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import {
    canAcknowledgeDrift,
    canInitializeRepoBranch,
    canRecheckRepoBranch,
    canReviewRepoDrift,
    hasUnloadedDriftFiles,
    patchLineKind,
    repoBranchLabel,
    repoBranchTone,
    type DriftReviewState,
    type JobRepositoryStatus,
  } from '../model.js';

  const {
    attentionRepos,
    driftReview,
    busy,
    onOpenDriftReview,
    onInitializeBranch,
    onRecheckBranch,
    onAcknowledgeDrift,
    onLoadMoreDrift,
    onCloseDrift,
  }: {
    attentionRepos: readonly JobRepositoryStatus[];
    driftReview: DriftReviewState | null;
    busy: boolean;
    onOpenDriftReview: (repo: JobRepositoryStatus) => void;
    onInitializeBranch: (repo: JobRepositoryStatus) => void;
    onRecheckBranch: (repo: JobRepositoryStatus) => void;
    onAcknowledgeDrift: (review: DriftReviewState) => void;
    onLoadMoreDrift: (review: DriftReviewState) => void;
    onCloseDrift: () => void;
  } = $props();
</script>

{#if attentionRepos.length > 0}
  <section class="sheet branch-attention" aria-label="Artifact branch status">
    {#each attentionRepos as repo (repo.connectionId)}
      <div class="branch-row">
        <div class="branch-copy">
          <strong class="mono">{repo.name}</strong>
          <StatusChip status={{ family: repoBranchTone(repo), label: repoBranchLabel(repo) }} />
          {#if repo.artifactBranch?.reasonCode}
            <span class="muted mono">{repo.artifactBranch.reasonCode}</span>
          {/if}
        </div>
        <div class="foot-actions">
          {#if canReviewRepoDrift(repo)}
            <button type="button" class="primary" disabled={busy} onclick={() => onOpenDriftReview(repo)}>
              Review drift
            </button>
          {/if}
          {#if canInitializeRepoBranch(repo)}
            <button type="button" class="primary" disabled={busy} onclick={() => onInitializeBranch(repo)}>
              Initialize artifact branch
            </button>
          {/if}
          {#if canRecheckRepoBranch(repo)}
            <button type="button" disabled={busy} onclick={() => onRecheckBranch(repo)}>
              Recheck
            </button>
          {/if}
        </div>
      </div>
    {/each}
  </section>
{/if}

{#if driftReview}
  {@const driftCanAcknowledge = canAcknowledgeDrift(driftReview.drift)}
  {@const driftHasUnloaded = hasUnloadedDriftFiles(driftReview.drift)}
  <section class="sheet drift-panel" aria-label="Artifact branch drift review">
    <div class="inspector-head">
      <div>
        <h2>{`Drift review · ${driftReview.repoName}`}</h2>
        <p class="muted mono">
          {`${driftReview.drift.baseSha?.slice(0, 7) ?? 'none'} → ${driftReview.drift.headSha?.slice(0, 7) ?? 'none'}`}
        </p>
      </div>
      <div class="head-actions">
        <StatusChip
          status={{
            family: driftReview.drift.valid ? 'ready' : 'failed',
            label: driftReview.drift.valid ? 'All job files valid' : 'Invalid job YAML',
          }}
        />
        <button
          type="button"
          class="primary"
          disabled={!driftCanAcknowledge || busy}
          onclick={() => onAcknowledgeDrift(driftReview)}
        >
          Acknowledge drift
        </button>
        <button type="button" onclick={onCloseDrift}>Close</button>
      </div>
    </div>

    <div class="drift-body">
      {#if !driftReview.drift.valid}
        <p class="notice" role="alert">
          One or more job YAML files on the drifted branch failed schema validation. Fix them on GitHub before acknowledging drift.
        </p>
      {/if}
      {#if driftHasUnloaded}
        <p class="notice" role="status">
          Load all remaining changed files before acknowledging drift.
        </p>
      {/if}
      {#if driftReview.drift.files.length === 0 && !driftReview.drift.hasMore}
        <p class="muted">No changed job files found between base and head commits.</p>
      {:else}
        <div class="drift-pagination">
          <span class="muted" data-numeric>
            {`Showing ${driftReview.drift.files.length} of ${driftReview.drift.totalFiles} changed files`}
          </span>
          {#if driftReview.drift.hasMore}
            <button type="button" disabled={busy} onclick={() => onLoadMoreDrift(driftReview)}>
              Load more files
            </button>
          {/if}
        </div>
        <ul class="drift-file-list">
          {#each driftReview.drift.files as file (file.path)}
            <li class="drift-file">
              <div class="drift-file-head">
                <span class="mono"><strong>{file.path}</strong></span>
                <div class="foot-actions">
                  <span class="chip mono">{file.status}</span>
                  <StatusChip
                    status={{
                      family: file.valid ? 'ready' : 'failed',
                      label: file.valid ? 'Valid' : 'Invalid',
                    }}
                  />
                </div>
              </div>
              {#if file.validationError}
                <p class="field-hint error">{file.validationError}</p>
              {/if}
              {#if file.patch}
                <div class="diff-view" role="region" aria-label={`Diff for ${file.path}`}>
                  {#each file.patch.split('\n') as line, idx (idx)}
                    <div class="diff-line" data-kind={patchLineKind(line)}>
                      <span class="diff-sign" aria-hidden="true"></span>
                      <span>{line || ' '}</span>
                    </div>
                  {/each}
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </section>
{/if}

<style>
  .branch-attention, .drift-panel { display: flex; flex-direction: column; }
  .branch-row {
    padding: var(--space-3) var(--space-4);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .branch-row:not(:first-child) { border-block-start: 1px solid var(--line); }
  .branch-copy { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .inspector-head {
    padding: var(--space-4) var(--space-5);
    border-block-end: 1px solid var(--line);
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .inspector-head h2 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .inspector-head p { margin: var(--space-1) 0 0; }
  .head-actions, .foot-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .drift-body { padding: var(--space-4) var(--space-5); display: flex; flex-direction: column; gap: var(--space-3); }
  .drift-pagination {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .drift-file-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--space-3); }
  .drift-file { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); }
  .drift-file-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .mono { font-family: var(--mono); }
  .field-hint { margin: 0; font-size: var(--text-label); color: var(--muted); }
  .field-hint.error { color: var(--danger); font-weight: 600; }
  .diff-view {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    overflow: auto;
    max-block-size: 380px;
    font: var(--text-label)/1.5 var(--mono);
  }
  .diff-line {
    display: grid;
    grid-template-columns: 20px 1fr;
    padding: 1px var(--space-3);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .diff-line[data-kind='added'] { background: var(--green-fill); color: var(--green-ink); }
  .diff-line[data-kind='removed'] { background: var(--red-fill); color: var(--red-ink); }
  .diff-sign { user-select: none; font-weight: 700; }
</style>
