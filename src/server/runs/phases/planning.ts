import { ApiFailure } from '../../http/problems.js';
import { proceed, refusal } from '../effects-runner.js';
import { plannerCorrectionPrompt, plannerPrompt, plannerRevisionPrompt } from '../instructions.js';
import type { Phase, PhaseContext } from '../phase.js';
import { parsePlan, type PlanProblem } from '../plan.js';
import { readSessionTurn, turnStopped } from '../turns.js';
import type { AgentTaskState, EffectKind, Plan, RevisionRecord, RunState, SessionRecord } from '../types.js';
import { pickUsage } from '../usage.js';
import { captureCost, costObservationMarker } from '../costs.js';

const maxNoteLength = 4_000;
const failedTasks = new Set<AgentTaskState>(['failed', 'timed_out', 'cancelled']);
// A planner waiting for the requester leaves its run in needs_attention, where planning still reads it. A stop always wins.
const planningStates: readonly RunState[] = ['planning', 'needs_attention'];
const cleared = { attentionCode: null, attentionNote: null } as const;
const stoppedTurn = 'The session stopped without finishing its turn';

const clip = (text: string, length: number) => Array.from(text).slice(0, length).join('');

// Blocks the run on the requester. A planner still waiting for the requester changes nothing.
function attention(ctx: PhaseContext, code: string, note: string | null) {
  const { run } = ctx;
  if (run.state === 'needs_attention' && run.attentionCode === code && run.attentionNote === note) return;
  ctx.store.transition(run.id, planningStates, 'needs_attention', { attentionCode: code, attentionNote: note });
}

// Ends this planner: its row is deactivated, in the same step as planning fails or, for a request-changes revision, as the run
// goes back to planning for a new planner to take over.
async function giveUp(ctx: PhaseContext, planner: SessionRecord, note: string, otherwise: 'fail' | 'replace'): Promise<void> {
  ctx.store.atomic(() => {
    ctx.store.updateSession(planner.id, { active: false });
    if (otherwise === 'fail') attention(ctx, 'PLANNING_FAILED', note);
    else ctx.store.transition(ctx.run.id, planningStates, 'planning', cleared);
  });
  if (otherwise === 'replace') await startPlanner(ctx);
}

// Performs a planner effect and reports whether it confirmed. A refused effect ends this planner, and so does one that the
// engine abandoned because its outcome stayed unknown for too long. An uncertain one waits for the engine to settle it.
async function confirmed(ctx: PhaseContext, planner: SessionRecord, kind: EffectKind, subject: string,
  act: () => Promise<string>, otherwise: 'fail' | 'replace'): Promise<boolean> {
  const result = await ctx.effects.perform(ctx, { pieceId: null, kind, subject }, act);
  if (result.status !== 'failed') return proceed(ctx, result) !== null;
  await giveUp(ctx, planner, refusal({ kind, subject, pieceId: null }, result.code), otherwise);
  return false;
}

async function initialPrompt(ctx: PhaseContext): Promise<string> {
  const { run, store, ports: { github } } = ctx;
  const issue = await github.issue(run.parentIssueNumber);
  if (!issue) throw new ApiFailure('NOT_FOUND');
  const visualEvidence = ctx.visualEvidenceEnabled !== false;
  const prompt = plannerPrompt({
    repository: `${run.repoOwner}/${run.repoName}`,
    issue: { number: issue.number, title: issue.title, body: issue.body, ...(issue.labels && { labels: issue.labels }) },
    requesterComments: await github.requesterComments(run.parentIssueNumber, run.requesterLogin),
    customInstructions: run.customInstructions, visualEvidence,
  });
  if (run.pendingFeedback === null) return prompt;
  // Feedback is always on the latest stored revision.
  const previous = (store.revisions(run.id).at(-1) as RevisionRecord).plan;
  return `${prompt}\n\n${plannerRevisionPrompt({
    feedback: run.pendingFeedback, previous, customInstructions: run.customInstructions, visualEvidence,
  })}`;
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
    runId: run.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: run.planner.model,
    reasoningEffort: run.planner.reasoningEffort, sessionId, headSha: null, pendingTurnId: turnId,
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
  if (await sendTurn(ctx, planner, turnId,
    plannerRevisionPrompt({
      feedback, previous: null, customInstructions: ctx.run.customInstructions,
      visualEvidence: ctx.visualEvidenceEnabled !== false,
    }), 'replace')) {
    ctx.store.updateSession(planner.id, { pendingTurnId: turnId, readMarker: null });
  }
}

async function correct(ctx: PhaseContext, planner: SessionRecord, problem: PlanProblem): Promise<void> {
  const turnId = `revision-${nextRevision(ctx)}-correction`;
  if (!(await sendTurn(ctx, planner, turnId,
    plannerCorrectionPrompt(problem, ctx.run.customInstructions, ctx.visualEvidenceEnabled !== false), 'fail'))) return;
  ctx.store.atomic(() => {
    ctx.store.updateSession(planner.id, { pendingTurnId: turnId, readMarker: null });
    ctx.store.transition(ctx.run.id, planningStates, 'planning', { planCorrectionUsed: true, ...cleared });
  });
}

function accept(ctx: PhaseContext, planner: SessionRecord, plan: Plan) {
  const { run, store } = ctx;
  store.atomic(() => {
    store.appendRevision(run.id, plan);
    store.transition(run.id, planningStates, 'awaiting_approval', cleared);
    store.updateSession(planner.id, { pendingTurnId: null });
  });
}

function conclude(ctx: PhaseContext, planner: SessionRecord, text: string): Promise<void> | void {
  const parsed = parsePlan(text);
  if (parsed.ok) return accept(ctx, planner, parsed.plan);
  if (!ctx.run.planCorrectionUsed) return correct(ctx, planner, parsed.reason);
  attention(ctx, 'PLAN_INVALID', clip(parsed.summary, maxNoteLength));
}

// The turn decides before the task's state: a planner that the requester answered on GitHub can end its turn while its task
// still reads waiting. A turn that stops unfinished ends the planner like a refused effect.
async function readTurn(ctx: PhaseContext, planner: SessionRecord, turnId: string): Promise<void> {
  const { run, store, ports } = ctx;
  const observationMarker = costObservationMarker(store, planner.runId, ctx.now());
  const task = await ports.tasks.task(planner.sessionId as string);
  if (task) {
    const measured = pickUsage(task.usage, null);
    if (measured) captureCost(store, planner, measured.source, task.id, measured.usage, observationMarker);
    store.updateSession(planner.id, {
      providerState: task.state, observedAt: ctx.now(), ...(measured && { usageSource: measured.source, usage: measured.usage }),
    });
  }
  const { turn, refused } = await readSessionTurn(ctx, planner, task, () => initialPrompt(ctx));
  if (refused !== null) return giveUp(ctx, planner, refused, 'fail');
  if (turn.status === 'ended') return conclude(ctx, planner, turn.text);
  if (task && failedTasks.has(task.state)) return attention(ctx, 'PLANNING_FAILED', task.error);
  if (task?.state === 'waiting_for_user') return attention(ctx, 'PLANNER_WAITING', null);
  if (!turnStopped(ctx, planner, task, turn)) return;
  const revising = run.pendingFeedback !== null && turnId === `revision-${nextRevision(ctx)}`;
  await giveUp(ctx, planner, stoppedTurn, revising ? 'replace' : 'fail');
}

// The planner is a factory-managed cloud session on the default branch, using the run's planner model and effort. A valid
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
