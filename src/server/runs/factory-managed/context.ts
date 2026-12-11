import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { RunStore } from '../../persistence/run-store.js';
import type { EffectsRunner } from '../effects-runner.js';
import type { PhaseContext } from '../phase.js';
import type { PullInfo, RunRecord, SessionRecord } from '../types.js';
import type { GitAuth } from './git-exec.js';
import type { PullRequestHostPort } from './host-port.js';
import type { LocalSessionSupervisor } from './local-sessions.js';
import type { VisualEvidenceUploader } from './visual-evidence.js';
import type { GitWorkspacePort } from './workspace.js';

export const workspaceRetentionMs = 86_400_000;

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
    await ctx.workspace.cleanup(resolveWorkspacePath(ctx, ws.workspacePath));
    ctx.store.updateWorkspace(ctx.run.id, { state: 'cleaned', retainUntil: null });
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
