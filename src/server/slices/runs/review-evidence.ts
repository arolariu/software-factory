import { isDeepStrictEqual } from 'node:util';
import Type from 'typebox';
import Value from 'typebox/value';
import { ApiFailure } from '../../core/http/problems.js';
import { publicHttpsUrl } from '../../core/provider/http.js';
import { sha256Hex } from '../../core/security/digest.js';
import { hasPendingChecks, touchesWorkflows } from './checks.js';
import { reviewPath } from './instructions/document-contracts.js';
import { bindScope } from './instructions/phase-contract.js';
import { nonBlankString, repoRelativePathSchema, shaSchema } from './instructions/primitives.js';
import { validateReviewDocument, validateReviewVerdict, verdictV2Limits, type VerdictV2 } from './instructions/verdict-v2.js';
import {
  carriesNativeReview, feedbackRows, hasNativeMarker, incompleteNativeMarker, matchesNativeReview, missingNativeFeedback, type CompletedReview,
} from './native-review.js';
import { compareTurn, stillAtHead, validPull } from './phase-handoffs.js';
import { observeChecks, type Checks } from './pull-checks.js';
import type {
  CopilotReviewFeedback, FailureIdentity, GitHubPort, PieceDecision, PieceRecord, PullInfo, ReviewCheckEvidence,
  RoundRecord, RunRecord, Verdict,
} from './types.js';

export { matchesNativeReview, nativeFeedbackBinding } from './native-review.js';

export interface CurrentReviewEvidence {
  kind: 'current';
  reviewedSha: string;
  headSha: string;
  verdict: Verdict;
  feedback: CopilotReviewFeedback[];
  checks: Checks;
  checksPending?: boolean;
  unrelated: { name: string; url: string | null }[];
  onlyUnrelatedFailures: boolean;
  digest: string;
}

type UnavailableReason = 'PULL_UNAVAILABLE' | 'VERDICT_UNAVAILABLE' | 'REVIEW_DIFF_INCOMPLETE' |
  'NATIVE_REVIEW_INCOMPLETE' | 'NATIVE_REVIEW_UNAVAILABLE' | 'CHECK_EVIDENCE_TOO_LARGE' | 'REVIEW_EVIDENCE_UNAVAILABLE';
type StaleReason = 'PULL_CHANGED' | 'REVIEW_CHANGED' | 'NATIVE_REVIEW_CHANGED';
type NotCurrent = { kind: 'stale'; reason: StaleReason } | { kind: 'unavailable'; reason: UnavailableReason };
export type ReviewEvidence = CurrentReviewEvidence | NotCurrent;
type Observation = Awaited<ReturnType<typeof observeChecks>>;
type ObservedReview = (CurrentReviewEvidence & Pick<Observation, 'held' | 'gated'>) | NotCurrent;
const unavailable = (reason: UnavailableReason): NotCurrent => ({ kind: 'unavailable', reason });
const stale = (reason: StaleReason): NotCurrent => ({ kind: 'stale', reason });
const feedbackSchema = Type.Array(Type.Object({
  source: Type.Enum(['review_body', 'inline_comment', 'pull_comment']), body: nonBlankString(4_000),
  path: Type.Optional(repoRelativePathSchema), line: Type.Optional(Type.Integer({ minimum: 1 })),
}), { maxItems: 21 });

// Ordered fields, unordered rows. Preserve multiplicity and never sort the provider's or the store's own arrays.
const canonical = (rows: readonly unknown[][]) => rows.map((row) => JSON.stringify(row)).sort();
const failedRows = (checks: readonly ReviewCheckEvidence[]) => canonical(checks.map(({ name, url, outcome, unrelated }) =>
  [name, url, outcome, unrelated?.beforeRef, unrelated?.afterRef]));

export function matchesDecisionEvidence(decision: PieceDecision, evidence: CurrentReviewEvidence): boolean {
  return decision.reviewedSha === evidence.reviewedSha && decision.branchHeadSha === evidence.headSha &&
    decision.evidenceDigest === evidence.digest && isDeepStrictEqual(failedRows(decision.failingChecks), failedRows(evidence.checks.failing));
}

const verdictRows = (verdict: VerdictV2) => [
  verdict.verdict,
  canonical(verdict.findings.map(({ severity, criterionIndex, path, line, summary, suggestion }) =>
    [severity, criterionIndex, path, line, summary, suggestion])),
  canonical(verdict.criteriaChecks.map(({ index, status, evidence }) => [index, status, evidence])),
];

export async function nativeFeedback(
  github: GitHubPort, pullNumber: number, headSha: string, round: RoundRecord, observed?: CompletedReview,
): Promise<CopilotReviewFeedback[] | NotCurrent> {
  const { apiReviewStatus, apiReviewHeadSha, apiReviewProviderRef: providerRef, apiReviewFindingCount } = round;
  if (apiReviewHeadSha !== null && apiReviewHeadSha !== headSha && !carriesNativeReview(round, headSha)) {
    return stale('NATIVE_REVIEW_CHANGED');
  }
  if (apiReviewStatus !== 'completed') {
    if (apiReviewStatus === 'pending' || hasNativeMarker(round)) return unavailable('NATIVE_REVIEW_INCOMPLETE');
    return [];
  }
  if (!apiReviewHeadSha || !providerRef || providerRef === 'pending' || !/^\S{1,200}$/.test(providerRef) ||
      apiReviewFindingCount === null || incompleteNativeMarker(round)) {
    return unavailable('NATIVE_REVIEW_INCOMPLETE');
  }
  const result = observed ?? await github.observeCopilotReview({ pullNumber, headSha: apiReviewHeadSha, providerRef });
  if (result.status === 'retry') throw new ApiFailure(result.reason, result.retryAfter);
  if (result.status !== 'completed' || !Value.Check(feedbackSchema, result.feedback) || missingNativeFeedback(result)) {
    return unavailable('NATIVE_REVIEW_UNAVAILABLE');
  }
  return matchesNativeReview(pullNumber, round, result) ? result.feedback : stale('NATIVE_REVIEW_CHANGED');
}

export async function recordedVerdict(
  github: GitHubPort, issueNumber: number, headSha: string, piece: PieceRecord, round: RoundRecord,
): Promise<VerdictV2 | NotCurrent> {
  const { verdict } = round;
  const expected = {
    pieceId: piece.pieceId, round: round.attempt, headSha: round.headSha, acceptanceCheckCount: piece.acceptanceChecks.length,
  };
  if (!verdict || Buffer.byteLength(JSON.stringify(verdict)) > verdictV2Limits.maxBlockBytes) {
    return unavailable('VERDICT_UNAVAILABLE');
  }
  const stored = validateReviewVerdict(verdict, expected);
  if (round.apiReviewStatus === 'completed' && !carriesNativeReview(round, headSha)) {
    // Native correlation independently pins the publication head. Older rounds may contain only a placeholder.
    if (stored.ok) return stored.verdict;
    if (verdict.verdict !== 'changes_requested' || verdict.schemaVersion !== undefined ||
        !Array.isArray(verdict.findings) || verdict.findings.length !== 0) {
      return unavailable('VERDICT_UNAVAILABLE');
    }
  } else {
    if (!stored.ok) return unavailable('VERDICT_UNAVAILABLE');
    const scope = bindScope({ pass: 'review_piece', issueNumber, pieceId: piece.pieceId, round: round.attempt });
    const diff = await compareTurn(github, scope, round.headSha, headSha);
    if (diff.kind === 'incomplete') return unavailable('REVIEW_DIFF_INCOMPLETE');
    if (diff.kind !== 'ok') return stale('REVIEW_CHANGED');
  }
  const text = await github.fileAt(reviewPath(issueNumber, piece.pieceId, round.attempt), headSha);
  const published = validateReviewDocument({ text, expected }, 'history');
  if (!published.ok) return unavailable('VERDICT_UNAVAILABLE');
  if (stored.ok && !isDeepStrictEqual(verdictRows(stored.verdict), verdictRows(published.verdict))) return stale('REVIEW_CHANGED');
  return published.verdict;
}

function diagnosticRows(items: readonly FailureIdentity[], includeRunId = false) {
  return canonical(items.map(({ name, appId, path, location, diagnosticDigest, checkRunId, sourceRule }) => [
    name, appId, path, location.startLine, location.endLine, location.startColumn, location.endColumn, diagnosticDigest,
    sourceRule, includeRunId ? checkRunId : null,
  ]));
}

function matchingFailures(observation: Observation, before: readonly FailureIdentity[], after: readonly FailureIdentity[]) {
  const { checks, checkRuns, statuses } = observation;
  return checks.failing.flatMap((failure) => {
    const { name } = failure;
    const jobs = checkRuns.filter((run) => run.name === name);
    const job = jobs[0];
    if (jobs.length !== 1 || !job?.appId || !job.id || job.conclusion !== 'failure' ||
        statuses.some(({ context }) => context === name)) return [];
    const previous = before.filter((item) => item.name === name);
    const current = after.filter((item) => item.name === name);
    const beforeId = previous[0]?.checkRunId;
    if (!beforeId || beforeId === job.id || previous.some((item) => item.checkRunId !== beforeId) ||
        current.some((item) => !item.sourceRule || item.checkRunId !== job.id || item.appId !== job.appId ||
          !/^[a-f0-9]{64}$/.test(item.diagnosticDigest)) ||
        !isDeepStrictEqual(diagnosticRows(previous), diagnosticRows(current))) return [];
    return [{ failure, beforeId, afterId: job.id, current }];
  });
}

// A wrapper or assertion may be unchanged while its dependencies change. Only prove conditions visible in the file itself.
function provesDiagnostic(lines: string[], finalNewline: boolean, { location, sourceRule }: FailureIdentity) {
  const { startLine, endLine, startColumn, endColumn } = location;
  if (!Number.isSafeInteger(startLine) || startLine !== endLine || startLine < 1 || startLine > lines.length) return false;
  const line = lines[startLine - 1]!;
  const validColumns = startColumn === null ? endColumn === null :
    endColumn !== null && startColumn >= 1 && startColumn <= endColumn && endColumn <= line.length;
  if (!validColumns) return false;
  if (sourceRule === 'trailing_whitespace') {
    return startColumn === null ? /[ \t]$/.test(line) : /^[ \t]+$/.test(line.slice(startColumn - 1));
  }
  return sourceRule === 'missing_final_newline' && !finalNewline && startLine === lines.length &&
    (endColumn === null || endColumn === line.length);
}

async function attributeFailures(
  github: GitHubPort, observation: Observation, startSha: string | null, headSha: string,
): Promise<readonly FailureIdentity[]> {
  if (!github.failureEvidence ||
      !observation.checkRuns.some((job) => job.status === 'completed' && job.conclusion === 'failure')) return [];
  let after: readonly FailureIdentity[] = [];
  try {
    after = await github.failureEvidence(headSha);
    if (!startSha || !Value.Check(shaSchema, startSha) || startSha === headSha || !after.length) return after;
    const pairs = matchingFailures(observation, await github.failureEvidence(startSha), after);
    if (!pairs.length || await github.compareAncestry(startSha, headSha) !== 'ahead') return after;
    // A three-dot comparison is useful only with ancestry, both rename paths and the entire file list.
    const diff = await github.compare(startSha, headSha);
    if (touchesWorkflows(diff)) return after;
    const changed = new Set(diff.files.flatMap(({ path, previousPath }) => [path, previousPath]));
    const candidates = pairs.flatMap(({ current }) => current);
    const paths = new Set(candidates.map((item) => item.path));
    if (paths.size > 10) return after;
    const verified = new Set<FailureIdentity>();
    for (const path of paths) {
      if (changed.has(path) || !Value.Check(repoRelativePathSchema, path)) continue;
      const [before, now] = await Promise.all([github.fileForScan(path, startSha), github.fileForScan(path, headSha)]);
      if (before.status === 'text' && now.status === 'text' && before.text && before.text === now.text) {
        const lines = now.text.replace(/\r?\n$/, '').split(/\r?\n/);
        const finalNewline = /[\r\n]$/.test(now.text);
        for (const item of candidates) {
          if (item.path === path && provesDiagnostic(lines, finalNewline, item)) verified.add(item);
        }
      }
    }
    for (const { failure, beforeId, afterId, current } of pairs) {
      if (current.every((item) => verified.has(item))) {
        failure.unrelated = { beforeRef: `${startSha}:${beforeId}`, afterRef: `${headSha}:${afterId}` };
      }
    }
  } catch (error) {
    // Optional proof can fail without losing the observed failure. Rate limits and lost grants still belong to the engine.
    if (!(error instanceof ApiFailure) || !['PROVIDER_ERROR', 'NOT_FOUND', 'INVALID_REQUEST'].includes(error.code)) throw error;
  }
  return after;
}

/** Collect read-only inputs. An ordinary tick can supply its just-observed PR and correlated native response. */
export async function readReviewEvidence(
  github: GitHubPort, run: RunRecord, piece: PieceRecord, round: RoundRecord, startSha: string | null,
  observed?: { pull: PullInfo; native?: CompletedReview },
): Promise<ObservedReview> {
  if (!run.pull) return unavailable('PULL_UNAVAILABLE');
  if (piece.runId !== run.id || round.runId !== run.id || piece.pieceId !== round.pieceId ||
      !['posted', 'concluded'].includes(round.state)) return stale('REVIEW_CHANGED');
  const { number, headSha } = run.pull;
  try {
    const pull = observed?.pull ?? await github.pull(number);
    if (!pull) return unavailable('PULL_UNAVAILABLE');
    if (!validPull(run, pull) || pull.headSha !== headSha) return stale('PULL_CHANGED');
    // Only the native adapter can supply a completed observation on an ordinary tick.
    if (observed && round.apiReviewStatus === 'completed' && !observed.native) return unavailable('NATIVE_REVIEW_INCOMPLETE');
    const verdict = await recordedVerdict(github, run.parentIssueNumber, headSha, piece, round);
    if ('kind' in verdict) return verdict;
    const feedback = await nativeFeedback(github, number, headSha, round, observed?.native);
    if (!Array.isArray(feedback)) return feedback;
    const observation = await observeChecks(github, headSha);
    const { checks, checkRuns, statuses, held, gated, running } = observation;
    if (checks.failing.length > 100 || checks.failing.some(({ name }) => !name.trim() || Array.from(name).length > 300)) {
      return unavailable('CHECK_EVIDENCE_TOO_LARGE');
    }
    for (const failure of checks.failing) {
      failure.url = failure.url && failure.url.length <= 2_000 ? publicHttpsUrl(failure.url) : null;
    }
    const identities = await attributeFailures(github, observation, startSha, headSha);
    if (Buffer.byteLength(JSON.stringify(checks.failing)) > 65_536) return unavailable('CHECK_EVIDENCE_TOO_LARGE');
    if (!await stillAtHead(github, run, pull)) return stale('PULL_CHANGED');
    const unrelated = checks.failing.flatMap(({ name, url, unrelated }) => unrelated ? [{ name, url }] : []);
    const onlyUnrelatedFailures = checks.state === 'failed' && unrelated.length === checks.failing.length &&
      verdict.verdict === 'approve' && feedback.length === 0;
    const digest = sha256Hex(JSON.stringify([
      run.id, piece.pieceId, number, round.attempt, round.headSha, headSha, ...verdictRows(verdict),
      round.apiReviewStatus, round.apiReviewProviderRef, round.apiReviewHeadSha, feedbackRows(feedback),
      checks.state, canonical(checkRuns.map(({ id, appId, name, status, conclusion, url }) => [id, appId, name, status, conclusion, url])),
      canonical(statuses.map(({ id, context, state, url }) => [id, context, state, url])),
      held.map(({ id }) => id).sort(), gated.map(({ id }) => id).sort(), running.map(({ id }) => id).sort(),
      failedRows(checks.failing),
      diagnosticRows(identities, true),
    ]));
    return {
      kind: 'current', reviewedSha: round.headSha, headSha, verdict, feedback, checks, held, gated,
      checksPending: hasPendingChecks(checkRuns, statuses, running.length), unrelated, onlyUnrelatedFailures, digest,
    };
  } catch (error) {
    if (error instanceof ApiFailure && error.code === 'PULL_HEAD_CHANGED') return stale('PULL_CHANGED');
    if (error instanceof ApiFailure && ['PROVIDER_ERROR', 'NOT_FOUND', 'INVALID_REQUEST'].includes(error.code)) {
      return unavailable('REVIEW_EVIDENCE_UNAVAILABLE');
    }
    throw error;
  }
}
