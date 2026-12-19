import { ApiFailure } from '../../../../core/http/problems.js';
import type { ByocModule } from '../../../runners/module.js';
import type { RunStore } from '../../store/store.js';
import type { RunLoadoutRole, RunLoadoutStore } from '../../../loadouts/module.js';
import type { EffectsRunner } from '../../effects-runner.js';
import type { LocalAuthor } from '../factory-managed/context.js';
import { redactAndTruncate } from '../factory-managed/redact.js';
import type { PhaseContext } from '../../phase.js';
import type { GitHubPort, PullInfo, RunRecord, SessionRecord } from '../../types.js';

/** Default lease duration in seconds (`1,800`) for BYOC runner turn leases. */
export const BYOC_LEASE_TIMEOUT_SECS = 1_800;

const maxPersistedNoteChars = 4_000;
const maxForbiddenPathsShown = 10;
const maxForbiddenPathChars = 200;
const maxForbiddenPathsNoteChars = 1_500;

// Match the delivered bytes at a126fd19, not just a skill name that an owner can reuse.
const legacyMergerSha256 = 'a487d6577323af8d412ed77609533d849886272cd4314614aa683be0efbdcfe1';
const legacyOwnerQuestionSkills = new Map([
  ['skills/factory-planner/SKILL.md', '5d82dc86625b9ad7b4823d87b208e0a2d5f9e7d53e3f3b744a7b9f5c47538fc8'],
  ['skills/factory-reviewer/SKILL.md', '7a16e4f1748ec99ca99acf54aef9435519ab01ff5e5d22f790268602498a67c0'],
]);

export type ByocRuntimePort = Pick<
  ByocModule,
  'enqueueLease' | 'getActiveLeaseForSession' | 'revokeRunLeases' | 'listOpenQuestions'
>;

export interface InstructionPin {
  readonly digest: string;
  readonly builtinTools: readonly string[];
}

export class InvalidInstructionPin extends ApiFailure {
  readonly attentionCode = 'BYOC_LOADOUT_INVALID';
  readonly note: string;

  constructor(reason = 'The pinned loadout is unavailable.') {
    super('CAPABILITY_UNAVAILABLE');
    this.note = `${reason} Stop this run, check the default loadout in Settings and start a new run.`;
  }
}

export function resolveInstructionPin(
  loadouts: Pick<RunLoadoutStore, 'getDigest' | 'getManifest'> | undefined,
  runId: string,
  sessionRole: RunLoadoutRole,
): InstructionPin {
  const role = sessionRole === 'resolver' ? 'implementer' : sessionRole;
  const digest = loadouts?.getDigest(runId, role);
  if (!loadouts || !digest) throw new InvalidInstructionPin();
  const manifest = loadouts.getManifest(runId, role, digest);
  if (!manifest || manifest.digest !== digest || !manifest.builtinTools.includes('get_run_context')) {
    throw new InvalidInstructionPin();
  }
  if (sessionRole === 'resolver' && manifest.files.some(({ path, sha256 }) =>
    path === 'skills/factory-merger/SKILL.md' && sha256 === legacyMergerSha256)) {
    throw new InvalidInstructionPin('The pinned factory-merger skill conflicts with the merge prepared by the runner.');
  }
  if (!manifest.builtinTools.includes('ask_owner') &&
      manifest.files.some(({ path, sha256 }) => legacyOwnerQuestionSkills.get(path) === sha256)) {
    throw new InvalidInstructionPin('A pinned skill requires ask_owner, which is unavailable in this loadout.');
  }
  // Mirror factory_tools.rs: the catalogue also declares submission tools which no runner role can use.
  const builtinTools = manifest.builtinTools.filter((name) =>
    name === 'get_run_context' || name === 'ask_owner' || name === 'report_finding' ||
    (name === 'report_progress' && role === 'implementer'));
  return { digest, builtinTools };
}

export interface ByocPhaseContext {
  run: RunRecord;
  github: GitHubPort;
  byoc: ByocRuntimePort;
  instructionPin: (runId: string, role: RunLoadoutRole) => InstructionPin;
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

/** Derives the canonical BYOC branch name (`factory/issue-<N>-<runIdPrefix>`). */
export function byocBranchName(parentIssueNumber: number, runId: string): string {
  return `factory/issue-${parentIssueNumber}-${runId.slice(0, 8)}`;
}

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

/** Builds the `create_pull` effect subject for `branchName`. */
export function pullSubject(branchName: string): string {
  return `pull:${branchName}`;
}

/** Builds the Software Factory marker subject for a pull request on `branchName`. */
export function pullMarkerSubject(branchName: string): string {
  return `pull:${branchName.replaceAll('/', '-')}`;
}

/** Derives the shared `PhaseContext` for a BYOC run tick. */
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

/** Persists the latest pull-request head reference on a BYOC run. */
export function recordByocHead(ctx: ByocPhaseContext, pull: PullInfo): void {
  ctx.store.setPull(ctx.run.id, {
    number: pull.number,
    url: pull.url,
    headSha: pull.headSha,
    draft: pull.draft,
  });
}

/** Marks a BYOC `SessionRecord` inactive. */
export function retireByocSession(ctx: ByocPhaseContext, row: SessionRecord): void {
  ctx.store.updateSession(row.id, { active: false, pendingTurnId: null });
}

/** Records a structured post-turn validation failure activity event for a BYOC session. */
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
