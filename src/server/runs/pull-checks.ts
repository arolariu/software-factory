import { ApiFailure } from '../http/problems.js';
import { classifyFrontendRelated, classifyFrontendWorkItem, validateVisualEvidence } from '../identity/visual-evidence-policy.js';
import { classifyChecks, gatedRunsFor, heldRunsFor, runningRunsFor, touchesWorkflows } from './checks.js';
import { proceed, refusal } from './effects-runner.js';
import type { PhaseContext } from './phase.js';
import type { EffectKind, PieceBlocker, PieceRecord, PullFile, PullInfo, WorkflowRunInfo } from './types.js';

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

export const visualEvidenceAttention = 'VISUAL_EVIDENCE_INVALID';

export function holdVisualEvidence(ctx: PhaseContext, note: string): void {
  const current = ctx.store.run(ctx.run.id);
  if (!current || (current.state === 'needs_attention' && current.attentionCode === visualEvidenceAttention &&
    current.attentionNote === note)) return;
  ctx.store.atomic(() => {
    if (ctx.store.transition(ctx.run.id, ['planning', 'awaiting_approval', 'working', 'waiting_for_merge', 'ready_for_review',
      'resolving_conflicts', 'needs_attention'],
      'needs_attention', { attentionCode: visualEvidenceAttention, attentionNote: note })) {
      ctx.store.addActivity(ctx.run.id, 'note', note);
    }
  });
}

function changesUi(path: string): boolean {
  const name = path.toLowerCase();
  if (/(^|\/)(?:test|tests|__tests__|test-data|docs|documentation|fixtures?)\//.test(name) ||
    /\.(?:test|spec)\.[^.]+$/.test(name)) return false;
  if (/(^|\/)(?:views|pages|web|ui|frontend|client|components|public|assets|static)\//.test(name) &&
    /\.(?:svelte|vue|jsx|tsx|css|scss|sass|less|html|svg|[cm]?[jt]s)$/.test(name)) return true;
  if (/(^|\/)(?:server|backend|templates)\//.test(name)) return false;
  return /\.(?:svelte|vue|jsx|tsx|css|scss|sass|less)$/.test(name) ||
    /(^|\/)(?:app|application)\.[cm]?jsx?$/.test(name) ||
    /^(?:index|app)\.html$/.test(name);
}

// Provider text is read for validation only; only the policy's fixed messages enter run activity.
export async function visualEvidenceProblem(ctx: PhaseContext, pull: PullInfo, issueNumber?: number | null): Promise<string | null> {
  if (ctx.visualEvidenceEnabled === false) return null;
  const github = ctx.ports.github;
  const issue = await github.issue(ctx.run.parentIssueNumber);
  const pieceIssue = issueNumber && issueNumber !== ctx.run.parentIssueNumber ? await github.issue(issueNumber) : null;
  if (!issue || (issueNumber && issueNumber !== ctx.run.parentIssueNumber && !pieceIssue)) {
    return 'Could not read the work item for visual evidence validation. Recheck the run.';
  }
  const files = await changedFiles(ctx, pull.number);
  const current = await github.pull(pull.number);
  if (!current || current.headSha !== pull.headSha ||
    (current.state !== 'open' && !(current.state === 'closed' && current.merged && pull.merged))) {
    return 'Could not validate visual evidence against the current pull request and changed files. Recheck the run.';
  }
  const result = validateVisualEvidence(current.body ?? '', 'completion');
  const complete = files.complete || (files.files.length === 3_000 && current.changedFiles === 3_000 &&
    new Set(files.files.map(({ path }) => path)).size === 3_000);
  if (!complete) {
    return result.valid ? null :
      'Could not validate visual evidence against the current pull request and changed files. Add before and after screenshots or reduce the pull request size, then recheck.';
  }
  const piece = pieceIssue && ctx.store.pieces(ctx.run.id).find((candidate) => candidate.issueNumber === issueNumber);
  const parentApplies = piece && classifyFrontendWorkItem({
    labels: [], title: piece.title, body: piece.scope,
  }).isFrontendRelated;
  const related = classifyFrontendRelated({
    labels: [...((pieceIssue ?? issue).labels ?? []), ...(parentApplies ? issue.labels ?? [] : []), ...(current.labels ?? [])],
    changesUiUx: files.files.some(({ path, previousPath }) => changesUi(path) || (previousPath !== null && changesUi(previousPath))),
  });
  if (!related.isFrontendRelated) return null;
  return result.valid ? null : `${result.problems[0]?.message ?? 'Before and after screenshots are required.'} Update the pull request and recheck.`;
}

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
