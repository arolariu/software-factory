import type { ByocLeaseRole } from '../../byoc/leases.js';
import type { ByocModule } from '../../byoc/module.js';
import type { RunLoadoutRole } from '../../capabilities/run-loadouts.js';
import type { RunStore } from '../../persistence/run-store.js';
import type { EffectsRunner } from '../effects-runner.js';
import type { LocalAuthor } from '../factory-managed/context.js';
import { redactAndTruncate } from '../factory-managed/redact.js';
import type { PhaseContext } from '../phase.js';
import type { GitHubPort, PullInfo, RunRecord, SessionRecord } from '../types.js';

export const BYOC_LEASE_TIMEOUT_SECS = 1_800;

const maxPersistedNoteChars = 4_000;
const maxForbiddenPathsShown = 10;
const maxForbiddenPathChars = 200;
const maxForbiddenPathsNoteChars = 1_500;

export type ByocRuntimePort = Pick<
  ByocModule,
  'enqueueLease' | 'getActiveLeaseForSession' | 'revokeRunLeases' | 'listOpenQuestions'
>;

export interface ByocPhaseContext {
  run: RunRecord;
  github: GitHubPort;
  byoc: ByocRuntimePort;
  loadoutDigest: (runId: string, role: RunLoadoutRole) => string;
  store: RunStore;
  effects: EffectsRunner;
  phaseCtx: PhaseContext;
  remoteUrl: string;
  author: LocalAuthor;
  now: () => number;
  newId: () => string;
  signal?: AbortSignal | undefined;
  timeoutSecs?: number | undefined;
}

export function byocBranchName(parentIssueNumber: number, runId: string): string {
  return `factory/issue-${parentIssueNumber}-${runId.slice(0, 8)}`;
}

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

export function pullSubject(branchName: string): string {
  return `pull:${branchName}`;
}

export function pullMarkerSubject(branchName: string): string {
  return `pull:${branchName.replaceAll('/', '-')}`;
}

export function effectiveByocPhaseCtx(ctx: ByocPhaseContext): PhaseContext {
  const latestRun = ctx.store.run(ctx.run.id) as RunRecord;
  const signal = ctx.signal ?? ctx.phaseCtx.signal;
  return {
    ...ctx.phaseCtx,
    run: latestRun,
    signal,
    visualEvidenceEnabled: false,
  };
}

export function recordByocHead(ctx: ByocPhaseContext, pull: PullInfo): void {
  ctx.store.setPull(ctx.run.id, {
    number: pull.number,
    url: pull.url,
    headSha: pull.headSha,
    draft: pull.draft,
  });
}

export function retireByocSession(ctx: ByocPhaseContext, row: SessionRecord): void {
  ctx.store.updateSession(row.id, { active: false, pendingTurnId: null });
}

export function recordByocValidationFailure(
  ctx: ByocPhaseContext,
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
        runtimeSource: 'byoc',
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

export function appendByocToolGuidance(
  prompt: string,
  role: ByocLeaseRole,
  allowedWritePrefixes?: readonly string[],
): string {
  const lines = [
    '',
    '## BYOC Runner Environment & Built-in Tools',
    '- You are executing inside an isolated container managed by a paired BYOC runner. The runner handles committing and pushing your changes when you finish; do not run `git push` or modify `.git/` or `.github/workflows/`.',
    '- Built-in Factory tools available to you:',
    '  - `get_run_context`: inspect structured run metadata and current state.',
    '  - `ask_owner`: pause and ask the owner a clarifying question when blocked on a decision.',
    ...(role === 'implementer' || role === 'resolver'
      ? ['  - `report_progress`: report a short progress update to the run activity timeline.']
      : []),
    '  - `report_finding`: record a notable repository finding during this pass.',
  ];
  if (allowedWritePrefixes && allowedWritePrefixes.length > 0) {
    lines.push(`- Write restriction: ONLY create, edit, or delete files inside ${allowedWritePrefixes.map((p) => `\`${p}\``).join(', ')}. Any change outside those paths will be rejected.`);
  }
  return `${prompt}\n${lines.join('\n')}`;
}
