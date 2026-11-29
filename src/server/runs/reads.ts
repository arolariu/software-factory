import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { RunEffects } from '../persistence/run-effects.js';
import type { RunStore } from '../persistence/run-store.js';
import { verifiedSessionUrl } from './session-url.js';
import { isTerminal, pieceActions, pieceLabel, runActions } from './states.js';
import {
  runLimits, type ActivityRecord, type AgentTaskState, type PieceBlocker, type PieceRecord, type RevisionRecord, type RoundRecord,
  type RunRecord, type RunState, type SessionRecord, type SessionRole,
} from './types.js';
import { totalUsage } from './usage.js';

type Detail = ApiDto<'runDetail'>;
type Row = ApiDto<'runs'>['items'][number];
type Session = ApiDto<'activeSessions'>['sessions'][number];
type Cursor = { createdAt: number; id: string };

const defaultLimit = 50;
const activityLimit = 30;
const maxFindings = 20;
const everyRun = Number.MAX_SAFE_INTEGER;
const needsRequester = new Set<RunState>(['needs_attention', 'needs_auth', 'needs_recovery']);
const openRounds = new Set(['reviewing', 'posted']);
const sessionStates = new Map<AgentTaskState, Session['state']>([
  ['queued', 'queued'], ['in_progress', 'running'], ['waiting_for_user', 'waiting_input'],
]);
// The session whose failure a blocker reports.
const failedRoles: Partial<Record<PieceBlocker, SessionRole>> = { implementer_failed: 'implementer', reviewer_failed: 'reviewer' };
const iso = (at: number) => new Date(at).toISOString();

function planView({ revision, plan, decision, feedback }: RevisionRecord): NonNullable<Detail['plan']> {
  const pieces = plan.pieces.map(({ id, title, scope, acceptanceChecks, dependsOn }) =>
    ({ id, title, scope, acceptanceChecks, dependsOn }));
  return { revision, summary: plan.summary, pieces, decision, feedback };
}

// The latest verdict on the piece, with its findings but not their suggestions.
function reviewView(rounds: readonly RoundRecord[]): Detail['pieces'][number]['review'] {
  const verdict = rounds.findLast((round) => round.verdict !== null)?.verdict;
  if (!verdict) return null;
  const findings = verdict.findings.slice(0, maxFindings)
    .map(({ severity, path, line, summary }) => ({ severity, path, ...(line !== undefined && { line }), summary }));
  return { verdict: verdict.verdict, findings };
}

// What the factory noted about why the piece's implementer or reviewer failed, such as the error GitHub reported. A note counts
// only for the current attempt: recorded since its session was created, or since the retry that resumed it.
function blockerNote(piece: PieceRecord, sessions: readonly SessionRecord[], note: ActivityRecord | undefined): string | null {
  const role = piece.blocker === null ? undefined : failedRoles[piece.blocker];
  if (role === undefined || note === undefined) return null;
  const started = Math.max(role === 'implementer' ? piece.assignedAt ?? 0 : 0,
    ...sessions.filter((session) => session.role === role && session.pieceId === piece.pieceId).map(({ createdAt }) => createdAt));
  return note.occurredAt >= started ? note.label : null;
}

function sessionView(run: RunRecord, session: SessionRecord): Detail['sessions'][number] {
  return {
    id: session.id, role: session.role, pieceId: session.pieceId, model: session.model, state: session.providerState,
    observedAt: session.observedAt === null ? null : iso(session.observedAt),
    url: verifiedSessionUrl(run, session),
    usage: session.usageSource === null || session.usage === null ? null : { source: session.usageSource, ...session.usage },
  };
}

// A row names its piece's sub-issue once the piece is filed; rows without a filed piece name the run's issue.
function issueOf(run: RunRecord, piece: PieceRecord | undefined) {
  if (piece === undefined || piece.issueNumber === null || piece.issueUrl === null) {
    return { workItemKey: run.workItemKey, title: run.title, issueUrl: run.issueUrl };
  }
  return { workItemKey: String(piece.issueNumber), title: piece.title, issueUrl: piece.issueUrl };
}

export function createRunReads(deps: {
  store: RunStore; effects: RunEffects;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified'; cursorKey: Uint8Array; now?: () => number;
}) {
  const { store, cursorKey, now = Date.now } = deps;
  // The prefix keeps cursors signed with the same key for other lists from passing as run cursors.
  const mac = (encoded: string) => createHmac('sha256', cursorKey).update(`runs.${encoded}`).digest();

  function encode({ createdAt, id }: RunRecord): string {
    const encoded = Buffer.from(JSON.stringify({ createdAt, id })).toString('base64url');
    return `${encoded}.${mac(encoded).toString('base64url')}`;
  }

  function decode(cursor: string | undefined): Cursor | null {
    if (cursor === undefined) return null;
    const [encoded, signature, extra] = cursor.split('.');
    if (!encoded || !signature || extra !== undefined) throw new ApiFailure('INVALID_REQUEST');
    const given = Buffer.from(signature, 'base64url');
    const expected = mac(encoded);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new ApiFailure('INVALID_REQUEST');
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Cursor;
  }

  // A run is visible only to its requester, and only while their access to its connection isn't denied.
  const visible = (requester: Requester, run: RunRecord | undefined): run is RunRecord =>
    run !== undefined && run.requesterId === requester.id && deps.access(run.connectionId, requester) !== 'denied';
  const visibleRuns = (requester: Requester, active: boolean) =>
    store.runs(requester.id, { active }, null, everyRun).filter((run) => visible(requester, run));

  function row(run: RunRecord, pieces: readonly PieceRecord[], sessions: readonly SessionRecord[]): Row {
    return {
      runId: run.id, connectionId: run.connectionId, repoId: run.repoId, workItemKey: run.workItemKey, title: run.title,
      issueUrl: run.issueUrl, state: run.state, workMode: run.workMode, createdAt: iso(run.createdAt), updatedAt: iso(run.updatedAt),
      pieces: {
        total: pieces.length, ready: pieces.filter(({ state }) => state === 'ready').length,
        merged: pieces.filter(({ state }) => state === 'merged').length,
      },
      usage: totalUsage(sessions),
    };
  }

  function pieceView(run: RunRecord, piece: PieceRecord, pieces: readonly PieceRecord[], sessions: readonly SessionRecord[],
    notes: ReadonlyMap<string, ActivityRecord>): Detail['pieces'][number] {
    const active = (role: SessionRole) =>
      sessions.some((session) => session.active && session.role === role && session.pieceId === piece.pieceId);
    const rounds = store.rounds(run.id, piece.pieceId);
    const reviewing = rounds.some(({ state }) => openRounds.has(state));
    const { checksPassed: passed, checksTotal: total } = piece;
    return {
      id: piece.pieceId, ordinal: piece.ordinal, title: piece.title, state: piece.state, blocker: piece.blocker,
      dependsOn: piece.dependsOn, label: pieceLabel(piece, pieces, run.workMode),
      issue: piece.issueNumber === null || piece.issueUrl === null ? null : { number: piece.issueNumber, url: piece.issueUrl },
      pr: piece.prNumber === null || piece.prUrl === null || piece.headSha === null ? null
        : { number: piece.prNumber, url: piece.prUrl, headSha: piece.headSha },
      checks: piece.checks,
      checkCounts: passed === null || total === null ? null : { passed, total },
      round: Math.min(runLimits.maxReviewRounds, piece.roundsUsed + Number(reviewing)),
      openFindings: piece.openFindings,
      review: reviewView(rounds),
      blockerNote: blockerNote(piece, sessions, notes.get(piece.pieceId)),
      actions: pieceActions({ run, piece, implementerActive: active('implementer'), reviewerActive: active('reviewer'), now: now() }),
    };
  }

  return {
    list(requester: Requester, connectionId: string, query: ApiDto<'runQuery'>): ApiDto<'runs'> {
      if (deps.access(connectionId, requester) === 'denied') throw new ApiFailure('NOT_FOUND');
      const limit = Number(query.limit ?? defaultLimit);
      const runs = store.runs(requester.id, { connectionId, active: true }, decode(query.cursor), limit + 1);
      const page = runs.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map((run) => row(run, store.pieces(run.id), store.sessions(run.id))),
        nextCursor: runs.length > limit && last ? encode(last) : null,
      };
    },
    detail(requester: Requester, runId: string): Detail {
      const run = store.run(runId);
      if (!visible(requester, run)) throw new ApiFailure('NOT_FOUND');
      const revisions = store.revisions(runId);
      const pieces = store.pieces(runId);
      const sessions = store.sessions(runId);
      const notes = store.latestNotes(runId);
      const latest = revisions.at(-1);
      const previous = revisions.at(-2);
      const observed = sessions.flatMap(({ observedAt }) => observedAt === null ? [] : [observedAt]);
      return {
        run: row(run, pieces, sessions),
        implementer: run.implementer,
        reviewer: run.reviewer,
        attention: needsRequester.has(run.state) && run.attentionCode !== null
          ? { code: run.attentionCode, note: run.attentionNote } : null,
        plan: latest ? planView(latest) : null,
        previousPlan: previous ? planView(previous) : null,
        revisionsLeft: runLimits.maxPlanRevisions - revisions.length,
        pieces: pieces.map((piece) => pieceView(run, piece, pieces, sessions, notes)),
        sessions: sessions.map((session) => sessionView(run, session)),
        actions: runActions({ run, revisions, pieces }),
        activity: store.activity(runId, activityLimit)
          .map(({ occurredAt, kind, label, pieceId }) => ({ at: iso(occurredAt), kind, label, pieceId })),
        observedAt: observed.length === 0 ? null : iso(Math.max(...observed)),
      };
    },
    activeRunId(requester: Requester, repoId: string, workItemKey: string): string | null {
      const run = store.activeRunForIssue(repoId, workItemKey);
      return visible(requester, run) ? run.id : null;
    },
    // Plans awaiting approval lead. A piece waiting for workflow or deployment approval then stands in for its implementer, and
    // every other session shows while its task is queued, running or waiting for the requester.
    activeSessions(requester: Requester): Session[] {
      const approvals: Session[] = [];
      const working: Session[] = [];
      for (const run of visibleRuns(requester, true)) {
        const ofRun = { repoId: run.repoId, connectionId: run.connectionId, runId: run.id };
        if (run.state === 'awaiting_approval') {
          approvals.push({
            taskId: run.id, ...ofRun, ...issueOf(run, undefined), state: 'waiting_input', blocker: 'plan_approval', role: 'planner',
          });
        }
        const pieces = store.pieces(run.id);
        const sessions = store.sessions(run.id);
        const replaced = new Set<string>();
        for (const piece of pieces.filter(({ blocker }) => blocker === 'workflow_approval' || blocker === 'deployment_approval')) {
          const implementer = sessions.findLast((session) => session.role === 'implementer' && session.pieceId === piece.pieceId);
          const taskId = implementer?.id ?? `${run.id}:${piece.pieceId}`;
          replaced.add(taskId);
          working.push({
            taskId, ...ofRun, ...issueOf(run, piece), state: 'waiting_input', blocker: 'checks_approval', role: 'implementer',
          });
        }
        for (const session of sessions) {
          const state = session.active && session.role !== 'planner' && session.providerState !== null && !replaced.has(session.id)
            ? sessionStates.get(session.providerState) : undefined;
          if (state === undefined) continue;
          const piece = pieces.find(({ pieceId }) => pieceId === session.pieceId);
          working.push({
            taskId: session.id, ...ofRun, ...issueOf(run, piece), state, blocker: state === 'waiting_input' ? 'agent_waiting' : null,
            role: session.role,
          });
        }
      }
      return [...approvals, ...working];
    },
    statistics(requester: Requester): NonNullable<ApiDto<'statistics'>['runs']> {
      const runs = visibleRuns(requester, false);
      return {
        active: runs.filter(({ state }) => !isTerminal(state)).length,
        completed: runs.filter(({ state }) => state === 'completed').length,
        deliveredPrs: runs.flatMap((run) => store.pieces(run.id)).filter(({ state }) => state === 'merged').length,
        usage: totalUsage(runs.flatMap((run) => store.sessions(run.id))),
      };
    },
  };
}
