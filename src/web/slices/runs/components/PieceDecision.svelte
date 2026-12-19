<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { HTTPS_URL_PATTERN } from '../../../../shared/core/constants.js';
  import { RUN_GUIDANCE_MAX_LENGTH } from '../../../../shared/slices/runs/constants.js';
  import { useShell } from '../../../shell/context.js';
  import { accessProblem, problemCode } from '../../../shell/http/client.js';
  import { feedbackKey } from '../../../shell/ui/keys.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import { readPieceDecision, type PieceDecisionEvidenceDto } from '../api.js';
  import type { HandoffResult, PieceDecisionAction } from '../detail-actions.js';
  import { reasonText } from '../labels.js';
  import { reviewProgressText, type Piece } from '../model.js';

  const { runId, piece, decisionId, controls, onSignedOut }: {
    runId: string;
    piece: Piece;
    decisionId: string;
    controls?: {
      id: string;
      epoch: number | undefined;
      head: string | undefined;
      waiting: number | undefined;
      busy: boolean;
      result: HandoffResult | null;
      choose: (input: PieceDecisionAction) => void;
    };
    onSignedOut: () => void;
  } = $props();

  const shell = useShell();
  const https = new RegExp(HTTPS_URL_PATTERN);
  const sources = new Map([['inline_comment', 'Inline comment'], ['review_body', 'Review'], ['pull_comment', 'Pull request comment']]);
  let review = $state.raw<PieceDecisionEvidenceDto | null>(null);
  let failure = $state('');
  let read: AbortController;
  let guidance = $state('');
  let editing = $state(false);
  let confirming = $state(false);
  let cancelButton = $state<HTMLButtonElement>();
  let continueButton = $state<HTMLButtonElement>();
  const result = $derived(controls?.result);
  const busy = $derived(controls?.busy);

  onMount(() => shell.guardLeave?.(() => !!guidance.trim() && 'unsent fix guidance', () => { guidance = ''; }));

  // Both callers key this view by decision. A detail poll is not an evidence retry.
  onMount(() => {
    loadEvidence();
    return () => read.abort();
  });

  function loadEvidence() {
    read?.abort();
    read = new AbortController();
    const { signal } = read;
    review = null;
    failure = '';
    void readPieceDecision(runId, decisionId, signal).then((data) => {
      if (signal.aborted) return;
      if (data.pieceId !== piece.id || data.reviewAttempt !== piece.reviewAttempt ||
        data.acceptedRisk !== piece.acceptedRisk || (controls?.epoch && data.ownershipEpoch !== controls.epoch)) {
        failure = reasonText('DECISION_CHANGED');
      } else review = data;
    }, (error: unknown) => {
      if (signal.aborted) return;
      if (accessProblem(error) === 'AUTH_REQUIRED') return onSignedOut();
      failure = reasonText(problemCode(error) || 'REVIEW_EVIDENCE_UNAVAILABLE');
    });
  }

  const blockers = $derived.by(() => {
    const { openFindings, failedChecks } = piece;
    if (openFindings === null || failedChecks === null) return null;
    const findings = openFindings === 1 ? 'finding' : 'findings';
    const checks = failedChecks === 1 ? 'failed check' : 'failed checks';
    return {
      label: [openFindings && `${openFindings} ${findings}`, failedChecks && `${failedChecks} ${checks}`].filter(Boolean).join(' and '),
      choice: [openFindings && findings, failedChecks && checks].filter(Boolean).join(' and '),
    };
  });

  const changedHead = $derived(controls?.head !== undefined && controls.head !== review?.branchHeadSha);
  const problem = $derived.by(() => {
    if (!review) return failure;
    if (changedHead) return reasonText('PULL_CHANGED');
    if (review.status === 'stale' || review.status === 'unavailable') {
      return reasonText(review.reasonCode ?? 'REVIEW_EVIDENCE_UNAVAILABLE');
    }
    if (!review.criteriaChecks?.length || !review.findings || !review.nativeFeedback || !blockers?.label ||
        review.nativeFeedback.length !== (review.nativeFindingCount ?? 0) ||
        review.findings.length + review.nativeFeedback.length !== piece.openFindings ||
        review.failedChecks.length !== piece.failedChecks) return reasonText('VERDICT_UNAVAILABLE');
    return '';
  });
  const current = $derived(review?.status === 'current' && !problem && !piece.acceptedRisk);
  const canFix = $derived(current && review?.actions.requestFixReview.available);
  const canAccept = $derived(current && review?.actions.acceptPieceRisk.available);
  const canRecheck = $derived(review?.actions.recheckPiece.available);

  $effect.pre(() => {
    if (result?.state === 'stale') {
      review = null;
      failure = 'Refresh the evidence before deciding again.';
    }
    if (result?.state === 'submitted') guidance = '';
    if (result) confirming = false;
  });
  $effect.pre(() => { if (!canAccept) confirming = false; });

  async function confirm(value: boolean) {
    confirming = value;
    await tick();
    (value ? cancelButton : continueButton)?.focus();
  }

  function choose(action: PieceDecisionAction['action']) {
    if (!controls || busy || !review) return;
    const binding = { decisionId, pieceId: piece.id, reviewAttempt: review.reviewAttempt, expectedHeadSha: review.branchHeadSha };
    if (action === 'request_fix_review' && canFix) {
      const text = guidance.trim();
      controls.choose({ ...binding, action, ...(text && { guidance: text }) });
    } else if (action === 'accept_piece_risk' && canAccept && confirming) {
      controls.choose({ ...binding, action });
    } else if (action === 'recheck_piece' && canRecheck) {
      controls.choose({ ...binding, action });
    }
  }
</script>

{#snippet editor(disabled: boolean)}
  <textarea rows="2" aria-label="Guidance for the implementer" maxlength={RUN_GUIDANCE_MAX_LENGTH}
    placeholder="The findings and failed checks are included automatically."
    bind:value={guidance} onkeydown={feedbackKey} {disabled}></textarea>
{/snippet}

{#snippet evidenceRows(review: PieceDecisionEvidenceDto)}
  {@const otherChecks = review.criteriaChecks?.filter((check) => !review.findings?.some((f) => f.criterionIndex === check.index))}
  {#if review.findings?.length || review.nativeFeedback?.length || review.failedChecks.length || otherChecks?.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Allow keyboard scrolling of long disclosures.) -->
    <div class="evidence" role="region" aria-label="Review evidence" tabindex="0">
      {#each review.findings ?? [] as finding}
        <div class="inset">
          <div class="line">
            <StatusChip status={{ family: 'failed', label: finding.severity[0]!.toUpperCase() + finding.severity.slice(1) }} />
            <h3>{finding.summary}</h3>
            <span class="location muted">Reviewer · <code>{finding.line ? `${finding.path}:${finding.line}` : finding.path}</code></span>
          </div>
          <dl>
            {#if finding.criterion}
              <dt>{`Criterion ${finding.criterionIndex}`}</dt><dd>{finding.criterion}</dd>
            {/if}
            {#if finding.evidence}
              <dt>Evidence</dt><dd>{finding.evidence}</dd>
            {/if}
            <dt>Suggested fix</dt><dd>{finding.suggestion}</dd>
          </dl>
        </div>
      {/each}
      {#each review.nativeFeedback ?? [] as feedback}
        <div class="inset">
          <div class="line">
            <h3>Copilot code review · {sources.get(feedback.source)}</h3>
            {#if review.nativeHeadSha}<code title={review.nativeHeadSha}>{review.nativeHeadSha.slice(0, 7)}</code>{/if}
            {#if feedback.path}<code class="location">{feedback.line ? `${feedback.path}:${feedback.line}` : feedback.path}</code>{/if}
          </div>
          <p class="feedback">{feedback.body}</p>
        </div>
      {/each}
      {#each review.failedChecks as check}
        <div class="inset">
          <div class="line">
            <StatusChip status={{ family: 'failed', label: check.outcome.replaceAll('_', ' ') }} />
            <h3>{`Check · ${check.name}`}</h3>
            {#if check.url && https.test(check.url)}
              <a class="location" href={check.url} target="_blank" rel="noopener noreferrer">Check details</a>
            {/if}
          </div>
          {#if check.unrelated}
            <p>Unrelated: the same failure with unchanged inputs at <code>{check.unrelated.beforeRef}</code> and <code>{check.unrelated.afterRef}</code>.</p>
          {/if}
        </div>
      {/each}
      {#if otherChecks?.length}
        <details class="inset">
          <summary>{`Other acceptance checks (${otherChecks.length})`}</summary>
          <dl>
            {#each otherChecks as check}
              <dt>{`Criterion ${check.index} · ${check.status}`}</dt>
              <dd><strong>{check.criterion}</strong>{` ${check.evidence}`}</dd>
            {/each}
          </dl>
        </details>
      {/if}
    </div>
  {/if}
{/snippet}

<section id={controls?.id} class="disclosure" class:sheet={!!controls} class:roomy={!!controls}
  aria-label={controls ? `Piece ${piece.ordinal} decision` : `Accepted risk for piece ${piece.ordinal}`}
  tabindex="-1" data-numeric>
  <header>
    <div class="line">
      <h2>{`Piece ${piece.ordinal} · ${blockers?.label || 'Review evidence unavailable'}`}</h2>
      {#if review}
        <span>Reviewed code <code title={review.reviewedSha}>{review.reviewedSha.slice(0, 7)}</code>
          · PR head <code title={review.branchHeadSha}>{review.branchHeadSha.slice(0, 7)}</code></span>
      {/if}
    </div>
    <p>{reviewProgressText(piece)}{#if controls?.waiting}{` · Piece ${controls.waiting} is waiting.`}{/if}</p>
    {#if !controls}
      <p>You accepted this risk. Required checks and merge approval still apply.</p>
    {:else if review && review.reason !== 'fix_limit'}
      <p>{reasonText(review.reason)}</p>
    {/if}
  </header>

  {#if !review && !failure}
    <p class="inset muted" role="status">Loading review evidence…</p>
  {/if}
  {#if problem}
    <div class="line inset">
      <p role="alert">{problem}</p>
      <button type="button" disabled={busy} onclick={loadEvidence}>Retry evidence</button>
    </div>
  {/if}

  {#if review}
    {@render evidenceRows(review)}
    {#if controls}
      {@const { requestFixReview, acceptPieceRisk, recheckPiece } = review.actions}
      {#if result?.state === 'submitted'}
        <p class="inset muted" role="status">Refresh the run to see the result.</p>
      {:else if result?.state === 'uncertain'}
        <div class="inset">
          {#if guidance}{@render editor(true)}{/if}
          {#if changedHead}
            <p>Refresh the run to check the outcome of the earlier request.</p>
          {:else}
            <p>The request wasn’t confirmed. Retry it unchanged to check the outcome.</p>
            <div class="line"><button type="button" disabled={busy} onclick={result.retry}>Retry same request</button></div>
          {/if}
        </div>
      {:else if confirming && canAccept}
        <div class="inset" role="group" aria-label="Confirm acceptance">
          <p>{`Accept ${blockers?.label} for piece ${piece.ordinal} at `}<code>{review.reviewedSha.slice(0, 7)}</code>
            (PR head <code>{review.branchHeadSha.slice(0, 7)}</code>) and continue?
            The evidence stays visible. This does not bypass required checks or approve a merge.</p>
          <div class="line">
            <button type="button" class="primary" disabled={busy}
              onclick={() => choose('accept_piece_risk')}>{`Accept ${blockers?.choice} and continue`}</button>
            <button type="button" bind:this={cancelButton} disabled={busy} onclick={() => confirm(false)}>Cancel</button>
          </div>
        </div>
      {:else if current || canRecheck || (!recheckPiece.available && recheckPiece.reasonCode !== review.reasonCode)}
        <form class="inset" onsubmit={(event) => { event.preventDefault(); choose('request_fix_review'); }}>
          {#if canFix}
            <details bind:open={editing}>
              <summary>Guidance for the implementer (optional)</summary>
              {@render editor(!!busy)}
            </details>
            <p class="muted">One fix and an independent review use Copilot credits. You decide again if blocked.</p>
          {:else if current && !requestFixReview.available}
            <p>Fix unavailable. {reasonText(requestFixReview.reasonCode)}</p>
          {/if}
          {#if current && !acceptPieceRisk.available}
            <p>Cannot accept risk. {reasonText(acceptPieceRisk.reasonCode)}</p>
          {/if}
          {#if !recheckPiece.available && recheckPiece.reasonCode !== review.reasonCode}
            <p>Recheck unavailable. {reasonText(recheckPiece.reasonCode)}</p>
          {:else if canRecheck}
            <p class="muted">Recheck refreshes evidence without starting an agent.</p>
          {/if}
          <div class="line">
            {#if canFix}<button type="submit" class="primary" disabled={busy}>Run another fix and review</button>{/if}
            {#if canAccept}
              <button type="button" bind:this={continueButton} disabled={busy}
                onclick={() => confirm(true)}>{`Continue with ${blockers?.choice}…`}</button>
            {/if}
            {#if canRecheck}
              <button type="button" class="quiet-action" disabled={busy} onclick={() => choose('recheck_piece')}>Recheck</button>
            {/if}
          </div>
        </form>
      {/if}
    {/if}
  {/if}
</section>

<style>
  .disclosure { min-inline-size: 0; overflow-wrap: anywhere; }
  .disclosure:focus-visible, summary:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  header, .inset { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); padding: var(--space-3) var(--space-4); }
  header { gap: var(--space-1); font-size: var(--text-label); background: var(--quiet); }
  .sheet header { background: var(--amber-fill); color: var(--amber-ink); border-radius: var(--radius) var(--radius) 0 0; }
  h2, h3, dl, dd, p { margin: 0; }
  h2 { font-size: var(--text-decision); }
  h3 { font-size: var(--text-section); }
  .line { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--space-2) var(--space-3); }
  header .line { justify-content: space-between; }
  .location { margin-inline-start: auto; font-size: var(--text-label); }
  code { font: var(--text-label)/1.4 var(--mono); }
  .inset { border-block-start: 1px solid var(--line); }
  .evidence { max-block-size: max(14rem, 36vh); overflow: auto; }
  .evidence:focus-visible { outline-offset: -2px; }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-1) var(--space-5); }
  dt { color: var(--muted); font-weight: 600; }
  dd, .feedback { white-space: pre-wrap; max-inline-size: 72ch; }
  summary { cursor: pointer; color: var(--link); font-weight: 600; width: fit-content; }
  summary, form p { font-size: var(--text-body); }
  form p { max-inline-size: 80ch; }
  details > :not(summary) { margin-block-start: var(--space-2); }
  textarea { inline-size: 100%; resize: vertical; display: block; }
  @media (max-width: 600px) {
    dl { grid-template-columns: minmax(0, 1fr); }
    .location { margin-inline-start: 0; }
  }
</style>
