import SQLite from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { migrate } from '../../../core/persistence/migrations.js';
import { openV56TestDb } from '../../../core/persistence/test-db.test-helper.js';

/** Stored columns that don't mark a run: a time alone is no news, and a snapshot doesn't contain the others. */
const unmarked: Record<string, string[]> = {
  run_plan_revisions: [],
  run_pieces: ['updated_at'],
  run_piece_checks: [],
  run_piece_dependencies: [],
  run_piece_closed_pulls: [],
  run_sessions: ['seq', 'observed_at', 'updated_at'],
  run_review_rounds: ['updated_at'],
  run_cost_checkpoints: ['updated_at'],
  run_conflict_stages: ['updated_at'],
  run_conflict_attempts: ['updated_at'],
  run_effects: ['seq', 'connection_generation', 'updated_at'],
  run_activity: ['id'],
};
const published = Object.keys(unmarked);

type Column = { name: string; type: string; pk: number };
let db: SQLite.Database;
let snapshot: Buffer;

beforeAll(() => {
  const seed = openV56TestDb();
  try {
    migrate(seed);
    seed.exec("UPDATE runs SET sync_mode = 'owned'");
    snapshot = seed.serialize();
  } finally { seed.close(); }
});

beforeEach(() => {
  db = new SQLite(snapshot);
  db.pragma('foreign_keys = OFF');
  db.pragma('ignore_check_constraints = ON');
});
afterEach(() => { db.close(); });

const versions = () => db.prepare('SELECT sum(snapshot_version) FROM runs').pluck().get() as number;
const columnsOf = (table: string) => db.prepare<[string], Column>('SELECT name, type, pk FROM pragma_table_info(?)').all(table);

/** Runs `work`, returns how much it raised the versions and undoes it. */
function raisedBy(work: () => void): number {
  const before = versions();
  db.exec('SAVEPOINT change');
  work();
  const raised = versions() - before;
  db.exec('ROLLBACK TO change; RELEASE change');
  return raised;
}

/** One row of `table` and the condition that finds it. A confirmed write can't change, so another one is used. */
function oneRow(table: string) {
  const columns = columnsOf(table);
  const names = columns.map(({ name }) => name).join();
  const row = db.prepare(`SELECT ${names} FROM ${table}${table === 'run_effects' ? " WHERE state <> 'confirmed'" : ''} LIMIT 1`)
    .get() as Record<string, unknown>;
  expect(row, `${table} has no row in the fixture`).toBeDefined();
  const where = columns.filter(({ pk }) => pk > 0).map(({ name }) => `${name} = @${name}`).join(' AND ');
  return { columns, names, row, where };
}

function changed({ name, type }: Column): string {
  if (name.endsWith('_json')) return `json_set(coalesce(${name}, '{}'), '$.changed', 1)`;
  return type === 'TEXT' ? `coalesce(${name}, '') || 'x'` : `coalesce(${name}, 0) + 1000`;
}

it.each(published)('marks a run when any published column of %s changes', (table) => {
  const { columns, row, where } = oneRow(table);
  const stored = columns.filter(({ name }) => name !== 'run_id');
  const update = (column: Column) => { db.prepare(`UPDATE ${table} SET ${column.name} = ${changed(column)} WHERE ${where}`).run(row); };
  expect(stored.filter((column) => raisedBy(() => { update(column); }) === 0).map(({ name }) => name).sort())
    .toEqual([...unmarked[table]!].sort());
  expect(raisedBy(() => { db.prepare(`UPDATE ${table} SET ${stored.map(({ name }) => `${name} = ${name}`).join()}`).run(); })).toBe(0);
});

it.each(published)('marks a run when a row of %s is added or deleted', (table) => {
  const { columns, names, row, where } = oneRow(table);
  const remove = () => { db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(row); };
  expect(raisedBy(remove)).toBe(1);
  expect(raisedBy(() => {
    remove();
    db.prepare(`INSERT INTO ${table} (${names}) VALUES (${columns.map(({ name }) => `@${name}`).join()})`).run(row);
  })).toBe(2);
});

it('leaves a mirrored run alone', () => {
  db.exec("UPDATE runs SET sync_mode = 'mirrored'");
  for (const table of published) {
    const { columns, row, where } = oneRow(table);
    for (const column of columns.filter(({ name }) => name !== 'run_id')) {
      expect(raisedBy(() => { db.prepare(`UPDATE ${table} SET ${column.name} = ${changed(column)} WHERE ${where}`).run(row); })).toBe(0);
    }
    expect(raisedBy(() => { db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(row); })).toBe(0);
  }
});

it.each([
  'run_activity_events', 'run_local_turns', 'run_local_turn_statuses', 'run_local_turn_assets', 'run_workspaces', 'run_requests', 'run_defaults',
])('ignores %s, which a snapshot does not contain', (table) => {
  const { columns, row, where } = oneRow(table);
  for (const column of columns.filter(({ name }) => name !== 'run_id')) {
    expect(raisedBy(() => { db.prepare(`UPDATE ${table} SET ${column.name} = ${changed(column)} WHERE ${where}`).run(row); })).toBe(0);
  }
  expect(raisedBy(() => { db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(row); })).toBe(0);
});