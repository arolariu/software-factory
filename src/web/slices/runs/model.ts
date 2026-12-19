import { MAX_AUTOMATIC_FIXES, RUN_DETAIL_TABS } from './constants.js';
import {
  conflictStageLabel,
  formatCreditsCompact,
  isRunTerminal,
  type PendingItem,
  type RunDetail,
} from './control-room-client.js';
import { pullStatus } from './labels.js';
import type {
  GroupedCheck,
  LivePull,
  Piece,
  Revision,
  Station,
  StationState,
  TabId,
} from './types.js';

export type { GroupedCheck, LivePull, Piece, Revision, Station, StationState, TabId };

/** Ordered tab list for `RunDetailPage`. */
export const runTabs = RUN_DETAIL_TABS;

/** Recoverable owner edits for one run. Only plan feedback is bound to the revision. */
export class RunDraft {
  readonly revision: number | undefined;
  readonly fields: {
    feedback: string;
    answers: Record<string, string>;
    pieces: Record<string, string>;
    reviews: Record<string, string>;
    planning: string;
    visual: string;
  };

  constructor(revision: number | undefined, fields: RunDraft['fields']) {
    this.revision = revision;
    this.fields = fields;
  }

  get unsentText() {
    const { feedback, planning, visual, answers, pieces, reviews } = this.fields;
    return [feedback, planning, visual, ...Object.values(answers), ...Object.values(pieces), ...Object.values(reviews)]
      .filter(Boolean).join('\n\n');
  }
}

/** Replace a legacy destination without leaking a selected file or document. */
export function runTabUrl(url: URL, tab: TabId): string {
  const next = new URL(url);
  next.searchParams.delete('tab');
  next.hash = tab === 'overview' ? '' : tab;
  return `${next.pathname}${next.search}${next.hash}`;
}

/** Resolves the initial `RunDetailPage` tab from `url` query/hash fragments. */
export function runDestination(url: URL): TabId {
  return runHashDestination(url.hash, url.searchParams.get('tab')) ?? 'overview';
}

/** No fragment means Overview. Ignore unrelated fragments; the legacy query applies at startup only. */
export function runHashDestination(hash: string, legacyTab?: string | null): TabId | undefined {
  if (/^#piece-\d+$/.test(hash)) return 'pieces';
  if (/^#session-.+/.test(hash)) return 'sessions';
  if (hash === '#pending-plan') return 'plan';
  const destination = legacyTab ?? (hash ? hash.slice(1) : 'overview');
  return runTabs.find((tab) => tab === destination);
}

const PENDING_COPIES: Partial<Record<PendingItem['type'], string>> = {
  piece_decision: 'Another fix and independent review use credits. Accepting risk lets work continue without approving a merge.',
  merge_ready: 'Check the current revision on GitHub or refresh the run before merging.',
  question:
    'Copilot is waiting for your reply on GitHub. Answer it there and Software Factory will continue automatically.',
  checks_approval:
    'Workflow changes on this pull request require your approval on GitHub before CI runs.',
  deployment_approval: 'A deployment environment gate is waiting for approval on GitHub.',
  pull_closed: "The run's pull request was closed without merging, so the run cannot continue.",
  plan_incompatible:
    'This run was approved with an incompatible legacy plan schema, so it cannot continue.',
  runs_disabled: 'Team runs are currently turned off in Factory settings.',
  reconnect: 'Reconnect your GitHub or Copilot authorization in Settings to resume this run.',
};

/** Formats live PR mergeability metadata into a short status label. */
export function mergeabilityText(
  pull: Pick<LivePull, 'draft' | 'merged' | 'mergeable' | 'mergeableState'>,
): string {
  if (pull.merged) return 'Merged';
  if (pull.draft) return 'Draft PR';
  if (pull.mergeable === false || pull.mergeableState === 'dirty') return 'Merge conflicts';
  if (pull.mergeableState === 'blocked') return 'Blocked by repo rules';
  if (pull.mergeableState === 'unstable') return 'Checks failing';
  if (pull.mergeable === true) return 'Ready to merge';
  return 'Checking mergeability…';
}

/** Summarizes live PR check counts (`passed/total checks passed · N skipped or neutral`). */
export function liveChecksText(
  { passed, total, items }: LivePull['checks'],
  label: 'checks passed' | 'passed' = 'checks passed',
): string {
  if (!total) return 'No checks reported';
  const other = items.filter(
    ({ status, conclusion }) =>
      status === 'completed' && (conclusion === 'neutral' || conclusion === 'skipped'),
  ).length;
  return `${passed}/${total} ${label}${other ? ` · ${other} skipped or neutral` : ''}`;
}

/** Builds the consequence summary copy displayed on the `merge_ready` card. */
export function mergeSummaryText(pull: LivePull): string {
  const readyNote = pull.draft ? ' · Will mark ready for review before merging' : '';
  return `${mergeabilityText(pull)} · ${liveChecksText(pull.checks)}${readyNote}.`;
}

/** Selects the Markdown text for `active` (`plan` or `adr`) from `pull.documents`. */
export function livePullDocText(pull: LivePull, active: 'plan' | 'adr'): string {
  if (active === 'adr' && pull.documents.adr) return pull.documents.adr;
  return pull.documents.plan ?? pull.documents.adr ?? '';
}

/** Formats `+additions −deletions · N files`, or `null` when unavailable. */
export function pullDiffStats(pull: LivePull): string | null {
  if (pull.additions === null || pull.deletions === null) return null;
  const files = pull.changedFiles ?? pull.files.length;
  return `+${pull.additions} −${pull.deletions} · ${files} ${files === 1 ? 'file' : 'files'}`;
}

/** Returns the head SHA verified by `livePull` for head-bound merge confirmation, or `''` when unloaded. */
export function mergeHeadSha(detail: RunDetail, livePull: LivePull | null): string {
  if (detail.localGit && (!livePull?.filesComplete || livePull.state !== 'open' || livePull.merged ||
    !livePull.mergeable || !livePull.baseSha ||
    livePull.baseRef !== detail.localGit.targetRef || detail.localGit.checkpointPending ||
    !detail.ownership?.epoch || livePull.baseSha !== detail.conflictStage?.expectedBaseSha ||
    livePull.headSha !== detail.conflictStage.expectedHeadSha)) return '';
  return livePull?.headSha ?? '';
}

/** Lists available preview document tabs (`plan`, `adr`) on `pull`. */
export function availableDocs(pull: LivePull): readonly ('plan' | 'adr')[] {
  const docs: ('plan' | 'adr')[] = [];
  if (pull.documents.plan) docs.push('plan');
  if (pull.documents.adr) docs.push('adr');
  return docs;
}

const CHECK_LABELS: Record<string, string> = {
  awaiting_approval: 'Awaiting approval',
  none: 'No checks',
  pending: 'Checks pending',
  failed: 'Checks failed',
  passed: 'Passed',
};

/** Resolves explanatory copy for a `PendingItem`. */
export function pendingCopy(item: PendingItem, attentionNote: string | null): string {
  return PENDING_COPIES[item.type] ?? attentionNote ?? item.detail;
}

/** A pending anchor is navigation, not authorization. Match it to the owned, current handoff. */
export function currentHandoff(detail: RunDetail) {
  const owner = detail.ownership ?? detail.run.ownership;
  if (detail.run.state !== 'needs_attention' || owner?.syncMode === 'mirrored') return null;
  const key = [detail.run.runId, detail.meta?.connectionId, owner?.epoch].join('/');
  const hold = detail.phaseHold;
  if (hold) {
    const item = detail.pendingItems?.find((i) => i.type === 'phase_hold' && i.holdId === hold.holdId);
    return item ? { kind: 'scope' as const, key: `${key}/scope/${hold.holdId}`, item, hold } : null;
  }
  const item = detail.pendingItems?.find((i) => i.type === 'piece_decision');
  if (!item?.decisionId) return null;
  const piece = detail.pieces.find((p) => p.id === item.pieceId && p.decisionId === item.decisionId);
  if (!piece || piece.state !== 'in_review' || piece.blocker || piece.acceptedRisk || piece.holdId) return null;
  return {
    kind: 'decision' as const, key: `${key}/${piece.id}/${item.decisionId}/${piece.reviewAttempt}`,
    item, piece, decisionId: item.decisionId, epoch: owner?.epoch,
  };
}
export type Handoff = ReturnType<typeof currentHandoff>;

/** Normalizes `detail.revisions` (falling back to `[detail.plan]` when `revisions` is omitted). */
export function revisionsOf(detail: RunDetail): readonly Revision[] {
  if (detail.revisions) return detail.revisions;
  return detail.plan ? [{ ...detail.plan, decidedAt: null, createdAt: detail.run.updatedAt }] : [];
}

const GROUPED_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

/** Deduplicates passing/neutral/skipped check runs with identical names while keeping failed/pending items distinct. */
export function groupPullChecks(
  items: readonly LivePull['checks']['items'][number][],
): GroupedCheck[] {
  const out: GroupedCheck[] = [];
  const grouped = new Map<string, GroupedCheck>();
  for (const item of items) {
    if (item.conclusion !== null && GROUPED_CONCLUSIONS.has(item.conclusion)) {
      const key = `${item.name}::${item.conclusion}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.count += 1;
        if (item.url) existing.url = item.url;
        continue;
      }
      const entry: GroupedCheck = {
        name: item.name,
        status: item.status,
        conclusion: item.conclusion,
        url: item.url,
        count: 1,
      };
      grouped.set(key, entry);
      out.push(entry);
    } else {
      out.push({
        name: item.name,
        status: item.status,
        conclusion: item.conclusion,
        url: item.url,
        count: 1,
      });
    }
  }
  return out;
}

/** Maps a GitHub check `status` + `conclusion` to its `StatusChip` family. */
export function checkBadgeFamily(
  status: string,
  conclusion: string | null,
): 'ready' | 'failed' | 'working' | 'waiting' {
  if (conclusion === 'success') return 'ready';
  if (
    conclusion === 'failure' ||
    conclusion === 'timed_out' ||
    conclusion === 'cancelled' ||
    conclusion === 'action_required'
  ) {
    return 'failed';
  }
  if (conclusion === 'neutral' || conclusion === 'skipped') return 'waiting';
  return status === 'in_progress' || status === 'queued' || status === 'pending'
    ? 'working'
    : 'waiting';
}

function pieceInProgress(piece: Piece) {
  return (
    piece.state === 'implementing' || piece.state === 'in_review' || piece.state === 'revising'
  );
}

export function reviewProgressText(piece: Pick<Piece, 'reviewAttempt' | 'automaticFixesUsed' | 'ownerCycles'>): string {
  const attempt = piece.reviewAttempt ? `Review ${piece.reviewAttempt}` : 'Not reviewed yet';
  const fixes = `${piece.automaticFixesUsed} of ${MAX_AUTOMATIC_FIXES} automatic fixes used`;
  return `${attempt} · ${fixes} · ${piece.ownerCycles} owner request${piece.ownerCycles === 1 ? '' : 's'}`;
}

function finishedReviewText(pieces: readonly Piece[], approvals: number, acceptances: number): string {
  if (!approvals && !acceptances) {
    return pieces.some((piece) => piece.review) ? 'Review evidence incomplete' : 'No review recorded';
  }
  return [
    approvals && `${approvals} of ${pieces.length} approved`,
    acceptances && `Risk accepted on ${acceptances} piece${acceptances === 1 ? '' : 's'}`,
    pieces.some((piece) => piece.checks === 'pending') && 'checks pending',
  ].filter(Boolean).join(' · ');
}

/** Builds the 6-stage `Station[]` progress strip for `RunDetailPage`. */
export function buildStations(
  detail: RunDetail,
  revisions: readonly Revision[],
  pending: readonly PendingItem[],
  livePull: LivePull | null = null,
): Station[] {
  const { run, pieces, plan, pull } = detail;
  const settled = (state: string) => state === 'ready' || state === 'merged' || state === 'skipped';
  const activePiece =
    pieces.find(pieceInProgress) ??
    pieces.find((p) => p.blocker !== null) ??
    pieces.find((p) => !settled(p.state));
  const approved = revisions.find((rev) => rev.decision === 'approve');
  const anyDecision = pending.some((item) => item.kind === 'decision');
  const prLabel = pullStatus(
    run.state,
    detail.attention?.code ?? null,
    livePull?.draft ?? pull?.draft,
  ).toLowerCase();

  const planDone = revisions.length > 0 && run.state !== 'planning';
  const approveDone = Boolean(approved);
  const finished = pieces.length > 0 && pieces.every((p) => settled(p.state));
  const skipped = pieces.filter((piece) => piece.state === 'skipped').length;
  const approvals = pieces.filter((piece) => !piece.acceptedRisk && piece.review?.verdict === 'approve' &&
    !piece.review.truncated && piece.openFindings === 0 &&
    (piece.failedChecks === 0 || (piece.checks === 'pending' && piece.failedChecks === null))).length;
  const acceptances = pieces.filter((piece) => piece.acceptedRisk).length;
  const decision = run.state === 'needs_attention' && pending.some((item) => item.type === 'piece_decision');
  const building = approveDone && !finished && (run.state === 'working' || run.state === 'filing');
  const mergeDone = run.state === 'completed';
  const conflict = detail.conflictStage;

  const planState: StationState = planDone
    ? 'done'
    : detail.attention?.code === 'PLANNER_WAITING'
      ? 'decision'
      : run.state === 'planning'
        ? 'active'
        : 'future';
  const approveState: StationState = approveDone
    ? 'done'
    : run.state === 'awaiting_approval'
      ? 'decision'
      : 'future';
  const buildState: StationState =
    finished && !skipped
      ? 'done'
      : building && activePiece?.state !== 'in_review'
        ? anyDecision
          ? 'decision'
          : 'active'
        : 'future';
  const reviewState: StationState =
    decision
      ? 'decision'
      : finished && approvals + acceptances === pieces.length
        ? 'done'
        : building && activePiece?.state === 'in_review'
          ? anyDecision
            ? 'decision'
            : 'active'
          : 'future';
  const conflictState: StationState =
    conflict?.outcome === 'resolved'
      ? 'done'
      : conflict?.outcome === 'failed' || conflict?.outcome === 'skipped'
        ? conflict.outcome
        : isRunTerminal(run.state)
          ? 'future'
          : detail.attention?.code.startsWith('CONFLICT_')
            ? 'decision'
            : conflict?.outcome === 'running' || run.state === 'resolving_conflicts'
              ? 'active'
              : 'future';
  const mergeState: StationState = mergeDone
    ? 'done'
    : run.state === 'ready_for_review' || run.state === 'waiting_for_merge'
      ? 'active'
      : 'future';

  return [
    {
      id: 'plan',
      label: 'Plan',
      state: planState,
      fact: plan?.documents
        ? `v${plan.revision} at ${plan.documents.headSha.slice(0, 7)}`
        : plan
          ? `v${plan.revision}`
          : 'waiting for planner',
    },
    {
      id: 'approve',
      label: 'Approve',
      state: approveState,
      fact: approved
        ? `v${approved.revision} approved`
        : run.state === 'awaiting_approval'
          ? 'waiting on you'
          : 'pending',
    },
    {
      id: 'build',
      label: 'Build',
      state: buildState,
      fact: activePiece
        ? `piece ${activePiece.ordinal} of ${pieces.length}${activePiece.blocker === 'agent_waiting' ? ' · waiting on you' : ''}`
        : finished
          ? `${pieces.length - skipped} of ${pieces.length} ready${skipped ? ` · ${skipped} skipped` : ''}`
          : 'after approval',
    },
    {
      id: 'review',
      label: 'Review',
      state: reviewState,
      fact: activePiece
        ? `piece ${activePiece.ordinal} · ${reviewProgressText(activePiece)}`
        : finished
          ? finishedReviewText(pieces, approvals, acceptances)
          : 'after build',
    },
    {
      id: 'resolve_conflicts',
      label: 'Resolve conflicts',
      state: conflictState,
      fact:
        conflict?.outcome === 'skipped'
          ? 'Skipped · no conflicts'
          : conflict?.outcome === 'resolved'
            ? 'Resolved'
            : conflict?.outcome === 'failed'
              ? conflictStageLabel(conflict)!
              : conflict?.outcome === 'running'
                ? `Running · attempt ${conflict.attempts} of ${conflict.maxAttempts}`
                : mergeDone
                  ? 'Not recorded for this historical run'
                  : run.state === 'resolving_conflicts'
                    ? 'Checking mergeability'
                    : 'after review',
    },
    {
      id: 'merge',
      label: 'Merge',
      state: mergeState,
      fact: pull
        ? livePull && livePull.checks.total > 0 && !livePull.merged
          ? `PR #${pull.number} · ${liveChecksText(livePull.checks)}`
          : `PR #${pull.number} · ${prLabel}`
        : 'no PR yet',
    },
  ];
}

function dedupeTaskSessions(sessions: RunDetail['sessions']): RunDetail['sessions'] {
  const latestByTask = new Map<string, RunDetail['sessions'][number]>();
  const untasked: RunDetail['sessions'] = [];
  for (const session of sessions) {
    const taskId = session.sessionId ?? null;
    if (!taskId) {
      untasked.push(session);
      continue;
    }
    const kept = latestByTask.get(taskId);
    if (!kept || (session.observedAt ?? '') >= (kept.observedAt ?? '')) {
      latestByTask.set(taskId, session);
    }
  }
  return [...untasked, ...latestByTask.values()];
}

/** Aggregates AI credit and premium request totals by session role for `RunOverview`. */
export function roleCostBreakdown(
  sessions: RunDetail['sessions'],
  costs?: RunDetail['costs'],
  totals?: RunDetail['costTotals'],
) {
  const roles = ['planner', 'implementer', 'reviewer', 'resolver'] as const;
  const deduped =
    costs === undefined
      ? dedupeTaskSessions(sessions).map((session) => ({
          role: session.role,
          pieceId: session.pieceId,
          aiCredits: session.usage?.aiCredits ?? null,
          premiumRequests: session.usage?.premiumRequests ?? null,
        }))
      : costs;
  const rows = roles.map((role) => {
    const matching = sessions.filter((s) => s.role === role);
    const counted = deduped.filter((s) => s.role === role);
    let credits: number | null = null;
    for (const s of counted) {
      if (s.aiCredits !== null) credits = (credits ?? 0) + s.aiCredits;
    }
    return {
      role,
      label: role.charAt(0).toUpperCase() + role.slice(1),
      sessions: matching.length,
      credits: credits === null ? null : Math.round(credits * 100) / 100,
    };
  });
  const max = Math.max(1, ...rows.map((r) => r.credits ?? 0));
  const premiumTotal =
    totals === undefined
      ? deduped.reduce<number | null>((sum, s) => {
          const p = s.premiumRequests;
          return p === null ? sum : (sum ?? 0) + p;
        }, null)
      : totals.premiumRequests;
  return { rows, max, premiumTotal };
}

/** Projects per-session cost table rows for `RunCostTab`. */
export function costTableRows(sessions: RunDetail['sessions'], costs?: RunDetail['costs']) {
  return sessions.flatMap((session) => {
    if (costs === undefined) {
      return [
        {
          session,
          aiCredits: session.usage?.aiCredits ?? null,
          premiumRequests: session.usage?.premiumRequests ?? null,
          source: session.usage?.source ?? null,
        },
      ];
    }
    const entries = costs.filter((cost) => cost.sessionId === session.id);
    return entries.length === 0
      ? [{ session, aiCredits: null, premiumRequests: null, source: null }]
      : entries.map((cost) => ({
          session,
          aiCredits: cost.aiCredits,
          premiumRequests: cost.premiumRequests,
          source: cost.source ?? null,
        }));
  });
}

/** Formats check status text and failure highlight flag for `piece`. */
export function pieceChecksText(piece: Piece): { text: string; failed: boolean } {
  if (piece.checkCounts) {
    const { passed, total } = piece.checkCounts;
    const failed = piece.checks === 'failed';
    const suffix =
      piece.checks === 'failed'
        ? ' · failed'
        : piece.checks === 'passed'
          ? ' passed'
          : piece.checks === 'pending'
            ? ' · pending'
            : '';
    return { text: `${passed}/${total}${suffix}`, failed };
  }
  const text = piece.checks ? (CHECK_LABELS[piece.checks] ?? '—') : '—';
  return { text, failed: piece.checks === 'failed' };
}

/** Formats measured AI credits attributed to `pieceId`. */
export function pieceCreditsText(
  sessions: RunDetail['sessions'],
  pieceId: string,
  costs?: RunDetail['costs'],
): string {
  const matching = (
    costs === undefined
      ? dedupeTaskSessions(sessions).map((session) => ({
          pieceId: session.pieceId,
          aiCredits: session.usage?.aiCredits ?? null,
        }))
      : costs
  ).filter((s) => s.pieceId === pieceId);
  if (matching.length === 0) return '—';
  let sum: number | null = null;
  let unmeasured = 0;
  for (const s of matching) {
    if (s.aiCredits !== null) sum = (sum ?? 0) + s.aiCredits;
    else unmeasured += 1;
  }
  return formatCreditsCompact({ measured: sum, unmeasuredSessions: unmeasured });
}

/** Computes added, removed, and changed pieces between two consecutive plan revisions. */
export function revisionDiff(prev: Revision, next: Revision) {
  const prevById = new Map(prev.pieces.map((p) => [p.id, p]));
  const nextById = new Map(next.pieces.map((p) => [p.id, p]));
  return {
    added: next.pieces.filter((p) => !prevById.has(p.id)),
    removed: prev.pieces.filter((p) => !nextById.has(p.id)),
    changed: next.pieces.filter((p) => {
      const old = prevById.get(p.id);
      return (
        old !== undefined &&
        (old.title !== p.title ||
          old.scope !== p.scope ||
          old.dependsOn.join(',') !== p.dependsOn.join(',') ||
          old.acceptanceChecks.join('\0') !== p.acceptanceChecks.join('\0'))
      );
    }),
  };
}

/** Summarizes current active piece progress for `RunOverview`. */
export function activePieceProgress(pieces: readonly Piece[], state: RunDetail['run']['state']) {
  if (pieces.length === 0) return { active: false, label: '—', round: '—' };
  const current = !isRunTerminal(state) && pieces.find(pieceInProgress);
  if (current) {
    return {
      active: true,
      label: `${current.ordinal} of ${pieces.length}`,
      round: reviewProgressText(current),
    };
  }
  const ready = pieces.filter((piece) => piece.state === 'ready' || piece.state === 'merged').length;
  const skipped = pieces.filter((piece) => piece.state === 'skipped').length;
  return {
    active: false,
    label: `${ready} ready${skipped ? ` · ${skipped} skipped` : ''}`,
    round: '—',
  };
}

/** Sorts sessions for `RunDetailPage` (`waiting_for_user` first, then active, then most recently observed). */
export function sortSessionsForRun(sessions: RunDetail['sessions']): RunDetail['sessions'] {
  const rank = (state: string | null) =>
    state === 'waiting_for_user' ? 0 : state === 'in_progress' || state === 'queued' ? 1 : 2;
  return sessions.toSorted(
    (left, right) =>
      rank(left.state) - rank(right.state) ||
      (right.observedAt ?? '').localeCompare(left.observedAt ?? ''),
  );
}
