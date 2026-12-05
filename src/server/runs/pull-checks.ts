import { ApiFailure } from '../http/problems.js';
import { classifyChecks, gatedRunsFor, heldRunsFor, runningRunsFor, touchesWorkflows } from './checks.js';
import { proceed, refusal } from './effects-runner.js';
import type { PhaseContext } from './phase.js';
import type { EffectKind, PieceBlocker, PieceRecord, PullFile, WorkflowRunInfo } from './types.js';

export type Checks = ReturnType<typeof classifyChecks>;
export type HeldApproval = { pending: boolean; gate: Gate | null; refused: boolean };

// Rate limits and lost grants are the engine's to handle.
const engineFailures = new Set<string>(['RATE_LIMITED', 'AUTH_REQUIRED', 'ACCESS_DENIED']);
// What a piece in review may wait on the requester for on GitHub, and the note that says so.
export type Gate = 'workflow_approval' | 'deployment_approval';
export const gateNotes: Record<Gate, string> = {
  workflow_approval: 'Workflow changes need your approval on GitHub',
  deployment_approval: 'A deployment is waiting for approval on GitHub',
};
export const gates: ReadonlySet<PieceBlocker | null> = new Set<PieceBlocker | null>(['workflow_approval', 'deployment_approval']);

// Performs a piece effect and returns its ref, or null while the piece waits. A refused effect goes to `refused`, with a note
// that names the effect and the provider's code.
export async function effect(ctx: PhaseContext, piece: PieceRecord, kind: EffectKind, subject: string,
  act: () => Promise<string>, refused: (note: string) => void): Promise<string | null> {
  const result = await ctx.effects.perform(ctx, { pieceId: piece.pieceId, kind, subject }, act);
  if (result.status === 'failed') refused(refusal({ kind, subject, pieceId: piece.pieceId }, result.code));
  return proceed(ctx, result);
}

// A file listing that can't be read counts as incomplete, so the workflow guard fails closed.
async function changedFiles(ctx: PhaseContext, pullNumber: number): Promise<{ files: PullFile[]; complete: boolean }> {
  try {
    return await ctx.ports.github.pullFiles(pullNumber);
  } catch (error) {
    if (error instanceof ApiFailure && engineFailures.has(error.code)) throw error;
    return { files: [], complete: false };
  }
}

// Approves the workflow runs that GitHub holds on the current head, as the requester, each at most once. A pull request that
// changes workflows, or whose files can't all be read, leaves them to the requester instead: an approved run executes the pull
// request's own workflows. So does a refused approval. A deployment waiting on the head is only ever the requester's to approve.
export async function approveHeldRuns(ctx: PhaseContext, pieceId: string | null, pull: { number: number; headSha: string },
  held: readonly WorkflowRunInfo[], gated: readonly WorkflowRunInfo[], canWrite: () => boolean = () => true):
  Promise<HeldApproval> {
  const { github } = ctx.ports;
  const deployment: Gate | null = gated.length > 0 ? 'deployment_approval' : null;
  if (held.length === 0) return { pending: false, gate: deployment, refused: false };
  if (touchesWorkflows(await changedFiles(ctx, pull.number))) {
    return { pending: false, gate: 'workflow_approval', refused: false };
  }
  // GitHub lists the files of whatever head is current as it serves them, so the listing clears this head's runs only if
  // this is still the head. Otherwise the next tick checks the new one.
  if ((await github.pull(pull.number))?.headSha !== pull.headSha) return { pending: true, gate: null, refused: false };
  if (!canWrite()) return { pending: true, gate: null, refused: false };
  let refused = false;
  let pending = false;
  for (const { id } of held) {
    if (!canWrite()) return { pending: true, gate: null, refused };
    const subject = `approve:${id}:${pull.headSha}`;
    const result = await ctx.effects.perform(ctx, { pieceId, kind: 'approve_workflow_run', subject }, async () => {
      await github.approveWorkflowRun(id);
      return id;
    });
    if (result.status === 'failed') refused = true;
    else if (proceed(ctx, result) === null) pending = true;
  }
  return {
    pending: pending || held.length > 0,
    gate: refused ? 'workflow_approval' : deployment,
    refused,
  };
}

// Reads the checks on the pull request at its head and records them on the piece. The workflow runs that GitHub holds on that
// head are approved first, or left to the requester.
export async function readChecks(ctx: PhaseContext, piece: PieceRecord,
  pull: { number: number; headSha: string }): Promise<Checks> {
  const { run, store, ports: { github } } = ctx;
  const runs = await github.workflowRuns(pull.headSha);
  const held = heldRunsFor(runs, pull.headSha);
  const gated = gatedRunsFor(runs, pull.headSha);
  const approval = await approveHeldRuns(ctx, piece.pieceId, pull, held, gated);
  const waitFor = (gate: Gate | null, noted = true) => {
    if (gate === piece.blocker || (gate === null && !gates.has(piece.blocker))) return;
    store.atomic(() => {
      store.updatePiece(run.id, piece.pieceId, { blocker: gate });
      if (gate !== null && noted) store.addActivity(run.id, 'note', gateNotes[gate], piece.pieceId);
    });
  };
  waitFor(approval.gate, !approval.refused);
  const checks = classifyChecks({
    checkRuns: await github.checkRuns(pull.headSha), statuses: await github.statuses(pull.headSha), heldRuns: held.length,
    gatedRuns: gated.length, runningRuns: runningRunsFor(runs, pull.headSha).length,
  });
  store.updatePiece(run.id, piece.pieceId, { checks: checks.state, checksPassed: checks.passed, checksTotal: checks.total });
  return checks;
}
