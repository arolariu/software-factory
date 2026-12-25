import SQLite from 'better-sqlite3';
import { onTestFinished } from 'vitest';
import type { LocalCheckpoint, LocalPull, LocalRunArchive } from '../../../shared/slices/artifacts/local-records.js';
import { migrate } from '../../core/persistence/migrations.js';
import { planOf, seedRun } from './fake-ports.test-helper.js';
import { planV2Example } from './instructions/plan-v2.js';
import { buildLocalCheckpoint } from './local-checkpoint.js';
import { createRunStore } from './store/store.js';
import type { Plan, Verdict } from './types.js';

/** A Classic Git run of issue 42 in a new database, and what `buildLocalCheckpoint` needs to export it. */
export function localRunFixture() {
  const db = new SQLite(':memory:');
  onTestFinished(() => { db.close(); });
  migrate(db);
  const store = createRunStore(db);
  const run = seedRun(db, store, { providerRepoId: '30595cad-8d2e-4511-99ea-688cdf2c052a',
    issueUrl: '/issues?repo=repo&issue=42', ownerDeviceId: 'origin' });
  db.exec("UPDATE repositories SET provider='local_git' WHERE id='repo'");
  const plan: Plan = planOf({ summary: 'Document the result', pieces: [{ id: 'guide', title: 'Guide',
    scope: 'Document', acceptanceChecks: ['Examples'], dependsOn: [] }] });
  const headSha = 'a'.repeat(40);
  const input = () => ({
    run: store.run(run.id)!, revisions: store.revisions(run.id), pieces: store.pieces(run.id),
    rounds: store.rounds(run.id, 'guide'), sessions: store.sessions(run.id),
    costCheckpoints: [], effects: [], activity: [], conflictStage: null, conflictAttempts: [],
    instance: { instanceId: 'origin', deviceLabel: 'private-device', createdAt: 1, updatedAt: 1 },
    now: Date.now(), history: createRunStore(db).localHistory(run.id),
    source: { baseSha: 'b'.repeat(40), issueRevision: 1 },
  });
  return { db, store, plan, headSha, runId: run.id, input };
}

/** The plan and decision documents of issue 42 that `plan` was read from. */
export function planDocuments(plan: Plan): [path: string, text: string][] {
  const docs = 'docs/plans/issue-42';
  return [
    [`${docs}/plan.md`, ['# Specification', '## Problem\nTimeout.', '## Goals\nSpeed.', '## Non-goals\nOther changes.',
      '## Approach\n```mermaid\nflowchart LR\n  A --> B\n```', '## Risks\nLoad.', '## Pieces\nTwo.',
      `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``].join('\n\n')],
    [`${docs}/adr.md`, '# Decision\n## Context\nLoad.\n## Decision\nStream.\n## Alternatives\nBatch.\n## Consequences\nLower memory.'],
  ];
}

/** The open pull request of an exported run, at `headSha`. */
export function localPull(snapshot: LocalCheckpoint, headSha: string): LocalPull {
  return { schemaVersion: 1, key: '1', issueKey: '42', runId: snapshot.runId, title: 'Update', body: '',
    baseRef: 'main', baseSha: snapshot.baseSha, headRef: snapshot.runRef, headSha,
    state: 'open', draft: true, reviewedBase: null, reviewedHead: null, mergedSha: null };
}

/**
 * A Git host with `main` at `baseSha` and every other branch at `runSha`, on which every commit follows the ones it is
 * compared with. `files` are in every commit, and a commit with a review changes only `reviewPath`.
 */
export function localGitHost(input: {
  baseSha: string; runSha: string | null; files: ReadonlyMap<string, string>; reviewPath?: string;
}) {
  const { baseSha, runSha, files, reviewPath = 'review.md' } = input;
  return {
    async branch(ref: string) {
      const sha = ref === 'main' ? baseSha : runSha;
      return sha === null ? null : { sha };
    },
    async hasCommit() { return true; },
    async compareAncestry(from: string, to: string) { return from === to ? 'identical' as const : 'ahead' as const; },
    async fileAt(path: string) { return files.get(path) ?? null; },
    async compare() { return { complete: true, files: [{ path: reviewPath, previousPath: null }] }; },
  };
}

/**
 * An exported run that works on its approved plan and has a posted review, with a pull request at `documentSha`, and
 * a Git host on which all of it is committed. The plan was committed at `headSha`, and the review document on top of it.
 */
export function localReviewFixture() {
  const { input, store, headSha, runId } = localRunFixture();
  const plan = planV2Example(42);
  plan.summary = 'Migrate @scope/stream.';
  const piece = plan.pieces[0]!;
  piece.title = 'Update @scope/stream';
  const documentSha = 'c'.repeat(40);
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  const reviewer = store.addSession({ runId, pieceId: piece.id, role: 'reviewer', workMode: 'factory_managed',
    model: 'model', reasoningEffort: null, sessionId: null, headSha, pendingTurnId: null });
  store.setPull(runId, { number: 1, url: `/runs/${runId}`, headSha: documentSha });
  store.addRound({ runId, pieceId: piece.id, headSha, reviewerSession: reviewer.id });
  const verdict: Verdict = { schemaVersion: 2, pieceId: piece.id, headSha, round: 1, verdict: 'approve',
    criteriaChecks: [{ index: 1, status: 'pass', evidence: '@scope/stream memory stayed flat.' },
      { index: 2, status: 'pass', evidence: 'Empty file passed.' }], findings: [] };
  store.updateRound(runId, piece.id, 1, { state: 'posted', verdict });
  store.updateSession(reviewer.id, { active: false });
  store.transition(runId, ['planning'], 'working');
  const { summary, history } = buildLocalCheckpoint({ ...input(), rounds: store.rounds(runId, piece.id) });
  const archive: LocalRunArchive = { snapshot: summary, history, headSha: 'd'.repeat(40), blobSha: 'e'.repeat(40),
    pull: localPull(summary, documentSha) };
  const reviewPath = 'docs/plans/issue-42/reviews/piece-stream-rows-round-1.md';
  const files = new Map([
    ...planDocuments(plan),
    [reviewPath, `# Piece review\n\nPassed checks.\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``],
  ]);
  const host = localGitHost({ baseSha: summary.baseSha, runSha: documentSha, files, reviewPath });
  return { archive, host, runId, files, reviewPath, headSha, documentSha, plan, verdict };
}
