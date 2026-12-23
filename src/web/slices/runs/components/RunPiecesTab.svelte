<script lang="ts">
  import { pieceStatus } from '../../../shell/ui/status-families.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import { MAX_PIECE_REVIEW_ROUNDS } from '../constants.js';
  import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
  import { pieceChecksText, pieceCreditsText, type LivePull, type Piece } from '../model.js';
  import { findingJump, type FileJump } from '../file-position.js';

  let {
    detail,
    livePull,
    onInspect,
    mirrored,
    busy,
    expandedPieceId = $bindable<string | null>(null),
    confirmingSkipPieceId = $bindable<string | null>(null),
    onPieceCommand,
  }: {
    detail: RunDetailDto;
    livePull: LivePull | null;
    onInspect: (path: string, location?: FileJump) => void;
    mirrored: boolean;
    busy: boolean;
    expandedPieceId?: string | null;
    confirmingSkipPieceId?: string | null;
    onPieceCommand: (action: 'retry_piece' | 'retry_review' | 'skip_piece', piece: Piece) => void;
  } = $props();
</script>

<section class="sheet" aria-label="Run pieces">
  {#if detail.pieces.length === 0}
    <div class="state-panel">
      <p class="state-heading">No pieces yet</p>
      <p class="muted">Pieces appear once a plan revision is approved.</p>
    </div>
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Pieces table">
      <table class="data-table" data-numeric>
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Piece</th>
            <th scope="col">State</th>
            <th scope="col">Checks</th>
            <th scope="col">Review</th>
            <th scope="col">Credits</th>
            <th scope="col">Action</th>
          </tr>
        </thead>
        <tbody>
          {#each detail.pieces as piece (piece.id)}
            {@const checks = pieceChecksText(piece)}
            {@const isOpen = expandedPieceId === piece.id}
            <tr id={`piece-${piece.ordinal}`} class:open-row={isOpen}>
              <td class="mono">{piece.ordinal}</td>
              <td class="piece-title-cell">
                <button
                  type="button"
                  class="row-toggle"
                  aria-expanded={isOpen}
                  onclick={() => { expandedPieceId = isOpen ? null : piece.id; }}
                >
                  {piece.title}
                </button>
                {#if piece.note}<p class="piece-note muted">{piece.note}</p>{/if}
                {#if piece.blockerNote}<p class="piece-note muted">{piece.blockerNote}</p>{/if}
              </td>
              <td><StatusChip status={pieceStatus(piece)} /></td>
              <td class:failed-text={checks.failed} class="nowrap">{checks.text}</td>
              <td class="nowrap">
                {#if piece.review}
                  {`${piece.review.verdict === 'approve' ? 'Approved' : 'Changes'} · r${Math.max(1, piece.round)}/${MAX_PIECE_REVIEW_ROUNDS}`}
                {:else if piece.round > 0}
                  {`Round ${piece.round} of ${MAX_PIECE_REVIEW_ROUNDS}`}
                {:else}
                  <span class="muted">—</span>
                {/if}
              </td>
              <td class="nowrap">{pieceCreditsText(detail.sessions, piece.id, detail.costs)}</td>
              <td class="nowrap">
                {#if !mirrored && piece.actions.retryPiece.available}
                  <div class="inline-actions">
                    <button type="button" onclick={() => onPieceCommand('retry_piece', piece)} disabled={busy}>Retry piece</button>
                    {#if piece.actions.skipPiece?.available}
                      <button type="button" class="danger-action" onclick={() => { confirmingSkipPieceId = piece.id; }} disabled={busy}>Skip</button>
                    {/if}
                  </div>
                {:else if !mirrored && piece.actions.retryReview.available}
                  <button type="button" onclick={() => onPieceCommand('retry_review', piece)} disabled={busy}>Retry review</button>
                {:else if piece.pr}
                  <a class="control-link" href={piece.pr.url} target="_blank" rel="noreferrer">Open PR</a>
                {:else if detail.pull && !detail.localGit && (piece.state === 'ready' || piece.state === 'merged' || piece.blocker === 'agent_waiting')}
                  <a class="control-link" href={detail.pull.url} target="_blank" rel="noreferrer">Open in GitHub</a>
                {:else}
                  <span class="muted">—</span>
                {/if}
              </td>
            </tr>
            {#if isOpen}
              {@const planPiece = detail.plan?.pieces.find((p) => p.id === piece.id)}
              <tr class="evidence-row">
                <td colspan="7">
                  <div class="evidence-panel roomy">
                    {#if planPiece}
                      <p><strong>Scope:</strong>{` ${planPiece.scope}`}</p>
                      {#if planPiece.acceptanceChecks.length > 0}
                        <div>
                          <strong>Acceptance checks</strong>
                          <ul class="plain-list">
                            {#each planPiece.acceptanceChecks as check (check)}<li>{check}</li>{/each}
                          </ul>
                        </div>
                      {/if}
                    {/if}
                    {#if piece.dependsOn.length > 0}
                      <p class="muted">{`Depends on: ${piece.dependsOn.join(', ')}`}</p>
                    {/if}
                    {#if piece.review}
                      <div class="findings-block">
                        <strong>{`Reviewer findings (${piece.review.verdict === 'approve' ? 'approved' : 'changes requested'})`}</strong>
                        {#if piece.review.findings.length === 0}
                          <p class="muted">No open findings.</p>
                        {:else}
                          <ul class="findings-list">
                            {#each piece.review.findings as finding, idx (`${finding.path}:${idx}`)}
                              {@const jump = livePull && findingJump(piece, finding, livePull)}
                              {@const file = livePull?.files.find((entry) => entry.path === finding.path)}
                              <li>
                                <span class="chip">{finding.severity}</span>
                                <span class="mono">{finding.line ? `${finding.path}:${finding.line}` : finding.path}</span>
                                <span>{finding.summary}</span>
                                {#if jump}
                                  <button class="quiet-action" type="button" onclick={() => onInspect(jump.path, jump)}>
                                    Open {jump.path}{jump.line ? `:${jump.line}` : ''}
                                  </button>
                                {:else if !file}
                                  <span class="muted">This file is not listed at its exact path in the current comparison.</span>
                                {:else if !file.fileId || !file.fileProof || !livePull?.baseSnapshot}
                                  <span class="muted">A verified preview is unavailable.</span>
                                {:else}
                                  <span class="muted">The reviewed pull request or head does not match this comparison.</span>
                                  <button type="button" class="quiet-action" onclick={() => onInspect(file.path)}>Inspect current file</button>
                                {/if}
                              </li>
                            {/each}
                          </ul>
                        {/if}
                      </div>
                    {/if}
                    {#if piece.previousPrs.length > 0}
                      <p class="muted">
                        <span>Previous closed PRs: </span>
                        {#each piece.previousPrs as old (old.number)}
                          <a href={old.url} target="_blank" rel="noreferrer">{`#${old.number}`}</a>
                        {/each}
                      </p>
                    {/if}
                  </div>
                </td>
              </tr>
            {/if}
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>

<style>
  .mono { font: var(--text-label)/1.4 var(--mono); }
  .inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .table-wrap { overflow-x: auto; }
  .data-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .data-table th, .data-table td { padding: 7px var(--space-2); border-block-start: 1px solid var(--line); vertical-align: middle; }
  .data-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; white-space: nowrap; }
  .nowrap { white-space: nowrap; }
  .nowrap :where(a, button) { white-space: nowrap; }
  .open-row { background: var(--selection); }
  .evidence-row td { padding: 0; background: var(--selection); }
  .evidence-panel { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-start: 1px solid var(--line); background: var(--surface); }
  .evidence-panel p { margin: 0; }
  .row-toggle { border: 0; padding: 0; background: transparent; color: var(--ink); font-weight: 600; text-align: left; }
  .row-toggle:hover { background: transparent; color: var(--link); text-decoration: underline; }
  .piece-note { margin: 2px 0 0; font-size: var(--text-label); }
  .failed-text { color: var(--red-ink); font-weight: 600; }
  .plain-list { margin: var(--space-1) 0 0; padding-inline-start: 1.25rem; }
  .findings-block { display: grid; gap: var(--space-2); }
  .findings-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .findings-list li { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); }
</style>
