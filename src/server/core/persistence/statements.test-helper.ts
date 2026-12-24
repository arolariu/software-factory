import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

/** Finds every `.prepare(…)` on a database in the server's own code. Tests, fixtures, fakes and proofs don't count. */
export function findPrepareCalls(): (CallSite & { owner: string })[] {
  const files = readdirSync(serverDirectory, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.ts') && !/\.test(-helper)?\.ts$|\/proofs\/|\/fixtures\.ts$|\/fake-ports\.ts$/.test(file));
  return files.flatMap((file) => {
    const text = readFileSync(join(serverDirectory, file), 'utf8');
    if (!text.includes('.prepare')) return [];
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const calls: (CallSite & { owner: string })[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'prepare'
        && /\bdb$/.test(node.expression.expression.getText())) {
        const { line } = source.getLineAndCharacterOfPosition(node.expression.name.getStart());
        calls.push({ file, line: line + 1, owner: ownerOf(node) });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return calls;
  });
}