import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { enclosingFunction } from './type-rules.js';

interface SvelteScript {
  readonly content: { readonly start: number; readonly end: number };
}

// Svelte's own types need the browser's, which server code must not see. A script that is missing is `undefined`.
const { parse } = createRequire(import.meta.url)('svelte/compiler') as {
  parse(source: string, options: { modern: true }): { module?: SvelteScript; instance?: SvelteScript };
};

/** Function above the limit. */
export interface FunctionViolation {
  /** `file#name`, stable across line changes. Further functions with the same subject in a file end in ` (2)`, ` (3)` and so on. */
  readonly subject: string;
  /** `file:line` where the function starts, relative to `rootDir`. */
  readonly location: string;
  /** All lines of the function, minus those of functions inside it that span several lines. */
  readonly ownLines: number;
  /** 1, plus 1 for each `if`, loop, `catch`, `case`, `?:`, `&&`, `||` and `??` outside the functions inside it. */
  readonly complexity: number;
  /** Names both numbers, the limits and what to do. */
  readonly message: string;
}

type FunctionWithBody = ts.FunctionLikeDeclaration & { readonly body: ts.ConciseBody };

const MAX_OWN_LINES = 60;
const MAX_COMPLEXITY = 15;

const BRANCHES = new Set([
  ts.SyntaxKind.IfStatement, ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForInStatement, ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement, ts.SyntaxKind.DoStatement, ts.SyntaxKind.CatchClause, ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.ConditionalExpression,
]);
const LOGICAL_OPERATORS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
]);

const isChecked = (path: string): boolean => !/\.(?:test|test-helper)\.(?:ts|svelte)$|\.d\.ts$/.test(path);

function hasBody(node: ts.Node): node is FunctionWithBody {
  return ts.isFunctionLike(node) && (node as ts.FunctionLikeDeclaration).body !== undefined;
}

function complexityOf(fn: FunctionWithBody): number {
  let complexity = 1;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (BRANCHES.has(node.kind) || (ts.isBinaryExpression(node) && LOGICAL_OPERATORS.has(node.operatorToken.kind))) complexity++;
    ts.forEachChild(node, visit);
  };
  for (const parameter of fn.parameters) visit(parameter);
  visit(fn.body);
  return complexity;
}

function ownLinesOf(fn: FunctionWithBody): number {
  const file = fn.getSourceFile();
  const lineOf = (position: number): number => file.getLineAndCharacterOfPosition(position).line;
  const inner = new Set<number>();
  const mark = (node: ts.Node): void => {
    if (!hasBody(node)) {
      ts.forEachChild(node, mark);
      return;
    }
    const first = lineOf(node.getStart(file));
    const last = lineOf(node.end);
    if (last > first) for (let line = first; line <= last; line++) inner.add(line);
  };
  ts.forEachChild(fn, mark);
  return lineOf(fn.end) - lineOf(fn.getStart(file)) + 1 - inner.size;
}

/** Returns the scripts of a TypeScript or Svelte file with the number of lines before each, in the order of the file. */
function scriptsOf(path: string, text: string): { code: string; lineOffset: number }[] {
  if (!path.endsWith('.svelte')) return [{ code: text, lineOffset: 0 }];
  let root: ReturnType<typeof parse>;
  try {
    root = parse(text, { modern: true });
  } catch (error) {
    throw new Error(`${path} can't be parsed: ${(error as Error).message}`, { cause: error });
  }
  return [root.module, root.instance]
    .filter((script) => script !== undefined)
    .sort((a, b) => a.content.start - b.content.start)
    .map(({ content }) => ({
      code: text.slice(content.start, content.end),
      lineOffset: text.slice(0, content.start).split('\n').length - 1,
    }));
}

/**
 * Numbers functions that would share a subject. The numbers follow the order of the file, so a new function takes the
 * number of the one it comes before, and each message lists the whole group.
 */
function numberSubjects(violations: readonly FunctionViolation[]): FunctionViolation[] {
  return [...Map.groupBy(violations, ({ subject }) => subject).values()].flatMap((group) => {
    if (group.length === 1) return group;
    const members = group.map(({ location, ownLines, complexity }) =>
      `${location} (${ownLines} own lines, complexity ${complexity})`).join(', ');
    return group.map((violation, index) => ({
      ...violation,
      subject: index === 0 ? violation.subject : `${violation.subject} (${index + 1})`,
      message: `${violation.message} ${group.length} functions above the limit share this subject and are numbered in ` +
        `the order of the file: ${members}. A new one takes the number of the one it comes before, so check each and ` +
        'split the new one.',
    }));
  });
}

/** Measures every function of a file and returns those above the limit, numbering the ones that would share a subject. */
function measureFile(path: string, text: string): FunctionViolation[] {
  const violations: FunctionViolation[] = [];
  for (const { code, lineOffset } of scriptsOf(path, text)) {
    const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (hasBody(node)) {
        const ownLines = ownLinesOf(node);
        const complexity = complexityOf(node);
        if (ownLines > MAX_OWN_LINES || complexity > MAX_COMPLEXITY) {
          violations.push({
            subject: `${path}#${enclosingFunction(node)}`,
            location: `${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 + lineOffset}`,
            ownLines,
            complexity,
            message: `${ownLines} own lines (limit ${MAX_OWN_LINES}) and complexity ${complexity} (limit ${MAX_COMPLEXITY}). ` +
              'Move parts of it into functions of their own that each do one thing. ' +
              'A function inside that spans several lines counts on its own.',
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return numberSubjects(violations);
}

/**
 * Measures every function in the TypeScript files and Svelte scripts under `rootDir/src`, without tests, test helpers and
 * `.d.ts` files, and returns those with more than 60 own lines or a complexity above 15, sorted by subject.
 *
 * Limits:
 * - Functions in Svelte markup, such as `onclick={() => …}`, are not measured.
 * - A function without a name gets the name of the nearest named function around it, or `module` at the top level. So does
 *   a class field such as `handle = () => …`. Its number follows the order of the file, so it changes when an earlier
 *   function with the same subject gets within the limit, and a new function takes the number of the one it comes
 *   before. That is why each message lists every function with its subject.
 */
export function scanFunctionViolations(rootDir: string): FunctionViolation[] {
  const root = resolve(rootDir);
  return ts.sys.readDirectory(join(root, 'src'), ['.ts', '.svelte'])
    .map((name) => relative(root, name).replaceAll('\\', '/'))
    .filter(isChecked)
    .flatMap((path) => measureFile(path, readFileSync(join(root, path), 'utf8')))
    // Subjects are unique, and sorted by code unit so that the order is the same everywhere.
    .sort((a, b) => (a.subject < b.subject ? -1 : 1));
}
