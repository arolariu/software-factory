<script lang="ts">
  import { tick } from 'svelte';
  import { repositoryHref } from '../../../shell/routing/routes.js';
  import { feedbackKey, submitKeyLabel } from '../../../shell/ui/keys.js';
  import { disabledReason } from '../../../shell/ui/tooltip.svelte.js';
  import { icons } from '../../../shell/ui/icons.js';
  import { reasonStatus } from '../../../shell/ui/status-families.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import When from '../../../shell/ui/When.svelte';
  import { plural } from '../../../shell/queue/scope-sync.js';
  import { pendingFamily } from '../control-room-client.js';
  import { teamRunsSettingsHref } from '../labels.js';
  import { pendingCopy, skipImpact, type LivePull, type Piece } from '../model.js';
  import type { MergeMethod } from '../../../../shared/slices/runs/constants.js';
  import type { PendingItemDto, RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
  import RunMergeDialog from './RunMergeDialog.svelte';

  let {
    uid,
    detail,
    livePull,
    mirrored,
    busy,
    requestingChanges = $bindable(false),
    feedback = $bindable(''),
    retryGuidanceByPiece = $bindable<Record<string, string>>({}),
    retryReviewGuidanceByPiece = $bindable<Record<string, string>>({}),
    retryPlanningGuidance = $bindable(''),
    retryVisualGuidance = $bindable(''),
    confirmingSkipPieceId = $bindable<string | null>(null),
    confirming = $bindable<'stop' | 'reject' | 'merge' | null>(null),
    confirmMergeSha = $bindable(''),
    mergeMethod = $bindable<MergeMethod>('squash'),
    onApprovePlan,
    onRejectPlan,
    onSubmitChanges,
    onRunCommand,
    onPieceCommand,
    retiredFeedback,
    onReviewRevision,
    onSelectPiece,
    onOpenMergeConfirm,
    onConfirmMerge,
  }: {
    uid: string;
    detail: RunDetailDto;
    livePull: LivePull | null;
    mirrored: boolean;
    busy: boolean;
    requestingChanges?: boolean;
    feedback?: string;
    retryGuidanceByPiece?: Record<string, string>;
    retryReviewGuidanceByPiece?: Record<string, string>;
    retryPlanningGuidance?: string;
    retryVisualGuidance?: string;
    confirmingSkipPieceId?: string | null;
    confirming?: 'stop' | 'reject' | 'merge' | null;
    confirmMergeSha?: string;
    mergeMethod?: MergeMethod;
    onApprovePlan: (revision: number) => void;
    onRejectPlan: (revision: number) => void;
    onSubmitChanges: (event: SubmitEvent, revision: number) => void;
    onRunCommand: (
      action: 'retry_planning' | 'recheck' | 'retry_visual_evidence',
      itemId: string,
      rawGuidance?: string,
    ) => void;
    onPieceCommand: (
      action: 'retry_piece' | 'retry_review' | 'skip_piece',
      piece: Piece,
      rawGuidance?: string,
    ) => void;
    retiredFeedback: { from: number; to: number | null } | null;
    onReviewRevision: (revision: number) => void;
    onSelectPiece: (id: string) => void;
    onOpenMergeConfirm: (headSha: string) => void;
    onConfirmMerge: () => void;
  } = $props();

  const run = $derived(detail.run);
  // Classic Git has no repository token. On GitHub either grant can require reauthorization.
  const reconnect = $derived(detail.attention?.code === 'ACCESS_LOST' ? 'repository'
    : detail.localGit && detail.attention?.code === 'REAUTH_REQUIRED' ? 'copilot' : 'either');
  let cancelSkip = $state<HTMLButtonElement>();
  $effect(() => { if (confirmingSkipPieceId) cancelSkip?.focus(); });
  const pendingItems: readonly PendingItemDto[] = $derived(detail.pendingItems ?? []);
  function insert(id: string, reference: string) {
    const field = document.getElementById(id);
    if (!(field instanceof HTMLTextAreaElement) || field.disabled) return;
    field.focus();
    field.setRangeText(reference, field.selectionStart, field.selectionEnd, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.setCustomValidity(field.maxLength >= 0 && field.value.length > field.maxLength ? 'Shorten the guidance before sending.' : '');
    field.addEventListener('input', () => field.setCustomValidity(''), { once: true });
  }

  async function openRequestChanges() {
    requestingChanges = true;
    await tick();
    document.getElementById(`${uid}-feedback`)?.focus();
  }
</script>

{#snippet references(id: string)}
  <div class="inline-actions compact-list">
    {#each detail.plan?.pieces ?? detail.pieces as piece, i}
      <button type="button" disabled={busy} aria-label={`Insert piece ${i + 1}`}
        onclick={() => insert(id, `Piece #${i + 1}: ${piece.title}`)}>Piece #{i + 1}</button>
    {/each}
    {#each livePull?.files.slice(0, 3) ?? [] as file}
      <button type="button" disabled={busy} onclick={() => insert(id, `\`${file.path}\``)}>{file.path}</button>
    {/each}
  </div>
{/snippet}

{#if retiredFeedback && !mirrored}
  {@const { from, to } = retiredFeedback}
  <div class="notice" role="status">
    {to ? `Plan v${from} was replaced by v${to}.` : `Plan v${from} no longer accepts feedback.`}
    Unsent feedback was not submitted.
    {#if to && to === from + 1 && detail.revisions?.some((r) => r.revision === from) && detail.revisions.some((r) => r.revision === to)}
      <button type="button" onclick={() => onReviewRevision(to)}>Compare v{from} and v{to}</button>
    {/if}
  </div>
{/if}

{#if pendingItems.length > 0}
  <section class="pending-stack" aria-label="What needs you">
    {#each pendingItems as item (item.id)}
      {#if item.type === 'plan_approval' && detail.plan}
        {@const currentPlan = detail.plan}
        <article id={`pending-${item.id}`} class="sheet pending-card roomy plan-decision" data-kind="decision">
          <div class="pending-top">
            <div>
              <StatusChip status={{ family: 'decision', label: `Plan approval · Revision ${currentPlan.revision} of 3` }} />
              <p class="plan-summary">{currentPlan.summary}</p>
            </div>
            {#if currentPlan.documents}
              <div class="doc-links">
                <a class="control-link" href={currentPlan.documents.plan} target="_blank" rel="noreferrer">plan.md</a>
                <a class="control-link" href={currentPlan.documents.adr} target="_blank" rel="noreferrer">adr.md</a>
              </div>
            {/if}
          </div>
          {#if currentPlan.outsideFiles}
            <p class="outside-warn">
              {`This pull request also changes ${plural(currentPlan.outsideFiles, 'file', 'files')} outside the plan documents.`}
              {#if detail.localGit}Inspect the Files tab before approving.
              {:else if detail.pull}<a href={`${detail.pull.url}/files`} target="_blank" rel="noreferrer">Inspect PR files</a>{/if}
            </p>
          {/if}
          <p class="consequence muted">
            {run.workMode === 'factory_managed'
              ? `Approve starts a local Copilot SDK session to implement piece 1 of ${currentPlan.pieces.length}.`
              : `Approve notes your approval on the pull request and asks Copilot to implement piece 1 of ${currentPlan.pieces.length}.`}
          </p>
          {#if !mirrored}
            {#if requestingChanges}
              <form class="feedback-form" onsubmit={(e) => busy ? e.preventDefault() : onSubmitChanges(e, currentPlan.revision)}>
                <label for={`${uid}-feedback`}>What should the planner change?</label>
                {@render references(`${uid}-feedback`)}
                <textarea id={`${uid}-feedback`} rows="3" bind:value={feedback} disabled={busy} onkeydown={feedbackKey} required placeholder="Describe the revision needed before implementation starts…"></textarea>
                <div class="inline-actions">
                  <button type="submit" class="primary" disabled={busy}
                    {@attach disabledReason(() => !feedback.trim() ? 'Describe the changes you want first.' : null)}>Send revision request</button>
                  <kbd>{submitKeyLabel}</kbd>
                  <button type="button" onclick={() => { requestingChanges = false; feedback = ''; }} disabled={busy}>Cancel</button>
                </div>
              </form>
            {:else if confirming === 'reject'}
              <div class="inline-confirm">
                <p>Rejecting ends this run and leaves the pull request as it is.</p>
                <div class="inline-actions">
                  <button type="button" class="danger-solid" onclick={() => onRejectPlan(currentPlan.revision)} disabled={busy}>Confirm reject</button>
                  <button type="button" onclick={() => { confirming = null; }} disabled={busy}>Cancel</button>
                </div>
              </div>
            {:else}
              <div class="inline-actions">
                {#if detail.actions.approve.available}
                  <button type="button" class="primary" onclick={() => onApprovePlan(currentPlan.revision)} disabled={busy}>Approve plan</button>
                {/if}
                {#if detail.actions.requestChanges.available}
                  <button type="button" onclick={openRequestChanges} disabled={busy}>Request changes…</button>
                {/if}
                {#if detail.actions.reject.available}
                  <button type="button" class="danger-action" onclick={() => { confirming = 'reject'; }} disabled={busy}>Reject plan</button>
                {/if}
              </div>
            {/if}
          {/if}
        </article>
      {:else if item.type === 'merge_ready' && detail.pull}
        <RunMergeDialog
          {uid}
          {item}
          {detail}
          {livePull}
          {mirrored}
          {busy}
          bind:mergeMethod
          bind:confirming
          bind:confirmMergeSha
          {onOpenMergeConfirm}
          {onConfirmMerge}
        />
      {:else if item.type === 'retry_piece' && item.pieceId}
        {@const targetPiece = detail.pieces.find((p) => p.id === item.pieceId)}
        <article id={`pending-${item.id}`} class="sheet pending-card roomy recovery-card" data-kind={item.kind}>
          <div class="pending-top">
            <div class="pending-body">
              <div class="pending-meta">
                <StatusChip status={{ family: 'failed', label: targetPiece?.label ?? item.label }} />
                <strong class="recovery-title">{item.detail}</strong>
                <span class="muted">·</span>
                <span class="muted"><When at={item.since} ago /></span>
              </div>
              {#if targetPiece?.blockerNote}
                <p class="recovery-reason">{targetPiece.blockerNote}</p>
              {/if}
            </div>
          </div>
          {#if !mirrored && targetPiece && targetPiece.actions.retryPiece.available}
            {#if confirmingSkipPieceId === targetPiece.id && targetPiece.actions.skipPiece?.available}
              {@const impact = skipImpact(detail.pieces, targetPiece.id)}
              <div class="inline-confirm" role="group" aria-label={`Skip ${targetPiece.title}`}>
                <p>Skip piece {targetPiece.ordinal}? <strong>{targetPiece.title}</strong> will be skipped without implementation.</p>
                {#each [{ name: 'Direct dependents', items: impact.direct }, { name: 'Indirect dependents', items: impact.indirect }] as group (group.name)}
                  {#if group.items.length}
                    <div class="inline-actions">
                      <span>{group.name}</span>
                      {#each group.items as piece (piece.id)}
                        <button type="button" class="quiet-action" onclick={() => onSelectPiece(piece.id)}>Piece {piece.ordinal}: {piece.title}</button>
                      {/each}
                    </div>
                  {/if}
                {/each}
                <div class="inline-actions">
                  <button type="button" bind:this={cancelSkip} onclick={() => { confirmingSkipPieceId = null; }} disabled={busy}>Cancel</button>
                  <button type="button" class="danger-solid" onclick={() => onPieceCommand('skip_piece', targetPiece)} disabled={busy}>Confirm skip</button>
                </div>
              </div>
            {:else}
              <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); if (!busy) onPieceCommand('retry_piece', targetPiece); }}>
                <label class="guidance-label" for={`${uid}-guidance-${targetPiece.id}`}>
                  Additional context for Copilot <span class="muted">(optional)</span>
                </label>
                {@render references(`${uid}-guidance-${targetPiece.id}`)}
                <textarea onkeydown={feedbackKey}
                  id={`${uid}-guidance-${targetPiece.id}`}
                  rows="2"
                  maxlength="4000"
                  value={retryGuidanceByPiece[targetPiece.id] ?? ''}
                  oninput={(e) => { retryGuidanceByPiece = { ...retryGuidanceByPiece, [targetPiece.id]: e.currentTarget.value }; }}
                  placeholder="Tell Copilot what to fix, focus on, or do differently on this retry…"
                  disabled={busy}
                ></textarea>
                <div class="inline-actions">
                  <button type="submit" class="primary" disabled={busy}>Retry piece</button>
                  <kbd>{submitKeyLabel}</kbd>
                  {#if targetPiece.actions.skipPiece?.available}
                    <button type="button" class="danger-action" onclick={() => { confirmingSkipPieceId = targetPiece.id; }} disabled={busy}>Skip piece</button>
                  {/if}
                </div>
              </form>
            {/if}
          {/if}
        </article>
      {:else}
        {@const scoped = item.type === 'reconnect' && reconnect !== 'either'}
        {@const reason = scoped ? (reconnect === 'repository' ? 'Repository access lost' : 'Copilot access expired')
          : item.id === 'conflict-recheck' && detail.attention?.code !== 'PULL_HEAD_INVALID' && item.detail === 'Check the pull request on GitHub, then recheck.'
            ? 'Check the pull request on GitHub.' : item.detail}
        <article id={`pending-${item.id}`} class="sheet pending-card" data-kind={item.kind}>
          <div class="pending-body">
            <div class="pending-meta">
              <StatusChip status={{ family: pendingFamily(item.kind), label: item.label }} />
              <span class="muted">{reason} · </span><When at={item.since} ago />
            </div>
            {#if !scoped && pendingCopy(item, detail.attention?.note ?? null) !== item.detail}
              <p class="pending-copy">{pendingCopy(item, detail.attention?.note ?? null)}</p>
            {/if}
          </div>
          <div class="pending-action">
            {#if item.externalUrl}
              <a class={item.kind === 'decision' ? 'primary' : 'control-link'} href={item.externalUrl} target={detail.localGit ? undefined : '_blank'} rel="noreferrer">
                <span>{item.actionLabel}</span>
                <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
              </a>
            {:else if !mirrored && item.type === 'retry_planning' && detail.actions.retryPlanning.available}
              {#if detail.run.workMode === 'factory_managed'}
                <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); if (!busy) onRunCommand('retry_planning', item.id); }}>
                  <label class="guidance-label" for={`${uid}-planning-guidance`}>
                    Answer or additional context for Copilot <span class="muted">(optional)</span>
                  </label>
                  <textarea onkeydown={feedbackKey}
                    id={`${uid}-planning-guidance`}
                    rows="2"
                    maxlength="4000"
                    bind:value={retryPlanningGuidance}
                    placeholder="Answer the planner's question or add guidance for this retry…"
                    disabled={busy}
                  ></textarea>
                  <div class="inline-actions">
                    <button type="submit" disabled={busy}>Retry planning</button>
                    <kbd>{submitKeyLabel}</kbd>
                  </div>
                </form>
              {:else}
                <button type="button" onclick={() => onRunCommand('retry_planning', item.id, '')} disabled={busy}>Retry planning</button>
              {/if}
            {:else if !mirrored && item.type === 'recheck' && (item.id !== 'conflict-recheck' || detail.attention?.code === 'PULL_HEAD_INVALID') && detail.actions.recheck.available}
              {#if item.id === 'visual-evidence' && detail.actions.retryVisualEvidence?.available}
                {#if detail.run.workMode === 'factory_managed'}
                  <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); if (!busy) onRunCommand('retry_visual_evidence', item.id); }}>
                    <label class="guidance-label" for={`${uid}-visual-guidance`}>
                      Answer or additional context for Copilot <span class="muted">(optional)</span>
                    </label>
                    <textarea onkeydown={feedbackKey}
                      id={`${uid}-visual-guidance`}
                      rows="2"
                      maxlength="4000"
                      bind:value={retryVisualGuidance}
                      placeholder="Answer Copilot's question or describe how to capture the screenshots…"
                      disabled={busy}
                    ></textarea>
                    <div class="inline-actions">
                      <button type="submit" class="primary" disabled={busy}>Retry with Copilot</button>
                      <kbd>{submitKeyLabel}</kbd>
                      <button type="button" onclick={() => onRunCommand('recheck', item.id)} disabled={busy}>Recheck</button>
                    </div>
                  </form>
                {:else}
                  <button type="button" class="primary" onclick={() => onRunCommand('retry_visual_evidence', item.id, '')} disabled={busy}>Retry with Copilot</button>
                  <button type="button" onclick={() => onRunCommand('recheck', item.id)} disabled={busy}>Recheck</button>
                {/if}
              {:else}
                <button type="button" onclick={() => onRunCommand('recheck', item.id)} disabled={busy}>Recheck</button>
              {/if}
            {:else if !mirrored && item.type === 'retry_review' && item.pieceId}
              {@const targetPiece = detail.pieces.find((p) => p.id === item.pieceId)}
              {#if targetPiece?.actions.retryReview.available}
                {#if detail.run.workMode === 'factory_managed'}
                  <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); if (!busy) onPieceCommand('retry_review', targetPiece); }}>
                    {#if targetPiece.blockerNote}
                      <p class="recovery-reason">{targetPiece.blockerNote}</p>
                    {/if}
                    <label class="guidance-label" for={`${uid}-review-guidance-${targetPiece.id}`}>
                      Answer or additional context for Copilot <span class="muted">(optional)</span>
                    </label>
                    {@render references(`${uid}-review-guidance-${targetPiece.id}`)}
                    <textarea onkeydown={feedbackKey}
                      id={`${uid}-review-guidance-${targetPiece.id}`}
                      rows="2"
                      maxlength="4000"
                      value={retryReviewGuidanceByPiece[targetPiece.id] ?? ''}
                      oninput={(e) => { retryReviewGuidanceByPiece = { ...retryReviewGuidanceByPiece, [targetPiece.id]: e.currentTarget.value }; }}
                      placeholder="Answer the reviewer's question or add guidance for this retry…"
                      disabled={busy}
                    ></textarea>
                    <div class="inline-actions">
                      <button type="submit" disabled={busy}>Retry review</button>
                      <kbd>{submitKeyLabel}</kbd>
                    </div>
                  </form>
                {:else}
                  <button type="button" onclick={() => onPieceCommand('retry_review', targetPiece, '')} disabled={busy}>Retry review</button>
                {/if}
              {/if}
            {:else if item.type === 'runs_disabled'}
              <a class="control-link" href={teamRunsSettingsHref}>Open Settings</a>
            {:else if item.type === 'reconnect'}
              <div class="inline-actions">
                {#if reconnect !== 'repository'}
                  <a class="control-link" href="/settings#connections">Reconnect Copilot</a>
                {/if}
                {#if reconnect !== 'copilot'}
                  <a class="control-link" href={detail.meta ? repositoryHref(detail.meta.connectionId) : '/repositories'}>Reconnect repository</a>
                {/if}
              </div>
            {:else if !mirrored && (item.type === 'pull_closed' || item.type === 'plan_incompatible') && detail.actions.stop.available}
              <button type="button" class="danger-action" onclick={() => { confirming = 'stop'; }} disabled={busy}>Stop run</button>
            {/if}
          </div>
        </article>
      {/if}
    {/each}
  </section>
{:else if detail.attention}
  {@const attentionChip = reasonStatus(detail.attention.code, detail.pieces)}
  <div class="sheet pending-card" data-kind={attentionChip.family === 'decision' ? 'decision' : 'action'}>
    <div class="pending-body">
      <StatusChip status={attentionChip} />
      {#if detail.attention.note}<p class="pending-copy">{detail.attention.note}</p>{/if}
    </div>
  </div>
{/if}

<style>
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .danger-solid { border-color: var(--red-ink); background: var(--red-ink); color: var(--surface); }
  .pending-stack { display: grid; gap: var(--space-3); }
  .pending-card {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3) var(--space-4);
    padding: var(--space-3) var(--space-4);
  }
  .pending-card[data-kind='decision'] { background: var(--amber-fill); border-color: var(--amber-mark); }
  .pending-card[data-kind='action'] { border-color: var(--stroke); }
  .recovery-card { background: color-mix(in srgb, var(--red-fill) 32%, var(--surface)); border-color: color-mix(in srgb, var(--red-ink) 45%, var(--line)); }
  .recovery-title { color: var(--ink); font-weight: 650; }
  .recovery-reason { margin: 2px 0 0; color: var(--red-ink); font-size: var(--text-body); font-weight: 500; white-space: pre-line; }
  .guidance-label { font-size: var(--text-label); font-weight: 650; color: var(--ink); }
  .pending-card.roomy { display: grid; grid-template-columns: minmax(0, 1fr); justify-content: stretch; }
  .plan-decision { gap: var(--space-2) var(--space-4); }
  .plan-decision p { max-inline-size: 85ch; }
  @media (min-width: 1180px) {
    .pending-card.plan-decision { grid-template-columns: minmax(0, 1fr) auto; }
    .plan-decision .pending-top, .plan-decision .feedback-form, .plan-decision .inline-confirm { grid-column: 1 / -1; }
    .plan-decision .inline-actions { grid-column: 2; grid-row: 2 / span 2; justify-content: end; }
  }
  .pending-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }
  .doc-links { display: flex; gap: var(--space-2); }
  .plan-summary { margin: var(--space-2) 0 0; font-weight: 600; color: var(--ink); }
  .outside-warn { margin: 0; color: var(--amber-ink); font-weight: 600; }
  .consequence { margin: 0; font-size: var(--text-label); }
  .feedback-form { display: grid; gap: var(--space-2); }
  .feedback-form textarea { inline-size: 100%; padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius); font: inherit; }
  .inline-confirm { display: grid; gap: var(--space-2); }
  .inline-confirm p { margin: 0; color: var(--red-ink); font-weight: 600; }
  .pending-body { display: grid; gap: var(--space-1); min-inline-size: 0; flex: 1 1 300px; }
  .pending-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-label); }
  .pending-copy { margin: 0; color: var(--ink); }
  .pending-action { display: flex; flex: none; flex-wrap: wrap; gap: var(--space-2); }
</style>
