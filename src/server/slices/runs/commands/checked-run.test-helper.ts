import type SQLite from 'better-sqlite3';
import { createFactoryInstanceStore } from '../../settings/module.js';
import { createActivityEventBus } from '../activity/bus.js';
import { createActivityIngest } from '../activity/ingest.js';
import { createEffectsRunner } from '../effects-runner.js';
import { createRunEngine } from '../engine/engine.js';
import { defaultWorkMode } from '../engine/reconcile.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../fake-ports.js';
import { documentPaths, reviewPath } from '../instructions/document-contracts.js';
import type { VerdictV2 } from '../instructions/verdict-v2.js';
import { actOnVerdict } from '../review-tick.js';
import { createRunBranchSync } from '../snapshot-hydrator.js';
import { createRunEffects } from '../store/run-effects.js';
import { createRunStore } from '../store/store.js';
import type { WorkMode } from '../types.js';
import { createRunCommands, type RunCommandsDeps } from './commands.js';

export function branchSync(db: SQLite.Database) {
  const store = createRunStore(db);
  return createRunBranchSync({
    db, store, effects: createRunEffects(db),
    factoryInstance: createFactoryInstanceStore(db, { defaultHostname: () => 'Origin', newId: () => 'origin' }),
    activityIngest: createActivityIngest({ store, bus: createActivityEventBus() }),
    cancelInFlightRun: () => {}, now: () => 10_000,
  });
}

export function checkedRun(db: SQLite.Database, requesterId = 'alice', workMode: WorkMode = 'github_managed', base: string | null = fakeBaseMainSha) {
  const clock = { now: 1_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  const { state, copilot, github } = ports;
  if (workMode === 'byoc') {
    db.prepare('INSERT OR IGNORE INTO users VALUES (?)').run(requesterId);
    db.prepare(`INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('runner',?,'box','pk','linux','x64','1.0.0',1,'paired',1,2,1,1)`).run(requesterId);
  }
  const { id: runId } = seedRun(db, store, { requesterId, workMode, runnerId: workMode === 'byoc' ? 'runner' : null });
  const plan = {
    schemaVersion: 2 as const, issueNumber: 42, summary: 'Encode a cursor and document it.',
    goal: 'Support large imports.', nonGoals: ['Change the UI.'], constraints: ['Keep the API stable.'],
    risks: [{ risk: 'Lost rows.', mitigation: 'Test cursor boundaries.' }],
    pieces: ['p1', 'p2'].map((id) => ({
      id, title: `Page cursor ${id}`, scope: 'Encode the offset.', acceptanceChecks: ['No skipped rows.'],
      targetPaths: [`src/${id}.ts`], verification: ['npm test'], visualEvidenceRequired: false,
      dependsOn: id === 'p1' ? [] : ['p1'],
    })),
  };
  const paths = documentPaths(42);
  const planText = [
    '# Plan', '## Problem', 'Lost rows.', '## Goals', 'Stable cursor.', '## Non-goals', 'UI.',
    '## Approach', '```mermaid\nflowchart LR\n  A --> B\n```', '## Risks', 'Boundary cases.',
    '## Pieces', 'Two pieces.', `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``,
  ].join('\n\n');
  state.files.set(fakeBaseMainSha, new Map());
  const { taskId } = copilot.openPull({ closes: 42, files: {
    [paths.plan]: planText,
    [paths.adr]: '# ADR\n## Context\nImports.\n## Decision\nCursors.\n## Alternatives\nOffsets.\n## Consequences\nStable pages.',
  } });
  copilot.task(taskId, 'completed');
  const pull = state.pulls[0]!;
  pull.baseSha = fakeBaseMainSha;
  const initial = pull.headSha;
  const session = { runId, workMode, model: 'auto', reasoningEffort: null, sessionId: null, pendingTurnId: null };
  const planner = store.addSession({ ...session, role: 'planner', pieceId: null, headSha: base });
  store.updateSession(planner.id, { active: false });
  store.setPull(runId, pull);
  store.appendRevision(runId, plan, { headSha: initial, outsideFiles: 0 });
  store.transition(runId, ['planning'], 'awaiting_approval');
  const access: { grant: ReturnType<RunCommandsDeps['access']>; offered: boolean } = { grant: 'valid', offered: true };
  const unused = async (): Promise<never> => { throw new Error('Unexpected agent access'); };
  const changes: string[] = [];
  const engine = createRunEngine({
    store, effects, now, access: { open: unused, openRepository: async () => github },
  });
  const deps = {
    store, effects, now, requestKey: new Uint8Array(32).fill(7), access: () => access.grant,
    capabilities: { options: unused, admit: unused, offered: () => access.offered },
    withCurrentRun: engine.withCurrentRun, onRunChanged: (id: string) => changes.push(id),
  };
  const commands = createRunCommands(deps);
  const approve = { decision: 'approve', requestId: 'decision-1', revision: 1 } as const;
  return { runId, store, effects, ports, pull, initial, plan, paths, session, clock, access, changes, deps, commands, approve, engine };
}

export async function pendingPiece(db: SQLite.Database, requesterId = 'alice', finding = true, workMode: WorkMode = 'github_managed') {
  const f = checkedRun(db, requesterId, workMode);
  const { runId, store, effects, session, plan, ports, pull, initial, deps: { now } } = f;
  const pieceId = 'p1';
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  store.transition(runId, ['awaiting_approval'], 'working');
  const implementation = store.addSession({ ...session, role: 'implementer', pieceId, headSha: initial, startsPiece: true });
  store.updateSession(implementation.id, { active: false });
  const code = ports.copilot.commit(pull.number, { 'src/p1.ts': 'export const offset = 1;' });
  const reviewer = store.addSession({ ...session, role: 'reviewer', pieceId, headSha: code });
  store.addRound({ runId, pieceId, headSha: code, reviewerSession: reviewer.id });
  store.updateSession(reviewer.id, { active: false });
  const verdict: VerdictV2 = {
    schemaVersion: 2, pieceId, round: 1, headSha: code, verdict: finding ? 'changes_requested' : 'approve',
    criteriaChecks: [{ index: 1, status: finding ? 'fail' : 'pass', evidence: finding ? 'First row missing.' : 'All rows present.' }],
    findings: finding ? [{ severity: 'high', criterionIndex: 1, path: 'src/p1.ts', summary: 'Skips a row.', suggestion: 'Use zero.' }] : [],
  };
  const head = ports.copilot.commit(pull.number, {
    [reviewPath(42, pieceId, 1)]: `# Review\n\nChecked paging.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``,
  });
  store.setPull(runId, pull);
  store.updatePiece(runId, pieceId, { state: 'in_review', roundsUsed: 2 });
  store.updateRound(runId, pieceId, 1, { state: 'posted', verdict });
  ports.state.statuses.set(head, [{ context: 'cursor-check', state: 'error', url: null }]);
  await actOnVerdict({
    store, run: store.run(runId)!, ports, effects: createEffectsRunner({ store, effects, now }), now,
    signal: undefined, newId: () => 'decision-a', workMode: defaultWorkMode(),
  }, store.pieces(runId)[0]!, store.rounds(runId, pieceId)[0]!, pull);
  const control = store.reviewControl(runId, pieceId)!;
  if (!control.decision) throw new Error('Expected a pending decision');
  const binding = { pieceId, expectedHeadSha: head, reviewAttempt: 1, decisionId: control.decision.id };
  const fix = { ...binding, requestId: 'fix', action: 'request_fix_review' } as const;
  const accept = { ...binding, requestId: 'accept', action: 'accept_piece_risk' } as const;
  const recheck = { ...binding, requestId: 'check', action: 'recheck_piece' } as const;
  ports.calls.length = 0;
  return { ...f, pieceId, head, code, verdict, reviewer, control, fix, accept, recheck };
}
