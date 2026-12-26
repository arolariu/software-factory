import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createProfilesStore } from '../../slices/repo-connectors/profiles-store.js';
import { createRunStore, type RunStore } from '../../slices/runs/store/store.js';
import { createDatabaseOwnerAssertion } from '../telemetry/routes.js';
import { openManagementRuntime } from './management-runtime.js';
import {
  checkStatements, findStatementCalls, recordStatements, type RecordedStatement, type StatementException,
} from '../persistence/statements.test-helper.js';
import { openMigratedTestDb } from '../persistence/test-db.test-helper.js';

/** Code that runs once, at startup or from an operator command, or that uses the vault. */
const oneTime = [
  'core/persistence/', 'core/telemetry/sqlite.ts', 'slices/identity/credentials.ts', 'slices/settings/owner-rebind.ts',
  'slices/repo-connectors/local-git/selection.ts#registerLocalRepository', 'slices/settings/setup.ts#assertManagementData',
  // Prepared once per disposable in-memory FTS5 store, never against the application schema.
  'slices/repository-information/ranking.ts#prepareCorpus',
];

/** These filters are the only SQL that is put together from parts at run time. */
function readActivityWithEveryFilter(store: RunStore): void {
  const filters = { minLevel: 3, categories: ['tool'], sessionRowId: 's', pieceId: 'p', afterSeq: 1, beforeSeq: 9 } as const;
  const names = Object.keys(filters) as (keyof typeof filters)[];
  for (let selected = 0; selected < 2 ** names.length; selected++) {
    const query = Object.fromEntries(names.filter((_, index) => selected & (1 << index)).map((name) => [name, filters[name]]));
    store.activityEvents('run', query);
    store.activityEvents('run', { ...query, tail: true });
  }
  for (const scope of [{}, { sessionRowId: 's' }, { pieceId: 'p' }, { sessionRowId: 's', pieceId: 'p' }]) {
    store.activityLevelCounts('run', scope);
    store.activityLevelCountsSnapshot('run', scope);
  }
}

/** Whole reads of large tables, and indexes without a statement, each with the reason it is fine. */
const exceptions: StatementException[] = [];

let directory: string;
let statements: RecordedStatement[];

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'factory-statements-'));
  const db = openMigratedTestDb();
  const recorded = recordStatements(db);
  const runtime = openManagementRuntime(recorded.db, directory, {
    publicOrigin: 'https://factory.example', githubClientId: 'client', inspectCopilot: () => Promise.reject(new Error('unused')),
  });
  createProfilesStore({ db: recorded.db, identity: {} as Parameters<typeof createProfilesStore>[0]['identity'] });
  createDatabaseOwnerAssertion(recorded.db);
  readActivityWithEveryFilter(createRunStore(recorded.db));
  statements = [...recorded.statements];
  await runtime.close();
  db.close();
});
afterAll(() => { rmSync(directory, { recursive: true, force: true }); });

it('prepares every statement when its store is created', () => {
  const prepared = new Set(statements.map(({ file, line }) => `${file}:${line}`));
  const later = findStatementCalls()
    .filter(({ file, owner }) => !oneTime.some((prefix) => `${file}#${owner}`.startsWith(prefix)))
    .map(({ file, line }) => `${file}:${line}`)
    .filter((site) => !prepared.has(site));
  expect(later).toEqual([]);
});

it('matches every statement to the schema, and every index to a statement', () => {
  const db = openMigratedTestDb();
  try {
    expect(checkStatements(db, statements.map(({ sql }) => sql), exceptions)).toEqual([]);
  } finally {
    db.close();
  }
});