import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { SCHEMA_VERSION } from './migrations.js';
import { openMigratedTestDb } from './test-db.test-helper.js';

const guide = readFileSync(resolve(import.meta.dirname, '../../../../docs/architecture/database.md'), 'utf8').replaceAll('\r\n', '\n');
const db: SQLite.Database = openMigratedTestDb();
afterAll(() => { db.close(); });

const names = (type: string) => db.prepare<[string], string>(
  "SELECT name FROM sqlite_schema WHERE type = ? AND name NOT GLOB 'sqlite_*'",
).pluck().all(type).sort();

/** The rows of every table under a level-two heading, without the header rows. */
function rowsUnder(heading: string): string[][] {
  const section = guide.split(/^## /m).find((part) => part.startsWith(`${heading}\n`));
  expect(section, `The guide has no "${heading}" section`).toBeDefined();
  return section!.split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => line.split(' | ').map((cell) => cell.replace(/^\| | \|$/g, '').trim()));
}
/** All names in the first cell: related tables can share a row. */
const namesIn = (rows: string[][]) => rows.flatMap(([cell]) => [...cell!.matchAll(/`([\w.]+)`/g)].map(([, name]) => name!)).sort();

it('describes every table, with its content and how long it is kept', () => {
  const rows = rowsUnder('Tables');
  expect(namesIn(rows)).toEqual(names('table'));
  for (const row of rows) {
    expect(row, row[0]).toHaveLength(3);
    expect(row.every((cell) => cell.length > 0), row[0]).toBe(true);
  }
});

it('gives a reason for every JSON column', () => {
  const columns = names('table').flatMap((table) => {
    const sql = db.prepare<[string], string>('SELECT sql FROM sqlite_schema WHERE name = ?').pluck().get(table)!;
    return db.prepare<[string], string>('SELECT name FROM pragma_table_info(?)').pluck().all(table)
      .filter((column) => column.endsWith('_json') || sql.includes(`json_valid(${column})`))
      .map((column) => `${table}.${column}`);
  });
  const rows = rowsUnder('JSON columns');
  expect(namesIn(rows)).toEqual(columns.sort());
  for (const row of rows) expect(row, row[0]).toHaveLength(2);
});

it('explains every trigger and view', () => {
  expect(namesIn(rowsUnder('Triggers and views'))).toEqual([...names('trigger'), ...names('view')].sort());
});

it('names the current version', () => {
  expect(guide).toContain(`The current version is **v${SCHEMA_VERSION}**`);
});
