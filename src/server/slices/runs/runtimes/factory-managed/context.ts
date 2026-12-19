import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { RunStore } from '../../store/store.js';
import type { EffectsRunner } from '../../effects-runner.js';
import type { PhaseContext } from '../../phase.js';
import type { LocalTurnRecord, PullInfo, RunRecord, SessionRecord, WorkspaceAccess, WorkspaceRecord } from '../../types.js';
import type { PullRequestHostPort } from './host-port.js';
import type { LocalSessionSupervisor } from './sessions/supervisor.js';
import { redactAndTruncate } from './redact.js';
import type { VisualEvidenceUploader } from './visual-evidence.js';
import type { DiffResult, PhaseScope } from '../../instructions/phase-contract.js';
import { checkedFiles, holdHandoff, unpublished, validPull } from '../../phase-handoffs.js';
import type { GitWorkspacePort, WorkspaceValidation } from './workspace/workspace.js';

/** Retention duration (`24` hours) for failed/diverged local workspaces before cleanup. */
export const workspaceRetentionMs = 86_400_000;
const maxPersistedNoteChars = 4_000;
const maxForbiddenPathsShown = 10;
const maxForbiddenPathChars = 200;
const maxForbiddenPathsNoteChars = 1_500;

/** Redacts secrets and clips an activity or blocker note to `maxChars`. */
export function clipNote(text: string, maxChars = maxPersistedNoteChars): string {
  const codePoints = Array.from(text);
  if (codePoints.length <= maxChars) return text;
  if (maxChars <= 1) return codePoints.slice(0, maxChars).join('');
  return `${codePoints.slice(0, maxChars - 1).join('')}…`;
}

/** Formats an actionable note naming forbidden or escaping paths modified by a session. */
export function formatForbiddenPathsNote(code: string, paths: readonly string[]): string {
  const shown = paths.slice(0, maxForbiddenPathsShown).map((path) => clipNote(path, maxForbiddenPathChars));
  const remaining = paths.length - shown.length;
  const suffix = remaining > 0 ? ` (+${remaining} more)` : '';
  const body = `${code}: ${shown.join(', ')}${suffix}`;
  if (Array.from(body).length <= maxForbiddenPathsNoteChars) return body;
  const prefix = `${code}: `;
  const available = maxForbiddenPathsNoteChars - Array.from(prefix).length - Array.from(suffix).length;
  if (available <= 0) return clipNote(body, maxForbiddenPathsNoteChars);
  return `${prefix}${clipNote(shown.join(', '), available)}${suffix}`;
}

export interface LocalAuthor {
  name: string;
  email: string;
}

export interface LocalPhaseContext {
  run: RunRecord;
  host: PullRequestHostPort;
  workspace: GitWorkspacePort;
  supervisor: LocalSessionSupervisor;
  store: RunStore;
  effects: EffectsRunner;
  phaseCtx: PhaseContext;
  visualUploader: VisualEvidenceUploader | null;
  workspacesRoot: string;
  remoteUrl: string | null;
  gitAuth: () => Promise<WorkspaceAccess>;
  copilotToken: () => Promise<string>;
  author: LocalAuthor;
  now: () => number;
  newId: () => string;
  signal?: AbortSignal | undefined;
  visualEvidenceEnabled?: boolean | undefined;
}

/** Resolves a stored workspace path safely inside `workspacesRoot`. */
export function resolveWorkspacePath(
  ctx: Pick<LocalPhaseContext, 'workspacesRoot'>,
  relativePath: string,
): string {
  const root = resolve(ctx.workspacesRoot);
  const target = resolve(root, relativePath);
  const rel = relative(root, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`WORKSPACE_ESCAPE: Workspace path "${relativePath}" escapes workspaces root.`);
  }
  return target;
}

/** Derives the shared `PhaseContext` with current `visualEvidenceEnabled` state. */
export function effectivePhaseCtx(ctx: LocalPhaseContext): PhaseContext {
  const latestRun = ctx.store.run(ctx.run.id) as RunRecord;
  const visualEvidenceEnabled = ctx.visualEvidenceEnabled ?? ctx.phaseCtx.visualEvidenceEnabled;
  const signal = ctx.signal ?? ctx.phaseCtx.signal;
  return {
    ...ctx.phaseCtx,
    run: latestRun,
    signal,
    ...(visualEvidenceEnabled !== undefined && { visualEvidenceEnabled }),
  };
}

/** Marks a run workspace `retained` for debugging or cleans it up immediately. */
export async function retainOrCleanupWorkspace(
  ctx: LocalPhaseContext,
  mode: 'cleanup' | 'retain',
): Promise<void> {
  const ws = ctx.store.workspace(ctx.run.id);
  if (ws === undefined || ws.state === 'cleaned') return;
  if (mode === 'cleanup') {
    const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
    ctx.store.updateWorkspace(ctx.run.id, { state: 'retained', retainUntil: ctx.now() });
    try {
      await ctx.workspace.cleanup(wsPath);
      ctx.store.updateWorkspace(ctx.run.id, { state: 'cleaned', retainUntil: null });
    } catch {
      // Leave the workspace retained with retainUntil <= now() so expiredWorkspaces() retries cleanup.
    }
    return;
  }
  ctx.store.updateWorkspace(ctx.run.id, {
    state: 'retained',
    retainUntil: ctx.now() + workspaceRetentionMs,
  });
}

/** Updates the run pull-request reference to the latest pushed local head. */
export function recordLocalHead(ctx: LocalPhaseContext, pull: PullInfo): void {
  ctx.store.setPull(ctx.run.id, {
    number: pull.number,
    url: pull.url,
    headSha: pull.headSha,
    draft: pull.draft,
  });
}

/** Marks a local factory-managed `SessionRecord` inactive and records telemetry. */
export function retireLocalSession(ctx: LocalPhaseContext, row: SessionRecord): void {
  ctx.store.updateSession(row.id, { active: false, pendingTurnId: null });
}

/** Check the immutable candidate again on restart; the working tree is not proof of what would be pushed. */
export async function checkCommit(
  ctx: LocalPhaseContext, wsPath: string, scope: PhaseScope, start: string, head: string,
): Promise<DiffResult> {
  if (!await ctx.workspace.isAncestor(wsPath, start, head, ctx.signal)) return { kind: 'incomplete' };
  return checkedFiles(scope, await ctx.workspace.diffFiles(wsPath, start, head, ctx.signal));
}

/** Reset only the private clone and only when publication has not been attempted. */
export async function rejectLocalScope(
  ctx: LocalPhaseContext, ws: WorkspaceRecord, row: SessionRecord, turn: LocalTurnRecord,
  result: DiffResult | Extract<WorkspaceValidation, { ok: false }>, attempt?: number,
): Promise<void> {
  const phase = effectivePhaseCtx(ctx);
  const { store, run } = phase;
  const headSha = store.localTurn(row.id)?.resultSha ?? turn.baseSha;
  const subject = commitSubject(ws.branchName, headSha);
  const pushed = ctx.effects.confirmedAt(phase, 'push_branch', subject) !== null && headSha !== turn.baseSha;
  if (!pushed) {
    if (headSha !== turn.baseSha && ctx.effects.hasUncertainWrite(run.id)) return;
    await ctx.workspace.resetToHead(resolveWorkspacePath(ctx, ws.workspacePath), turn.baseSha, ctx.signal);
  }
  store.atomic(() => {
    recordPostTurnValidationFailure(ctx, row.id, {
      code: 'code' in result ? result.code : 'PHASE_SCOPE_INVALID',
      summary: 'The changes exceeded the assigned phase or could not be verified.',
    });
    store.updateWorkspace(run.id, {
      headSha: pushed ? headSha : turn.baseSha, state: 'retained', retainUntil: ctx.now() + workspaceRetentionMs,
    });
    holdHandoff(phase, 'code' in result ? { kind: 'outside', paths: result.paths } : result, {
      pass: turn.passKind, row, branchName: ws.branchName, headSha, baseSha: ws.baseSha, startSha: turn.baseSha,
      ...(!pushed && { cause: unpublished }), ...(attempt !== undefined && { attempt }),
    });
  });
}

export function publicationBaseCurrent(
  ctx: LocalPhaseContext, ws: WorkspaceRecord, pull: PullInfo, row: SessionRecord, turn: LocalTurnRecord, attempt?: number,
): boolean {
  if (pull.headSha === turn.baseSha) return true;
  const phase = effectivePhaseCtx(ctx);
  if (turn.resultSha === pull.headSha && ctx.effects.attempted(phase, 'push_branch', commitSubject(ws.branchName, pull.headSha))) {
    return true;
  }
  holdHandoff(phase, { kind: 'incomplete' }, {
    pass: turn.passKind, row, pull, startSha: turn.baseSha, ...(attempt !== undefined && { attempt }),
  });
  return false;
}

export async function observedPush(
  ctx: LocalPhaseContext, pull: PullInfo, row: SessionRecord, turn: LocalTurnRecord, resultSha: string, attempt?: number,
): Promise<PullInfo | null> {
  const current = await ctx.host.pull(pull.number);
  if (current && validPull(ctx.run, current) && current.headRef === pull.headRef && current.headSha === resultSha) return current;
  holdHandoff(effectivePhaseCtx(ctx), { kind: 'incomplete' }, {
    pass: turn.passKind, row, pull: { ...pull, headSha: current?.headSha ?? resultSha },
    startSha: turn.baseSha, ...(attempt !== undefined && { attempt }),
  });
  return null;
}

/** Records post-turn validation failure details on `run_local_turns` and activity. */
export function recordPostTurnValidationFailure(
  ctx: LocalPhaseContext,
  sessionRowId: string,
  input: { code: string; summary: string; detail?: string | null },
): void {
  const at = ctx.now();
  const safeSummary = redactAndTruncate(input.summary, { maxChars: 500 }).text;
  const safeShortSummary = redactAndTruncate(input.summary, { maxChars: 240 }).text;
  const safeDetail = input.detail ? redactAndTruncate(input.detail).text : null;
  ctx.store.atomic(() => {
    ctx.store.updateLocalTurn(sessionRowId, {
      failureCategory: 'validation',
      errorCode: input.code,
      errorNote: safeSummary,
      errorDetail: safeDetail,
      heartbeatAt: at,
    });
    if (ctx.phaseCtx.activityIngest) {
      const sessionRow = ctx.store.sessions(ctx.run.id).find((s) => s.id === sessionRowId);
      ctx.phaseCtx.activityIngest.record({
        runId: ctx.run.id,
        pieceId: sessionRow?.pieceId ?? null,
        sessionRowId,
        runtimeSource: 'factory_managed',
        eventId: `validation:${sessionRowId}:${input.code}:${at}`,
        sdkType: 'supervisor.validation_error',
        category: 'error',
        level: 1,
        status: 'failed',
        title: safeShortSummary,
        payload: {
          failureCategory: 'validation',
          errorCode: input.code,
          summary: safeShortSummary,
          ...(safeDetail !== null ? { detail: safeDetail } : {}),
        },
        occurredAt: at,
      });
    } else {
      ctx.store.appendLocalSessionEvent({
        runId: ctx.run.id,
        sessionRowId,
        kind: 'error',
        payload: {
          failureCategory: 'validation',
          errorCode: input.code,
          summary: safeShortSummary,
          ...(safeDetail !== null ? { detail: safeDetail } : {}),
        },
        occurredAt: at,
      });
    }
  });
}

/** Builds the `push_branch` effect subject for `branchName` and `commitSha`. */
export function commitSubject(branchName: string, commitSha: string): string {
  return `push:${branchName}:${commitSha}`;
}

export { pullSubject, pullMarkerSubject } from '../../phase-handoffs.js';
