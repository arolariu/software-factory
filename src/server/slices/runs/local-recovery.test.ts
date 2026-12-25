import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalHistory, LocalRunArchive } from '../../../shared/slices/artifacts/local-records.js';
import { sha256Hex } from '../../core/security/digest.js';
import * as logger from '../../core/telemetry/logger.js';
import { planV2Example } from './instructions/plan-v2.js';
import { marker } from './instructions/shared-instructions.js';
import { buildLocalCheckpoint, historyEntry, parseHistoryEntry } from './local-checkpoint.js';
import {
  localGitHost, localPull, localReviewFixture, localRunFixture, planDocuments,
} from './local-checkpoint.test-helper.js';
import { verifyLocalRecovery } from './local-recovery.js';

type Host = Parameters<typeof verifyLocalRecovery>[0];
type Effect = LocalRunArchive['snapshot']['effects'][number];
type ReviewFixture = ReturnType<typeof localReviewFixture>;

const other = 'f'.repeat(40);
const mergeSha = '5'.repeat(40);

afterEach(() => { vi.restoreAllMocks(); });

/** Expects a refusal that answers as before and logs `reason` once. */
async function expectRefused(host: Host, archive: LocalRunArchive, reason: string) {
  const log = vi.spyOn(logger, 'logEvent');
  log.mockClear();
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  expect(log.mock.calls).toEqual([['warn', 'RUN_RECOVERY_REFUSED', { 'run.id': archive.snapshot.runId, 'reason.code': reason }]]);
}

/** Returns `host`, except that `from` does not follow `to`. */
function diverging(host: Host, from: string, to: string): Host {
  return { ...host, compareAncestry: async (a, b) => a === from && b === to ? 'diverged' : host.compareAncestry(a, b) };
}

/** Returns `host` with the run branch at `sha`, or without it. */
function withRunBranch(host: Host, sha: string | null): Host {
  return { ...host, branch: async (ref) => ref === 'main' ? host.branch(ref) : sha === null ? null : { sha } };
}

/** Replaces the history of `archive` as its writer would have exported it, with `edit` applied to its records. */
function rewriteHistory(archive: LocalRunArchive, edit: (records: LocalHistory[]) => LocalHistory[]): void {
  const { snapshot } = archive;
  archive.history = edit(archive.history.map((entry) => parseHistoryEntry(snapshot.runId, entry))).map(historyEntry);
  snapshot.history = archive.history
    .map(({ path, bytes }) => ({ path, digest: createHash('sha256').update(bytes).digest('hex') }))
    .sort((a, b) => a.path < b.path ? -1 : 1);
  snapshot.historyDigest = sha256Hex(JSON.stringify(snapshot.history));
}

function effectOf(archive: LocalRunArchive, kind: Effect['kind'], subject: string, state: Effect['state'] = 'uncertain'): Effect {
  const { createdAt, updatedAt } = archive.snapshot;
  return { id: 'write', kind, state, subject, pieceId: null, providerRef: null, problemCode: null, attempts: 1,
    reservedAt: createdAt, updatedAt };
}

/** A run exported before it had a plan or a run branch. */
function prePlanFixture() {
  const { input } = localRunFixture();
  const { summary: snapshot, history } = buildLocalCheckpoint(input());
  const archive: LocalRunArchive = { snapshot, history, pull: null, blobSha: 'd'.repeat(40), headSha: 'e'.repeat(40) };
  return { archive, host: localGitHost({ baseSha: snapshot.baseSha, runSha: null, files: new Map() }) };
}

/** A run that waits for the decision on its first plan, committed at `headSha` below the pull request at `documentSha`. */
function planFixture() {
  const { store, runId, headSha, input } = localRunFixture();
  const plan = planV2Example(42);
  const documentSha = 'c'.repeat(40);
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  store.setPull(runId, { number: 1, url: `/runs/${runId}`, headSha: documentSha });
  store.transition(runId, ['planning'], 'awaiting_approval');
  const { summary: snapshot, history } = buildLocalCheckpoint(input());
  const archive: LocalRunArchive = { snapshot, history, blobSha: 'e'.repeat(40), headSha: 'd'.repeat(40),
    pull: localPull(snapshot, documentSha) };
  const files = new Map(planDocuments(plan));
  return { archive, files, plan, headSha, documentSha,
    host: localGitHost({ baseSha: snapshot.baseSha, runSha: documentSha, files }) };
}

/** Makes the run of `fixture` ready for review: finished pieces and a conflict check of the exact pair of tips. */
function readyForReview({ archive, documentSha }: ReviewFixture) {
  const { snapshot } = archive;
  snapshot.status.state = 'ready_for_review';
  snapshot.pieces[0]!.state = 'ready';
  snapshot.pieces[1]!.state = 'skipped';
  Object.assign(archive.pull!, { reviewedBase: snapshot.baseSha, reviewedHead: documentSha });
  snapshot.conflictStage = { outcome: 'skipped', attempts: 0, maxAttempts: 3, expectedBaseSha: snapshot.baseSha,
    expectedHeadSha: documentSha, startedAt: snapshot.createdAt, deadlineAt: snapshot.updatedAt,
    updatedAt: snapshot.updatedAt, problemCode: null };
}

/** Moves the pull request of `fixture` to a new head on top of the review, so that review and pull head differ. */
function movePullHead({ archive }: ReviewFixture, host: Host, sha: string): Host {
  archive.pull!.headSha = sha;
  archive.snapshot.status.pull!.headSha = sha;
  return withRunBranch(host, sha);
}

describe('verifyLocalRecovery', () => {
  it('can recover a pre-plan checkpoint only before a run branch exists and never as approved work', async () => {
    const { input } = localRunFixture();
    const { summary: snapshot, history } = buildLocalCheckpoint(input());
    const archive = { snapshot, history, pull: null, blobSha: 'd'.repeat(40), headSha: 'e'.repeat(40) };
    const { host } = localReviewFixture();
    const original = { ...host, branch: async (ref: string) => ref === 'main' ? { sha: snapshot.baseSha } : null };
    expect((await verifyLocalRecovery(original, archive)).local).toMatchObject({ runSha: null, planRevision: null });
    await expectRefused(host, archive, 'RUN_BRANCH_WITHOUT_PULL');
    await expectRefused({ ...host, branch: async () => null }, archive, 'TARGET_BRANCH_MISSING');
    snapshot.status.state = 'working';
    await expectRefused(original, archive, 'PLAN_NOT_APPROVED');
  });

  it('does not transfer a merge receipt pointing at an ancestor that never included the reviewed result', async () => {
    const { archive, host, documentSha } = localReviewFixture();
    const { snapshot, pull } = archive;
    const target = 'f'.repeat(40);
    const mergedSha = 'e'.repeat(40);
    Object.assign(pull!, { state: 'merged', reviewedHead: documentSha, reviewedBase: snapshot.baseSha, mergedSha });
    const branch = async (ref: string) => ref === 'main' ? { sha: target } : null;
    const compareAncestry = async (from: string, to: string) =>
      from === documentSha && to === mergedSha ? 'diverged' as const : host.compareAncestry(from, to);
    await expectRefused({ ...host, branch, compareAncestry }, archive, 'PULL_HEAD_NOT_IN_MERGE');
    expect((await verifyLocalRecovery({ ...host, branch }, archive)).local.runSha).toBeNull();
  });

  it('requires completed pieces and a successful conflict check for the exact pair of tips before restoring readiness', async () => {
    const { archive, host, documentSha } = localReviewFixture();
    const { snapshot, pull } = archive;
    snapshot.status.state = 'ready_for_review';
    Object.assign(pull!, { reviewedBase: snapshot.baseSha, reviewedHead: documentSha });
    const stage = { outcome: 'skipped' as const, attempts: 0, maxAttempts: 3, expectedBaseSha: snapshot.baseSha,
      expectedHeadSha: documentSha, startedAt: snapshot.createdAt, deadlineAt: snapshot.updatedAt,
      updatedAt: snapshot.updatedAt, problemCode: null };
    snapshot.conflictStage = stage;
    await expectRefused(host, archive, 'PIECES_NOT_FINISHED');
    snapshot.pieces[0]!.state = 'ready';
    snapshot.pieces[1]!.state = 'skipped';
    snapshot.reviewRounds[0]!.state = 'concluded';
    expect((await verifyLocalRecovery(host, archive)).local.runSha).toBe(documentSha);
    for (const [change, reason] of [[{ outcome: 'failed' as const }, 'CONFLICT_CHECK_NOT_PASSED'],
      [{ expectedHeadSha: 'f'.repeat(40) }, 'CONFLICT_CHECK_FOR_OTHER_HEAD'],
      [{ expectedBaseSha: 'e'.repeat(40) }, 'CONFLICT_CHECK_FOR_OTHER_BASE'],
      [{ maxAttempts: 50 }, 'CONFLICT_STAGE_ABOVE_LIMIT']] as const) {
      snapshot.conflictStage = { ...stage, ...change };
      await expectRefused(host, archive, reason);
    }
  });

  it('revalidates imported work, budgets and every plan and review against committed files before transfer', async () => {
    const { archive, host, files, reviewPath, headSha } = localReviewFixture();
    const { snapshot } = archive;
    expect((await verifyLocalRecovery(host, archive)).local).toMatchObject({ planRevision: 1, pendingEffects: 0 });
    const altered: [typeof snapshot, string][] = [
      [{ ...snapshot, pieces: [] }, 'PIECES_DIFFER_FROM_PLAN'],
      [{ ...snapshot, pieces: snapshot.pieces.toReversed() }, 'PIECES_DIFFER_FROM_PLAN'],
      [{ ...snapshot, pieces: snapshot.pieces.map((p) => ({ ...p, dependsOn: [] })) }, 'PIECES_DIFFER_FROM_PLAN'],
      [{ ...snapshot, status: { ...snapshot.status, state: 'awaiting_approval' } }, 'NO_PLAN_AWAITS_DECISION'],
      [{ ...snapshot, status: { ...snapshot.status, state: 'ready_for_review' } }, 'REVIEWED_HEAD_DIFFERS'],
      [{ ...snapshot, status: { ...snapshot.status, pull: null } }, 'PLAN_WITHOUT_PULL'],
      [{ ...snapshot, config: { ...snapshot.config, conflictLimits: { timeoutMs: 100, maxAttempts: 20 } } },
        'CONFLICT_ATTEMPTS_ABOVE_LIMIT'],
    ];
    for (const [changed, reason] of altered) await expectRefused(host, { ...archive, snapshot: changed }, reason);
    await expectRefused(host, { ...archive, pull: null }, 'PULL_RECORD_MISSING');
    await expectRefused({ ...host, compareAncestry: async () => 'diverged' }, archive, 'BASE_NOT_IN_TARGET');
    await expectRefused({ ...host, compareAncestry: async (from, to) =>
      from === headSha ? 'diverged' : host.compareAncestry(from, to) }, archive, 'PLAN_COMMIT_NOT_IN_PULL');
    await expectRefused({ ...host, hasCommit: async (sha) => sha !== headSha }, archive, 'PLAN_COMMIT_NOT_IN_PULL');
    await expectRefused({ ...host, fileAt: async () => null }, archive, 'PLAN_DOCUMENTS_INVALID');
    await expectRefused({ ...host, compare: async () => ({ complete: false, files: [] }) }, archive, 'REVIEW_DIFF_INCOMPLETE');
    for (const [files, reason] of [[[], 'REVIEW_DIFF_NOT_ONE_FILE'], [[{ path: 'wrong.md', previousPath: null }], 'REVIEW_DIFF_OTHER_FILE'],
      [[{ path: reviewPath, previousPath: 'code.ts' }], 'REVIEW_DOCUMENT_MOVED']] as const) {
      await expectRefused({ ...host, compare: async () => ({ complete: true, files: [...files] }) }, archive, reason);
    }
    files.set(reviewPath, '# No structured verdict');
    await expectRefused(host, archive, 'REVIEW_DOCUMENT_INVALID');
  });

  it('requires proof of each interrupted external effect, never a generic claim of success', async () => {
    const { archive, host, runId, documentSha } = localReviewFixture();
    const { snapshot } = archive;
    const pull = archive.pull!;
    const effect: (typeof snapshot.effects)[number] = {
      id: 'write', kind: 'merge_pull', state: 'in_flight', subject: `merge:1:${documentSha}:${snapshot.baseSha}:1`,
      pieceId: null, providerRef: null, problemCode: null, attempts: 1, reservedAt: snapshot.createdAt, updatedAt: snapshot.updatedAt,
    };
    snapshot.effects = [effect];
    await expectRefused(host, archive, 'EFFECT_WITHOUT_PROOF');
    pull.reviewedHead = documentSha;
    pull.reviewedBase = snapshot.baseSha;
    pull.mergedSha = '5'.repeat(40);
    pull.state = 'merged';
    const merged = await verifyLocalRecovery(host, archive);
    expect(merged.local.pendingEffects).toBe(1);
    expect(merged.effects[0]).toMatchObject({ state: 'confirmed', providerRef: pull.mergedSha });
    snapshot.effects = [{ ...effect, state: 'confirmed', providerRef: 'wrong' }];
    await expectRefused(host, archive, 'EFFECT_PROOF_DIFFERS');
    const subject = `pull-body:1:${'f'.repeat(32)}`;
    snapshot.effects = [{ ...effect, subject, state: 'uncertain', providerRef: null, kind: 'update_pull_body' }];
    await expectRefused(host, archive, 'PULL_MARKER_MISSING');
    pull.body = marker(runId, subject);
    expect((await verifyLocalRecovery(host, archive)).local.pendingEffects).toBe(1);
    snapshot.effects = [{ ...effect, state: 'failed' }, { ...effect, state: 'uncertain', kind: 'post_comment' }];
    await expectRefused(host, archive, 'EFFECT_WITHOUT_PROOF');
  });

  it('accepts limits equal to those of this device', async () => {
    const { archive, host } = localReviewFixture();
    const { config } = archive.snapshot;
    config.conflictLimits = { maxAttempts: 3, timeoutMs: 1_800_000 };

    expect((await verifyLocalRecovery(host, archive)).local).toMatchObject({ planRevision: 1 });
  });

  it.each<[string, string, (fixture: ReviewFixture) => Host | void]>([
    ['more conflict attempts than this device allows', 'CONFLICT_ATTEMPTS_ABOVE_LIMIT', ({ archive }) => {
      archive.snapshot.config.conflictLimits.maxAttempts = 4;
    }],
    ['a longer conflict stage than this device allows', 'CONFLICT_TIMEOUT_ABOVE_LIMIT', ({ archive }) => {
      archive.snapshot.config.conflictLimits.timeoutMs = 1_800_001;
    }],
    ['more plan revisions than this device allows', 'PLAN_REVISIONS_ABOVE_LIMIT', ({ archive }) => rewriteHistory(archive, (records) => {
      const plan = records.find((record) => record.kind === 'plan')!;
      const reviews = records.filter((record) => record.kind === 'review');
      const decide = (revision: number, decision: 'approve' | 'request_changes') => ({
        schemaVersion: 1 as const, kind: 'decision' as const, runId: plan.runId, revision, headSha: plan.headSha,
        decision, feedback: null, decidedAt: 1 });
      return [1, 2, 3, 4].flatMap((revision): LocalHistory[] => [{ ...plan, revision },
        decide(revision, revision === 4 ? 'approve' : 'request_changes')]).concat(reviews);
    })],
    ['a base commit that this device does not have', 'BASE_COMMIT_MISSING', ({ archive, host }) =>
      ({ ...host, hasCommit: async (sha) => sha !== archive.snapshot.baseSha })],
    ['a target branch that does not contain the base', 'BASE_NOT_IN_TARGET', ({ archive, host }) => ({
      ...diverging(host, archive.snapshot.baseSha, other), branch: async (ref) => ref === 'main' ? { sha: other } : host.branch(ref),
    })],
    ['a piece with another id than in the plan', 'PIECES_DIFFER_FROM_PLAN', ({ archive }) => {
      archive.snapshot.pieces[1]!.pieceId = 'other-piece';
    }],
    ['a piece with another title than in the plan', 'PIECES_DIFFER_FROM_PLAN', ({ archive }) => {
      archive.snapshot.pieces[1]!.title = 'Another title';
    }],
    ['a piece with another scope than in the plan', 'PIECES_DIFFER_FROM_PLAN', ({ archive }) => {
      archive.snapshot.pieces[1]!.scope = 'Another scope';
    }],
    ['a piece with other acceptance checks than in the plan', 'PIECES_DIFFER_FROM_PLAN', ({ archive }) => {
      archive.snapshot.pieces[1]!.acceptanceChecks = ['Another check'];
    }],
    ['a pull request record at another head than the run', 'PULL_HEAD_DIFFERS', ({ archive }) => { archive.pull!.headSha = other; }],
    ['a closed pull request', 'PULL_CLOSED', ({ archive }) => { archive.pull!.state = 'closed'; }],
    ['a run branch at another commit than the pull request', 'RUN_BRANCH_NOT_AT_PULL_HEAD', ({ host }) => withRunBranch(host, other)],
    ['no run branch and a pull request that was reviewed at another head', 'RUN_BRANCH_NOT_AT_PULL_HEAD', ({ archive, host }) => {
      archive.pull!.reviewedHead = other;
      return withRunBranch(host, null);
    }],
    ['no run branch and a target branch without the pull request', 'RUN_BRANCH_NOT_AT_PULL_HEAD', ({ archive, host, documentSha }) => {
      archive.pull!.reviewedHead = documentSha;
      return withRunBranch(diverging(host, documentSha, archive.snapshot.baseSha), null);
    }],
    ['a merged pull request that was reviewed at another head', 'MERGED_HEAD_NOT_INTEGRATED', ({ archive }) => {
      Object.assign(archive.pull!, { state: 'merged', mergedSha: mergeSha, reviewedHead: other });
    }],
    ['a merged pull request whose head the target branch does not contain', 'MERGED_HEAD_NOT_INTEGRATED',
      ({ archive, host, documentSha }) => {
        Object.assign(archive.pull!, { state: 'merged', mergedSha: mergeSha, reviewedHead: documentSha });
        return diverging(host, documentSha, archive.snapshot.baseSha);
      }],
    ['a merged pull request without a merge commit', 'MERGE_COMMIT_MISSING', ({ archive, documentSha }) => {
      Object.assign(archive.pull!, { state: 'merged', mergedSha: null, reviewedHead: documentSha });
    }],
    ['a merge commit that the target branch does not contain', 'MERGE_NOT_IN_TARGET', ({ archive, host, documentSha }) => {
      Object.assign(archive.pull!, { state: 'merged', mergedSha: mergeSha, reviewedHead: documentSha });
      return diverging(host, mergeSha, archive.snapshot.baseSha);
    }],
    ['a review of a piece that is not in the plan', 'REVIEW_OF_UNKNOWN_PIECE', ({ archive }) => {
      archive.snapshot.reviewRounds[0]!.pieceId = 'other-piece';
      rewriteHistory(archive, (records) => records.map((record) => record.kind === 'review'
        ? { ...record, pieceId: 'other-piece', verdict: { ...record.verdict, pieceId: 'other-piece' } }
        : record));
    }],
    ['a review document that the pull request does not contain', 'REVIEW_NOT_IN_PULL', (fixture) =>
      diverging(movePullHead(fixture, fixture.host, other), fixture.documentSha, other)],
    ['a review document that does not follow the reviewed commit', 'REVIEW_NOT_ON_REVIEWED_HEAD', (fixture) =>
      diverging(movePullHead(fixture, fixture.host, other), fixture.headSha, fixture.documentSha)],
    ['an incomplete comparison of the review commit', 'REVIEW_DIFF_INCOMPLETE', ({ host, reviewPath }) =>
      ({ ...host, compare: async () => ({ complete: false, files: [{ path: reviewPath, previousPath: null }] }) })],
    ['a review commit that changes another file too', 'REVIEW_DIFF_NOT_ONE_FILE', ({ host, reviewPath }) => ({ ...host,
      compare: async () => ({ complete: true, files: [{ path: reviewPath, previousPath: null }, { path: 'code.ts', previousPath: null }] }),
    })],
    ['a review document with another verdict than recorded', 'REVIEW_DOCUMENT_DIFFERS', ({ files, reviewPath, verdict }) => {
      const changed = { ...verdict, criteriaChecks: verdict.criteriaChecks.map((check) => ({ ...check, evidence: 'Other evidence.' })) };
      files.set(reviewPath, `# Piece review\n\nPassed checks.\n\`\`\`json\n${JSON.stringify(changed)}\n\`\`\``);
    }],
  ])('refuses %s', async (_name, reason, change) => {
    const fixture = localReviewFixture();
    const host = change(fixture) ?? fixture.host;

    await expectRefused(host, fixture.archive, reason);
  });

  it('recovers a run whose branch is gone after its reviewed head reached the target branch', async () => {
    const { archive, host, documentSha } = localReviewFixture();
    archive.pull!.reviewedHead = documentSha;

    expect((await verifyLocalRecovery(withRunBranch(host, null), archive)).local).toMatchObject({ runSha: null });
  });

  it.each<[string, string, (fixture: ReviewFixture) => void]>([
    ['reviewed at another head', 'REVIEWED_HEAD_DIFFERS', ({ archive }) => { archive.pull!.reviewedHead = other; }],
    ['reviewed against another base', 'REVIEWED_BASE_DIFFERS', ({ archive }) => { archive.pull!.reviewedBase = other; }],
    ['without a conflict check', 'CONFLICT_CHECK_MISSING', ({ archive }) => { archive.snapshot.conflictStage = null; }],
  ])('refuses a pull request ready for review but %s', async (_name, reason, change) => {
    const fixture = localReviewFixture();
    readyForReview(fixture);
    change(fixture);

    await expectRefused(fixture.host, fixture.archive, reason);
  });

  it('restores readiness after conflicts were resolved', async () => {
    const fixture = localReviewFixture();
    readyForReview(fixture);
    fixture.archive.snapshot.conflictStage!.outcome = 'resolved';

    expect((await verifyLocalRecovery(fixture.host, fixture.archive)).local).toMatchObject({ runSha: fixture.documentSha });
  });

  it('recovers a plan that waits for a decision, and refuses it once it is decided or missing', async () => {
    const { archive, host } = planFixture();
    expect((await verifyLocalRecovery(host, archive)).local).toMatchObject({ planRevision: 1, runSha: 'c'.repeat(40) });

    rewriteHistory(archive, (records) => [...records, { schemaVersion: 1, kind: 'decision', runId: archive.snapshot.runId,
      revision: 1, headSha: records[0]!.headSha, decision: 'request_changes', feedback: null, decidedAt: 1 }]);
    await expectRefused(host, archive, 'NO_PLAN_AWAITS_DECISION');

    const empty = prePlanFixture();
    empty.archive.snapshot.status.state = 'awaiting_approval';
    await expectRefused(empty.host, empty.archive, 'NO_PLAN_AWAITS_DECISION');
  });

  it.each<[string, string, (fixture: ReturnType<typeof planFixture>) => Host | void]>([
    ['a plan commit that the pull request does not contain', 'PLAN_COMMIT_NOT_IN_PULL', ({ host, headSha, documentSha }) =>
      diverging(host, headSha, documentSha)],
    ['plan documents that describe another plan', 'PLAN_DOCUMENTS_DIFFER', ({ files, plan }) => {
      files.set(...planDocuments({ ...plan, summary: 'Another summary.' })[0]!);
    }],
  ])('refuses %s', async (_name, reason, change) => {
    const fixture = planFixture();
    const host = change(fixture) ?? fixture.host;

    await expectRefused(host, fixture.archive, reason);
  });

  it('refuses a plan or a pull request record before the run has a pull request', async () => {
    const { store, runId, headSha, input } = localRunFixture();
    store.appendRevision(runId, planV2Example(42), { headSha, outsideFiles: 0 });
    const { summary: snapshot, history } = buildLocalCheckpoint(input());
    const host = localGitHost({ baseSha: snapshot.baseSha, runSha: null, files: new Map() });
    await expectRefused(host, { snapshot, history, pull: null, blobSha: 'd'.repeat(40), headSha: 'e'.repeat(40) },
      'PLAN_WITHOUT_PULL');

    const prePlan = prePlanFixture();
    prePlan.archive.pull = localPull(prePlan.archive.snapshot, other);
    await expectRefused(prePlan.host, prePlan.archive, 'UNEXPECTED_PULL_RECORD');
  });

  it('refuses a review before the run has a plan or a pull request', async () => {
    const { archive, host } = localReviewFixture();
    const { snapshot } = archive;
    Object.assign(snapshot, { pieces: [], status: { ...snapshot.status, state: 'planning', pull: null } });
    archive.pull = null;
    rewriteHistory(archive, (records) => records.filter((record) => record.kind === 'review'));

    await expectRefused(withRunBranch(host, null), archive, 'REVIEW_OF_UNKNOWN_PIECE');
  });

  it('returns the effects it proved and leaves the archive unchanged', async () => {
    const { archive, host, headSha } = localReviewFixture();
    const push = effectOf(archive, 'push_branch', `push:${archive.snapshot.runRef}:${headSha}`);
    archive.snapshot.effects = [push, { ...push, id: 'failed', state: 'failed' }];
    const before = structuredClone(archive.snapshot);

    const { effects } = await verifyLocalRecovery(host, archive);

    expect(archive.snapshot).toEqual(before);
    expect(effects).toEqual([{ ...push, state: 'confirmed', providerRef: headSha, problemCode: null },
      { ...push, id: 'failed', state: 'failed' }]);
  });

  describe('effects', () => {
    const hash = 'f'.repeat(32);
    /** Effects that this device may confirm, with what proves them. */
    it.each<[string, Effect['kind'], (fixture: ReviewFixture) => string, string]>([
      ['a push to the run branch', 'push_branch', ({ archive, headSha }) => `push:${archive.snapshot.runRef}:${headSha}`, 'a'.repeat(40)],
      ['the pull request', 'create_pull', ({ archive }) => `pull:${archive.snapshot.runRef}`, '1'],
    ])('confirms %s', async (_name, kind, subject, proof) => {
      const fixture = localReviewFixture();
      fixture.archive.snapshot.effects = [effectOf(fixture.archive, kind, subject(fixture))];

      const { local, effects } = await verifyLocalRecovery(fixture.host, fixture.archive);
      expect(local).toMatchObject({ pendingEffects: 1 });
      expect(effects[0]).toMatchObject({ state: 'confirmed', providerRef: proof });
    });

    it('confirms a pull request description that had the marker in an earlier version', async () => {
      const { archive, host } = localReviewFixture();
      const subject = `pull-body:1:${hash}`;
      archive.snapshot.effects = [effectOf(archive, 'update_pull_body', subject)];
      const tag = marker(archive.snapshot.runId, subject);

      expect((await verifyLocalRecovery(host, archive, async (head, pull, seen) =>
        head === archive.headSha && pull === archive.pull && seen === tag)).local).toMatchObject({ pendingEffects: 1 });
    });

    it('keeps an effect that was confirmed with the same proof', async () => {
      const { archive, host, headSha } = localReviewFixture();
      archive.snapshot.effects = [{ ...effectOf(archive, 'push_branch', `push:${archive.snapshot.runRef}:${headSha}`, 'confirmed'),
        providerRef: headSha }];

      expect((await verifyLocalRecovery(host, archive)).local).toMatchObject({ pendingEffects: 0 });
    });

    it.each<[string, Effect['kind'], (fixture: ReviewFixture) => string, ((fixture: ReviewFixture) => Host | void)?]>([
      ['a push with the subject of a pull request', 'push_branch', ({ archive, headSha }) => `pull:${archive.snapshot.runRef}:${headSha}`],
      ['a push to another branch', 'push_branch', ({ headSha }) => `push:factory/other:${headSha}`],
      ['a push without a commit', 'push_branch', ({ archive }) => `push:${archive.snapshot.runRef}`],
      ['another effect with the subject of a push', 'post_comment', ({ archive, headSha }) => `push:${archive.snapshot.runRef}:${headSha}`],
      ['a pull request with the subject of a push', 'create_pull', ({ archive }) => `push:${archive.snapshot.runRef}`],
      ['a pull request for another branch', 'create_pull', () => 'pull:factory/other'],
      ['another effect with the subject of a pull request', 'post_comment', ({ archive }) => `pull:${archive.snapshot.runRef}`],
      ['a merge of a pull request that is still open', 'merge_pull', ({ documentSha }) => `merge:1:${documentSha}`,
        ({ archive, documentSha }) => { Object.assign(archive.pull!, { reviewedHead: documentSha, mergedSha: mergeSha }); }],
      ['a merge with the subject of a push', 'merge_pull', ({ documentSha }) => `push:1:${documentSha}`, mergeFixture],
      ['a merge of another pull request', 'merge_pull', ({ documentSha }) => `merge:2:${documentSha}`, mergeFixture],
      ['a merge of another head', 'merge_pull', () => `merge:1:${other}`, mergeFixture],
      ['a description of another pull request', 'update_pull_body', () => `pull-body:2:${hash}`, markFixture],
      ['a description without a content hash', 'update_pull_body', () => 'pull-body:1', markFixture],
      ['a description with more parts', 'update_pull_body', () => `pull-body:1:${hash}:more`, markFixture],
      ['a description with an invalid hash', 'update_pull_body', () => `pull-body:1:${'g'.repeat(32)}`, markFixture],
      ['another effect with the subject of a description', 'post_comment', () => `pull-body:1:${hash}`, markFixture],
    ])('refuses %s, which nothing can prove', async (_name, kind, subject, change) => {
      const fixture = localReviewFixture();
      const effect = effectOf(fixture.archive, kind, subject(fixture));
      fixture.archive.snapshot.effects = [effect];
      const host = change?.(fixture) ?? fixture.host;

      await expectRefused(host, fixture.archive, 'EFFECT_WITHOUT_PROOF');
    });

    it('refuses a push of a commit that the pull request does not contain', async () => {
      const { archive, host, documentSha } = localReviewFixture();
      archive.snapshot.effects = [effectOf(archive, 'push_branch', `push:${archive.snapshot.runRef}:${other}`)];

      await expectRefused(diverging(host, other, documentSha), archive, 'PUSHED_COMMIT_NOT_IN_PULL');
    });

    function mergeFixture({ archive, documentSha }: ReviewFixture) {
      Object.assign(archive.pull!, { state: 'merged', reviewedHead: documentSha, reviewedBase: archive.snapshot.baseSha, mergedSha: mergeSha });
    }

    function markFixture({ archive }: ReviewFixture) {
      archive.pull!.body = marker(archive.snapshot.runId, archive.snapshot.effects[0]!.subject);
    }

    it.each<[string, Effect['kind'], (snapshot: LocalRunArchive['snapshot']) => string]>([
      ['a push', 'push_branch', ({ runRef }) => `push:${runRef}:${'a'.repeat(40)}`],
      ['a pull request', 'create_pull', ({ runRef }) => `pull:${runRef}`],
      ['a pull request description', 'update_pull_body', () => `pull-body:1:${hash}`],
    ])('refuses %s before the run has a pull request', async (_name, kind, subject) => {
      const { archive, host } = prePlanFixture();
      archive.snapshot.effects = [effectOf(archive, kind, subject(archive.snapshot))];

      await expectRefused(host, archive, 'EFFECT_WITHOUT_PROOF');
    });

    it('does not pass a commit name that is not a hash to Git', async () => {
      const { archive, host } = localReviewFixture();
      archive.snapshot.effects = [effectOf(archive, 'push_branch', `push:${archive.snapshot.runRef}:--output=x`)];
      const asked: string[] = [];

      await expectRefused({ ...host, hasCommit: async (sha) => { asked.push(sha); return true; } }, archive,
        'PUSHED_COMMIT_NOT_IN_PULL');
      expect(asked).not.toContain('--output=x');
    });
  });
});
