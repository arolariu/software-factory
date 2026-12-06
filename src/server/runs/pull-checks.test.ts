import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore } from '../persistence/run-store.js';
import { createEffectsRunner } from './effects-runner.js';
import { createFakePorts, seedRun } from './fake-ports.js';
import type { PhaseContext } from './phase.js';
import { approveHeldRuns } from './pull-checks.js';
import type { WorkflowRunInfo } from './types.js';
import { createWorkMode } from './work-modes.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const now = () => 1_000_000;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: 'github_managed' });
  ports.state.pulls.push({
    number: 50, url: 'https://github.com/org/repo/pull/50', headSha: 'head-1', headRef: 'copilot/pr',
    headRepoId: '7', baseRef: 'main', state: 'open', merged: false, draft: true, authorLogin: 'Copilot',
    files: [{ path: 'src/app.ts', previousPath: null }], complete: true, closingIssueNumbers: [42],
  });
  const ctx: PhaseContext = {
    run: store.run(run.id)!, ports, store, effects: createEffectsRunner({ effects, store, now }),
    workMode: createWorkMode('github_managed'), now, newId: () => 'id-1', signal: undefined,
  };
  return { ctx, ports };
}

const heldRun = (id: string): WorkflowRunInfo => ({
  id, status: 'completed', conclusion: 'action_required', event: 'pull_request', headSha: 'head-1',
  pullNumbers: [50], url: null,
});

it('stops approving held runs mid-loop when write permission is withdrawn', async () => {
  const { ctx, ports } = fixture();
  let calls = 0;
  const result = await approveHeldRuns(
    ctx, null, { number: 50, headSha: 'head-1' }, [heldRun('901'), heldRun('902')], [],
    () => (++calls) === 1,
  );
  expect(result).toEqual({ pending: true, gate: null, refused: false });
  expect(ports.calls.filter((call) => call === 'github.approveWorkflowRun')).toHaveLength(0);
});

it('keeps approval pending when approving a held workflow run ends uncertain', async () => {
  const { ctx, ports } = fixture();
  ports.fault('github.approveWorkflowRun', 'refuse', 'PROVIDER_ERROR');
  const result = await approveHeldRuns(ctx, null, { number: 50, headSha: 'head-1' }, [heldRun('901')], []);
  expect(result).toEqual({ pending: true, gate: null, refused: false });
});
