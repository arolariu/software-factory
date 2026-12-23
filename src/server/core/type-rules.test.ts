import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { scanTypeViolations, type TypeRuleException, type TypeRuleId, type TypeViolation } from './type-rules.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

// The first scan parses the TypeScript libraries, which is slow with coverage and other test files running.
describe('scanTypeViolations', { timeout: 60_000 }, () => {
  const tempDirs: string[] = [];

  /** Writes a source tree inside the repository, so that `typebox` resolves, and scans it. */
  function scan(files: Record<string, string>, exceptions?: readonly TypeRuleException[]): TypeViolation[] {
    mkdirSync(join(repoRoot, '.tsbuildinfo'), { recursive: true });
    const root = mkdtempSync(join(repoRoot, '.tsbuildinfo/type-rules-'));
    tempDirs.push(root);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content, 'utf8');
    }
    return scanTypeViolations({ rootDir: root, ...(exceptions && { exceptions }) });
  }

  /** Returns a test file that uses types, so that they are not reported as unused. */
  function using(types: Record<string, string>): Record<string, string> {
    const imports = Object.entries(types).map(([name, file]) => `import type { ${name} } from './${file}.js';`);
    return { 'src/server/uses.test.ts': imports.join('\n') };
  }

  const summarize = (violations: readonly TypeViolation[]) => violations.map(({ rule, subject }) => `${rule}: ${subject}`);

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  describe('duplicate-name', () => {
    it('reports a name exported by two files with both locations', () => {
      const violations = scan({
        'src/server/a.ts': 'export interface Thing { a: string }\n',
        'src/server/b.ts': '\nexport type Thing = string;\n',
        'src/server/a.test.ts': "import type { Thing } from './a.js';",
        'src/server/b.test.ts': "import type { Thing } from './b.js';",
      });

      expect(violations).toEqual([{
        rule: 'duplicate-name',
        subject: 'Thing',
        locations: ['src/server/a.ts:1', 'src/server/b.ts:2'],
        message: expect.stringContaining('2 files export a type named `Thing`'),
      }]);
    });

    it('reports one more violation for every further file', () => {
      const thing = 'export type Thing = string;\n';
      const violations = scan({ 'src/server/a.ts': thing, 'src/server/b.ts': thing, 'src/web/c.ts': thing });

      expect(summarize(violations).filter((entry) => entry.startsWith('duplicate-name'))).toEqual([
        'duplicate-name: Thing', 'duplicate-name: Thing (2)',
      ]);
    });

    it('allows private types with the same name and re-exports of one type', () => {
      expect(scan({
        'src/server/a.ts': 'interface Row { a: string }\nexport const a: Row = { a: "" };\nexport type Thing = string;\n',
        'src/server/b.ts': "interface Row { a: string }\nexport const b: Row = { a: '' };\nexport type { Thing } from './a.js';\n",
        ...using({ Thing: 'b' }),
      })).toEqual([]);
    });

    it('treats a schema constant and its type as one concept', () => {
      expect(scan({
        'src/server/a.ts': [
          "import Type, { type Static } from 'typebox';",
          'export const Thing = Type.Object({ a: Type.String() });',
          'export type Thing = Static<typeof Thing>;',
        ].join('\n'),
        ...using({ Thing: 'a' }),
      })).toEqual([]);
    });
  });

  describe('duplicate-shape', () => {
    const schemaOf = (name: string) => [
      "import Type, { type Static } from 'typebox';",
      `const Schema = Type.Object({ a: Type.String(), b: Type.Number(), c: Type.Boolean() });`,
      `export type ${name} = Static<typeof Schema>;`,
    ].join('\n');

    it.each([
      ['a readonly field', 'export interface B { readonly a: string; b: number; c: boolean }'],
      ['an alias', 'export type B = { a: string } & { b: number; c: boolean };'],
      ['an optional field that also allows undefined', 'export interface B { a: string; b: number; c: boolean; d?: string | undefined }'],
    ])('reports types with the same fields, one with %s', (_name, copy) => {
      const extra = copy.includes('d?') ? '; d?: string' : '';
      const violations = scan({
        'src/server/a.ts': `export interface A { a: string; b: number; c: boolean${extra} }`,
        'src/server/b.ts': copy,
        ...using({ A: 'a', B: 'b' }),
      });

      expect(violations).toEqual([{
        rule: 'duplicate-shape',
        subject: 'A = B',
        locations: ['src/server/a.ts:1', 'src/server/b.ts:1'],
        message: '`B` has the same fields as `A`. Use `A` from src/server/a.ts, or add an exception with a reason.',
      }]);
    });

    it('reports copied unions of data types', () => {
      const union = "= { kind: 'a'; a: string } | { kind: 'b'; b: number };";
      expect(summarize(scan({
        'src/server/a.ts': `export type A ${union}`,
        'src/server/b.ts': `export type B ${union}`,
        ...using({ A: 'a', B: 'b' }),
      }))).toEqual(['duplicate-shape: A = B']);
    });

    it('recommends the type that is derived from a schema', () => {
      const [violation] = scan({
        'src/server/a.ts': 'export interface A { a: string; b: number; c: boolean }',
        'src/server/b.ts': schemaOf('ThingDto'),
        ...using({ A: 'a', ThingDto: 'b' }),
      });

      expect(violation).toMatchObject({ rule: 'duplicate-shape', subject: 'A = ThingDto' });
      expect(violation!.message).toContain('Use `ThingDto` from src/server/b.ts');
    });

    it('allows two types derived from schemas', () => {
      expect(scan({
        'src/server/a.ts': schemaOf('A'), 'src/server/b.ts': schemaOf('B'), ...using({ A: 'a', B: 'b' }),
      })).toEqual([]);
    });

    it.each([
      ['a field is optional in only one', '{ a: string; b: number; c: boolean }', '{ a: string; b: number; c?: boolean }'],
      ['a field is a function', '{ a: string; b: number; c: () => void }', '{ a: string; b: number; c: () => void }'],
      ['an optional field is a method', '{ a: string; b: number; c?(): void }', '{ a: string; b: number; c?(): void }'],
      ['they have two fields', '{ a: string; b: number }', '{ a: string; b: number }'],
      ['a field has another type', '{ a: string; b: number; c: boolean }', '{ a: string; b: number; c: string }'],
      ['they are not objects', '[string, number, boolean]', '[string, number, boolean]'],
      ['they are values', "'a' | 'b' | 'c'", "'a' | 'b' | 'c'"],
    ])('allows two types when %s', (_name, a, b) => {
      expect(scan({
        'src/server/a.ts': `export type A = ${a};`, 'src/server/b.ts': `export type B = ${b};`, ...using({ A: 'a', B: 'b' }),
      })).toEqual([]);
    });
  });

  describe('unused-export', () => {
    it('accepts a use inside a Svelte generic, a test or another file under a local name', () => {
      expect(scan({
        'src/web/a.ts': 'export type InSvelte = string;\nexport type InTest = string;\nexport type Renamed = string;\nexport type Inline = string;\n',
        'src/web/A.svelte': "<script lang=\"ts\">\n  import type { InSvelte } from './a.js';\n  let items = $state<Map<string, InSvelte>>();\n</script>\n",
        'src/web/a.test.ts': "import type { InTest } from './a.js';\n",
        'src/web/b.ts': "import type { Renamed as Local } from './a.js';\nexport const b: Local = '';\nexport const c: import('./a.js').Inline = '';\n",
      })).toEqual([]);
    });

    it('reports a type used only in its own file, re-exported, or mentioned by a file that does not import it', () => {
      const violations = scan({
        'src/server/a.ts': 'export type Local = string;\nexport const a: Local = "";\nexport type Passed = string;\n',
        'src/server/b.ts': "import type { Passed } from './a.js';\nexport type { Passed };\n",
        'src/server/c.test.ts': "// Local\nimport { readFileSync } from 'node:fs';\nimport { d } from './missing.js';\n",
      });

      expect(violations).toEqual([
        {
          rule: 'unused-export', subject: 'Local', locations: ['src/server/a.ts:1'],
          message: expect.stringContaining('Remove its `export`'),
        },
        expect.objectContaining({ rule: 'unused-export', subject: 'Passed', locations: ['src/server/a.ts:3'] }),
      ]);
    });

    it('ignores classes and framework declaration files', () => {
      expect(scan({
        'src/server/a.ts': 'export class Problem extends Error {}\n',
        'src/web/app.d.ts': "import type { Entry } from './entry.js';\ndeclare global { namespace App { interface PageState extends Entry {} } }\n",
        'src/web/entry.ts': 'export interface Entry { a: string }\n',
        'src/web/entry.test.ts': "import type { Entry } from './entry.js';\n",
      })).toEqual([]);
    });
  });

  describe('renamed-type', () => {
    it.each([
      ['an alias', "import type { A } from './a.js';\nexport type B = A;"],
      ['an alias in parentheses', "import type { A } from './a.js';\nexport type B = (A);"],
      ['an inline import', "export type B = import('./a.js').A;"],
      ['an empty interface', "import type { A } from './a.js';\nexport interface B extends A {}"],
      ['an export specifier', "export type { A as B } from './a.js';"],
    ])('reports %s once', (_name, source) => {
      const violations = scan({
        'src/server/a.ts': 'export interface A { a: string; b: number; c: boolean }',
        'src/server/b.ts': source,
        ...using({ A: 'a', B: 'b' }),
      });

      expect(violations).toEqual([{
        rule: 'renamed-type',
        subject: 'A = B',
        locations: [expect.stringMatching(/^src\/server\/b\.ts:\d$/), 'src/server/a.ts:1'],
        message: '`B` only renames `A`. Use `A` from src/server/a.ts, or add an exception with a reason.',
      }]);
    });

    it('reports a private alias and an alias that passes its type parameters on', () => {
      expect(summarize(scan({
        'src/server/a.ts': 'export type A<T> = T[];\nexport type C = string;\n',
        'src/server/b.ts': "import type { A, C } from './a.js';\nexport type B<T> = A<T>;\ntype D = C;\nexport const d: D = '';\n",
        ...using({ B: 'b' }),
      }))).toEqual(['renamed-type: A = B', 'renamed-type: C = D']);
    });

    it('allows types that add something to another type', () => {
      expect(scan({
        'src/server/a.ts': 'export interface A<T> { a: T }\nexport interface E { e: string }\nexport const e = 1;\n',
        'src/server/b.ts': [
          "import type { A, E } from './a.js';",
          'interface Hidden { h: string }',
          'export type Private = Hidden;',
          'export type Text = A<string>;',
          'export interface More extends E { more: string }',
          'export interface Both extends E, Hidden {}',
          'export interface Empty {}',
          "export type Module = typeof import('./a.js');",
          'export type Library = Date;',
        ].join('\n'),
        ...using({ Private: 'b', Text: 'b', More: 'b', Both: 'b', Empty: 'b', Module: 'b', Library: 'b' }),
      })).toEqual([]);
    });
  });

  describe('unchecked-json', () => {
    const prelude = 'interface T { length: number }\ndeclare const x: string;\ndeclare function take(value: unknown): void;\n';

    it.each([
      ['a cast', 'function read() { return JSON.parse(x) as T; }'],
      ['a cast through unknown', 'function read() { return JSON.parse(x) as unknown as T; }'],
      ['a typed variable', 'function read() { const v: T = JSON.parse(x); return v; }'],
      ['an untyped variable', 'const read = () => { const v = JSON.parse(x); take(v); };'],
      ['a property access', 'function read() { return JSON.parse(x).length; }'],
      ['a typed return', 'function read(): T { return JSON.parse(x); }'],
      ['a typed property', 'const store = { read: (): { v: T } => ({ v: JSON.parse(x) }) };'],
      ['a spread property', 'class Store { read(): unknown { return { ...JSON.parse(x) }; } }'],
      ['a spread element', 'function read(): unknown { return [...JSON.parse(x)]; }'],
      ['satisfies', 'function read() { const v = JSON.parse(x) satisfies unknown; take(v); }'],
      ['a callback', 'function read() { return [x].map(JSON.parse); }'],
      ['an anonymous function', 'function read() { return [x].map((v) => JSON.parse(v) as T); }'],
    ])('reports %s', (_name, source) => {
      const violations = scan({ 'src/server/a.ts': `${prelude}${source}\nexport {};` });

      expect(violations).toEqual([{
        rule: 'unchecked-json',
        subject: 'src/server/a.ts#read',
        locations: ['src/server/a.ts:4'],
        message: expect.stringContaining('Assign it to `unknown`'),
      }]);
    });

    it('allows results that are unknown or discarded, and other parse functions', () => {
      expect(scan({
        'src/shared/a.ts': `${prelude}${[
          'export const a = JSON.parse(x) as unknown;',
          'export const b: unknown = (JSON.parse(x));',
          'export const c = (): unknown => (x ? JSON.parse(x) : null);',
          'export const d: unknown = [{ d: JSON.parse(x) }];',
          'let e: unknown;',
          'e = JSON.parse(x);',
          'take(JSON.parse(x)); take(e);',
          'JSON.parse(x);',
          'export const f = Date.parse(x);',
        ].join('\n')}`,
      })).toEqual([]);
    });

    it('does not apply under src/web', () => {
      expect(scan({
        'src/web/a.ts': `${prelude}export const a = JSON.parse(x) as T;\nexport const b: T = JSON.parse(x);\nexport const c = JSON.parse(x).length;`,
      })).toEqual([]);
    });

    it('counts every read in a function and names the ones outside a function', () => {
      const before = 'export const a = JSON.parse("1").a;\nexport class Store { value: string; constructor() { this.value = JSON.parse("1") as string; } }\nexport function read() { return [JSON.parse("1").a, JSON.parse("2").b]; }\n';
      const expected = [
        'unchecked-json: src/server/a.ts#constructor',
        'unchecked-json: src/server/a.ts#module',
        'unchecked-json: src/server/a.ts#read',
        'unchecked-json: src/server/a.ts#read (2)',
      ];

      expect(summarize(scan({ 'src/server/a.ts': before }))).toEqual(expected);
      expect(summarize(scan({ 'src/server/a.ts': `\n\n// moved\n${before}` }))).toEqual(expected);
    });
  });

  describe('exceptions', () => {
    const files = { 'src/server/a.ts': 'export type A = string;\nexport type B = number;\n' };

    it('accepts a listed violation and nothing else', () => {
      const violations = scan(files, [{ rule: 'unused-export', subject: 'A', reason: 'Used by a script.' }]);

      expect(summarize(violations)).toEqual(['unused-export: B']);
    });

    it('reports an exception that matches nothing', () => {
      const violations = scan(
        { ...files, ...using({ A: 'a', B: 'a' }) },
        [{ rule: 'unused-export', subject: 'A', reason: 'Used by a script.' }],
      );

      expect(violations).toEqual([{
        rule: 'unused-export',
        subject: 'A',
        locations: ['src/server/core/type-rules.exceptions.ts'],
        message: 'The unused-export exception for `A` matches nothing. Delete it from src/server/core/type-rules.exceptions.ts.',
      }]);
    });
  });
});

describe('repository types', () => {
  /** Known violations by rule and subject. The files are a guide for the reader and are not compared. */
  const baseline = JSON.parse(
    readFileSync(resolve(import.meta.dirname, 'type-rules.baseline.test.json'), 'utf8'),
  ) as Record<TypeRuleId, Record<string, string[]>>;

  /** Scans in a separate process: coverage makes the compiler several times slower, and a long scan would block this worker. */
  async function scanRepository(): Promise<TypeViolation[]> {
    const urlOf = (file: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, file)).href);
    const script = [
      `import { scanTypeViolations } from ${urlOf('type-rules.ts')};`,
      `import { TYPE_RULE_EXCEPTIONS as exceptions } from ${urlOf('type-rules.exceptions.ts')};`,
      `process.stdout.write(JSON.stringify(scanTypeViolations({ rootDir: ${JSON.stringify(repoRoot)}, exceptions })));`,
    ].join('\n');
    const { stdout } = await promisify(execFile)(
      process.execPath, ['--input-type=module', '--eval', script], { maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(stdout) as TypeViolation[];
  }

  it('has exactly the violations in the baseline', async () => {
    const violations = await scanRepository();
    const label = (rule: string, subject: string) => `${rule}: ${subject}`;
    const known = Object.entries(baseline).flatMap(([rule, subjects]) => Object.keys(subjects).map((subject) => label(rule, subject)));
    const found = violations.map(({ rule, subject }) => label(rule, subject));

    const added = violations
      .filter(({ rule, subject }) => !known.includes(label(rule, subject)))
      .map(({ rule, subject, message, locations }) => `${label(rule, subject)}: ${message} (${locations.join(', ')})`);
    const fixed = known.filter((entry) => !found.includes(entry));
    expect(added, 'New violations. Fix them; do not add them to the baseline').toEqual([]);
    expect(fixed, 'Fixed violations. Delete them from type-rules.baseline.test.json').toEqual([]);
    expect(known, 'The baseline is not sorted').toEqual(found);
  }, 120_000);
});
