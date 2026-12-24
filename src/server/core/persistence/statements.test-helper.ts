import { join, relative, resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import ts from 'typescript';

const serverDirectory = resolve(import.meta.dirname, '../..');

/** Where a statement is prepared, with the path below `src/server/`. */
export type CallSite = { file: string; line: number };
export type RecordedStatement = CallSite & { sql: string };

/** The first caller outside this helper and the telemetry wrapper. */
function callerOf(stack: string): CallSite {
  for (const [, path, line] of stack.replaceAll('\\', '/').matchAll(/\/src\/server\/([^\s:?)]+)(?:\?[^\s:)]*)?:(\d+):\d+/g)) {
    if (!/statements\.test(-helper)?\.ts$|core\/telemetry\/sqlite\.ts$/.test(path!)) return { file: path!, line: Number(line) };
  }
  throw new Error('A statement was prepared outside src/server.');
}

/** Wraps `db` so that every statement is recorded with the place that prepares it. */
export function recordStatements(db: SQLite.Database): { db: SQLite.Database; statements: RecordedStatement[] } {
  const statements: RecordedStatement[] = [];
  const recorder = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (sql: string) => {
          statements.push({ sql, ...callerOf(new Error().stack!) });
          return target.prepare(sql);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: recorder, statements };
}

/** Name of the outermost function around `node`. */
function ownerOf(node: ts.Node): string {
  let owner = '';
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) && parent.name) owner = parent.name.text;
  }
  return owner;
}

/**
 * Finds every `.prepare(…)` and `.exec(…)` on a database, whatever the variable is called. By default it searches the
 * server's own code, without tests, fixtures, fakes and proofs.
 */
export function findStatementCalls(files?: readonly string[]): (CallSite & { owner: string })[] {
  const config = ts.getParsedCommandLineOfConfigFile(join(serverDirectory, '../../tsconfig.server.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic({ messageText }) { throw new Error(ts.flattenDiagnosticMessageText(messageText, ' ')); },
  })!;
  const searched = files ?? config.fileNames.filter((file) =>
    file.includes('/src/server/') && !/\.test(-helper)?\.ts$|\/proofs\/|\/fixtures\.ts$|\/fake-ports\.ts$/.test(file));
  const program = ts.createProgram(searched, config.options);
  const checker = program.getTypeChecker();
  const isDatabaseCall = (name: ts.Node) => checker.getSymbolAtLocation(name)?.declarations
    ?.some((declaration) => declaration.getSourceFile().fileName.includes('/better-sqlite3/')) ?? false;
  return searched.flatMap((path) => {
    const source = program.getSourceFile(path)!;
    const file = relative(serverDirectory, path).replaceAll('\\', '/');
    const calls: (CallSite & { owner: string })[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(?:prepare|exec)$/.test(node.expression.name.text)
        && isDatabaseCall(node.expression.name)) {
        const { line } = source.getLineAndCharacterOfPosition(node.expression.name.getStart());
        calls.push({ file, line: line + 1, owner: ownerOf(node) });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return calls;
  });
}

/** A whole read of a large table, or an index without a statement, that is accepted for a stated reason. */
export type StatementException = { reason: string } & ({ sql: string } | { index: string });

const largeTables = ['run_activity_events', 'run_activity', 'repository_rows', 'job_runs'];
const oneLine = (sql: string) => sql.replace(/\s+/g, ' ').trim();

/** The query plan, without running the statement. Every parameter is bound to NULL. */
function planOf(db: SQLite.Database, sql: string): string[] {
  const text = sql.replace(/'(?:[^']|'')*'/g, "''");
  const named = [...text.matchAll(/@(\w+)/g)].map(([, name]) => [name!, null]);
  const positional = [...text.matchAll(/\?/g)].map(() => null);
  const statement = db.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`);
  return statement.all(...positional, ...(named.length > 0 ? [Object.fromEntries(named) as object] : [])).map(({ detail }) => detail);
}

/** Tables that lose rows when a statement deletes from `tables`, including through ON DELETE CASCADE. */
function deletedTables(references: readonly ForeignKey[], tables: readonly string[]): Set<string> {
  const deleted = new Set(tables);
  for (let size = -1; size !== deleted.size;) {
    size = deleted.size;
    for (const { child, parent, cascades } of references) if (cascades && deleted.has(parent)) deleted.add(child);
  }
  return deleted;
}
interface ForeignKey { child: string; parent: string; columns: string[]; cascades: boolean }

function foreignKeys(db: SQLite.Database, tables: readonly string[]): ForeignKey[] {
  return tables.flatMap((child) => {
    const rows = db.prepare<[string], { id: number; table: string; from: string; on_delete: string }>(
      'SELECT id, "table", "from", on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq',
    ).all(child);
    return [...Map.groupBy(rows, ({ id }) => id).values()].map((key) => ({
      child, parent: key[0]!.table, columns: key.map(({ from }) => from), cascades: key[0]!.on_delete === 'CASCADE',
    }));
  });
}

/** Checks statements against the schema of `db` and its indexes against the statements. Returns one message per problem. */
export function checkStatements(
  db: SQLite.Database, statements: readonly string[], exceptions: readonly StatementException[],
): string[] {
  const distinct = [...new Set(statements.map(oneLine))];
  const accepted = new Map(exceptions.map((exception) => ['sql' in exception ? oneLine(exception.sql) : exception.index, false]));
  const isAccepted = (subject: string) => accepted.has(subject) && accepted.set(subject, true) !== undefined;
  const usedIndexes = new Set<string>();
  const problems: string[] = [];

  for (const sql of distinct) {
    const positional = /\bINSERT(?: OR \w+)? INTO (\w+) VALUES\b/i.exec(sql);
    if (positional) problems.push(`${positional[1]}: name the columns of this INSERT. ${sql}`);
    let plan: string[];
    try {
      plan = planOf(db, sql);
    } catch (error) {
      problems.push(`${(error as Error).message}. ${sql}`);
      continue;
    }
    for (const step of plan) {
      const index = /USING (?:COVERING )?INDEX (\w+)/.exec(step)?.[1];
      if (index) usedIndexes.add(index);
      const scanned = /^SCAN (\w+)/.exec(step)?.[1];
      // Without a WHERE, a LIMIT ends the read early. With one, the read can still visit every row.
      if (scanned === undefined || (index && /\bLIMIT\b/i.test(sql) && !/\bWHERE\b/i.test(sql))) continue;
      const table = largeTables.find((name) => name === scanned
        || new RegExp(`\\b${name} (?:AS )?${scanned}\\b`, 'i').test(sql));
      if (table && !isAccepted(sql)) problems.push(`${table}: this statement reads the whole table. ${sql}`);
    }
  }

  const tables = db.prepare<[], string>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all();
  const references = foreignKeys(db, tables);
  const deleted = deletedTables(references, distinct.flatMap((sql) => /\bDELETE FROM (\w+)/i.exec(sql)?.[1] ?? []));
  for (const { child, parent, columns } of references.filter((key) => deleted.has(key.parent))) {
    // SQLite looks for the children of a deleted row with this query.
    const [step] = planOf(db, `SELECT 1 FROM ${child} WHERE ${columns.map((column) => `"${column}" = ?`).join(' AND ')}`);
    const index = /USING (?:COVERING )?INDEX (\w+)/.exec(step!)?.[1];
    if (step!.startsWith('SEARCH')) {
      if (index) usedIndexes.add(index);
    } else {
      problems.push(`${child}(${columns.join(', ')}): deleting from ${parent} reads this whole table. Add an index.`);
    }
  }
  const indexes = tables.flatMap((table) =>
    db.prepare<[string], string>('SELECT name FROM pragma_index_list(?) WHERE "unique" = 0').pluck().all(table));
  for (const name of indexes) {
    if (!usedIndexes.has(name) && !isAccepted(name)) problems.push(`${name}: no statement uses this index.`);
  }
  for (const [subject, needed] of accepted) if (!needed) problems.push(`This exception is not needed: ${subject}`);
  return problems;
}
