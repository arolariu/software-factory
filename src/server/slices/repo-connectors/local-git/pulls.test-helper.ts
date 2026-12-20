import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createRuns } from '../../runs/module.js';
import { createRunStore } from '../../runs/store/store.js';
import type { LocalTurnLaunch } from '../../runs/runtimes/factory-managed/sessions/types.js';
import { type connectedFixture, localInstance } from './fixtures.js';
import { createLocalGitConnector } from './connector.js';
import { createLocalSelections } from './selection.js';

type Connected = Awaited<ReturnType<typeof connectedFixture>>;

export function runService({ db, connector, data }: Pick<Connected, 'db' | 'connector' | 'data'>) {
  const launches: LocalTurnLaunch[] = [];
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected hosted call'); };
  const runs = createRuns({
    db, cursorKey: Buffer.alloc(32), localGit: connector, fetcher: unsupported,
    options: { settings: () => ({ mode: 'all' }), workspacesRoot: join(data, 'workspaces') },
    identity: {
      repositoryContext: connector.resolve, readGrant: () => 'valid', readTokens: unsupported,
      readCopilotToken: async () => 'fixture', copilotLaunchAccount: (_, id) =>
        id === 'model' ? { id, identityId: 'inference' } : undefined,
      copilotAccounts: () => ({ defaultAccountId: 'model', items: [{
        id: 'model', host: 'github.com', accountLabel: 'Fixture', state: 'connected', entitlement: 'verified',
      }] }),
    },
    catalog: async () => ({ models: [{ id: 'gpt-5', name: 'Model', reasoning: [], defaultReasoning: null, policy: 'enabled' }] }),
    supervisor: { enqueue: (turn) => launches.push(turn), isLive: () => false, abortForRun: async () => {},
      abortAll: async () => {}, recoverInterrupted: () => 0 },
  });
  onTestFinished(() => runs.close());
  return { runs, launches, store: createRunStore(db) };
}

export function writePlan(turn: LocalTurnLaunch) {
  const plan = {
    schemaVersion: 2, issueNumber: 1, summary: 'Document the output.', goal: 'Explain what the command prints.',
    constraints: ['Only documentation'], nonGoals: ['Code edits'], risks: [{ risk: 'Stale docs', mitigation: 'Review output' }],
    pieces: [{ id: 'p1', title: 'Document', scope: 'Explain the output.', targetPaths: ['README.md'],
      acceptanceChecks: ['Includes output'], verification: ['git diff --check'], dependsOn: [], visualEvidenceRequired: false }],
  };
  const dir = join(turn.workspacePath, 'docs', 'plans', 'issue-1');
  writeFileSync(join(dir, 'plan.md'), ['# Specification', '## Problem\nMissing help.', '## Goals\nSupply it.',
    '## Non-goals\nChanges to code.', '## Approach\n```mermaid\nflowchart LR\n  A --> B\n```',
    '## Risks\nStale help.', '## Pieces\nOne.', `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``].join('\n\n'));
  writeFileSync(join(dir, 'adr.md'), '# Decision\n## Context\nHelp.\n## Decision\nDocument it.\n## Alternatives\nNone.\n## Consequences\nClear output.\n');
  return { plan, dir };
}

export async function adopt(fixture: Connected) {
  const { owner, git, binding } = fixture;
  const { db, data, base } = localInstance(openMigratedTestDb());
  const copy = join(base, 'copied.git');
  git('clone', '--mirror', '--no-local', '-q', fixture.root, copy);
  const selections = createLocalSelections(db, data);
  const connector = createLocalGitConnector(db, selections);
  const service = runService({ db, data, connector });
  const [expectedTargetSha, expectedArtifactHead] = git(`--git-dir=${copy}`, 'rev-parse', 'main', binding.artifactBranch).split(/\r?\n/);
  if (!expectedTargetSha || !expectedArtifactHead) throw new Error('Missing committed tips in the copy');
  const { connectionId } = await connector.connectLocal(owner, {
    selectionId: await selections.stageLocalSelection(owner.id, copy),
    targetBranch: 'main', expectedTargetSha, expectedArtifactHead, requestId: 'adopt', confirmed: true,
  });
  return { ...service, db, connectionId, connector, git: (...args: string[]) => git(`--git-dir=${copy}`, ...args) };
}
