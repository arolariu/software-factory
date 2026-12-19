<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
  import When from '../../../shell/ui/When.svelte';
  import { feedbackKey, submitKeyLabel } from '../../../shell/ui/keys.js';
  import { disabledReason } from '../../../shell/ui/tooltip.svelte.js';
  import { PortalReadError, problemCode, requestVersion } from '../../../shell/http/client.js';
  import { pieceStatus, reasonStatus, runStatus } from '../../../shell/ui/status-families.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import { trackAction } from '../../../shell/telemetry/actions.js';
  import ConflictRecovery from './ConflictRecovery.svelte';
  import { pullStatus, reasonText, usageText, workModeText } from '../labels.js';
  import { decidePlan, readRun, runAction, stopRun } from '../api.js';
  import { runPendingHref } from '../control-room-client.js';
  import { currentHandoff, reviewProgressText } from '../model.js';

  type Detail = RunDetailDto;
  type Availability = Detail['actions']['stop'];
  type Plan = NonNullable<Detail['plan']>;
  type Piece = Detail['pieces'][number];
  type Session = Detail['sessions'][number];
  type Confirmation = 'reject' | 'stop';

  let { runId, lifetime, onAccessLost }: { runId: string; lifetime: AbortSignal; onAccessLost: (error: unknown) => boolean } = $props();

  const pollMs = 5_000;
  const terminal = new Set(['completed', 'rejected', 'stopped', 'failed']);
  const checkTexts = new Map(Object.entries({
    awaiting_approval: 'Checks awaiting approval', none: 'No checks', pending: 'Checks pending', passed: 'Checks passed',
    failed: 'Checks failed',
  }));
  const sessionStateTexts = new Map(Object.entries({
    completed: '✓', idle: '✓', queued: 'queued', in_progress: 'in progress', waiting_for_user: 'waiting for you',
    failed: 'failed', timed_out: 'timed out', cancelled: 'cancelled',
  }));
  const liveStates = new Map(Object.entries({ queued: 'Queued', in_progress: 'In progress' }));
  // What an accepted command changed. A run command applies its change as the server accepts it.
  const decided = { approve: 'Plan approved.', request_changes: 'Changes requested.', reject: 'Plan rejected.' } as const;
  const acted = {
    retry_planning: 'Retrying planning.',
    recheck: 'Rechecking.',
    retry_visual_evidence: 'Requesting Copilot to add visual evidence.',
  } as const;
  const uid = $props.id();
  const view = new AbortController();
  const reads = requestVersion();
  let detail = $state<Detail>();
  let loadFailed = $state(false);
  let reading = false;
  let now = $state(Date.now());
  let busy = $state(false);
  let conflictRetrySnapshot = $state<Detail>();
  let conflictRetryPending = $state<{ requestId: string; guidance: string; uncertain: boolean } | null>(null);
  let notice = $state('');
  let problem = $state('');
  let confirming = $state<Confirmation>();
  let requesting = $state(false);
  let feedback = $state('');

  onMount(() => {
    void refresh();
    const poll = setInterval(() => {
      if (document.visibilityState !== 'visible' || terminal.has(detail?.run.state ?? '')) return;
      now = Date.now();
      if (!reading) void refresh();
    }, pollMs);
    return () => {
      clearInterval(poll);
      reads.next();
      view.abort();
    };
  });

  async function refresh() {
    const ticket = reads.next();
    reading = true;
    try {
      const next = await readRun(runId, view.signal);
      if (!reads.current(ticket)) return;
      detail = next;
      now = Date.now();
      loadFailed = false;
    } catch (error) {
      if (view.signal.aborted || onAccessLost(error) || !reads.current(ticket)) return;
      loadFailed = true;
    } finally {
      if (reads.current(ticket)) reading = false;
    }
  }

  // Each click is a new request; once it is accepted, the notice says what it changed, and the refresh shows the run after it.
  async function send(request: () => Promise<unknown>, changed: string, accepted?: () => void) {
    busy = true;
    notice = '';
    problem = '';
    try {
      await request();
      notice = changed;
      accepted?.();
      requesting = false;
      feedback = '';
    } catch (error) {
      if (onAccessLost(error)) return;
      const code = problemCode(error);
      problem = code ? reasonText(code) : "The request wasn't confirmed. Check the run before trying again.";
    } finally {
      busy = false;
      confirming = undefined;
    }
    void refresh();
  }

  function decide(revision: number, decision: 'approve' | 'reject') {
    void send(
      () => trackAction('ui.action.run.plan_decision', {
        'ui.component': 'RunView', 'run.id': runId, 'operation.name': decision,
      }, (ctx) => decidePlan(runId, { requestId: crypto.randomUUID(), revision, decision }, lifetime, ctx)),
      decided[decision],
    );
  }

  function requestChanges(event: SubmitEvent, revision: number) {
    event.preventDefault();
    const input = { requestId: crypto.randomUUID(), revision, decision: 'request_changes', feedback: feedback.trim() } as const;
    void send(
      () => trackAction('ui.action.run.plan_decision', {
        'ui.component': 'RunView', 'run.id': runId, 'operation.name': 'request_changes',
      }, (ctx) => decidePlan(runId, input, lifetime, ctx)),
      decided.request_changes,
    );
  }

  function act(action: 'retry_planning' | 'recheck' | 'retry_visual_evidence') {
    void send(
      () => trackAction('ui.action.run.action', {
        'ui.component': 'RunView', 'run.id': runId, 'operation.name': action,
      }, (ctx) => runAction(runId, { requestId: crypto.randomUUID(), action }, lifetime, ctx)),
      acted[action],
    );
  }

  function retryConflicts(guidance: string, accepted: () => void) {
    const request = conflictRetryPending ?? { requestId: crypto.randomUUID(), guidance, uncertain: false };
    conflictRetryPending = request;
    void send(() => trackAction('ui.action.run.conflict_recovery', {
      'ui.component': 'RunView', 'run.id': runId,
    }, async (ctx) => {
      try {
        return await runAction(runId, {
          requestId: request.requestId, action: 'retry_conflicts', ...(request.guidance ? { guidance: request.guidance } : {}),
        }, lifetime, ctx);
      } catch (error) {
        if (!request.uncertain && error instanceof PortalReadError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
          conflictRetryPending = null;
        } else {
          request.uncertain = true;
        }
        throw error;
      }
    }), 'Re-launching conflict resolution.', () => {
      conflictRetryPending = null;
      conflictRetrySnapshot = detail;
      accepted();
    });
  }

  function actOnPiece(action: 'retry_piece' | 'retry_review', piece: Piece) {
    const changed = action === 'retry_piece' ? `Retrying piece ${pieceName(piece)}.` : `Retrying review of ${pieceName(piece)}.`;
    void send(
      () => trackAction('ui.action.run.action', {
        'ui.component': 'RunView', 'run.id': runId, 'piece.id': piece.id, 'operation.name': action,
      }, (ctx) => runAction(runId, { requestId: crypto.randomUUID(), action, pieceId: piece.id }, lifetime, ctx)),
      changed,
    );
  }

  function stop() {
    void send(
      () => trackAction('ui.action.run.stop', { 'ui.component': 'RunView', 'run.id': runId }, (ctx) => stopRun(runId, lifetime, ctx)),
      'Stopping the run.',
    );
  }

  async function focus(name: string) {
    await tick();
    document.getElementById(`${uid}-${name}`)?.focus();
  }

  function openFeedback() {
    requesting = true;
    void focus('feedback');
  }

  function closeFeedback() {
    requesting = false;
    feedback = '';
    void focus('request-changes');
  }

  function confirm(kind: Confirmation) {
    confirming = kind;
    void focus('cancel');
  }

  function cancel(kind: Confirmation) {
    confirming = undefined;
    void focus(kind);
  }

  function statusAge(observedAt: string | null) {
    if (!observedAt) return 'No status from GitHub yet.';
    const seconds = Math.max(0, Math.floor((now - Date.parse(observedAt)) / 1000));
    return `Status from GitHub, ${seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`} ago`;
  }

  function sessionsText(sessions: Detail['sessions']) {
    const planner = sessions.findLast((session) => session.role === 'planner');
    const count = (role: string) => sessions.filter((session) => session.role === role).length;
    return `Sessions: planner ${sessionStateTexts.get(planner?.state ?? '') ?? 'pending'} · implementers ${count('implementer')} · reviewer ${count('reviewer')}`;
  }

  // A stopping run waits for these sessions to end on GitHub.
  function liveSessions(sessions: Detail['sessions']) {
    return sessions.flatMap((session) => {
      const state = liveStates.get(session.state ?? '');
      return state ? [{ session, state }] : [];
    });
  }

  // A piece is named by its sub-issue once it is filed.
  const pieceName = (piece: Piece) => `${piece.issue ? `#${piece.issue.number} ` : ''}${piece.title}`;

  function sessionName(session: Session, pieces: Detail['pieces']) {
    const role = `${session.role.charAt(0).toUpperCase()}${session.role.slice(1)}`;
    const piece = pieces.find(({ id }) => id === session.pieceId);
    return piece ? `${role} for ${pieceName(piece)}` : role;
  }

  const observed = (session: Session) => session.observedAt === null ? -Infinity : Date.parse(session.observedAt);
  // The newest observation wins; without one, the last matching session listed does.
  const latestSession = (sessions: Detail['sessions'], matches: (session: Session) => boolean) => sessions
    .filter(matches)
    .reduce<Session | undefined>((latest, session) => !latest || observed(session) >= observed(latest) ? session : latest, undefined);

  const dependencies = (plan: Plan, ids: readonly string[]) =>
    ids.map((id) => plan.pieces.findIndex((piece) => piece.id === id) + 1).join(', ');
  const latest = (activity: Detail['activity']) => activity.toSorted((left, right) => Date.parse(right.at) - Date.parse(left.at)).slice(0, 10);

  // How many checks passed, once GitHub has run any; checks held for approval say so instead.
  function checksText({ checks, checkCounts }: Piece) {
    if (checkCounts && checkCounts.total > 0 && checks !== 'awaiting_approval') {
      return `Checks ${checkCounts.passed}/${checkCounts.total} passed`;
    }
    return checkTexts.get(checks ?? '');
  }

  const reviewText = ({ review, acceptedRisk, decisionId }: Piece) =>
    !acceptedRisk && !decisionId && review && (review.verdict === 'approve' ? 'Review approved' : 'Changes requested');
  const findingText = ({ severity, path, line, summary }: NonNullable<Piece['review']>['findings'][number]) =>
    `${severity} · ${line === undefined ? path : `${path}:${line}`} · ${summary}`;
  // An explicit acceptance can leave findings open on a ready piece.
  const unresolved = (piece: Piece) => piece.state === 'ready' && piece.openFindings ? piece.review?.findings ?? [] : [];
</script>

{#snippet control(name: string, label: string, availability: Availability, onclick: () => void, style = '')}
  <button id={`${uid}-${name}`} class={style} type="button" disabled={busy}
    {@attach disabledReason(() => availability.available ? null : reasonText(availability.reasonCode))}
    aria-describedby={availability.available ? undefined : `${uid}-${name}-reason`} {onclick}>{label}</button>
  {#if !availability.available}<span class="note" id={`${uid}-${name}-reason`}>{reasonText(availability.reasonCode)}</span>{/if}
{/snippet}

{#snippet confirmation(kind: Confirmation, question: string, label: string, onconfirm: () => void)}
  <div class="confirm" role="group" aria-labelledby={`${uid}-${kind}-question`}>
    <p id={`${uid}-${kind}-question`}>{question}</p>
    <div class="buttons">
      <button class="danger-solid" type="button" disabled={busy} onclick={onconfirm}>{label}</button>
      <button id={`${uid}-cancel`} type="button" onclick={() => cancel(kind)}>Cancel</button>
    </div>
  </div>
{/snippet}

{#snippet planDocuments(documents: NonNullable<Plan['documents']>)}
  <p class="documents">
    <a href={documents.plan} target="_blank" rel="noreferrer">plan.md</a>
    <a href={documents.adr} target="_blank" rel="noreferrer">adr.md</a>
  </p>
{/snippet}

<div class="run-view">
  {#if loadFailed}
    <div class="problem">
      <p role="alert">This run couldn't be loaded.</p>
      <button type="button" onclick={() => void refresh()}>Retry</button>
    </div>
  {/if}
  {#if detail}
    {@const run = detail.run}
    {@const actions = detail.actions}
    {@const handoff = currentHandoff(detail)}
    {@const activity = latest(detail.activity)}
    <div class="summary">
      <h2>{`#${run.workItemKey} ${run.title}`}</h2>
      <p><span>{workModeText(run.workMode)}</span> <StatusChip status={runStatus(run.state, { attention: detail.attention, pieces: detail.pieces })} /></p>
      <p class="muted" data-numeric>{usageText(run.usage)}</p>
      {#if detail.pull}
        <a href={detail.pull.url} target="_blank" rel="noreferrer">{`PR #${detail.pull.number}`}</a>
        <span class="chip">{pullStatus(run.state, detail.attention?.code ?? null, detail.pull.draft)}</span>
      {/if}
      {#if run.workMode === 'github_managed'}
        <p class="muted">{statusAge(detail.observedAt)}</p>
        <a href={run.issueUrl} target="_blank" rel="noreferrer">Open in GitHub</a>
      {/if}
    </div>
    {#if detail.reviewer.sameFamily}<p class="note">The reviewer is from the same model family as the implementer.</p>{/if}
    {#if detail.attention}
      {@const { code, note } = detail.attention}
      {@const reason = reasonStatus(code, detail.pieces)}
      {@const planner = code === 'PLANNER_WAITING'
        ? latestSession(detail.sessions, (session) => session.role === 'planner')?.url : null}
      <div class="attention" data-family={reason.family}>
        <p role="status">{note ? `${reason.label}. ${note}` : `${reason.label}.`}</p>
        {#if handoff}
          <a href={runPendingHref(run, handoff.item).href}>{handoff.kind === 'scope' ? 'Inspect phase changes' : 'Review evidence'}</a>
        {/if}
        {#if planner}<a href={planner} target="_blank" rel="noreferrer">Open the planner session</a>{/if}
        {#if code === 'RUNS_DISABLED'}<a href="/settings/factory">Open Settings</a>{/if}
      </div>
    {/if}
    {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
    {#if notice}<p class="muted" role="status">{notice}</p>{/if}
    <ConflictRecovery {detail} busy={busy || detail === conflictRetrySnapshot} pending={conflictRetryPending !== null} onretry={retryConflicts} />
    {#if detail.plan && !detail.pieces.length}
      {@const plan = detail.plan}
      <div class="part roomy">
        <h3 id={`${uid}-plan`}>
          {`Plan v${plan.revision}`}{#if detail.previousPlan}<span class="muted">{` (v${detail.previousPlan.revision}: changes requested)`}</span>{/if}
        </h3>
        {#if plan.documents}{@render planDocuments(plan.documents)}{/if}
        {#if plan.outsideFiles}
          <p class="note">{`This pull request also changes ${plan.outsideFiles} ${plan.outsideFiles === 1 ? 'file' : 'files'} outside the plan documents.`}</p>
        {/if}
        <p class="plan-summary">{plan.summary}</p>
        <ol class="plan-pieces" aria-labelledby={`${uid}-plan`}>
          {#each plan.pieces as piece (piece.id)}
            <li>
              <strong>{piece.title}</strong>
              <span class="muted">{`scope: ${piece.scope}`}</span>
              {#if piece.dependsOn.length}<span class="muted">{`depends on ${dependencies(plan, piece.dependsOn)}`}</span>{/if}
            </li>
          {/each}
        </ol>
        {#if !detail.phaseHold && (actions.approve.available || actions.requestChanges.available || actions.reject.available)}
          {#if confirming === 'reject'}
            {@render confirmation('reject', 'Reject this plan? The run ends and no pieces are filed.', 'Reject plan',
              () => decide(plan.revision, 'reject'))}
          {:else if requesting}
            <form class="feedback" onsubmit={(event) => requestChanges(event, plan.revision)}>
              <label for={`${uid}-feedback`}>Feedback for the planner</label>
              <textarea id={`${uid}-feedback`} rows="4" maxlength="4000" bind:value={feedback} onkeydown={feedbackKey}
                aria-describedby={`${uid}-feedback-limit`}></textarea>
              <span class="note" id={`${uid}-feedback-limit`}>Up to 4,000 characters.</span>
              <div class="buttons">
                <button class="primary" type="submit" disabled={busy || !feedback.trim()}>Send</button>
                <kbd>{submitKeyLabel}</kbd>
                <button type="button" onclick={closeFeedback}>Cancel</button>
              </div>
            </form>
          {:else}
            <div class="buttons">
              {@render control('approve', 'Approve plan', actions.approve, () => decide(plan.revision, 'approve'), 'primary')}
              {@render control('request-changes', 'Request changes…', actions.requestChanges, openFeedback)}
              {@render control('reject', 'Reject', actions.reject, () => confirm('reject'), 'danger-action')}
            </div>
          {/if}
        {/if}
      </div>
    {/if}
    {#if detail.pieces.length}
      <div class="part">
        <h3 id={`${uid}-pieces`}>Pieces</h3>
        {#if detail.plan?.documents}{@render planDocuments(detail.plan.documents)}{/if}
        <ul class="pieces compact-list" aria-labelledby={`${uid}-pieces`}>
          {#each detail.pieces as piece (piece.id)}
            {@const status = pieceStatus(piece)}
            {@const checks = checksText(piece)}
            {@const review = reviewText(piece)}
            {@const open = unresolved(piece)}
            {@const canRetry = !handoff && !detail.phaseHold && !piece.decisionId}
            <li>
              <span class="piece-title" id={`${uid}-piece-${piece.id}`}>
                {#if piece.issue}<a href={piece.issue.url} target="_blank" rel="noreferrer">{`#${piece.issue.number}`}</a>{/if}
                <span>{piece.title}</span>
              </span>
              <StatusChip {status} />
              {#if piece.blockerNote}<span class="note">{piece.blockerNote}</span>{/if}
              {#if piece.note}<span class="note">{piece.note}</span>{/if}
              {#if piece.blocker === 'agent_waiting'}
                {@const url = latestSession(detail.sessions, (session) =>
                  session.pieceId === piece.id && (run.workMode === 'github_managed' || session.role === 'implementer'))?.url}
                {#if url}
                  <a class="waiting" href={url} target="_blank" rel="noreferrer" aria-describedby={`${uid}-piece-${piece.id}`}>Copilot is waiting for you</a>
                {:else}
                  <span class="waiting">Copilot is waiting for you</span>
                {/if}
              {/if}
              <span class="facts">
                {#if piece.pr}<a href={piece.pr.url} target="_blank" rel="noreferrer">{`PR #${piece.pr.number}`}</a>{/if}
                {#if piece.previousPrs.length}
                  <span>Replaces {#each piece.previousPrs as previous, index (previous.number)}{index ? ', ' : ''}<a href={previous.url} target="_blank" rel="noreferrer">{`PR #${previous.number}`}</a>{/each} (closed)</span>
                {/if}
                {#if piece.reviewAttempt}<span>{reviewProgressText(piece)}</span>{/if}
                {#if review}<span>{review}</span>{/if}
                {#if checks && checks !== status.label}<span>{checks}</span>{/if}
                {#if piece.openFindings}<span>{`${piece.openFindings} open ${piece.openFindings === 1 ? 'finding' : 'findings'}`}</span>{/if}
              </span>
              {#if canRetry && piece.actions.retryPiece.available}
                <button type="button" disabled={busy} aria-describedby={`${uid}-piece-${piece.id}`}
                  onclick={() => actOnPiece('retry_piece', piece)}>Retry piece</button>
              {/if}
              {#if canRetry && piece.actions.retryReview.available}
                <button type="button" disabled={busy} aria-describedby={`${uid}-piece-${piece.id}`}
                  onclick={() => actOnPiece('retry_review', piece)}>Retry review</button>
              {/if}
              {#if open.length}
                <ul class="findings" aria-label={`Unresolved in ${piece.title}`}>
                  {#each open as finding}<li>{findingText(finding)}</li>{/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ul>
      </div>
    {/if}
    {#if run.state === 'stopping'}
      {@const live = liveSessions(detail.sessions)}
      {#if live.length}
        <div class="part">
          <h3 id={`${uid}-live`}>{run.workMode === 'factory_managed' ? 'Active local SDK sessions' : 'Live sessions on GitHub'}</h3>
          <ul class="live" aria-labelledby={`${uid}-live`}>
            {#each live as { session, state } (session.id)}
              {@const name = sessionName(session, detail.pieces)}
              <li>
                {#if session.url}
                  <a href={session.url} target="_blank" rel="noreferrer">{name}</a>
                {:else}
                  {#if run.workMode === 'factory_managed'}<span class="chip">Local SDK</span>{/if}
                  <span>{name}</span>
                  {#if run.workMode === 'factory_managed'}<span class="muted">{session.model}</span>{/if}
                {/if}
                <span class="muted">{state}</span>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    {:else if run.workMode === 'factory_managed'}
      {@const localSessions = detail.sessions.filter((session) => session.url === null)}
      {#if localSessions.length}
        <div class="part">
          <ul class="live" aria-label="Local SDK sessions">
            {#each localSessions as session (session.id)}
              <li>
                <span class="chip">Local SDK</span>
                <span>{sessionName(session, detail.pieces)}</span>
                <span class="muted">{session.model}</span>
                <span class="muted">{sessionStateTexts.get(session.state ?? '') ?? 'pending'}</span>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    {/if}
    <div class="footer">
      <p>{sessionsText(detail.sessions)}</p>
      {#if confirming === 'stop'}
        {@render confirmation(
          'stop',
          run.workMode === 'factory_managed'
            ? 'Stop this run? Active local SDK sessions will be aborted and the run workspace cleaned up.'
            : 'Stop this run? Sessions already running on GitHub finish on their own.',
          'Stop run',
          stop,
        )}
      {:else}
        <div class="buttons">
          {#if actions.retryPlanning.available}<button type="button" disabled={busy} onclick={() => act('retry_planning')}>Retry planning</button>{/if}
          {#if actions.retryVisualEvidence?.available}
            <button type="button" class="primary" disabled={busy} onclick={() => act('retry_visual_evidence')}>Retry with Copilot</button>
          {/if}
          {#if actions.recheck.available && !(run.state === 'needs_attention' && detail.attention?.code.startsWith('CONFLICT_'))}
            <button type="button" disabled={busy} onclick={() => act('recheck')}>Recheck</button>
          {/if}
          {#if actions.stop.available}
            <button id={`${uid}-stop`} class="danger-action" type="button" disabled={busy} onclick={() => confirm('stop')}>Stop run</button>
          {/if}
        </div>
      {/if}
    </div>
    {#if activity.length}
      <div class="part">
        <h3 id={`${uid}-activity`}>Activity</h3>
        <ol class="activity" aria-labelledby={`${uid}-activity`}>
          {#each activity as entry}
            <li><When at={entry.at} {now} /> <span>{entry.label}</span></li>
          {/each}
        </ol>
      </div>
    {/if}
  {:else if !loadFailed}
    <p class="muted" role="status">Loading run...</p>
  {/if}
</div>

<style>
  .run-view { display: grid; gap: .65rem; margin: 0 var(--space-4) .75rem; padding: .75rem var(--space-4); background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); overflow-wrap: anywhere; }
  p { margin: 0; }
  h2 { flex-basis: 100%; margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  h3 { margin: 0 0 .35rem; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .summary, .problem, .buttons, .footer, .pieces li, .plan-pieces li { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .9rem; }
  .summary { align-items: baseline; }
  .note { color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .attention { display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem .75rem; padding: .45rem .65rem; border: 1px solid transparent; border-radius: var(--radius); background: var(--surface); color: var(--ink); transition: background-color var(--motion), border-color var(--motion), color var(--motion); }
  .attention[data-family='action'] { border-color: var(--stroke); }
  .attention[data-family='decision'] { background: var(--amber-fill); color: var(--amber-ink); }
  .attention[data-family='waiting'] { background: var(--slate-fill); color: var(--slate-ink); }
  .attention[data-family='stopped'] { background: none; color: var(--slate-ink); }
  .attention[data-family='failed'] { background: var(--red-fill); color: var(--red-ink); }
  .attention[data-family='unknown'] { border-style: dashed; border-color: currentColor; color: var(--muted); }
  .problem { color: var(--danger); }
  .buttons { gap: .5rem; }
  .plan-summary { max-inline-size: 72ch; white-space: pre-wrap; }
  .plan-pieces { display: grid; gap: .3rem; margin: .5rem 0 .65rem; padding-inline-start: 1.6rem; }
  .plan-pieces li { display: list-item; }
  .plan-pieces li > * + * { margin-inline-start: .75rem; }
  .feedback, .confirm { display: grid; gap: .45rem; max-inline-size: 48rem; padding: .65rem .75rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  label { font-weight: 600; }
  textarea { min-block-size: 6rem; padding: .45rem .65rem; border: 1px solid var(--stroke); border-radius: var(--radius); background: var(--surface); color: var(--ink); font: inherit; resize: vertical; }
  textarea:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  .pieces, .activity, .live, .findings { margin: 0; padding: 0; list-style: none; }
  .pieces li { padding: 5px var(--space-4); border-block-start: 1px solid var(--line); }
  .pieces .findings { flex-basis: 100%; display: grid; gap: .15rem; padding-inline-start: var(--space-4); color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .pieces .findings li { padding: 0; border: 0; }
  .piece-title { flex: 1 1 14rem; font-weight: 600; }
  .waiting { color: var(--question); font-weight: 600; }
  .live li { display: flex; flex-wrap: wrap; align-items: baseline; gap: .1rem .65rem; }
  .documents { display: flex; flex-wrap: wrap; gap: .75rem; margin-block-end: .35rem; font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .facts { display: inline-flex; flex-wrap: wrap; gap: .25rem; color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .facts > * + *::before { content: '·' / ''; margin-inline-end: .25rem; }
  .footer { justify-content: space-between; padding-block-start: .55rem; border-block-start: 1px solid var(--line); }
  /* One column of times, so every label starts at the same place whatever its time's length. */
  .activity { display: grid; grid-template-columns: max-content minmax(0, 1fr); column-gap: .65rem; }
  .activity li { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .activity :global(time) { color: var(--muted); font: var(--text-label)/1.4 var(--mono); }
  @media (prefers-reduced-motion: reduce) { .attention { transition: none; } }
</style>
