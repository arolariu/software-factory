import { afterAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.js';
import { openV56TestDb } from './test-db.test-helper.js';

const db = openV56TestDb();
migrate(db);
afterAll(() => { db.close(); });

/** Tables that record external writes, with the states each one allows. */
const ledgers = new Map(db.prepare<[], { name: string; sql: string }>("SELECT name, sql FROM sqlite_schema WHERE type = 'table'").all()
  .flatMap(({ name, sql }) => {
    const states = [...(/CHECK \(state IN \(([^)]+)\)/.exec(sql)?.[1] ?? '').matchAll(/'(\w+)'/g)].map(([, state]) => state!);
    return states.includes('confirmed') ? [[name, states] as const] : [];
  }));

it('guards every table that records external writes', () => {
  const triggers = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB '*_confirmed_final' ORDER BY name").pluck().all();
  expect(triggers).toEqual([...ledgers.keys()].sort().map((table) => `${table}_confirmed_final`));
});

describe('keeps a confirmed write confirmed', () => {
  it.each([
    'artifact_effects', 'issue_brainstorm_publications', 'job_draft_publish_effects', 'job_github_launch_effects',
    'local_git_operations', 'repository_issue_updates', 'run_effects',
  ])('%s', (table) => {
    const others = ledgers.get(table)!.filter((state) => state !== 'confirmed');
    expect(others.length).toBeGreaterThan(1);
    for (const state of others) {
      expect(() => db.prepare(`UPDATE ${table} SET state = ? WHERE state = 'confirmed'`).run(state), state).toThrow('a confirmed write is final');
    }
    expect(db.prepare(`UPDATE ${table} SET state = 'confirmed' WHERE state = 'confirmed'`).run().changes).toBeGreaterThan(0);
  });
});
