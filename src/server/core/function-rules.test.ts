import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanFunctionViolations, type FunctionViolation } from './function-rules.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const baselineFile = 'function-rules.baseline.test.json';

/** `count` lines that add nothing to the complexity. */
const lines = (count: number): string => Array.from({ length: count }, (_, index) => `  void ${index};`).join('\n');
/** `count` lines that each add 1 to the complexity. */
const conditions = (count: number): string => Array.from({ length: count }, (_, index) => `  if (a === ${index}) return;`).join('\n');

describe('scanFunctionViolations', () => {
  const tempDirs: string[] = [];

  function scan(files: Record<string, string>): FunctionViolation[] {
    const root = mkdtempSync(join(tmpdir(), 'function-rules-'));
    tempDirs.push(root);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content, 'utf8');
    }
    return scanFunctionViolations(root);
  }

  const summarize = (violations: readonly FunctionViolation[]) =>
    violations.map(({ subject, location, ownLines, complexity }) => `${subject} ${location} ${ownLines} ${complexity}`);

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('reports a function with more than 60 own lines, with its numbers and what to do', () => {
    const violations = scan({
      'src/server/a.ts': `export function long() {\n${lines(59)}\n}\n\nexport function fits() {\n${lines(58)}\n}\n`,
    });

    expect(violations).toEqual([{
      subject: 'src/server/a.ts#long',
      location: 'src/server/a.ts:1',
      ownLines: 61,
      complexity: 1,
      message: expect.stringMatching(/^61 own lines \(limit 60\) and complexity 1 \(limit 15\)\. Move parts of it into functions of their own/),
    }]);
  });

  it('reports a function with a complexity above 15', () => {
    const violations = scan({
      'src/server/a.ts': `export function tangled(a: number) {\n${conditions(15)}\n}\n\nexport function fits(a: number) {\n${conditions(14)}\n}\n`,
    });

    expect(summarize(violations)).toEqual(['src/server/a.ts#tangled src/server/a.ts:1 17 16']);
  });

  it.each([
    ['if', 'if (a) return;'],
    ['for', 'for (;;) break;'],
    ['for…in', 'for (const key in b) void key;'],
    ['for…of', 'for (const item of b) void item;'],
    ['while', 'while (a) break;'],
    ['do…while', 'do break; while (a);'],
    ['catch', 'try { void a; } catch { void b; }'],
    ['case', 'switch (a) { case 1: break; }'],
    ['?:', 'void (a ? 1 : 2);'],
    ['&&', 'void (a && b);'],
    ['||', 'void (a || b);'],
    ['??', 'void (a ?? b);'],
  ])('adds 1 to the complexity for each %s', (_name, statement) => {
    const violations = scan({ 'src/server/a.ts': `export function f(a: any, b: any) {\n${conditions(14)}\n  ${statement}\n}\n` });

    expect(summarize(violations)).toEqual(['src/server/a.ts#f src/server/a.ts:1 17 16']);
  });

  it('adds nothing to the complexity for else, default, optional chaining or logical assignments', () => {
    const extra = '  if (b) void a; else void b;\n  switch (a) { default: break; }\n  void b?.c;\n  a ??= b; a ||= b; a &&= b;';
    const violations = scan({ 'src/server/a.ts': `export function f(a: any, b: any) {\n${conditions(13)}\n${extra}\n}\n` });

    expect(violations).toEqual([]);
  });

  it('counts the conditions in parameter defaults, also inside destructuring', () => {
    const violations = scan({
      'src/server/a.ts': `export function f(a: any, b = a ?? 1, { c = a || b }: any = {}) {\n${conditions(13)}\n}\n`,
    });

    expect(summarize(violations)).toEqual(['src/server/a.ts#f src/server/a.ts:1 15 16']);
  });

  it('counts the lines and conditions of a function inside on their own if it spans several lines', () => {
    const inner = `  const inner = (a: number) => {\n${lines(30)}\n${conditions(14)}\n  };`;
    const violations = scan({
      'src/server/a.ts': `export function outer(a: number) {\n${inner}\n${lines(40)}\n${conditions(10)}\n}\n`,
    });

    expect(violations).toEqual([]);
  });

  it('counts a function inside that fits on one line as own lines, but not its conditions', () => {
    const violations = scan({
      'src/server/a.ts': `export function outer(a: number, b: number) {\n${lines(59)}\n  const one = () => a && b && a && b;\n}\n`,
    });

    expect(summarize(violations)).toEqual(['src/server/a.ts#outer src/server/a.ts:1 62 1']);
  });

  it('names a function after its variable or property, or else after the nearest named function around it, and numbers the second', () => {
    const body = `{\n${conditions(15)}\n}`;
    const violations = scan({
      'src/server/a.ts': [
        `export function load(items: number[], a: number) {\n  items.map(() => ${body});\n  items.forEach(() => ${body});\n}`,
        `[1].map((a) => ${body});`,
        `export const save = (a: number) => ${body};`,
        `export const handlers = { run: (a: number) => ${body} };`,
        `export class Store {\n  constructor(a: number) ${body}\n  read(a: number) ${body}\n}`,
      ].join('\n'),
    });

    expect(violations.map(({ subject }) => subject)).toEqual([
      'src/server/a.ts#constructor',
      'src/server/a.ts#load',
      'src/server/a.ts#load (2)',
      'src/server/a.ts#module',
      'src/server/a.ts#read',
      'src/server/a.ts#run',
      'src/server/a.ts#save',
    ]);
  });

  it('reads both scripts of a Svelte file, with the line numbers of the file', () => {
    const violations = scan({
      'src/web/A.svelte': [
        '<script lang="ts" module>',
        `  export function shared(a: number) {\n${conditions(15)}\n  }`,
        '</script>',
        '',
        '<script lang="ts">',
        `  function local(a: number) {\n${conditions(15)}\n  }`,
        '</script>',
        '',
        '<p>{local(1)}</p>',
      ].join('\n'),
    });

    expect(summarize(violations)).toEqual([
      'src/web/A.svelte#local src/web/A.svelte:22 17 16',
      'src/web/A.svelte#shared src/web/A.svelte:2 17 16',
    ]);
  });

  it('reads a Svelte file with one script or none', () => {
    const violations = scan({
      'src/web/A.svelte': `<script lang="ts">\n  function local(a: number) {\n${conditions(15)}\n  }\n</script>\n\n<p>{local(1)}</p>\n`,
      'src/web/B.svelte': '<p>Nothing to run</p>\n',
    });

    expect(summarize(violations)).toEqual(['src/web/A.svelte#local src/web/A.svelte:2 17 16']);
  });

  it('numbers unnamed functions in both scripts of a Svelte file in the order of the file', () => {
    const body = `{\n${conditions(15)}\n}`;
    const violations = scan({
      'src/web/A.svelte': `<script lang="ts">\n  [1].map((a) => ${body});\n</script>\n\n<script lang="ts" module>\n  [2].map((a) => ${body});\n</script>\n`,
    });

    expect(summarize(violations)).toEqual([
      'src/web/A.svelte#module src/web/A.svelte:2 17 16',
      'src/web/A.svelte#module (2) src/web/A.svelte:22 17 16',
    ]);
  });

  it('skips tests, test helpers, declaration files and files outside src', () => {
    const tangled = `export function tangled(a: number) {\n${conditions(15)}\n}\n`;
    const violations = scan({
      'src/server/a.test.ts': tangled,
      'src/server/a.test-helper.ts': tangled,
      'src/server/a.d.ts': tangled,
      'src/web/A.test-helper.svelte': `<script lang="ts">\n${tangled}</script>\n`,
      'scripts/a.ts': tangled,
    });

    expect(violations).toEqual([]);
  });

  it('names a Svelte file that cannot be parsed', () => {
    expect(() => scan({ 'src/web/A.svelte': '<script lang="ts">\n  let a = ;\n</script>\n' }))
      .toThrow(/^src\/web\/A\.svelte can't be parsed: /);
  });

  it('lists every function that shares a subject in each of their messages, because the numbers follow the file', () => {
    const handler = (name: string) => `const ${name} = { handler(a: number) {\n${conditions(15)}\n} };`;
    const violations = scan({ 'src/server/a.ts': `${handler('first')}\n${handler('second')}\n` });

    expect(summarize(violations)).toEqual([
      'src/server/a.ts#handler src/server/a.ts:1 17 16',
      'src/server/a.ts#handler (2) src/server/a.ts:18 17 16',
    ]);
    for (const { message } of violations) {
      expect(message).toMatch(/ 2 functions above the limit share this subject and are numbered in the order of the file: /);
      expect(message).toContain('src/server/a.ts:1 (17 own lines, complexity 16), src/server/a.ts:18 (17 own lines, complexity 16).');
      expect(message).toMatch(/A new one takes the number of the one it comes before, so check each and split the new one\.$/);
    }
  });

  it('keeps the message of a function whose subject no other function shares', () => {
    const [violation] = scan({ 'src/server/a.ts': `export function f(a: number) {\n${conditions(15)}\n}\n` });

    expect(violation?.message).not.toMatch(/share this subject/);
  });
});

describe('repository functions', () => {
  /** Lists the functions above the limit that are not in the baseline, and the entries of the baseline that no longer are. */
  function compare(violations: readonly FunctionViolation[], baseline: readonly string[]) {
    const found = violations.map(({ subject }) => subject);
    return {
      added: violations
        .filter(({ subject }) => !baseline.includes(subject))
        .map(({ subject, location, message }) => `${subject} (${location}): ${message}`),
      fixed: baseline.filter((subject) => !found.includes(subject)),
      found,
    };
  }

  /** Explains every difference from the baseline in one message, which is empty if there is none. */
  function explain({ added, fixed }: Pick<ReturnType<typeof compare>, 'added' | 'fixed'>): string {
    const section = (title: string, entries: readonly string[]) =>
      entries.length === 0 ? [] : [title, ...entries.map((entry) => `  ${entry}`)];
    return [
      ...(added.length > 0 && fixed.length > 0
        ? [`If you renamed a function or moved a file, update its entry in ${baselineFile} and keep the list sorted. For all others:`]
        : []),
      ...section(`New functions above the limit. Split them; do not add them to ${baselineFile}:`, added),
      ...section(`Functions within the limit now. Delete them from ${baselineFile}:`, fixed),
    ].join('\n');
  }

  const violation: FunctionViolation = {
    subject: 'src/a.ts#load', location: 'src/a.ts:4', ownLines: 61, complexity: 3, message: '61 own lines.',
  };

  it('names a new function above the limit and an entry that is no longer needed, and suggests a rename for both', () => {
    expect(explain(compare([violation], ['src/a.ts#read']))).toBe([
      `If you renamed a function or moved a file, update its entry in ${baselineFile} and keep the list sorted. For all others:`,
      `New functions above the limit. Split them; do not add them to ${baselineFile}:`,
      '  src/a.ts#load (src/a.ts:4): 61 own lines.',
      `Functions within the limit now. Delete them from ${baselineFile}:`,
      '  src/a.ts#read',
    ].join('\n'));
  });

  it('does not mention renaming when functions are only new or only fixed', () => {
    expect(explain(compare([violation], []))).toMatch(/^New functions above the limit\./);
    expect(explain(compare([], ['src/a.ts#load']))).toMatch(/^Functions within the limit now\./);
    expect(explain(compare([violation], ['src/a.ts#load']))).toBe('');
  });

  it('has exactly the functions in the baseline', () => {
    const baseline = JSON.parse(readFileSync(resolve(import.meta.dirname, baselineFile), 'utf8')) as string[];
    const result = compare(scanFunctionViolations(repoRoot), baseline);

    const differences = explain(result);
    if (differences) expect.fail(differences);
    expect(baseline, 'The baseline is not sorted').toEqual(result.found);
  });
});
