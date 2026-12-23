import { isDeepStrictEqual } from 'node:util';
import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../shared/core/schemas.js';
import type { RunBranchSnapshot } from '../../../shared/slices/artifacts/branch-metadata.js';
import { recordSafeFailure } from '../../core/telemetry/errors.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { MAX_STORED_DOCUMENT_CHARS } from './constants.js';
import { planDocumentV2Schema, planV2Limits } from './instructions/plan-v2.js';
import { nonBlankString, pieceIdSchema } from './instructions/primitives.js';
import { classifyFrontendWorkItem } from './instructions/visual-evidence-policy.js';
import { sanitizePlan, sanitizeText } from './snapshot-codec.js';
import type { RunStore } from './store/store.js';
import type { Plan, Verdict } from './types.js';

const legacyPlanV1Schema = strictObject({
  summary: nonBlankString(planV2Limits.maxSummaryChars),
  pieces: Type.Array(
    strictObject({
      id: pieceIdSchema,
      title: nonBlankString(planV2Limits.maxPieceTitleChars),
      scope: nonBlankString(planV2Limits.maxPieceScopeChars),
      acceptanceChecks: Type.Array(nonBlankString(planV2Limits.maxAcceptanceCheckChars), {
        minItems: planV2Limits.minAcceptanceChecks,
        maxItems: planV2Limits.maxAcceptanceChecks,
      }),
      dependsOn: Type.Array(pieceIdSchema, {
        minItems: 0,
        maxItems: planV2Limits.maxDependsOn,
      }),
    }),
    { minItems: planV2Limits.minPieces, maxItems: planV2Limits.maxPieces },
  ),
});
export type LegacyPlan = Static<typeof legacyPlanV1Schema>;
/** A plan from an artifact branch: v2, v1, or shortened to keep a large snapshot within its limit. */
export type PublishedPlan = RunBranchSnapshot['revisions'][number]['plan'];
/** A verdict written before v2, or shortened to keep a large snapshot within its limit. */
export type LegacyVerdict = Pick<Verdict, 'verdict' | 'findings'> & Partial<Verdict>;

const fits = (value: unknown) => JSON.stringify(value).length <= MAX_STORED_DOCUMENT_CHARS;
/** Another installation rejects a whole snapshot if one of its plans is too large once neutralized. */
const fitsElsewhere = (plan: PublishedPlan) => fits(sanitizePlan(plan));

// How much approved text the added fields repeat, longest first. A large plan has no room for every copy.
const copyLimits = [
  { checks: planV2Limits.maxVerificationSteps, goalChars: planV2Limits.maxGoalChars },
  { checks: 1, goalChars: planV2Limits.maxGoalChars },
  { checks: 1, goalChars: 200 },
];

/** Copies approved text so that the copy stays within `maxChars` even after another installation neutralizes it. */
function copyText(text: string, maxChars: number): string {
  const neutralized = sanitizeText(text, Infinity);
  if (neutralized.length <= maxChars) return neutralized;
  // Half an emoji is a lone surrogate, and half of `@\u200b` or `&lt;!--` would be neutralized, and so grow, again.
  return neutralized.slice(0, maxChars).replace(/(?:[\uD800-\uDBFF]|@|&(?:l(?:t(?:;(?:!-?)?)?)?)?)$/, '');
}

const verificationStep = nonBlankString(planV2Limits.maxVerificationChars);

/** Repeats the first checks that stay within their limit when neutralized, or else a shorter copy of the first one. */
function copyChecks(acceptanceChecks: string[], count: number): string[] {
  const copies = acceptanceChecks.filter((check) => Value.Check(verificationStep, sanitizeText(check, Infinity)));
  return copies.length > 0
    ? copies.slice(0, count)
    : acceptanceChecks.slice(0, 1).map((check) => copyText(check, planV2Limits.maxVerificationChars));
}

/** Adds only the v2 fields a plan lacks, without claiming the original plan recorded them. */
function withMissingFields(plan: PublishedPlan, issueNumber: number, { checks, goalChars } = copyLimits[0]!): Plan {
  return {
    goal: copyText(plan.summary, goalChars),
    nonGoals: ['Anything outside the approved pieces.'],
    constraints: [],
    risks: [{
      risk: 'The original plan did not record risks.',
      mitigation: 'Check each piece against its acceptance checks.',
    }],
    ...plan,
    schemaVersion: 2,
    issueNumber,
    pieces: plan.pieces.map((piece) => ({
      // A v1 plan never had paths, so any path is allowed.
      targetPaths: ['**'],
      verification: copyChecks(piece.acceptanceChecks, checks),
      visualEvidenceRequired: classifyFrontendWorkItem({
        labels: [],
        title: piece.title,
        body: piece.scope,
      }).isFrontendRelated,
      ...piece,
    })),
  };
}

/** Returns a strict v2 plan from a v1 or v2 plan, or `null` when the plan is neither or is too large to convert. */
export function upgradePlan(plan: unknown, issueNumber: number): Plan | null {
  if (Value.Check(planDocumentV2Schema, plan)) return plan;
  if (!Value.Check(legacyPlanV1Schema, plan)) return null;
  // If the other installation rejects even the original plan, a shorter copy would not help it.
  const mustFitElsewhere = fitsElsewhere(plan);
  const upgraded = copyLimits.map((limits) => withMissingFields(plan, issueNumber, limits))
    .find((candidate) => fits(candidate) && (!mustFitElsewhere || fitsElsewhere(candidate)));
  return Value.Check(planDocumentV2Schema, upgraded) ? upgraded : null;
}

/** Whether filling the plan added a field, rather than the plan having each one but breaking a limit. */
function lacksFields(plan: PublishedPlan, filled: Plan): boolean {
  const missing = (from: object, all: object) => Object.keys(all).some((key) => !Object.hasOwn(from, key));
  return missing(plan, filled) || plan.pieces.some((piece, i) => missing(piece, filled.pieces[i]!));
}

/**
 * Reads any plan another device can publish. A v2 plan that lacks fields gets them, so it can be shown but never run.
 * A plan too large to fill stays as it is.
 */
export function fillPlan(plan: PublishedPlan, issueNumber: number): Plan {
  const upgraded = upgradePlan(plan, issueNumber);
  if (upgraded) return upgraded;
  const filled = withMissingFields(plan, issueNumber);
  // The owner approved values that are missing here. Without paths the plan fails the strict schema, so its run stops at
  // PLAN_INCOMPATIBLE. The second check catches a v2 plan that lacks even its version.
  if ((plan.schemaVersion === 2 && lacksFields(plan, filled)) || Value.Check(planDocumentV2Schema, filled)) {
    for (const piece of filled.pieces) piece.targetPaths = [];
  }
  return fits(filled) ? filled : plan as Plan;
}

/** Fills the provenance an older verdict lacks. Its criteria stay empty, because no check results were recorded. */
export function upgradeVerdict(
  verdict: Verdict | LegacyVerdict,
  { pieceId, round, headSha }: { pieceId: string; round: number; headSha: string },
): Verdict {
  const upgraded: Verdict = { schemaVersion: 2, pieceId, round, headSha, criteriaChecks: [], ...verdict };
  return fits(upgraded) ? upgraded : verdict as Verdict;
}

function resumeIncompatibleRun(store: RunStore, runId: string, now: () => number): boolean {
  const run = store.run(runId);
  if (run?.syncMode !== 'owned' || run.workMode !== 'github_managed' ||
    run.state !== 'needs_attention' || run.attentionCode !== 'PLAN_INCOMPATIBLE') return false;
  const approved = store.revisions(runId).find(({ decision }) => decision === 'approve')?.plan;
  const planned = new Set(upgradePlan(approved, run.parentIssueNumber)?.pieces.map(({ id }) => id));
  const pieces = store.pieces(runId);
  if (pieces.length === 0 || !pieces.every(({ pieceId }) => planned.has(pieceId))) return false;
  store.transition(runId, ['needs_attention'], 'working', { attentionCode: null, attentionNote: null });
  store.addActivity(runId, 'note', 'Resumed legacy plan run');
  store.schedule(runId, now());
  return true;
}

function upgradeRun(store: RunStore, runId: string, now: () => number) {
  const issueNumber = store.run(runId)!.parentIssueNumber;
  let plans = 0;
  let verdicts = 0;
  let planKept = false;
  for (const { revision, plan } of store.revisions(runId)) {
    const upgraded = upgradePlan(plan, issueNumber);
    if (!upgraded && plan.schemaVersion !== 2) planKept = true;
    if (!upgraded || isDeepStrictEqual(upgraded, plan)) continue;
    store.replacePlan(runId, revision, upgraded);
    plans += 1;
  }
  const rounds = store.pieces(runId).flatMap(({ pieceId }) => store.rounds(runId, pieceId));
  for (const { pieceId, attempt, headSha, verdict } of rounds) {
    const upgraded = verdict && upgradeVerdict(verdict, { pieceId, round: attempt, headSha });
    if (isDeepStrictEqual(upgraded, verdict)) continue;
    store.replaceVerdict(runId, pieceId, attempt, upgraded!);
    verdicts += 1;
  }
  const resumed = resumeIncompatibleRun(store, runId, now);
  // Resuming already raised the version. One increase makes the startup backfill publish the upgraded snapshot.
  if (!resumed && plans + verdicts > 0) store.bumpSnapshotVersion(runId);
  return { plans, verdicts, resumed: Number(resumed), planKept };
}

/**
 * Rewrites every stored v1 plan and pre-v2 verdict in the current format, and resumes runs that were held only because
 * of theirs. Each run has its own transaction, so one failure leaves that run unchanged for the next start.
 */
export function upgradeStoredRuns(
  store: RunStore,
  now: () => number,
  onResumed?: (runId: string) => void,
): { plans: number; verdicts: number; resumed: number } {
  const total = { plans: 0, verdicts: 0, resumed: 0 };
  for (const runId of store.runsToUpgrade()) {
    let upgraded: ReturnType<typeof upgradeRun>;
    try {
      upgraded = store.atomic(() => upgradeRun(store, runId, now));
    } catch (error) {
      recordSafeFailure(error, 'warn', { 'error.code': 'RUN_UPGRADE_FAILED', 'run.id': runId });
      continue;
    }
    if (upgraded.planKept) logEvent('warn', 'RUN_PLAN_NOT_UPGRADED', { 'run.id': runId });
    total.plans += upgraded.plans;
    total.verdicts += upgraded.verdicts;
    total.resumed += upgraded.resumed;
    if (!upgraded.resumed) continue;
    try {
      onResumed?.(runId);
    } catch (error) {
      // The upgrade is already committed, so only the announcement is lost.
      recordSafeFailure(error, 'warn', { 'error.code': 'RUN_RESUME_NOTIFY_FAILED', 'run.id': runId });
    }
  }
  if (total.plans) logEvent('info', 'RUN_PLANS_UPGRADED', { count: total.plans });
  if (total.verdicts) logEvent('info', 'RUN_VERDICTS_UPGRADED', { count: total.verdicts });
  if (total.resumed) logEvent('info', 'RUNS_RESUMED_AFTER_UPGRADE', { count: total.resumed });
  return total;
}
