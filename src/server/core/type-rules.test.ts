import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filesOf, scanTypeViolations, type TypeRuleException, type TypeRuleId, type TypeViolation } from './type-rules.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const exceptionsFile = 'src/server/core/type-rules.exceptions.ts';

const sharedAdvice = 'Server and portal code cannot import each other: move the type to schemas.ts of its slice under src/shared/slices/ ' +
  '(constants.ts for a set of values) and import it from there on both sides';

// Scans parse the TypeScript libraries, which is slow with coverage and other test files running.
vi.setConfig({ testTimeout: 300_000 });

describe('scanTypeViolations', () => {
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
    const uses = Object.entries(types).map(([name, file]) => `let ${name}: import('./${file}.js').${name};`);
    return { 'src/server/uses.test.ts': uses.join('\n') };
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
        'src/server/a.test.ts': "import type { Thing } from './a.js';\nlet a: Thing;",
        'src/server/b.test.ts': "import type { Thing } from './b.js';\nlet b: Thing;",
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

    it.each([
      ['server and portal', ['server', 'web'], true],
      ['server', ['server', 'server'], false],
      ['portal', ['web', 'web'], false],
      ['shared and server', ['shared', 'server'], false],
      ['shared, server and portal', ['shared', 'server', 'web'], false],
    ])('names the place for a type exported twice by %s code', (_name, layers, shared) => {
      const files = Object.fromEntries(layers.map((layer, index) => [`src/${layer}/${index}.ts`, 'export type Thing = string;\n']));
      const [violation] = scan(files).filter(({ rule }) => rule === 'duplicate-name');

      expect(violation!.message).toContain(shared
        ? `2 files export a type named \`Thing\`. ${sharedAdvice}, rename the one that means something else, or add an exception with a reason to ${exceptionsFile}.`
        : `${layers.length} files export a type named \`Thing\`. Keep one and import it, rename the one that means something else, or add an exception with a reason to ${exceptionsFile}.`);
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
        message: '`B` has the same fields as `A`. Use `A` from src/server/a.ts, or add an exception with a reason to src/server/core/type-rules.exceptions.ts.',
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

    it.each([
      ['server', 'web', true],
      ['web', 'web', false],
      ['shared', 'web', false],
      ['server', 'shared', false],
    ])('names the place for a copy in src/%s and src/%s', (first, second, shared) => {
      const fields = '{ a: string; b: number; c: boolean }';
      const [violation] = scan({
        [`src/${first}/a.ts`]: `export interface A ${fields}`, [`src/${second}/b.ts`]: `export interface B ${fields}`,
      }).filter(({ rule }) => rule === 'duplicate-shape');

      expect(violation!.message).toBe(`\`B\` has the same fields as \`A\`. ${
        shared ? sharedAdvice : `Use \`A\` from src/${first}/a.ts`
      }, or add an exception with a reason to ${exceptionsFile}.`);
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
        'src/web/a.test.ts': "import type {\n  // This one isn't used elsewhere.\n  InTest,\n} from './a.js';\nlet a: InTest;\n",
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

    it('accepts a use through a namespace or an inline import in a test', () => {
      expect(scan({
        'src/server/a.ts': 'export type Spaced = string;\nexport type Inline = string;\n',
        'src/server/a.test.ts': "import * as a from './a.js';\nlet b: a.Spaced;\nlet c: import('./a.js').Inline;\n",
      })).toEqual([]);
    });

    it('accepts a use through a destructured dynamic import', () => {
      const schema = (name: string) => `export const ${name} = { a: '' };\nexport type ${name} = typeof ${name};\n`;
      expect(scan({
        'src/server/a.ts': `${schema('Thing')}${schema('Renamed')}${schema('Produced')}${schema('Assigned')}`,
        'src/server/a.test.ts': "const { Thing, Renamed: Local } = await import('./a.js');\nlet Assigned;\n({ Assigned } = await import('./a.js'));\n",
        'src/server/b.ts': "export async function b() {\n  const { Produced } = await import('./a.js');\n  return Produced;\n}\n",
      })).toEqual([]);
    });

    it('does not take the local name of a renamed dynamic import for the export with that name', () => {
      const schema = (name: string) => `export const ${name} = { a: '' };\nexport type ${name} = typeof ${name};\n`;
      expect(summarize(scan({
        'src/server/a.ts': `${schema('Thing')}${schema('Other')}`,
        'src/server/b.ts': "export async function b() {\n  const { Thing: Other } = await import('./a.js');\n  return Other;\n}\n",
      }))).toEqual(['unused-export: Other']);
    });

    it('reports a type that is only imported or named inside a comment', () => {
      const a = 'export type Held = string;\nexport const a: Held = "";\nexport const url = "";\n';
      expect(summarize(scan({
        'src/web/a.ts': a,
        'src/web/A.svelte': "<script lang=\"ts\">\n  // import type { Held } from './a.js';\n</script>\n<!-- import type { Held } from './a.js'; -->\n",
        'src/web/a.test.ts': "import {\n  // Held\n  a, /* Held */\n} from './a.js';\n// const { Held } = await import('./a.js');\n",
      }))).toEqual(['unused-export: Held']);
    });

    it('does not take comment markers inside strings for comments', () => {
      expect(scan({
        'src/web/a.ts': 'export type Quoted = string;\nexport type Globbed = string;\nexport type Templated = string;\n',
        'src/web/a.test.ts': [
          "const a = 'https://a.test'; let b: import('./a.js').Quoted;",
          'const c = "src/*"; let d: import(\'./a.js\').Globbed; const e = "*/";',
          "const f = `//${a}`; let g: import('./a.js').Templated;",
        ].join('\n'),
      })).toEqual([]);
    });

    it('reports a type whose name only appears as a word in files that import something else from its module', () => {
      const a = 'export type Held = string;\nexport const a: Held = "";\n';
      expect(summarize(scan({
        'src/web/a.ts': a,
        'src/web/A.svelte': "<script lang=\"ts\">\n  import { a } from './a.js';\n</script>\n<p>Held {a}</p>\n",
        'src/web/a.test.ts': "import { a as Held } from './a.js';\nimport * as all from './a.js';\n// Held\n",
      }))).toEqual(['unused-export: Held']);
    });

    it.each([
      ['a type import', "import type { Held } from './a.js';"],
      ['an import under another name', "import { a, type Held as Local } from './a.js';\na; let Held: string;"],
      ['a default import', "import type Local from './a.js';\nlet b: Held;", 'export default Held;'],
      ['a default import next to a named one', "import Local, { a } from './a.js';\na;", 'export default Held;'],
      ['an import whose name is only a property', "import type { Held } from './a.js';\nconst b = { Held: 1 }; b.Held; interface C { Held: string } let d: C.Held;"],
      ['an import that is passed on', "import type { Held } from './a.js';\nexport type { Held };"],
      ['a re-export', "export type { Held } from './a.js';"],
      ['a default re-export', "import type { Held } from './a.js';\nexport default Held;"],
      ['a namespace', "import type * as all from './a.js';\nlet Held: typeof all;"],
    ])('reports a type that a test or a Svelte script takes without using it: %s', (_name, source, ending = '') => {
      const a = `type Held = string;\nexport const a: Held = '';\n${ending || 'export type { Held };'}\n`;
      const subject = ending ? 'default' : 'Held';
      expect(summarize(scan({ 'src/web/a.ts': a, 'src/web/a.test.ts': source }))).toEqual([`unused-export: ${subject}`]);
      expect(summarize(scan({ 'src/web/a.ts': a, 'src/web/A.svelte': `<script lang="ts">\n${source}\n</script>\n<p></p>\n` })))
        .toEqual([`unused-export: ${subject}`]);
    });

    it.each([
      ['a generics attribute', '<script lang="ts" generics="T extends Map<string, Thing>">', ''],
      ['a snippet', '<script lang="ts">', '{#snippet row(item: Thing)}{item}{/snippet}'],
      ['a markup expression', '<script lang="ts">', "<!-- isn't --><p title={(value as Thing[]).join()}>It's</p>"],
      ['a second script', '<script lang="ts" module>', '<script lang="ts">\n  let { a }: { a: Thing } = $props();\n</script>'],
    ])('accepts a use of an import in %s', (_name, tag, markup) => {
      for (const [clause, ending] of [
        ['{ Thing }', 'export type { Thing };'], ['{ Original as Thing }', 'export type Original = Thing[];'], ['Thing', 'export default Thing;'],
      ] as const) {
        expect(scan({
          'src/web/a.ts': `type Thing = string;\n${ending}\n`,
          'src/web/A.svelte': `${tag}\n  import type ${clause} from './a.js';\n</script>\n${markup}\n`,
        })).toEqual([]);
      }
    });

    it('accepts a use in Svelte markup through a namespace or an inline import', () => {
      expect(scan({
        'src/web/a.ts': 'export type Spaced = string;\nexport type Inline = string;\n',
        'src/web/A.svelte': "<script lang=\"ts\">\n  import type * as a from './a.js';\n</script>\n{#snippet row(b: a.Spaced, c: import('./a.js').Inline)}{b}{c}{/snippet}\n",
      })).toEqual([]);
    });

    it('accepts a use of a default import, alone and next to a named one', () => {
      expect(scan({
        'src/server/a.ts': 'export default interface First { a: string }\n',
        'src/server/b.ts': 'interface Second { b: string }\nexport type Named = string;\nexport default Second;\n',
        'src/server/c.ts': "import type Local, { type Named } from './b.js';\nimport type Other from './a.js';\nexport const c: [Local?, Named?, Other?] = [];\n",
      }).filter(({ rule }) => rule === 'unused-export')).toEqual([]);
      expect(scan({
        'src/server/b.ts': 'interface Second { b: string }\nexport type Named = string;\nexport default Second;\n',
        'src/server/b.test.ts': "import Local, { type Named } from './b.js';\nlet c: [Local, Named];\n",
      })).toEqual([]);
    });

    it('reports a default type that production code imports without using it, or only passes on', () => {
      const a = 'interface Thing { a: string }\nexport default Thing;\n';
      for (const source of [
        "import type Thing from './a.js';\nexport {};\n",
        "import type Thing from './a.js';\nexport default Thing;\n",
        "import type Thing from './a.js';\nexport type { Thing };\n",
      ]) {
        expect(summarize(scan({ 'src/server/a.ts': a, 'src/server/b.ts': source }))).toEqual(['unused-export: default']);
      }
    });

    it('follows a type that a test helper or a Svelte file passes on to the file that uses it', () => {
      expect(scan({
        'src/web/a.ts': 'export type First = string;\nexport type Second = string;\nexport type Third = string;\n',
        'src/web/a.test-helper.ts': "import type { Second } from './a.js';\nexport type { First as Passed } from './a.js';\nexport default Second;\n",
        'src/web/a.test.ts': "import Other, { type Passed } from './a.test-helper.js';\nlet a: [Passed, Other];\n",
        'src/web/A.svelte': "<script lang=\"ts\" module>\n  export type { Third } from './a.js';\n</script>\n",
        'src/web/b.ts': "import type { Third } from './A.svelte';\nexport const b: Third = '';\n",
      })).toEqual([]);
    });

    it('ends when test helpers pass a name on in a circle', () => {
      expect(summarize(scan({
        'src/server/a.ts': 'export type Thing = string;\n',
        'src/server/b.test-helper.ts': "export type { Thing } from './c.test-helper.js';\nexport * from './c.test-helper.js';\n",
        'src/server/c.test-helper.ts': "export type { Thing } from './b.test-helper.js';\nexport * from './b.test-helper.js';\n",
        'src/server/a.test.ts': "import type { Thing, Other } from './b.test-helper.js';\nlet a: [Thing, Other];\n",
      }))).toEqual(['unused-export: Thing']);
    });

    it('keeps imports apart that two scripts of a Svelte file give the same name', () => {
      const module = "<script module lang=\"ts\">\n  import type { First as Item } from './a.js';\n  import type * as all from './a.js';\n  export type { Item };\n  let a: [Item, all.Third];\n</script>\n";
      const instance = "<script lang=\"ts\">\n  import type { Second as Item } from './a.js';\n  import type * as all from './b.js';\n  let b: [Item, all.Fourth];\n</script >\n";
      for (const source of [module + instance, instance + module]) {
        expect(scan({
          'src/web/a.ts': 'export type First = string;\nexport type Second = string;\nexport type Third = string;\n',
          'src/web/b.ts': 'export type Fourth = string;\n',
          'src/web/A.svelte': source,
        })).toEqual([]);
      }
    });

    it('resolves imports without an extension, of a folder and of a declaration file', () => {
      expect(scan({
        'src/web/a.ts': 'export type InCode = string;\nexport type InTest = string;\nexport type InSvelte = string;\nexport type InDeclaration = string;\n',
        'src/web/folder/index.ts': 'export type InFolder = string;\n',
        'src/web/declared.d.ts': "export type { InDeclaration } from './a';\n",
        'src/web/b.ts': "import type { InCode } from './a';\nexport const b: InCode = '';\n",
        'src/web/a.test.ts': "import type { InTest } from './a';\nimport type { InDeclaration } from './declared';\nlet a: [InTest, InDeclaration];\n",
        'src/web/A.svelte': "<script lang=\"ts\">\n  import type { InSvelte } from './a';\n  let a: [InSvelte, import('./folder').InFolder];\n</script>\n",
      })).toEqual([]);
    });

    it('takes a Svelte file for itself when a module with runes has the same name', () => {
      expect(scan({
        'src/web/a.ts': 'export type Thing = string;\n',
        'src/web/A.svelte': "<script module lang=\"ts\">\n  export type { Thing } from './a.js';\n</script>\n",
        'src/web/A.svelte.ts': 'export type State = string;\n',
        'src/web/a.test.ts': "import type { Thing } from './A.svelte';\nimport type { State } from './A.svelte.js';\nlet a: [Thing, State];\n",
      })).toEqual([]);
    });

    it.each([
      ['a stored module', "const all = await import('./a.js');\nall.Thing;"],
      ['a member of an awaited import', "(await import('./a.js')).Thing;"],
      ['a destructured namespace', "import * as all from './a.js';\nconst { Thing: Local } = all;"],
      ['a namespace inside a module', "import { inner } from './b.js';\ninner.Thing;"],
      ['a namespace that a test helper passes on', "import { all } from './a.test-helper.js';\nlet a: all.Thing;"],
      ['a helper that passes on everything', "import type { Thing } from './a.test-helper.js';\nlet a: Thing;"],
      ['a class that implements it', "import type * as all from './a.js';\nclass A implements all.Thing {}"],
    ])('accepts a use through %s in a test or a Svelte script', (_name, source) => {
      const files = {
        'src/web/a.ts': "export const Thing = { a: '' };\nexport type Thing = typeof Thing;\n",
        'src/web/b.ts': "export * as inner from './a.js';\n",
        'src/web/a.test-helper.ts': "import * as all from './a.js';\nexport { all };\nexport * from './a.js';\n",
      };
      expect(scan({ ...files, 'src/web/a.test.ts': source })).toEqual([]);
      expect(scan({ ...files, 'src/web/A.svelte': `<script lang="ts">\n${source}\n</script>\n` })).toEqual([]);
    });

    it('accepts a store that Svelte markup reads with a dollar sign', () => {
      expect(scan({
        'src/web/a.ts': "export const Thing = { a: '' };\nexport type Thing = typeof Thing;\n",
        'src/web/A.svelte': "<script lang=\"ts\">\n  import { Thing } from './a.js';\n</script>\n{$Thing}\n",
      })).toEqual([]);
    });

    it('follows what a declaration file takes from a Svelte file', () => {
      expect(scan({
        'src/web/a.ts': 'export type Thing = string;\n',
        'src/web/A.svelte': "<script module lang=\"ts\">\n  export type { Thing } from './a.js';\n</script>\n",
        'src/web/app.d.ts': "import type { Thing } from './A.svelte';\ndeclare global { interface Window { thing: Thing } }\n",
      })).toEqual([]);
    });

    it('reads regular expressions in tests as code, not as comments or strings', () => {
      expect(summarize(scan({
        'src/web/a.ts': 'export type Used = string;\nexport type Unused = string;\n',
        'src/web/a.test.ts': "const a = /[/*]/;\nlet b: import('./a.js').Used;\nconst c = [/[*/]/, /`/];\n// let d: import('./a.js').Unused;\nconst e = /`/;\n",
      }))).toEqual(['unused-export: Unused']);
    });

    it('ignores classes', () => {
      expect(scan({ 'src/server/a.ts': 'export class Problem extends Error {}\n' })).toEqual([]);
    });

    it('counts what a declaration file uses, but not what it only imports or defines', () => {
      expect(summarize(scan({
        'src/web/app.d.ts': [
          "import type { Entry, Imported } from './entry.js';",
          "import type Page from './page.js';",
          'declare global { namespace App { interface PageState extends Entry { page: Page; inline: import("./entry.js").Inline } } }',
          'export interface Own { a: string; b: string; c: string }',
        ].join('\n'),
        'src/web/entry.ts': 'export interface Entry { a: string }\nexport type Inline = string;\nexport type Imported = string;\n',
        'src/web/page.ts': 'interface Page { a: string }\nexport default Page;\n',
        'src/web/own.ts': 'export interface Own { a: string; b: string; c: string }\n',
      }))).toEqual(['unused-export: Imported', 'unused-export: Own']);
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
        message: `\`B\` only renames \`A\`. Use \`A\` from src/server/a.ts, or add an exception with a reason to ${exceptionsFile}.`,
      }]);
    });

    it('reports a private alias and an alias that passes its type parameters on', () => {
      expect(summarize(scan({
        'src/server/a.ts': 'export type A<T> = T[];\nexport type C = string;\n',
        'src/server/b.ts': "import type { A, C } from './a.js';\nexport type B<T> = A<T>;\ntype D = C;\nexport const d: D = '';\n",
        ...using({ B: 'b' }),
      }))).toEqual(['renamed-type: A = B', 'renamed-type: C = D']);
    });

    it('names the original when a type of the same name renames it', () => {
      const [, violation] = scan({
        'src/server/a.ts': 'export type Thing = string;\n',
        'src/server/b.ts': "import type { Thing as Other } from './a.js';\nexport type Thing = Other;\n",
        'src/server/b.test.ts': "import type { Thing } from './b.js';\nlet b: Thing;\n",
      });

      expect(violation).toMatchObject({ rule: 'renamed-type', subject: 'Thing = Thing' });
      expect(violation!.message).toContain('Use `Thing` from src/server/a.ts');
    });

    it('suggests renaming a private declaration that is exported under another name', () => {
      const violations = scan({
        'src/server/a.ts': 'interface Hidden { a: string }\nexport { type Hidden as Shown };\n',
        'src/server/b.ts': "import type * as a from './a.js';\nexport const b: a.Shown = { a: '' };\n",
      });

      expect(violations).toEqual([{
        rule: 'renamed-type',
        subject: 'Hidden = Shown',
        locations: ['src/server/a.ts:2', 'src/server/a.ts:1'],
        message: `\`Hidden\` is private and exported only as \`Shown\`. Rename its declaration to \`Shown\` and export that, or add an exception with a reason to ${exceptionsFile}.`,
      }]);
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
      ['a cast of a conditional through unknown', 'function read() { return (x ? JSON.parse(x) : null) as unknown as T; }'],
      ['a cast of a default through unknown', 'function read() { return (JSON.parse(x) ?? {}) as unknown as T; }'],
      ['a cast around a checked branch', 'function read() { return (x ? (JSON.parse(x) as unknown) : null) as T; }'],
      ['a conditional spread', 'function read(): unknown { return { ...(x ? JSON.parse(x) : {}) }; }'],
      ['a typed variable', 'function read() { const v: T = JSON.parse(x); return v; }'],
      ['an untyped variable', 'const read = () => { const v = JSON.parse(x); take(v); };'],
      ['a property access', 'function read() { return JSON.parse(x).length; }'],
      ['a typed return', 'function read(): T { return JSON.parse(x); }'],
      ['a typed property', 'const store = { read: (): { v: T } => ({ v: JSON.parse(x) }) };'],
      ['a spread property', 'class Store { read(): unknown { return { ...JSON.parse(x) }; } }'],
      ['a spread element', 'function read(): unknown { return [...JSON.parse(x)]; }'],
      ['satisfies', 'function read() { const v = JSON.parse(x) satisfies unknown; take(v); }'],
      ['a cast of a call by string', "function read() { return JSON['parse'](x) as T; }"],
      ['a cast of a call by constant', "function read() { const key = 'parse'; return JSON[key](x) as T; }"],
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

    it.each([
      ['by name', 'function read(): unknown { const { parse } = JSON; return parse(x); }'],
      ['under another name', 'function read(): unknown { const { stringify, parse: load } = JSON; return [load(x), stringify(x)]; }'],
      ['by string', "function read(): unknown { const { 'parse': load } = JSON; return load(x); }"],
      ['inside another pattern', 'function read(): unknown { const { JSON: { parse } } = globalThis; return parse(x); }'],
      ['in a parameter', 'function read({ parse } = JSON): unknown { return parse(x); }'],
      ['in an assignment', 'function read(): unknown { let parse; ({ parse } = JSON); return parse(x); }'],
      ['in an assignment under another name', 'function read(): unknown { let load; ({ parse: load } = JSON); return load(x); }'],
    ])('reports parse taken from JSON %s, whatever its results are used for', (_name, source) => {
      expect(scan({ 'src/server/a.ts': `${prelude}${source}\nexport {};` })).toEqual([{
        rule: 'unchecked-json',
        subject: 'src/server/a.ts#read',
        locations: ['src/server/a.ts:4'],
        message: `\`parse\` is taken from \`JSON\`, which hides its calls from this check. Call \`JSON.parse\` directly and assign the result to \`unknown\`, or add an exception with a reason to ${exceptionsFile}.`,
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
          'if (x) x && JSON.parse(x);',
          'export const f = Date.parse(x);',
          "export const i: unknown = JSON['parse'](x);",
          "export const j = JSON['stringify'](x);",
          'const { stringify } = JSON; stringify(x);',
          'const { parse } = Date; parse(x);',
          'export const k = { parse: (text: string) => text };',
          "export const l = k['parse'](x) as string;",
          'export const m = ({ parse: load }: typeof k) => load(x);',
          'export const n: JSON = { parse, stringify, [Symbol.toStringTag]: "JSON" };',
          'let load; ({ parse: load } = k); load(x);',
          'export const g = (x ? JSON.parse(x) : null) as unknown;',
          'export const h: unknown = JSON.parse(x) ?? {};',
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

  describe('several violations with one subject', () => {
    it('gives each of them every location when a new read is added above an accepted one', () => {
      const violations = scan({
        'src/server/a.ts': 'declare const x: string;\nexport function read() {\n  const added = JSON.parse(x);\n  return [added, JSON.parse(x).accepted];\n}\n',
      }, [{ rule: 'unchecked-json', subject: 'src/server/a.ts#read', files: ['src/server/a.ts'], reason: 'Checked elsewhere.' }]);

      expect(violations).toEqual([{
        rule: 'unchecked-json',
        subject: 'src/server/a.ts#read (2)',
        locations: ['src/server/a.ts:3', 'src/server/a.ts:4'],
        message: expect.stringMatching(/2 violations share this subject.*Some may already be accepted.*fix the new one/),
      }]);
    });

    it('gives each of them every location when a new type sorts before an accepted one', () => {
      const violations = scan(
        { 'src/server/a.ts': 'type Options = Date;\nexport type { Options };\n', 'src/server/z.ts': '\nexport type Options = string;\n' },
      ).filter(({ rule }) => rule === 'unused-export');

      expect(violations.map(({ subject, locations }) => ({ subject, locations }))).toEqual([
        { subject: 'Options', locations: ['src/server/a.ts:1', 'src/server/z.ts:2'] },
        { subject: 'Options (2)', locations: ['src/server/a.ts:1', 'src/server/z.ts:2'] },
      ]);
    });
  });

  describe('exceptions', () => {
    const files = { 'src/server/a.ts': 'export type A = string;\nexport type B = number;\n' };
    const exceptA: TypeRuleException = { rule: 'unused-export', subject: 'A', files: ['src/server/a.ts'], reason: 'Used by a script.' };

    it('accepts a listed violation and nothing else', () => {
      const violations = scan(files, [exceptA]);

      expect(summarize(violations)).toEqual(['unused-export: B']);
    });

    it('reports an exception that matches nothing', () => {
      const violations = scan({ ...files, ...using({ A: 'a', B: 'a' }) }, [exceptA]);

      expect(violations).toEqual([{
        rule: 'unused-export',
        subject: 'A',
        locations: ['src/server/core/type-rules.exceptions.ts'],
        message: 'The unused-export exception for `A` matches nothing. Delete it from src/server/core/type-rules.exceptions.ts.',
      }]);
    });

    it.each([
      ['lists another file', { ...exceptA, files: ['src/server/old.ts'] }, `Its exception in ${exceptionsFile} is for src/server/old.ts.`],
      ['has a blank reason', { ...exceptA, reason: ' ' }, `Its exception in ${exceptionsFile} has no reason.`],
    ])('does not apply an exception that %s', (_name, exception, problem) => {
      const violations = scan({ 'src/server/a.ts': 'export type A = string;\n' }, [exception]);

      expect(violations).toEqual([{
        rule: 'unused-export', subject: 'A', locations: ['src/server/a.ts:1'], message: expect.stringContaining(problem),
      }]);
    });
  });
});

describe('repository types', () => {
  /** Files of the known violations, by rule and subject. */
  type Baseline = Partial<Record<TypeRuleId, Record<string, string[]>>>;

  /** Lists what is new, what was fixed, and which known subjects are now in other files. */
  function compare(violations: readonly TypeViolation[], baseline: Baseline) {
    const known = new Map<string, string>(Object.entries(baseline).flatMap(([rule, subjects]) =>
      Object.entries(subjects).map(([subject, files]) => [`${rule}: ${subject}`, files.join(', ')] as const)));
    const added: string[] = [];
    const moved: string[] = [];
    const found = violations.map((violation) => {
      const entry = `${violation.rule}: ${violation.subject}`;
      const files = filesOf(violation).join(', ');
      if (!known.has(entry)) added.push(`${entry}: ${violation.message} (${violation.locations.join(', ')})`);
      else if (known.get(entry) !== files) moved.push(`${entry}: ${known.get(entry)} -> ${files}`);
      return entry;
    });
    return { added, moved, fixed: [...known.keys()].filter((entry) => !found.includes(entry)), found, known: [...known.keys()] };
  }

  it('does not let a baseline entry cover the same subject in another file', () => {
    const violation: TypeViolation = { rule: 'unused-export', subject: 'Options', locations: ['src/b.ts:4'], message: 'Unused.' };

    expect(compare([violation], { 'unused-export': { Options: ['src/a.ts'], Gone: ['src/a.ts'] } })).toMatchObject({
      added: [], moved: ['unused-export: Options: src/a.ts -> src/b.ts'], fixed: ['unused-export: Gone'],
    });
    expect(compare([violation], { 'unused-export': { Options: ['src/b.ts'] } })).toMatchObject({ added: [], moved: [], fixed: [] });
    expect(compare([violation], {})).toMatchObject({ added: ['unused-export: Options: Unused. (src/b.ts:4)'], moved: [] });
  });

  /** Explains every difference from the baseline in one message, which is empty if there is none. */
  function explain({ added, moved, fixed }: Pick<ReturnType<typeof compare>, 'added' | 'moved' | 'fixed'>): string {
    const section = (title: string, entries: readonly string[]) =>
      entries.length === 0 ? [] : [title, ...entries.map((entry) => `  ${entry}`)];
    return [
      ...(moved.length > 0 || (added.length > 0 && fixed.length > 0)
        ? ['If you renamed a function or moved a file, update its entry in type-rules.baseline.test.json and keep the list sorted. For all others:']
        : []),
      ...section('New violations. Fix them; do not add them to the baseline:', added),
      ...section('Fixed violations. Delete them from type-rules.baseline.test.json:', fixed),
      ...section('Known subjects in other files. Fix any file that is new; remove files that are fixed from the baseline:', moved),
    ].join('\n');
  }

  it.each([
    ['a renamed function', 'src/a.ts#load', 'src/a.ts'],
    ['a moved file', 'src/b.ts#read', 'src/b.ts'],
  ])('says to update the entry of %s, and names the old and the new one together', (_name, subject, file) => {
    const violation: TypeViolation = { rule: 'unchecked-json', subject, locations: [`${file}:4`], message: 'Unchecked.' };

    expect(explain(compare([violation], { 'unchecked-json': { 'src/a.ts#read': ['src/a.ts'] } }))).toBe([
      'If you renamed a function or moved a file, update its entry in type-rules.baseline.test.json and keep the list sorted. For all others:',
      'New violations. Fix them; do not add them to the baseline:',
      `  unchecked-json: ${subject}: Unchecked. (${file}:4)`,
      'Fixed violations. Delete them from type-rules.baseline.test.json:',
      '  unchecked-json: src/a.ts#read',
    ].join('\n'));
  });

  it('does not mention renaming when violations are only new or only fixed', () => {
    const violation: TypeViolation = { rule: 'unchecked-json', subject: 'src/a.ts#read', locations: ['src/a.ts:4'], message: 'Unchecked.' };
    const baseline: Baseline = { 'unchecked-json': { 'src/a.ts#read': ['src/a.ts'] } };

    expect(explain(compare([violation], {}))).toMatch(/^New violations\. Fix them/);
    expect(explain(compare([], baseline))).toMatch(/^Fixed violations\. Delete them/);
    expect(explain(compare([violation], baseline))).toBe('');
  });

  function readBaseline(): Baseline {
    return JSON.parse(readFileSync(resolve(import.meta.dirname, 'type-rules.baseline.test.json'), 'utf8')) as Baseline;
  }

  it('accepts known violations of unchecked-json only', () => {
    expect(
      Object.keys(readBaseline()),
      'Every other rule applies without a baseline. Fix the violation or add an exception with a reason',
    ).toEqual(['unchecked-json']);
  });

  /** Scans in a separate process: coverage makes the compiler several times slower, and a long scan would block this worker.
   * Its limit is below the one for tests, so that a stuck process is stopped and named. */
  async function scanRepository(timeout = 270_000): Promise<TypeViolation[]> {
    const urlOf = (file: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, file)).href);
    const script = [
      `import { scanTypeViolations } from ${urlOf('type-rules.ts')};`,
      `import { TYPE_RULE_EXCEPTIONS as exceptions } from ${urlOf('type-rules.exceptions.ts')};`,
      `process.stdout.write(JSON.stringify(scanTypeViolations({ rootDir: ${JSON.stringify(repoRoot)}, exceptions })));`,
    ].join('\n');
    const { stdout } = await promisify(execFile)(
      process.execPath, ['--input-type=module', '--eval', script], { maxBuffer: 16 * 1024 * 1024, timeout },
    ).catch((error: unknown) => {
      // Only the timeout sets `killed`; a crash or too much output keeps its own error.
      if (!(error instanceof Error && 'killed' in error && error.killed === true)) throw error;
      throw new Error(`The type scan took longer than ${timeout / 1000} seconds and was stopped.`, { cause: error });
    });
    return JSON.parse(stdout) as TypeViolation[];
  }

  it('stops a scan that takes too long and says so', async () => {
    await expect(scanRepository(1)).rejects.toThrow('The type scan took longer than 0.001 seconds and was stopped.');
  });

  it('has exactly the violations in the baseline', async () => {
    const result = compare(await scanRepository(), readBaseline());

    const differences = explain(result);
    if (differences) expect.fail(differences);
    expect(result.known, 'The baseline is not sorted').toEqual(result.found);
  });
});
