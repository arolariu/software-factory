import { readdirSync, readFileSync } from 'node:fs';
import SQLite from 'better-sqlite3';

/** The current schema, one file per slice. Every table, index, trigger and view is defined here and nowhere else. */
const schemaDirectory = new URL('./schema/', import.meta.url);

/** Comments, quoted text, words and single characters. Whitespace is left out. */
const sqlToken = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\w+|[^\s\w]/g;
const quotedName = /^"(\w+)"$/;

function normalizeSql(sql: string): string {
  return (sql.match(sqlToken) ?? [])
    .filter((token) => !token.startsWith('--') && !token.startsWith('/*'))
    .map((token) => token.replace(quotedName, '$1'))
    .join(' ');
}

/** Creates every table, index, trigger and view of the current schema. */
export function createSchema(db: SQLite.Database): void {
  const files = readdirSync(schemaDirectory).filter((file) => file.endsWith('.sql')).sort();
  db.exec(files.map((file) => readFileSync(new URL(file, schemaDirectory), 'utf8')).join('\n'));
}

/** Maps `type name` to the object's SQL without comments, spacing or quoted names. Leaves out SQLite's own objects. */
export function describeSchema(db: SQLite.Database): ReadonlyMap<string, string> {
  const objects = db.prepare<[], { type: string; name: string; sql: string }>(
    "SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY type, name",
  ).all();
  return new Map(objects.map(({ type, name, sql }) => [`${type} ${name}`, normalizeSql(sql)]));
}

let expected: ReadonlyMap<string, string> | undefined;

/** The description of a new database, computed once per process. */
export function expectedSchema(): ReadonlyMap<string, string> {
  if (expected === undefined) {
    const db = new SQLite(':memory:');
    try {
      createSchema(db);
      expected = describeSchema(db);
    } finally {
      db.close();
    }
  }
  return expected;
}
