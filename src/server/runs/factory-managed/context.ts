import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { RunStore } from '../../persistence/run-store.js';
import type { EffectsRunner } from '../effects-runner.js';
import type { PhaseContext } from '../phase.js';
import type { PullInfo, RunRecord, SessionRecord } from '../types.js';
import type { GitAuth } from './git-exec.js';
import type { PullRequestHostPort } from './host-port.js';
import type { LocalSessionSupervisor } from './local-sessions.js';
import { redactAndTruncate } from './redact.js';
import type { VisualEvidenceUploader } from './visual-evidence.js';
import type { GitWorkspacePort } from './workspace.js';

export const workspaceRetentionMs = 86_400_000;
const maxPersistedNoteChars = 4_000;
const maxForbiddenPathsShown = 10;
const maxForbiddenPathChars = 200;
const maxForbiddenPathsNoteChars = 1_500;

export function clipNote(text: string, maxChars = maxPersistedNoteChars): string {
  const codePoints = Array.from(text);
  if (codePoints.length <= maxChars) return text;
  if (maxChars <= 1) return codePoints.slice(0, maxChars).join('');
  return `${codePoints.slice(0, maxChars - 1).join('')}…`;
}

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
  remoteUrl: string;
  gitAuth: () => Promise<GitAuth>;
  copilotToken: () => Promise<string>;
  author: LocalAuthor;
  now: () => number;
  newId: () => string;
  signal?: AbortSignal | undefined;
  visualEvidenceEnabled?: boolean | undefined;
}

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

export function recordLocalHead(ctx: LocalPhaseContext, pull: PullInfo): void {
  ctx.store.setPull(ctx.run.id, {
    number: pull.number,
    url: pull.url,
    headSha: pull.headSha,
    draft: pull.draft,
  });
}

export function retireLocalSession(ctx: LocalPhaseContext, row: SessionRecord): void {
  ctx.store.updateSession(row.id, { active: false, pendingTurnId: null });
}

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

export function commitSubject(branchName: string, commitSha: string): string {
  return `push:${branchName}:${commitSha}`;
}

export function pullSubject(branchName: string): string {
  return `pull:${branchName}`;
}

// marker() requires opaqueIdSegment characters (no '/'), so replace '/' when embedding the pull marker in PR bodies.
export function pullMarkerSubject(branchName: string): string {
  return `pull:${branchName.replaceAll('/', '-')}`;
}
