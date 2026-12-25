<script lang="ts">
  import type { JobRepositoryStatusDto } from '../../../../shared/slices/jobs/schemas.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import DialogShell from '../../../shell/feedback/DialogShell.svelte';
  import MiddleTruncate from '../../../shell/ui/MiddleTruncate.svelte';
  import GlossaryTerm from '../../../shell/ui/GlossaryTerm.svelte';
  const uid = $props.id();
  import {
    canAcknowledgeDrift,
    canInitializeRepoBranch,
    canRecheckRepoBranch,
    canReviewRepoDrift,
    hasUnloadedDriftFiles,
    needsExternalReview,
    patchLineKind,
    repoBranchLabel,
    repoBranchTone,
    type DriftReviewState,
  } from '../model.js';

  const {
    attentionRepos,
    driftReview,
    busy,
    errorNotice,
    onOpenDriftReview,
    onInitializeBranch,
    onRecheckBranch,
    onAcknowledgeDrift,
    onLoadMoreDrift,
    onCloseDrift,
  }: {
    attentionRepos: readonly JobRepositoryStatusDto[];
    driftReview: DriftReviewState | null;
    busy: boolean;
    errorNotice: string;
    onOpenDriftReview: (repo: JobRepositoryStatusDto) => void;
    onInitializeBranch: (repo: JobRepositoryStatusDto) => void;
    onRecheckBranch: (repo: JobRepositoryStatusDto) => void;
    onAcknowledgeDrift: (review: DriftReviewState) => void;
    onLoadMoreDrift: (review: DriftReviewState, all?: boolean) => void;
    onCloseDrift: () => void;
  } = $props();

  let reviewedExternally = $state.raw<DriftReviewState | null>(null);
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
  {@const needsReview = needsExternalReview(driftReview.drift)}
  {@const driftCanAcknowledge = canAcknowledgeDrift(driftReview.drift, reviewedExternally === driftReview)}
  {@const driftHasUnloaded = hasUnloadedDriftFiles(driftReview.drift)}
  <DialogShell open title={`Drift review · ${driftReview.repoName}`} width="min(920px, 94vw)" {busy} onClose={onCloseDrift}>
    {#if errorNotice}<p class="notice" role="alert">{errorNotice}</p>{/if}
    <div class="inspector-head">
      <div>
        <GlossaryTerm term="branch_drift" />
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
          onclick={() => { if (driftCanAcknowledge && !busy) onAcknowledgeDrift(driftReview); }}
        >
          Acknowledge drift
        </button>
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
      {#if needsReview}
        <div class="notice external-review">
          {#if driftReview.drift.reviewUrl}
            <span>
              {driftReview.drift.truncated && !driftHasUnloaded
                ? 'The comparison is incomplete. Review all changes, including deletions, at these revisions.'
                : 'Review the files without a line diff at these revisions.'}
              <a href={driftReview.drift.reviewUrl} target="_blank" rel="noopener noreferrer">
                {driftReview.drift.baseSha ? 'Compare on GitHub' : 'View job files on GitHub'}
              </a>
            </span>
            {#if !driftHasUnloaded && driftReview.drift.valid}
              <label>
                <input type="checkbox" disabled={busy} checked={reviewedExternally === driftReview}
                  onchange={(event) => { reviewedExternally = event.currentTarget.checked ? driftReview : null; }} />
                I reviewed all changes not shown here on GitHub at <code>{driftReview.drift.headSha?.slice(0, 7)}</code>.
              </label>
            {/if}
          {:else}
            The GitHub comparison could not be verified. Recheck the branch and open drift review again.
          {/if}
        </div>
      {/if}
      {#if driftReview.drift.files.length === 0 && !driftReview.drift.hasMore}
        <p class="muted">{driftReview.drift.headOnly
          ? 'No job files remain at the head commit. Review deletions on GitHub.'
          : 'No changed job files found between base and head commits.'}</p>
      {:else}
        <div class="drift-pagination">
          <span class="muted" data-numeric>
            {`Showing ${driftReview.drift.files.length} of ${driftReview.drift.totalFiles} ${driftReview.drift.headOnly ? 'files at head' : 'changed files'}`}
          </span>
          {#if driftReview.drift.hasMore}
            <button type="button" disabled={busy} onclick={() => onLoadMoreDrift(driftReview)}>
              Load more files
            </button>
            <button type="button" disabled={busy} onclick={() => onLoadMoreDrift(driftReview, true)}>Load all remaining files</button>
          {/if}
        </div>
        <div class="files">
        <nav aria-label="Changed job files">
          {#each driftReview.drift.files as file, i (file.path)}
            <button class="quiet-action" type="button" aria-label={`Jump to ${file.path}`}
              onclick={() => document.getElementById(`${uid}-${i}`)?.focus()}>
              <MiddleTruncate text={`${i + 1}. ${file.path}`} maxChars={34} mono />
            </button>
          {/each}
        </nav>
        <ul class="drift-file-list">
          {#each driftReview.drift.files as file, i (file.path)}
            <li class="drift-file" tabindex="-1" id={`${uid}-${i}`}>
              <div class="drift-file-head">
                <span class="mono"><strong>{file.path}</strong></span>
                <div class="foot-actions">
                  <span class="chip mono">{driftReview.drift.headOnly ? 'at head' : file.status}</span>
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
              {#if file.patch === null}
                <p class="field-hint error">Diff unavailable. Review this file on GitHub.</p>
              {:else if file.patch === ''}
                <p class="muted">No line changes.</p>
              {:else}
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
        </div>
      {/if}
    </div>
  </DialogShell>
{/if}

<style>
  .branch-attention { display: flex; flex-direction: column; }
  .files { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 3fr); gap: var(--space-3); }
  nav { position: sticky; top: 0; align-self: start; max-height: 45dvh; overflow: auto; background: var(--surface); }
  nav button { text-align: start; }
  .drift-file:focus { outline: 2px solid var(--link); }
  @media (max-width: 620px) {
    .files { grid-template-columns: minmax(0, 1fr); }
    nav { position: static; max-height: 25dvh; }
  }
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
  .inspector-head p { margin: var(--space-1) 0 0; }
  .head-actions, .foot-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .drift-body { padding: var(--space-4) var(--space-5); display: flex; flex-direction: column; gap: var(--space-3); }
  .external-review { display: grid; gap: var(--space-2); }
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
