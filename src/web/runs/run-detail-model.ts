import type { ApiDto } from '../../shared/api/schemas.js';
import { conflictStageLabel, formatCreditsCompact, isRunTerminal, type PendingItem, type RunDetail } from './control-room-client.js';
import { pullStatus } from './labels.js';

export type Piece = RunDetail['pieces'][number];
export type Revision = NonNullable<RunDetail['revisions']>[number];
export type LivePull = NonNullable<ApiDto<'runPull'>['pull']>;
export const runTabs = ['overview', 'pieces', 'plan', 'files', 'sessions', 'activity', 'cost'] as const;
export type TabId = typeof runTabs[number];

export function runDestination(url: URL): TabId {
  if (/^#piece-\d+$/.test(url.hash)) return 'pieces';
  if (url.hash.startsWith('#session-')) return 'sessions';
  if (url.hash === '#pending-plan') return 'plan';
  const destination = url.searchParams.get('tab') ?? url.hash.slice(1);
  return runTabs.find((tab) => tab === destination) ?? 'overview';
}
export type StationState = 'done' | 'active' | 'decision' | 'future' | 'failed' | 'skipped';
export interface Station { id: string; label: string; state: StationState; fact: string }

const pendingCopies: Partial<Record<PendingItem['type'], string>> = {
  merge_ready: 'Check the current revision on GitHub or refresh the run before merging.',
  question: 'Copilot is waiting for your reply on GitHub. Answer it there and Software Factory will continue automatically.',
  checks_approval: 'Workflow changes on this pull request require your approval on GitHub before CI runs.',
  deployment_approval: 'A deployment environment gate is waiting for approval on GitHub.',
  pull_closed: "The run's pull request was closed without merging, so the run cannot continue.",
  plan_incompatible: 'This run was approved with an incompatible legacy plan schema, so it cannot continue.',
  runs_disabled: 'Team runs are currently turned off in Factory settings.',
  reconnect: 'Reconnect your GitHub or Copilot authorization in Settings to resume this run.',
};

export function mergeabilityText(pull: Pick<LivePull, 'draft' | 'merged' | 'mergeable' | 'mergeableState'>): string {
  if (pull.merged) return 'Merged';
  if (pull.draft) return 'Draft PR';
  if (pull.mergeable === false || pull.mergeableState === 'dirty') return 'Merge conflicts';
  if (pull.mergeableState === 'blocked') return 'Blocked by repo rules';
  if (pull.mergeableState === 'unstable') return 'Checks failing';
  if (pull.mergeable === true) return 'Ready to merge';
  return 'Checking mergeability…';
}

export function liveChecksText({ passed, total, items }: LivePull['checks'], label: 'checks passed' | 'passed' = 'checks passed'): string {
  if (!total) return 'No checks reported';
  const other = items.filter(({ status, conclusion }) =>
    status === 'completed' && (conclusion === 'neutral' || conclusion === 'skipped')).length;
  return `${passed}/${total} ${label}${other ? ` · ${other} skipped or neutral` : ''}`;
}

export function mergeSummaryText(pull: LivePull): string {
  const readyNote = pull.draft ? ' · Will mark ready for review before merging' : '';
  return `${mergeabilityText(pull)} · ${liveChecksText(pull.checks)}${readyNote}.`;
}

export function livePullDocText(pull: LivePull, active: 'plan' | 'adr'): string {
  if (active === 'adr' && pull.documents.adr) return pull.documents.adr;
  return pull.documents.plan ?? pull.documents.adr ?? '';
}

export function pullDiffStats(pull: LivePull): string | null {
  if (pull.additions === null || pull.deletions === null) return null;
  const files = pull.changedFiles ?? pull.files.length;
  return `+${pull.additions} −${pull.deletions} · ${files} ${files === 1 ? 'file' : 'files'}`;
}

export function mergeHeadSha(_detail: RunDetail, livePull: LivePull | null): string {
  return livePull?.headSha ?? '';
}

export function availableDocs(pull: LivePull): readonly ('plan' | 'adr')[] {
  const docs: ('plan' | 'adr')[] = [];
  if (pull.documents.plan) docs.push('plan');
  if (pull.documents.adr) docs.push('adr');
  return docs;
}

const checkLabels: Record<string, string> = {
  awaiting_approval: 'Awaiting approval',
  none: 'No checks',
  pending: 'Checks pending',
  failed: 'Checks failed',
  passed: 'Passed',
};

export function pendingCopy(item: PendingItem, attentionNote: string | null): string {
  return pendingCopies[item.type] ?? attentionNote ?? item.detail;
}

export function revisionsOf(detail: RunDetail): readonly Revision[] {
  if (detail.revisions) return detail.revisions;
  return detail.plan ? [{ ...detail.plan, decidedAt: null, createdAt: detail.run.updatedAt }] : [];
}

export interface GroupedCheck {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
  count: number;
}

const groupedConclusions = new Set(['success', 'neutral', 'skipped']);

export function groupPullChecks(items: readonly LivePull['checks']['items'][number][]): GroupedCheck[] {
  const out: GroupedCheck[] = [];
  const grouped = new Map<string, GroupedCheck>();
  for (const item of items) {
    if (item.conclusion !== null && groupedConclusions.has(item.conclusion)) {
      const key = `${item.name}::${item.conclusion}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.count += 1;
        if (item.url) existing.url = item.url;
        continue;
      }
      const entry: GroupedCheck = { name: item.name, status: item.status, conclusion: item.conclusion, url: item.url, count: 1 };
      grouped.set(key, entry);
      out.push(entry);
    } else {
      out.push({ name: item.name, status: item.status, conclusion: item.conclusion, url: item.url, count: 1 });
    }
  }
  return out;
}

export function checkBadgeFamily(status: string, conclusion: string | null): 'ready' | 'failed' | 'working' | 'waiting' {
  if (conclusion === 'success') return 'ready';
  if (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled' || conclusion === 'action_required') return 'failed';
  if (conclusion === 'neutral' || conclusion === 'skipped') return 'waiting';
  return status === 'in_progress' || status === 'queued' || status === 'pending' ? 'working' : 'waiting';
}

function pieceInProgress(piece: Piece) {
  return piece.state === 'implementing' || piece.state === 'in_review' || piece.state === 'revising';
}

export function buildStations(
  detail: RunDetail,
  revisions: readonly Revision[],
  pending: readonly PendingItem[],
  livePull: LivePull | null = null,
): Station[] {
  const { run, pieces, plan, pull } = detail;
  const settled = (state: string) => state === 'ready' || state === 'merged' || state === 'skipped';
  const activePiece = pieces.find(pieceInProgress)
    ?? pieces.find((p) => p.blocker !== null)
    ?? pieces.find((p) => !settled(p.state));
  const approved = revisions.find((rev) => rev.decision === 'approve');
  const anyDecision = pending.some((item) => item.kind === 'decision');
  const prLabel = pullStatus(run.state, detail.attention?.code ?? null, livePull?.draft ?? pull?.draft).toLowerCase();

  const planDone = revisions.length > 0 && run.state !== 'planning';
  const approveDone = Boolean(approved);
  const finished = pieces.length > 0 && pieces.every((p) => settled(p.state));
  const skipped = pieces.filter((piece) => piece.state === 'skipped').length;
  const approvals = pieces.filter((piece) => piece.review?.verdict === 'approve').length;
  const building = approveDone && !finished && (run.state === 'working' || run.state === 'filing');
  const mergeDone = run.state === 'completed';
  const conflict = detail.conflictStage;

  const planState: StationState = planDone ? 'done'
    : detail.attention?.code === 'PLANNER_WAITING' ? 'decision' : run.state === 'planning' ? 'active' : 'future';
  const approveState: StationState = approveDone ? 'done'
    : run.state === 'awaiting_approval' ? 'decision' : 'future';
  const buildState: StationState = finished && !skipped ? 'done'
    : building && activePiece?.state !== 'in_review'
      ? (anyDecision ? 'decision' : 'active')
    : 'future';
  const reviewState: StationState = finished && approvals === pieces.length ? 'done'
    : building && activePiece?.state === 'in_review'
      ? (anyDecision ? 'decision' : 'active')
    : 'future';
  const conflictState: StationState = conflict?.outcome === 'resolved' ? 'done'
    : conflict?.outcome === 'failed' || conflict?.outcome === 'skipped' ? conflict.outcome
    : isRunTerminal(run.state) ? 'future'
    : detail.attention?.code.startsWith('CONFLICT_') ? 'decision'
    : conflict?.outcome === 'running' || run.state === 'resolving_conflicts' ? 'active' : 'future';
  const mergeState: StationState = mergeDone ? 'done'
    : run.state === 'ready_for_review' || run.state === 'waiting_for_merge' ? 'active' : 'future';

  return [
    {
      id: 'plan', label: 'Plan', state: planState,
      fact: plan?.documents ? `v${plan.revision} at ${plan.documents.headSha.slice(0, 7)}`
        : plan ? `v${plan.revision}` : 'waiting for planner',
    },
    {
      id: 'approve', label: 'Approve', state: approveState,
      fact: approved ? `v${approved.revision} approved`
        : run.state === 'awaiting_approval' ? 'waiting on you' : 'pending',
    },
    {
      id: 'build', label: 'Build', state: buildState,
      fact: activePiece
        ? `piece ${activePiece.ordinal} of ${pieces.length}${activePiece.blocker === 'agent_waiting' ? ' · waiting on you' : ''}`
        : finished ? `${pieces.length - skipped} of ${pieces.length} ready${skipped ? ` · ${skipped} skipped` : ''}` : 'after approval',
    },
    {
      id: 'review', label: 'Review', state: reviewState,
      fact: activePiece
        ? `piece ${activePiece.ordinal} · ${activePiece.round} of 2 rounds`
        : !finished ? 'after build' : approvals ? `${approvals} of ${pieces.length} approved` : 'No review recorded',
    },
    {
      id: 'resolve_conflicts', label: 'Resolve conflicts', state: conflictState,
      fact: conflict?.outcome === 'skipped' ? 'Skipped · no conflicts'
        : conflict?.outcome === 'resolved' ? 'Resolved'
        : conflict?.outcome === 'failed' ? conflictStageLabel(conflict)!
        : conflict?.outcome === 'running' ? `Running · attempt ${conflict.attempts} of ${conflict.maxAttempts}`
        : mergeDone ? 'Not recorded for this historical run' : run.state === 'resolving_conflicts'
          ? 'Checking mergeability' : 'after review',
    },
    {
      id: 'merge', label: 'Merge', state: mergeState,
      fact: pull
        ? (livePull && livePull.checks.total > 0 && !livePull.merged
          ? `PR #${pull.number} · ${liveChecksText(livePull.checks)}`
          : `PR #${pull.number} · ${prLabel}`)
        : 'no PR yet',
    },
  ];
}

// Deduplicate sessions that reference the same cumulative GitHub task, keeping the latest observed snapshot.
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

export function roleCostBreakdown(sessions: RunDetail['sessions'], costs?: RunDetail['costs'], totals?: RunDetail['costTotals']) {
  const roles = ['planner', 'implementer', 'reviewer', 'resolver'] as const;
  const deduped = costs === undefined ? dedupeTaskSessions(sessions).map((session) => ({
    role: session.role, pieceId: session.pieceId, aiCredits: session.usage?.aiCredits ?? null,
    premiumRequests: session.usage?.premiumRequests ?? null,
  })) : costs;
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
  const premiumTotal = totals === undefined ? deduped.reduce<number | null>((sum, s) => {
    const p = s.premiumRequests;
    return p === null ? sum : (sum ?? 0) + p;
  }, null) : totals.premiumRequests;
  return { rows, max, premiumTotal };
}

export function costTableRows(sessions: RunDetail['sessions'], costs?: RunDetail['costs']) {
  return sessions.flatMap((session) => {
    if (costs === undefined) return [{
      session, aiCredits: session.usage?.aiCredits ?? null, premiumRequests: session.usage?.premiumRequests ?? null,
      source: session.usage?.source ?? null,
    }];
    const entries = costs.filter((cost) => cost.sessionId === session.id);
    return entries.length === 0 ? [{ session, aiCredits: null, premiumRequests: null, source: null }]
      : entries.map((cost) => ({ session, aiCredits: cost.aiCredits, premiumRequests: cost.premiumRequests, source: cost.source ?? null }));
  });
}

export function pieceChecksText(piece: Piece): { text: string; failed: boolean } {
  if (piece.checkCounts) {
    const { passed, total } = piece.checkCounts;
    const failed = piece.checks === 'failed';
    const suffix = piece.checks === 'failed' ? ' · failed'
      : piece.checks === 'passed' ? ' passed'
      : piece.checks === 'pending' ? ' · pending' : '';
    return { text: `${passed}/${total}${suffix}`, failed };
  }
  const text = piece.checks ? (checkLabels[piece.checks] ?? '—') : '—';
  return { text, failed: piece.checks === 'failed' };
}

export function pieceCreditsText(sessions: RunDetail['sessions'], pieceId: string, costs?: RunDetail['costs']): string {
  const matching = (costs === undefined ? dedupeTaskSessions(sessions).map((session) => ({
    pieceId: session.pieceId, aiCredits: session.usage?.aiCredits ?? null,
  })) : costs).filter((s) => s.pieceId === pieceId);
  if (matching.length === 0) return '—';
  let sum: number | null = null;
  let unmeasured = 0;
  for (const s of matching) {
    if (s.aiCredits !== null) sum = (sum ?? 0) + s.aiCredits;
    else unmeasured += 1;
  }
  return formatCreditsCompact({ measured: sum, unmeasuredSessions: unmeasured });
}

export function revisionDiff(prev: Revision, next: Revision) {
  const prevById = new Map(prev.pieces.map((p) => [p.id, p]));
  const nextById = new Map(next.pieces.map((p) => [p.id, p]));
  return {
    added: next.pieces.filter((p) => !prevById.has(p.id)),
    removed: prev.pieces.filter((p) => !nextById.has(p.id)),
    changed: next.pieces.filter((p) => {
      const old = prevById.get(p.id);
      return old !== undefined && (
        old.title !== p.title
        || old.scope !== p.scope
        || old.dependsOn.join(',') !== p.dependsOn.join(',')
        || old.acceptanceChecks.join('\0') !== p.acceptanceChecks.join('\0')
      );
    }),
  };
}

export function activePieceProgress(pieces: readonly Piece[], state: RunDetail['run']['state']) {
  if (pieces.length === 0) return { active: false, label: '—', round: '—' };
  const current = !isRunTerminal(state) && pieces.find(pieceInProgress);
  if (current) return { active: true, label: `${current.ordinal} of ${pieces.length}`, round: `${current.round} of 2 used` };
  const ready = pieces.filter((piece) => piece.state === 'ready' || piece.state === 'merged').length;
  const skipped = pieces.filter((piece) => piece.state === 'skipped').length;
  return { active: false, label: `${ready} ready${skipped ? ` · ${skipped} skipped` : ''}`, round: '—' };
}

export function sortSessionsForRun(sessions: RunDetail['sessions']): RunDetail['sessions'] {
  const rank = (state: string | null) =>
    state === 'waiting_for_user' ? 0 : state === 'in_progress' || state === 'queued' ? 1 : 2;
  return sessions.toSorted((left, right) =>
    rank(left.state) - rank(right.state) || (right.observedAt ?? '').localeCompare(left.observedAt ?? ''));
}
