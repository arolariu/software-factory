import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { describeSchema } from './schema.js';
import { openMigratedTestDb } from './test-db.test-helper.js';

const db: SQLite.Database = openMigratedTestDb();
afterAll(() => { db.close(); });

const tables = db.prepare<[], { name: string; strict: number }>(
  "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
).all();

/** Job documents that are still stored as they came from the artifact branch. They become columns and tables. */
const uncheckedJson = [
  'job_pending_completions.run_doc_json', 'job_runs.drafts_json', 'job_runs.external_ref_json', 'job_runs.input_snapshot_json',
  'job_runs.output_json', 'job_versions.contract_json', 'repository_issue_updates.result_json',
];

it('defines the tables and views of a slice in the schema file of that slice', () => {
  const root = resolve(import.meta.dirname, '../..');
  const files = readdirSync(resolve(import.meta.dirname, 'schema'));
  const defined = files.map((file) => [
    file.replace('.sql', ''),
    [...readFileSync(resolve(import.meta.dirname, 'schema', file), 'utf8').matchAll(/^CREATE (?:TABLE|VIEW) (\w+)/gm)].map(([, name]) => name).sort(),
  ]);
  const owned = files.map((file) => {
    const slice = file.replace('.sql', '');
    const fence = JSON.parse(readFileSync(resolve(root, 'slices', slice, 'fence.json'), 'utf8')) as { tables: string[] };
    return [slice, [...fence.tables].sort()];
  });
  expect(defined).toEqual(owned);
});

it('enforces the type of every column', () => {
  expect(tables.filter(({ strict }) => strict === 0).map(({ name }) => name)).toEqual([]);
});

it('checks that JSON columns hold JSON', () => {
  const schema = describeSchema(db);
  const unchecked = tables.flatMap(({ name: table }) => db.prepare<[string], string>("SELECT name FROM pragma_table_info(?) WHERE name GLOB '*_json'")
    .pluck().all(table)
    .filter((column) => !schema.get(`table ${table}`)!.includes(`json_valid ( ${column} )`))
    .map((column) => `${table}.${column}`));
  expect(unchecked.sort()).toEqual(uncheckedJson);
});

it('never repeats an index', () => {
  interface Index { table: string; name: string; unique: number; columns: string[]; where: string }
  const indexes = tables.flatMap(({ name: table }): Index[] => db.prepare<[string], { name: string; unique: number }>(
    'SELECT name, "unique" FROM pragma_index_list(?)',
  ).all(table).map(({ name, unique }) => ({
    table, name, unique,
    columns: db.prepare<[string], string | null>('SELECT name FROM pragma_index_info(?) ORDER BY seqno').pluck().all(name)
      .map((column, position) => column ?? `expression ${position} of ${name}`),
    where: describeSchema(db).get(`index ${name}`)?.split(' WHERE ')[1] ?? '',
  })));
  const repeated = indexes.filter((index) => index.unique === 0 && indexes.some((other) => other !== index && other.table === index.table
    && other.where === index.where
    && index.columns.every((column, position) => other.columns[position] === column)));
  expect(repeated.map(({ name }) => name)).toEqual([]);
});