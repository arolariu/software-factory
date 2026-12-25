import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { LocalHistory, LocalRunArchive } from '../../../shared/slices/artifacts/local-records.js';
import { sha256Hex } from '../../core/security/digest.js';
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

async function expectRefused(host: Host, archive: LocalRunArchive) {
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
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
    expect(await verifyLocalRecovery(original, archive)).toMatchObject({ runSha: null, planRevision: null });
    await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    await expect(verifyLocalRecovery({ ...host, branch: async () => null }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    snapshot.status.state = 'working';
    await expect(verifyLocalRecovery(original, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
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
    await expect(verifyLocalRecovery({ ...host, branch, compareAncestry }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    expect((await verifyLocalRecovery({ ...host, branch }, archive)).runSha).toBeNull();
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
    await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    snapshot.pieces[0]!.state = 'ready';
    snapshot.pieces[1]!.state = 'skipped';
    snapshot.reviewRounds[0]!.state = 'concluded';
    expect((await verifyLocalRecovery(host, archive)).runSha).toBe(documentSha);
    for (const change of [{ outcome: 'failed' as const }, { expectedHeadSha: 'f'.repeat(40) },
      { expectedBaseSha: 'e'.repeat(40) }, { maxAttempts: 50 }]) {
      snapshot.conflictStage = { ...stage, ...change };
      await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    }
  });

  it('revalidates imported work, budgets and every plan and review against committed files before transfer', async () => {
    const { archive, host, files, reviewPath, headSha } = localReviewFixture();
    const { snapshot } = archive;
    expect(await verifyLocalRecovery(host, archive)).toMatchObject({ planRevision: 1, pendingEffects: 0 });
    const altered: (typeof snapshot)[] = [
      { ...snapshot, pieces: [] },
      { ...snapshot, pieces: snapshot.pieces.toReversed() },
      { ...snapshot, pieces: snapshot.pieces.map((p) => ({ ...p, dependsOn: [] })) },
      { ...snapshot, status: { ...snapshot.status, state: 'awaiting_approval' } },
      { ...snapshot, status: { ...snapshot.status, state: 'ready_for_review' } },
      { ...snapshot, status: { ...snapshot.status, pull: null } },
      { ...snapshot, config: { ...snapshot.config, conflictLimits: { timeoutMs: 100, maxAttempts: 20 } } },
    ];
    for (const changed of altered) {
      await expect(verifyLocalRecovery(host, { ...archive, snapshot: changed })).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    }
    await expect(verifyLocalRecovery(host, { ...archive, pull: null })).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    await expect(verifyLocalRecovery({ ...host, compareAncestry: async () => 'diverged' }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    await expect(verifyLocalRecovery({ ...host, compareAncestry: async (from, to) =>
      from === headSha ? 'diverged' : host.compareAncestry(from, to) }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    await expect(verifyLocalRecovery({ ...host, hasCommit: async (sha) => sha !== headSha }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    await expect(verifyLocalRecovery({ ...host, fileAt: async () => null }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    await expect(verifyLocalRecovery({ ...host, compare: async () => ({ complete: false, files: [] }) }, archive))
      .rejects.toThrow('TAKEOVER_UNAVAILABLE');
    for (const files of [[], [{ path: 'wrong.md', previousPath: null }], [{ path: reviewPath, previousPath: 'code.ts' }]]) {
      await expect(verifyLocalRecovery({ ...host, compare: async () => ({ complete: true, files }) }, archive))
        .rejects.toThrow('TAKEOVER_UNAVAILABLE');
    }
    files.set(reviewPath, '# No structured verdict');
    await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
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
    await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    pull.reviewedHead = documentSha;
    pull.reviewedBase = snapshot.baseSha;
    pull.mergedSha = '5'.repeat(40);
    pull.state = 'merged';
    expect((await verifyLocalRecovery(host, archive)).pendingEffects).toBe(1);
    expect(snapshot.effects[0]).toMatchObject({ state: 'confirmed', providerRef: pull.mergedSha });
    snapshot.effects = [{ ...effect, state: 'confirmed', providerRef: 'wrong' }];
    await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    const subject = `pull-body:1:${'f'.repeat(32)}`;
    snapshot.effects = [{ ...effect, subject, state: 'uncertain', providerRef: null, kind: 'update_pull_body' }];
    await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
    pull.body = marker(runId, subject);
    expect((await verifyLocalRecovery(host, archive)).pendingEffects).toBe(1);
    snapshot.effects = [{ ...effect, state: 'failed' }, { ...effect, state: 'uncertain', kind: 'post_comment' }];
    await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  });

  it('accepts limits equal to those of this device', async () => {
    const { archive, host } = localReviewFixture();
    const { config } = archive.snapshot;
    config.conflictLimits = { maxAttempts: 3, timeoutMs: 1_800_000 };

    expect(await verifyLocalRecovery(host, archive)).toMatchObject({ planRevision: 1 });
  });

  it.each<[string, (fixture: ReviewFixture) => Host | void]>([
    ['more conflict attempts than this device allows', ({ archive }) => {
      archive.snapshot.config.conflictLimits.maxAttempts = 4;
    }],
    ['a longer conflict stage than this device allows', ({ archive }) => {
      archive.snapshot.config.conflictLimits.timeoutMs = 1_800_001;
    }],
    ['more plan revisions than this device allows', ({ archive }) => rewriteHistory(archive, (records) => {
      const plan = records.find((record) => record.kind === 'plan')!;
      const reviews = records.filter((record) => record.kind === 'review');
      const decide = (revision: number, decision: 'approve' | 'request_changes') => ({
        schemaVersion: 1 as const, kind: 'decision' as const, runId: plan.runId, revision, headSha: plan.headSha,
        decision, feedback: null, decidedAt: 1 });
      return [1, 2, 3, 4].flatMap((revision): LocalHistory[] => [{ ...plan, revision },
        decide(revision, revision === 4 ? 'approve' : 'request_changes')]).concat(reviews);
    })],
    ['a base commit that this device does not have', ({ archive, host }) =>
      ({ ...host, hasCommit: async (sha) => sha !== archive.snapshot.baseSha })],
    ['a target branch that does not contain the base', ({ archive, host }) => ({
      ...diverging(host, archive.snapshot.baseSha, other), branch: async (ref) => ref === 'main' ? { sha: other } : host.branch(ref),
    })],
    ['a piece with another id than in the plan', ({ archive }) => { archive.snapshot.pieces[1]!.pieceId = 'other-piece'; }],
    ['a piece with another title than in the plan', ({ archive }) => { archive.snapshot.pieces[1]!.title = 'Another title'; }],
    ['a piece with another scope than in the plan', ({ archive }) => { archive.snapshot.pieces[1]!.scope = 'Another scope'; }],
    ['a piece with other acceptance checks than in the plan', ({ archive }) => {
      archive.snapshot.pieces[1]!.acceptanceChecks = ['Another check'];
    }],
    ['a pull request record at another head than the run', ({ archive }) => { archive.pull!.headSha = other; }],
    ['a closed pull request', ({ archive }) => { archive.pull!.state = 'closed'; }],
    ['a run branch at another commit than the pull request', ({ host }) => withRunBranch(host, other)],
    ['no run branch and a pull request that was reviewed at another head', ({ archive, host }) => {
      archive.pull!.reviewedHead = other;
      return withRunBranch(host, null);
    }],
    ['no run branch and a target branch without the pull request', ({ archive, host, documentSha }) => {
      archive.pull!.reviewedHead = documentSha;
      return withRunBranch(diverging(host, documentSha, archive.snapshot.baseSha), null);
    }],
    ['a merged pull request that was reviewed at another head', ({ archive }) => {
      Object.assign(archive.pull!, { state: 'merged', mergedSha: mergeSha, reviewedHead: other });
    }],
    ['a merged pull request without a merge commit', ({ archive, documentSha }) => {
      Object.assign(archive.pull!, { state: 'merged', mergedSha: null, reviewedHead: documentSha });
    }],
    ['a merge commit that the target branch does not contain', ({ archive, host, documentSha }) => {
      Object.assign(archive.pull!, { state: 'merged', mergedSha: mergeSha, reviewedHead: documentSha });
      return diverging(host, mergeSha, archive.snapshot.baseSha);
    }],
    ['a review of a piece that is not in the plan', ({ archive }) => {
      archive.snapshot.reviewRounds[0]!.pieceId = 'other-piece';
      rewriteHistory(archive, (records) => records.map((record) => record.kind === 'review'
        ? { ...record, pieceId: 'other-piece', verdict: { ...record.verdict, pieceId: 'other-piece' } }
        : record));
    }],
    ['a review document that the pull request does not contain', (fixture) =>
      diverging(movePullHead(fixture, fixture.host, other), fixture.documentSha, other)],
    ['a review document that does not follow the reviewed commit', (fixture) =>
      diverging(movePullHead(fixture, fixture.host, other), fixture.headSha, fixture.documentSha)],
    ['an incomplete comparison of the review commit', ({ host, reviewPath }) =>
      ({ ...host, compare: async () => ({ complete: false, files: [{ path: reviewPath, previousPath: null }] }) })],
    ['a review commit that changes another file too', ({ host, reviewPath }) => ({ ...host, compare: async () => ({
      complete: true, files: [{ path: reviewPath, previousPath: null }, { path: 'code.ts', previousPath: null }],
    }) })],
    ['a review document with another verdict than recorded', ({ files, reviewPath, verdict }) => {
      const changed = { ...verdict, criteriaChecks: verdict.criteriaChecks.map((check) => ({ ...check, evidence: 'Other evidence.' })) };
      files.set(reviewPath, `# Piece review\n\nPassed checks.\n\`\`\`json\n${JSON.stringify(changed)}\n\`\`\``);
    }],
  ])('refuses %s', async (_name, change) => {
    const fixture = localReviewFixture();
    const host = change(fixture) ?? fixture.host;

    await expectRefused(host, fixture.archive);
  });

  it('recovers a run whose branch is gone after its reviewed head reached the target branch', async () => {
    const { archive, host, documentSha } = localReviewFixture();
    archive.pull!.reviewedHead = documentSha;

    expect(await verifyLocalRecovery(withRunBranch(host, null), archive)).toMatchObject({ runSha: null });
  });

  it.each<[string, (fixture: ReviewFixture) => void]>([
    ['reviewed at another head', ({ archive }) => { archive.pull!.reviewedHead = other; }],
    ['reviewed against another base', ({ archive }) => { archive.pull!.reviewedBase = other; }],
    ['without a conflict check', ({ archive }) => { archive.snapshot.conflictStage = null; }],
  ])('refuses a pull request ready for review but %s', async (_name, change) => {
    const fixture = localReviewFixture();
    readyForReview(fixture);
    change(fixture);

    await expectRefused(fixture.host, fixture.archive);
  });

  it('restores readiness after conflicts were resolved', async () => {
    const fixture = localReviewFixture();
    readyForReview(fixture);
    fixture.archive.snapshot.conflictStage!.outcome = 'resolved';

    expect(await verifyLocalRecovery(fixture.host, fixture.archive)).toMatchObject({ runSha: fixture.documentSha });
  });

  it('recovers a plan that waits for a decision, and refuses it once it is decided or missing', async () => {
    const { archive, host } = planFixture();
    expect(await verifyLocalRecovery(host, archive)).toMatchObject({ planRevision: 1, runSha: 'c'.repeat(40) });

    const empty = prePlanFixture();
    empty.archive.snapshot.status.state = 'awaiting_approval';
    await expectRefused(empty.host, empty.archive);
  });

  it.each<[string, (fixture: ReturnType<typeof planFixture>) => Host | void]>([
    ['a plan commit that the pull request does not contain', ({ host, headSha, documentSha }) =>
      diverging(host, headSha, documentSha)],
    ['plan documents that describe another plan', ({ files, plan }) => {
      files.set(...planDocuments({ ...plan, summary: 'Another summary.' })[0]!);
    }],
  ])('refuses %s', async (_name, change) => {
    const fixture = planFixture();
    const host = change(fixture) ?? fixture.host;

    await expectRefused(host, fixture.archive);
  });

  it('refuses a plan or a pull request record before the run has a pull request', async () => {
    const { store, runId, headSha, input } = localRunFixture();
    store.appendRevision(runId, planV2Example(42), { headSha, outsideFiles: 0 });
    const { summary: snapshot, history } = buildLocalCheckpoint(input());
    const host = localGitHost({ baseSha: snapshot.baseSha, runSha: null, files: new Map() });
    await expectRefused(host, { snapshot, history, pull: null, blobSha: 'd'.repeat(40), headSha: 'e'.repeat(40) });

    const prePlan = prePlanFixture();
    prePlan.archive.pull = localPull(prePlan.archive.snapshot, other);
    await expectRefused(prePlan.host, prePlan.archive);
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

      expect(await verifyLocalRecovery(fixture.host, fixture.archive)).toMatchObject({ pendingEffects: 1 });
      expect(fixture.archive.snapshot.effects[0]).toMatchObject({ state: 'confirmed', providerRef: proof });
    });

    it('confirms a pull request description that had the marker in an earlier version', async () => {
      const { archive, host } = localReviewFixture();
      const subject = `pull-body:1:${hash}`;
      archive.snapshot.effects = [effectOf(archive, 'update_pull_body', subject)];
      const tag = marker(archive.snapshot.runId, subject);

      expect(await verifyLocalRecovery(host, archive, async (head, pull, seen) =>
        head === archive.headSha && pull === archive.pull && seen === tag)).toMatchObject({ pendingEffects: 1 });
    });

    it('keeps an effect that was confirmed with the same proof', async () => {
      const { archive, host, headSha } = localReviewFixture();
      archive.snapshot.effects = [{ ...effectOf(archive, 'push_branch', `push:${archive.snapshot.runRef}:${headSha}`, 'confirmed'),
        providerRef: headSha }];

      expect(await verifyLocalRecovery(host, archive)).toMatchObject({ pendingEffects: 0 });
    });

    it.each<[string, Effect['kind'], (fixture: ReviewFixture) => string, ((fixture: ReviewFixture) => Host | void)?]>([
      ['a push with the subject of a pull request', 'push_branch', ({ archive, headSha }) => `pull:${archive.snapshot.runRef}:${headSha}`],
      ['a push to another branch', 'push_branch', ({ headSha }) => `push:factory/other:${headSha}`],
      ['a push without a commit', 'push_branch', ({ archive }) => `push:${archive.snapshot.runRef}`],
      ['a push of a commit that the pull request does not contain', 'push_branch',
        ({ archive }) => `push:${archive.snapshot.runRef}:${other}`, ({ host, documentSha }) => diverging(host, other, documentSha)],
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
    ])('refuses %s', async (_name, kind, subject, change) => {
      const fixture = localReviewFixture();
      const effect = effectOf(fixture.archive, kind, subject(fixture));
      fixture.archive.snapshot.effects = [effect];
      const host = change?.(fixture) ?? fixture.host;

      await expectRefused(host, fixture.archive);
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

      await expectRefused(host, archive);
    });

    it('does not pass a commit name that is not a hash to Git', async () => {
      const { archive, host } = localReviewFixture();
      archive.snapshot.effects = [effectOf(archive, 'push_branch', `push:${archive.snapshot.runRef}:--output=x`)];
      const asked: string[] = [];

      await expectRefused({ ...host, hasCommit: async (sha) => { asked.push(sha); return true; } }, archive);
      expect(asked).not.toContain('--output=x');
    });
  });
});
