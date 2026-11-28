import { ApiFailure } from '../../http/problems.js';
import { describeEffect, proceed, refusal } from '../effects-runner.js';
import { plannerCorrectionPrompt, plannerPrompt, plannerRevisionPrompt } from '../instructions.js';
import type { Phase, PhaseContext } from '../phase.js';
import { parsePlan, type PlanProblem } from '../plan.js';
import type { AgentTaskState, EffectKind, Plan, RevisionRecord, SessionRecord } from '../types.js';
import { pickUsage } from '../usage.js';

// How long planning waits for a planner's turn to appear, or for a planner effect's outcome to become known.
const plannerWaitMs = 600_000;
const maxNoteLength = 4_000;
const failedTasks = new Set<AgentTaskState>(['failed', 'timed_out', 'cancelled']);

const clip = (text: string, length: number) => Array.from(text).slice(0, length).join('');

function attention(ctx: PhaseContext, code: string, note: string | null) {
  ctx.store.transition(ctx.run.id, ['planning'], 'needs_attention', { attentionCode: code, attentionNote: note });
}

// Performs a planner effect and reports whether it confirmed. A refused effect, or one whose outcome is still unknown 10
// minutes after it was reserved, ends this planner: the row is deactivated in the same step, and the effect concluded.
// Then planning fails, or, for a request-changes resume, a new planner takes over.
async function confirmed(ctx: PhaseContext, planner: SessionRecord, kind: EffectKind, subject: string,
  act: () => Promise<string>, otherwise: 'fail' | 'replace'): Promise<boolean> {
  const result = await ctx.effects.perform(ctx, { pieceId: null, kind, subject }, act);
  const named = { kind, subject, pieceId: null };
  const unresolved = result.status === 'uncertain' && ctx.now() - result.effect.reservedAt >= plannerWaitMs ? result.effect : null;
  const note = result.status === 'failed' ? refusal(named, result.code)
    : unresolved ? `Couldn't confirm: ${describeEffect(named)}` : null;
  if (note === null) return proceed(ctx, result) !== null;
  ctx.store.atomic(() => {
    if (unresolved) ctx.effects.abandon(unresolved);
    ctx.store.updateSession(planner.id, { active: false });
    if (otherwise === 'fail') attention(ctx, 'PLANNING_FAILED', note);
  });
  if (otherwise === 'replace') await startPlanner(ctx);
  return false;
}

async function initialPrompt(ctx: PhaseContext): Promise<string> {
  const { run, store, ports: { github } } = ctx;
  const issue = await github.issue(run.parentIssueNumber);
  if (!issue) throw new ApiFailure('NOT_FOUND');
  const prompt = plannerPrompt({
    repository: `${run.repoOwner}/${run.repoName}`, issue: { number: issue.number, title: issue.title, body: issue.body },
    requesterComments: await github.requesterComments(run.parentIssueNumber, run.requesterLogin),
  });
  if (run.pendingFeedback === null) return prompt;
  // Feedback is always on the latest stored revision.
  const previous = (store.revisions(run.id).at(-1) as RevisionRecord).plan;
  return `${prompt}\n\n${plannerRevisionPrompt({ feedback: run.pendingFeedback, previous })}`;
}

// Starts the planner's session, or confirms that it started. Its first turn is sent with the session.
function startSession(ctx: PhaseContext, planner: SessionRecord, turnId: string): Promise<boolean> {
  const { run, store, ports } = ctx;
  const sessionId = planner.sessionId as string;
  return confirmed(ctx, planner, 'create_session', `session:${planner.id}`, async () => {
    const { sessionUrl } = await ports.sessions.start({
      sessionId, branch: run.defaultBranch, model: planner.model, reasoningEffort: planner.reasoningEffort,
      prompt: await initialPrompt(ctx), turnId,
    }, ctx.signal);
    store.updateSession(planner.id, { sessionUrl });
    return sessionId;
  }, 'fail');
}

async function startPlanner(ctx: PhaseContext): Promise<void> {
  const { run } = ctx;
  const sessionId = ctx.newId();
  const turnId = ctx.newId();
  const planner = ctx.store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: run.implementer.model,
    reasoningEffort: run.implementer.reasoningEffort, sessionId, headSha: null, pendingTurnId: turnId,
  });
  await startSession(ctx, planner, turnId);
}

// A follow-up turn is named after the revision it should produce, so a retry reuses the same effect and never sends twice.
function sendTurn(ctx: PhaseContext, planner: SessionRecord, turnId: string, prompt: string,
  otherwise: 'fail' | 'replace'): Promise<boolean> {
  return confirmed(ctx, planner, 'resume_session', `turn:${planner.id}:${turnId}`, async () => {
    await ctx.ports.sessions.send({ sessionId: planner.sessionId as string, prompt, turnId }, ctx.signal);
    return turnId;
  }, otherwise);
}

const nextRevision = (ctx: PhaseContext) => ctx.store.revisions(ctx.run.id).length + 1;

// A planner that can't take the feedback, refused or never confirmed, gives way to a new one with the last plan.
async function revise(ctx: PhaseContext, planner: SessionRecord, feedback: string): Promise<void> {
  const turnId = `revision-${nextRevision(ctx)}`;
  if (await sendTurn(ctx, planner, turnId, plannerRevisionPrompt({ feedback, previous: null }), 'replace')) {
    ctx.store.updateSession(planner.id, { pendingTurnId: turnId });
  }
}

async function correct(ctx: PhaseContext, planner: SessionRecord, problem: PlanProblem): Promise<void> {
  const turnId = `revision-${nextRevision(ctx)}-correction`;
  if (!(await sendTurn(ctx, planner, turnId, plannerCorrectionPrompt(problem), 'fail'))) return;
  ctx.store.atomic(() => {
    ctx.store.updateSession(planner.id, { pendingTurnId: turnId });
    ctx.store.transition(ctx.run.id, ['planning'], 'planning', { planCorrectionUsed: true });
  });
}

function accept(ctx: PhaseContext, planner: SessionRecord, plan: Plan) {
  const { run, store } = ctx;
  store.atomic(() => {
    store.appendRevision(run.id, plan);
    store.transition(run.id, ['planning'], 'awaiting_approval');
    store.updateSession(planner.id, { pendingTurnId: null });
  });
}

async function readTurn(ctx: PhaseContext, planner: SessionRecord, turnId: string): Promise<void> {
  const { run, store, ports } = ctx;
  const sessionId = planner.sessionId as string;
  const task = await ports.tasks.task(sessionId);
  if (task) {
    const measured = pickUsage(task.usage, null);
    store.updateSession(planner.id, {
      providerState: task.state, observedAt: ctx.now(), ...(measured && { usageSource: measured.source, usage: measured.usage }),
    });
    if (failedTasks.has(task.state)) return attention(ctx, 'PLANNING_FAILED', task.error);
    if (task.state === 'waiting_for_user') return attention(ctx, 'PLANNER_WAITING', null);
  }
  const turn = await ports.sessions.readTurn({ sessionId, turnId }, ctx.signal);
  if (turn.status === 'missing') {
    if (ctx.now() - planner.createdAt >= plannerWaitMs) attention(ctx, 'PLANNING_FAILED', null);
    return;
  }
  if (turn.status === 'pending') return;
  const parsed = parsePlan(turn.text);
  if (parsed.ok) return accept(ctx, planner, parsed.plan);
  if (!run.planCorrectionUsed) return correct(ctx, planner, parsed.reason);
  attention(ctx, 'PLAN_INVALID', clip(parsed.summary, maxNoteLength));
}

// The planner is a factory-managed cloud session on the default branch, using the implementer's model and effort. A valid
// plan becomes the next revision; an invalid one gets a single correction turn.
export const planning: Phase = async (ctx) => {
  const planner = ctx.store.activeSession(ctx.run.id, 'planner', null);
  if (!planner) return startPlanner(ctx);
  const turnId = planner.pendingTurnId;
  if (turnId !== null) {
    if (await startSession(ctx, planner, turnId)) await readTurn(ctx, planner, turnId);
    return;
  }
  if (ctx.run.pendingFeedback !== null) await revise(ctx, planner, ctx.run.pendingFeedback);
};
