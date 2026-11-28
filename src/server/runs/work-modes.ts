import type { SessionPatch } from '../persistence/run-store.js';
import { verifiedCloudSessionUrl } from '../tasks/cloud-session-link.js';
import { proceed, refusal, type EffectResult } from './effects-runner.js';
import { linkEvidence } from './evidence.js';
import { implementerInstructions, marker } from './instructions.js';
import type { ImplementerObservation, PhaseContext, WorkModeStrategy } from './phase.js';
import type {
  ActivityEvent, AgentTask, AgentTaskState, EffectKind, PieceRecord, PullInfo, RevisionRecord, RunRecord, SessionRecord, WorkMode,
} from './types.js';
import { pickUsage } from './usage.js';

type FollowUp = { text: string; subject: string };
type Effect = { kind: EffectKind; subject: string };
// A follow-up's effect, the row of the session it went to, and what that row records once the follow-up is sent.
type Delivery = { result: EffectResult; row: SessionRecord; effect: Effect; sent: SessionPatch };
// What sets the two work modes apart. Follow-ups and retries are built on these.
interface Mode {
  start(ctx: PhaseContext, piece: PieceRecord): Promise<void>;
  observe(ctx: PhaseContext, piece: PieceRecord): Promise<ImplementerObservation>;
  deliver(ctx: PhaseContext, piece: PieceRecord, input: FollowUp): Promise<Delivery>;
  // Starts over on a piece that has no pull request.
  restart(ctx: PhaseContext, piece: PieceRecord): Promise<void>;
  // What a retry tells the implementer of a piece that has a pull request.
  continuation(ctx: PhaseContext, subject: string): string;
}

const discoveryWindowMs = 300_000;
const recentActivity = 50;
const working = { kind: 'working' } as const;
const busy = new Set<AgentTaskState>(['queued', 'in_progress']);
const failedStates = new Set<AgentTaskState>(['failed', 'timed_out', 'cancelled']);

const perform = (ctx: PhaseContext, piece: PieceRecord, { kind, subject }: Effect, act: () => Promise<string>) =>
  ctx.effects.perform(ctx, { pieceId: piece.pieceId, kind, subject }, act);
const note = (ctx: PhaseContext, piece: PieceRecord, label: string) =>
  ctx.store.addActivity(ctx.run.id, 'note', label, piece.pieceId);

// The piece's latest implementer row, which is also its active one when it has one. A piece with a pull request got it from an
// implementer session, so a follow-up always finds the session that last worked on the piece, even after it was retired.
function latestImplementer(ctx: PhaseContext, piece: PieceRecord): SessionRecord {
  return ctx.store.sessions(ctx.run.id).findLast(({ role, pieceId }) => role === 'implementer' && pieceId === piece.pieceId) as
    SessionRecord;
}

function instructions(ctx: PhaseContext, piece: PieceRecord, workMode: WorkMode): string {
  const { run, store } = ctx;
  // A run implements pieces only after the requester approved a revision.
  const approved = store.revisions(run.id).find(({ decision }) => decision === 'approve') as RevisionRecord;
  const { pieceId: id, title, scope, acceptanceChecks, dependsOn } = piece;
  return implementerInstructions({
    workMode, piece: { id, title, scope, acceptanceChecks, dependsOn }, issueNumber: piece.issueNumber as number,
    parentNumber: run.parentIssueNumber, planSummary: approved.plan.summary,
  });
}

// A session URL is stored only once verified: the cloud session's own URL, or its task URL in the run's repository, whose owner
// and name compare case-insensitively.
function verifiedUrl(run: RunRecord, sessionId: string, url: string | null): string | null {
  const cloud = verifiedCloudSessionUrl(sessionId, url);
  if (cloud !== undefined) return cloud;
  const root = 'https://github.com/';
  const task = `/copilot/tasks/${encodeURIComponent(sessionId)}`;
  const repository = `${encodeURIComponent(run.repoOwner)}/${encodeURIComponent(run.repoName)}`;
  return url !== null && url.startsWith(root) && url.endsWith(task) &&
    url.slice(root.length, -task.length).toLowerCase() === repository.toLowerCase() ? url : null;
}

// Records what the tasks API reported for the session: its state, when it was seen, and its usage once measured.
function observed(ctx: PhaseContext, row: SessionRecord, task: AgentTask): void {
  const measured = pickUsage(task.usage, null);
  ctx.store.updateSession(row.id, {
    providerState: task.state, observedAt: ctx.now(), ...(measured && { usageSource: measured.source, usage: measured.usage }),
  });
}

// The first of the task's pull requests that is evidence for the piece: opened by the requester's task in the run's
// repository, and closing the piece's sub-issue. Titles, branch names and timing never link a pull request.
async function linkedPull(ctx: PhaseContext, piece: PieceRecord, task: AgentTask): Promise<PullInfo | null> {
  const { run, ports: { github } } = ctx;
  const expected = { issueNumber: piece.issueNumber as number, repoId: run.providerRepoId, requesterId: run.requesterGithubId };
  for (const number of task.pullNumbers) {
    const pull = await github.pull(number);
    const closing = pull === null ? [] : await github.closingIssueNumbers(number);
    const evidence = linkEvidence({ task, pull, closing, expected });
    if (evidence.linked) return evidence.pull;
  }
  return null;
}

// A finished state that the task reported before the latest follow-up on its session belongs to the turn before it. It counts
// only once the task has changed since that follow-up: a retry's (the attempt's assignedAt, once the session row existed), or
// the review follow-up that a revising piece waits on.
function current(ctx: PhaseContext, piece: PieceRecord, row: SessionRecord, task: AgentTask): boolean {
  const retried = piece.assignedAt !== null && piece.assignedAt > row.createdAt ? piece.assignedAt : null;
  const followedUp = piece.state === 'revising'
    ? ctx.store.rounds(ctx.run.id, piece.pieceId).findLast(({ state }) => state === 'followed_up')?.updatedAt ?? null
    : null;
  return [retried, followedUp].every((since) => since === null || task.updatedAt > since);
}

// Records the turn's latest tool category when it differs from the piece's latest activity.
function recordTool(ctx: PhaseContext, piece: PieceRecord, activity: readonly ActivityEvent[]): void {
  const label = activity.findLast(({ kind }) => kind === 'tool')?.label;
  if (label === undefined) return;
  const latest = ctx.store.activity(ctx.run.id, recentActivity).filter(({ pieceId }) => pieceId === piece.pieceId)
    .map((row) => row.label)[0];
  if (latest !== label) ctx.store.addActivity(ctx.run.id, 'tool', label, piece.pieceId);
}

// A refused start or retry fails the piece under its attempt's number, so Retry piece makes the next attempt. The row reserved
// for the attempt, if any, is retired with it.
function refused(ctx: PhaseContext, piece: PieceRecord, attempt: number, effect: Effect, code: string,
  row?: SessionRecord): void {
  const { run, store } = ctx;
  store.atomic(() => {
    store.updatePiece(run.id, piece.pieceId, { state: 'failed', blocker: 'implementer_failed', attempts: attempt }, ['filed']);
    if (row) store.updateSession(row.id, { active: false });
    note(ctx, piece, refusal({ ...effect, pieceId: piece.pieceId }, code));
  });
}

// Sends a follow-up. Once it is sent, the session's row is the piece's active implementer again; if it is refused, the row is
// retired, so the requester can retry the piece. A retry's follow-up concludes the retry's `attempt` in the same step.
async function followUp(ctx: PhaseContext, piece: PieceRecord, input: FollowUp, mode: Mode, attempt?: number):
  Promise<'sent' | 'pending' | 'failed'> {
  const { run, store } = ctx;
  const { result, row, effect, sent } = await mode.deliver(ctx, piece, input);
  if (result.status === 'failed') {
    store.atomic(() => {
      store.updateSession(row.id, { active: false });
      note(ctx, piece, refusal({ ...effect, pieceId: piece.pieceId }, result.code));
      if (attempt !== undefined) {
        store.updatePiece(run.id, piece.pieceId, { blocker: 'implementer_failed', attempts: attempt }, ['filed']);
      }
    });
    return 'failed';
  }
  if (proceed(ctx, result) === null) return 'pending';
  store.atomic(() => {
    store.updateSession(row.id, { ...sent, active: true });
    // Until the task changes after this moment, a finished state it reports is the one the retry continues from.
    if (attempt !== undefined) {
      store.updatePiece(run.id, piece.pieceId, { state: 'implementing', assignedAt: ctx.now(), attempts: attempt }, ['filed']);
    }
  });
  return 'sent';
}

const factoryManaged: Mode = {
  async start(ctx, piece) {
    const { run, store, ports } = ctx;
    const attempt = piece.attempts + 1;
    // An active row is this attempt's own reservation from an earlier tick, so a lost or deferred start repeats it under the
    // same subject instead of reserving a second session.
    const row = store.activeSession(run.id, 'implementer', piece.pieceId) ?? store.addSession({
      runId: run.id, pieceId: piece.pieceId, role: 'implementer', workMode: 'factory_managed', model: run.implementer.model,
      reasoningEffort: run.implementer.reasoningEffort, sessionId: ctx.newId(), headSha: null, pendingTurnId: ctx.newId(),
    });
    const sessionId = row.sessionId as string;
    const effect: Effect = { kind: 'create_session', subject: `session:${row.id}` };
    const result = await perform(ctx, piece, effect, async () => {
      const { sessionUrl } = await ports.sessions.start({
        sessionId, branch: run.defaultBranch, model: row.model, reasoningEffort: row.reasoningEffort,
        prompt: instructions(ctx, piece, 'factory_managed'), turnId: row.pendingTurnId as string,
      }, ctx.signal);
      store.updateSession(row.id, { sessionUrl: verifiedUrl(run, sessionId, sessionUrl) });
      return sessionId;
    });
    if (result.status === 'failed') return refused(ctx, piece, attempt, effect, result.code, row);
    if (proceed(ctx, result) !== null) {
      store.updatePiece(run.id, piece.pieceId, { state: 'implementing', attempts: attempt }, ['filed']);
    }
  },
  async observe(ctx, piece) {
    const { store, ports } = ctx;
    const row = store.activeSession(ctx.run.id, 'implementer', piece.pieceId);
    // A piece is implemented only through its session, so without one there is nothing left to wait for.
    if (!row) return { kind: 'failed', error: null };
    const sessionId = row.sessionId as string;
    const task = await ports.tasks.task(sessionId);
    if (task) {
      observed(ctx, row, task);
      if (failedStates.has(task.state) && current(ctx, piece, row, task)) return { kind: 'failed', error: task.error };
      if (task.state === 'waiting_for_user') return { kind: 'agent_waiting', url: row.sessionUrl };
    }
    const turn = await ports.sessions.readTurn({ sessionId, turnId: row.pendingTurnId as string }, ctx.signal);
    if (turn.status === 'missing') return working;
    if (turn.status === 'pending') {
      recordTool(ctx, piece, turn.activity);
      return working;
    }
    // The tasks API's usage wins; the SDK's sample stands in only while the session has none from it.
    const sample = pickUsage(task?.usage ?? null, turn.usage);
    if (sample?.source === 'sdk' && row.usageSource !== 'tasks_api') {
      store.updateSession(row.id, { usageSource: 'sdk', usage: sample.usage });
    }
    // A revision continues the piece's own pull request; a first turn links one only on full evidence.
    const pull = piece.state === 'revising'
      ? await ports.github.pull(piece.prNumber as number)
      : task && await linkedPull(ctx, piece, task);
    return { kind: 'turn_ended', pull };
  },
  async deliver(ctx, piece, { text, subject }) {
    const row = latestImplementer(ctx, piece);
    // The turn is named after the follow-up's subject, so repeating an uncertain send reuses its effect and never sends twice.
    const turnId = subject.replaceAll(':', '-');
    const effect: Effect = { kind: 'resume_session', subject: `turn:${row.id}:${turnId}` };
    const result = await perform(ctx, piece, effect, async () => {
      await ctx.ports.sessions.send({ sessionId: row.sessionId as string, prompt: text, turnId }, ctx.signal);
      return turnId;
    });
    return { result, row, effect, sent: { pendingTurnId: turnId } };
  },
  // A new session. The row of the session that ended was retired when it ended, so an active row here is this retry's own
  // pending start, which `start` repeats.
  restart: (ctx, piece) => factoryManaged.start(ctx, piece),
  continuation: () => 'Continue this piece on its pull request.',
};

// What a linked task's state says about its implementer.
async function taskState(ctx: PhaseContext, piece: PieceRecord, row: SessionRecord, task: AgentTask):
  Promise<ImplementerObservation> {
  if (task.state === 'waiting_for_user') return { kind: 'agent_waiting', url: verifiedUrl(ctx.run, task.id, task.url) };
  if (busy.has(task.state) || !current(ctx, piece, row, task)) return working;
  if (failedStates.has(task.state)) return { kind: 'failed', error: task.error };
  return { kind: 'turn_ended', pull: await ctx.ports.github.pull(piece.prNumber as number) };
}

// Looks for the task that GitHub created for the assignment among the requester's tasks, newest first, and links the first one
// whose pull request is full evidence for the piece. GitHub's clock may run behind the recorded assignment, so the search
// reaches 5 minutes before it. A task that the run already knows is never adopted again.
async function discover(ctx: PhaseContext, piece: PieceRecord): Promise<ImplementerObservation> {
  const { run, store, ports } = ctx;
  const known = new Set(store.sessions(run.id).map(({ sessionId }) => sessionId));
  const listed = await ports.tasks.tasksSince(run.requesterGithubId, (piece.assignedAt as number) - discoveryWindowMs);
  for (const task of listed.filter(({ id }) => !known.has(id)).sort((a, b) => b.createdAt - a.createdAt)) {
    const pull = await linkedPull(ctx, piece, task);
    if (pull === null) continue;
    const row = store.atomic(() => {
      const added = store.addSession({
        runId: run.id, pieceId: piece.pieceId, role: 'implementer', workMode: 'github_managed', model: run.implementer.model,
        reasoningEffort: null, sessionId: task.id, headSha: null, pendingTurnId: null,
      });
      store.updateSession(added.id, { sessionUrl: verifiedUrl(run, task.id, task.url) });
      store.updatePiece(run.id, piece.pieceId, {
        prNumber: pull.number, prUrl: pull.url, headSha: pull.headSha, headRef: pull.headRef,
      });
      return added;
    });
    observed(ctx, row, task);
    return taskState(ctx, { ...piece, prNumber: pull.number }, row, task);
  }
  return { kind: 'waiting', label: 'Assigned; waiting for GitHub' };
}

const githubManaged: Mode = {
  async start(ctx, piece) {
    const { run, store, ports: { github } } = ctx;
    const attempt = piece.attempts + 1;
    const effect: Effect = { kind: 'assign_copilot', subject: `assign:${piece.pieceId}:${attempt}` };
    const result = await perform(ctx, piece, effect, async () => {
      await github.assignCopilot(piece.issueNumber as number, {
        baseBranch: run.defaultBranch, instructions: instructions(ctx, piece, 'github_managed'), model: run.implementer.model,
      });
      return 'copilot';
    });
    if (result.status === 'failed') return refused(ctx, piece, attempt, effect, result.code);
    if (proceed(ctx, result) !== null) {
      store.updatePiece(run.id, piece.pieceId, { state: 'implementing', assignedAt: ctx.now(), attempts: attempt }, ['filed']);
    }
  },
  async observe(ctx, piece) {
    const row = ctx.store.activeSession(ctx.run.id, 'implementer', piece.pieceId);
    if (!row) return discover(ctx, piece);
    const task = await ctx.ports.tasks.task(row.sessionId as string);
    if (!task) return working;
    observed(ctx, row, task);
    return taskState(ctx, piece, row, task);
  },
  async deliver(ctx, piece, { text, subject }) {
    const row = latestImplementer(ctx, piece);
    const effect: Effect = { kind: 'post_comment', subject };
    const result = await perform(ctx, piece, effect, async () =>
      (await ctx.ports.github.createComment(piece.prNumber as number, text)).id);
    return { result, row, effect, sent: {} };
  },
  // Unassigning first makes the next assignment create a new task.
  async restart(ctx, piece) {
    const attempt = piece.attempts + 1;
    const effect: Effect = { kind: 'unassign_copilot', subject: `unassign:${piece.pieceId}:${attempt}` };
    const result = await perform(ctx, piece, effect, async () => {
      await ctx.ports.github.unassignCopilot(piece.issueNumber as number);
      return 'unassigned';
    });
    if (result.status === 'failed') return refused(ctx, piece, attempt, effect, result.code);
    if (proceed(ctx, result) !== null) await githubManaged.start(ctx, piece);
  },
  continuation: (ctx, subject) => `@copilot Please continue this piece.\n\n${marker(ctx.run.id, subject)}`,
};

// Every effect of an attempt is numbered `attempts + 1`, and the update that concludes the attempt stores that number. A
// pending attempt therefore repeats under the same subjects, and a concluded one is never repeated.
export function createWorkMode(mode: WorkMode): WorkModeStrategy {
  const parts = mode === 'github_managed' ? githubManaged : factoryManaged;
  return {
    start: parts.start,
    observe: parts.observe,
    followUp: (ctx, piece, input) => followUp(ctx, piece, input, parts),
    async retry(ctx, piece) {
      if (piece.prNumber === null) return parts.restart(ctx, piece);
      const attempt = piece.attempts + 1;
      const subject = `mention:${piece.pieceId}:retry-${attempt}`;
      await followUp(ctx, piece, { text: parts.continuation(ctx, subject), subject }, parts, attempt);
    },
  };
}
