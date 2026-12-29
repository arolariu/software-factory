import { describe, expect, it, vi } from 'vitest';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { inspectTree, rebuildImported } from './adoption.js';
import { extractDeclarations } from './declarations.js';
import { syntheticEncoder } from './encoder.test-helper.js';
import { collectInventory, selectInventory } from './inventory.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import type { SourceReader } from './types.js';
import { bindTypescript } from './typescript-compiler.js';

const signal = new AbortController().signal;
const pin = { repositoryId: '42', ref: 'refs/heads/main', commit: 'a'.repeat(40) };
const api = `// 🚀
export function pick(value: string): string;
export function pick(value: number): number;
export function pick(value: number | string) { return value; }`;

async function fixture(texts: Record<string, string>, prior: ReturnType<typeof validateSnapshot> | null = null,
  selected = (directory: string) => directory !== 'excluded') {
  const reader: SourceReader = {
    pin: async () => pin,
    list: async () => Object.entries(texts).map(([path, text]) =>
      ({ path, size: Buffer.byteLength(text), blob: sha256Hex(text).slice(0, 40) })),
    read: async (_, file) => {
      if (file.path.startsWith('excluded/')) throw new Error('Unapproved read');
      return Buffer.from(texts[file.path]!);
    },
  };
  const review = await collectInventory(reader, pin, signal);
  const inventory = selectInventory(review, review.groups.filter(g => selected(g.directory)).map(g => g.position));
  const input = { reader, pin, inventory, prior, encoder: syntheticEncoder(), author: 'Fixture', now: () => new Date(0) };
  const result = await buildSnapshot(input, signal);
  const snapshot = validateSnapshot(result.tree);
  const file = (path: string) => snapshot.files.find(f => f.file.path === path)!;
  const calls = (path: string) => file(path)?.edges.filter(edge => edge.kind === 'call') ?? [];
  return { ...result, snapshot, input, file, calls };
}

describe('C#', () => {
  const library = `// 🚀
    namespace Catalog;
    public static class Api {
      public static void Pick(string n) {}
      public static void Pick(int n) {}
    }`;
  const client = '\uFEFF// 🌙\r\nusing 選 = Catalog.Api;\nclass View { void Show() { 選.Pick(1); 選.Pick("x"); } }';
  const texts = { 'Lib.cs': library, 'View.cs': client };

  it('retains inactive conditional call sites as unsupported without linking either branch', async () => {
    const code = `// 🌙
      using Alias = Catalog.Api;
      class View { void Show() {
        #if FEATURE
        Alias.Pick(1);
        #elif OTHER
        Alias.Pick(2);
        #else
        Alias.Pick(3);
        #endif
      } }`;
    const { calls, file, manifest } = await fixture({ ...texts, 'View.cs': code });
    const bytes = Buffer.from(code);
    expect(calls('View.cs')).toMatchObject([1, 2, 3].map(n => {
      const start = bytes.indexOf(`Pick(${n})`);
      return { start, end: start + 4, target: null, state: 'unsupported' };
    }));
    expect(file('Lib.cs').inbound).toBe(0);
    expect(manifest.indexMetadata.counts.coverage.unsupported).toBe(3);
  });

  it('omits compile-time nameof but binds a real method named nameof', async () => {
    const { calls, file } = await fixture({
      'Name.cs': 'class A { void Method() {} string Name() => nameof(Method); }',
      'Real.cs': 'class B { int nameof(int x) => x; int Run() => nameof(3); }',
    });
    expect(calls('Name.cs')).toEqual([]);
    expect(calls('Real.cs')).toMatchObject([{ state: 'resolved', target: file('Real.cs').records[1]!.id }]);
  });

  it('binds the correct overload, not just the same spelling', async () => {
    const { file, calls } = await fixture({
      ...texts, 'other/Copy.cs': library,
      'ambiguous/View.cs': `class View {
        void Run(string value) {} void Run(int[] value) {} void Call() { Run(null); }
      }`,
    });
    const edge = calls('View.cs')[0]!, ambiguous = calls('ambiguous/View.cs')[0]!;
    const expectedId = file('Lib.cs').records.at(-1)!.id;
    expect(edge.target).toBe(expectedId);
    expect(calls('View.cs')[1]!.target).toBe(file('Lib.cs').records.at(-2)!.id);
    expect(ambiguous.target).toBeNull();
    expect(ambiguous.state).toBe('ambiguous');
    expect(edge.source).toBe(sha256Hex('View.cs'));
    expect(Buffer.from(client).subarray(edge.start, edge.end).toString()).toBe('Pick');
    expect(file('Lib.cs').inbound).toBe(2);
    expect(file('other/Copy.cs').inbound).toBe(0);
  });

  it('does not guess through shadowing, delegates, dynamic calls, recovery or other projects', async () => {
    const { calls, file, tree } = await fixture({
      'Lib.cs': library,
      'View.cs': `using static Catalog.Api;
        class View {
          void Show(dynamic arg) { Pick(1); Pick(arg); arg.Pick(1); }
          void Local() { void Pick(int i) {} Pick(1); }
          void Shadow(System.Action<int> Pick) { Pick(1); }
        }`,
      'other/View.cs': client, 'excluded/privatecanary.cs': library,
      'bad/Lib.cs': library.replace('string n', 'Absent n'), 'bad/View.cs': client,
      'broken/Lib.cs': library + '{', 'broken/View.cs': client,
      'unsafe/Lib.cs': library + '\0', 'unsafe/View.cs': client,
      'conditional/Lib.cs': '#if FEATURE\n' + library + '\n#endif', 'conditional/View.cs': client,
      'View.csproj': '<Project><Target Name="Build"><Error Text="never evaluate"/></Target></Project>',
    });
    expect(calls('View.cs')).toMatchObject([
      { target: file('Lib.cs').records.at(-1)!.id }, { target: null }, { target: null },
      { state: 'unsupported', target: null }, { state: 'unsupported', target: null },
    ]);
    for (const folder of ['other', 'bad', 'broken', 'unsafe', 'conditional']) {
      expect(calls(`${folder}/View.cs`)).toMatchObject([{ target: null }, { target: null }]);
    }
    expect([...tree.values()].join('')).not.toMatch(/privatecanary|never evaluate|選\.Pick/u);
  });

  it('invalidates unchanged callers and refuses incompatible compiler environments', async () => {
    const original = await fixture(texts);
    expect(original.calls('View.cs')[0]?.state).toBe('resolved');
    expect((await fixture(texts, original.snapshot)).kind).toBe('unchanged');
    const changed = { ...texts, 'Lib.cs': library.replaceAll('Pick', 'Choose') };
    const refreshed = await fixture(changed, original.snapshot);
    expect(refreshed.calls('View.cs')).toMatchObject([{ target: null }, { target: null }]);
    expect(refreshed.tree).toEqual((await fixture(changed)).tree);
    const { manifest, tree } = original;
    const incompatible = new Map(tree).set('manifest.json', canonicalJson({ ...manifest,
      indexMetadata: { ...manifest.indexMetadata, dotnetVersion: '10.0.17' } }));
    expect(() => inspectTree(incompatible, pin, 'Fixture', true, original.input.encoder.descriptor)).toThrow('INCOMPATIBLE');
  });

  it('abstains when the approved group has a rejected unit or project-dependent declarations', async () => {
    const original = await fixture(texts);
    for (const other of ['class Broken {', 'class Unscreened {}\0', 'partial class Extra {}', 'x'.repeat(524_289)]) {
      const { calls } = await fixture({ ...texts, 'Other.cs': other }, original.snapshot);
      expect(calls('View.cs')).toMatchObject([{ target: null }, { target: null }]);
    }
  });

  it('does not infer a complete overload set beside an ignored or generated C# file', async () => {
    const original = await fixture(texts);
    for (const extra of [{ '.gitignore': 'Private.cs', 'Private.cs': library }, { 'Other.g.cs': library }]) {
      const { calls, tree } = await fixture({ ...texts, ...extra }, original.snapshot);
      expect(calls('View.cs')).toMatchObject([{ target: null }, { target: null }]);
      expect([...tree.values()].join('')).not.toMatch(/Private\.cs|Other\.g\.cs/u);
    }
  });

  it('bounds work, cancels a running compiler and never trusts duplicate declaration spans', async () => {
    const { resolveCsharp } = await import('./csharp-resolution.js');
    const text = 'class Api { void Run() {} void Call() { Run(); } }';
    const targets = ['a', 'b'].map(id => ({ start: 17, end: 20, id: id.repeat(64) }));
    const units = [{ path: 'Api.cs', text, targets }];
    expect(await resolveCsharp(units, signal)).toMatchObject([{ target: null }]);
    const controller = new AbortController();
    const pending = resolveCsharp(units, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(resolveCsharp(Array(5001).fill(units[0]), signal)).rejects.toMatchObject({
      limit: { resource: 'Source files', maximum: 5000 },
    });
    await expect(fixture({ 'Lib.cs': `class A { void Run() { ${'Run();'.repeat(4097)} } }` }))
      .rejects.toMatchObject({ limit: { resource: 'References', actual: 4097 } });
  });
});

it('binds the correct overload, not just the same spelling', async () => {
  const caller = '\uFEFF// 🌙\r\nimport { choose as 選 } from "./bridge.ts";\n' +
    'export function View() { return <b>{選(1)}{選("a")}</b>; }\n' +
    'export function uncertain(x: any) { return 選(x); }';
  const { file, calls } = await fixture({ 'view.tsx': caller, 'api.ts': api, 'other.ts': api,
    'bridge.ts': 'export { pick as choose } from "./api.ts";' });
  const references = calls('view.tsx');
  const edge = references[0]!, ambiguous = references[2]!;
  const expectedId = file('api.ts').records[1]!.id;
  expect(edge.target).toBe(expectedId);
  expect(references[1]!.target).toBe(file('api.ts').records[0]!.id);
  expect(ambiguous.target).toBeNull();
  expect(ambiguous.state).toBe('ambiguous');
  expect(edge.source).toBe(sha256Hex('view.tsx'));
  expect(Buffer.from(caller).subarray(edge.start, edge.end).toString()).toBe('選');
  expect(file('api.ts').inbound).toBe(3);
  expect(file('other.ts').inbound).toBe(0);
});

async function compilerUnit(path: string, text: string) {
  const file = { path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) };
  const { records } = await extractDeclarations(file, text);
  return { path, text, targets: records };
}

async function bindings(texts: Record<string, string>) {
  const units = await Promise.all(Object.entries(texts).map(([path, text]) => compilerUnit(path, text)));
  const references = bindTypescript(units);
  const calls = (path: string) => references.filter(reference => reference.source === sha256Hex(path));
  const file = (path: string) => ({ records: units.find(unit => unit.path === path)!.targets });
  return { calls, file };
}

it('does not substitute a shadowed import, indirect runtime value, failed call or unrelated global', async () => {
  const { calls } = await bindings({
    'api.ts': api,
    'caller.ts': `import { pick } from "./api.ts";
      function shadow(pick: (n: number) => number) { return pick(2); }
      function local() { function pick(n: number) { return n; } return pick(1); }
      const indirect = pick; indirect(2);
      const table = { pick }; table.pick(1); table["pick"](2);
      pick(true); pick(missing); pick(1);`,
    'workspace-a/global.ts': 'function same() {}',
    'workspace-b/entry.ts': 'function main() { same(); }',
  });
  expect(calls('caller.ts').map(e => e.state)).toEqual([
    'unsupported', 'unsupported', 'unsupported', 'unsupported', 'unsupported', 'ambiguous', 'ambiguous', 'resolved',
  ]);
  expect(calls('caller.ts').slice(0, -1).every(e => e.target === null)).toBe(true);
  expect(calls('workspace-b/entry.ts')).toMatchObject([{ state: 'missing', target: null }]);
});

it('does not resolve through denied, malformed, unscreened, ambient or missing sources or execute indexed code', async () => {
  const { calls, tree } = await fixture({
    'excluded/privatecanary.ts': 'export function blocked() {}',
    'bad.ts': 'export function syntax() {} {',
    'skip.ts': 'export function skipped() {}\0',
    'ambient.d.ts': 'declare function phantom(): void; declare module "external" { export function run(): void; }',
    'injected.ts': 'export {}; declare global { function globalCall(): void; }',
    'caller.ts': `/// <reference path="./ambient.d.ts" />
      import { blocked } from "./excluded/privatecanary.ts";
      import { syntax } from "./bad.ts";
      import { skipped } from "./skip.ts";
      import { run } from "external";
      export function entry() { blocked(); syntax(); skipped(); run(); phantom(); globalCall(); }`,
    'inert.ts': 'throw new Error("never evaluate");',
  });
  expect(calls('caller.ts')).toHaveLength(6);
  expect(calls('caller.ts').every(edge => edge.target === null && edge.state !== 'resolved')).toBe(true);
  const stored = [...tree.values()].join('');
  expect(stored).not.toContain('privatecanary');
  expect(stored).not.toContain(sha256Hex('excluded/privatecanary.ts'));
  expect(stored).not.toContain('never evaluate');
});

it('does not trust a conflicting re-export, type-only import or duplicate overload', async () => {
  const { calls } = await bindings({
    'api.ts': api, 'other.ts': api, 'barrel.ts': 'export * from "./api.ts"; export * from "./other.ts";',
    'caller.ts': `import { pick } from "./barrel.ts";
      import type { pick as erased } from "./api.ts";
      export function main() { pick(1); erased(1); }`,
    'duplicate.ts': api.replace('value: string', 'value: number') + '\npick(1);',
  });
  expect(calls('caller.ts')).toMatchObject([{ target: null }, { target: null }]);
  expect(calls('duplicate.ts')).toMatchObject([{ state: 'ambiguous', target: null }]);
});

it('rejects compiler recovery for duplicate import names, assignments, casts and competing relative paths', async () => {
  const { calls } = await bindings({
    'one/api.ts': api, 'one/other.ts': api,
    'one/entry.ts': 'import { pick } from "./api.ts"; import { pick } from "./other.ts"; pick(1);',
    'two/api.ts': api,
    'two/entry.ts': 'import { pick } from "./api.ts"; pick("wrong" as unknown as number);',
    'three/api.ts': api, 'three/api.tsx': api,
    'three/entry.ts': 'import "./api.ts"; import {pick} from "./api"; pick(1);',
    'four/entry.ts': 'function run() {} function replace() {} run = replace; run();',
    'five/api.ts': api,
    'five/entry.ts': 'import {pick} from "./api.ts"; const arg: number = missing; pick(arg);',
  });
  for (const path of ['one', 'two', 'three', 'four', 'five']) {
    expect.soft(calls(`${path}/entry.ts`), path).toMatchObject([{ target: null }]);
  }
});

it('does not use a missing signature type or a reassigned argument as overload evidence', async () => {
  const { calls, file } = await bindings({
    'bad.ts': 'type Param = Missing; function run(value: Param) {} run(1);',
    'api.ts': api,
    'entry.ts': `import {pick} from "./api";
      function unsafe(value: number) { value = "x" as any; return pick(value); }
      function safe(value: number) { return pick(value); }
      function narrowed(value: any) { if (typeof value === "number") return pick(value); }
      const a = 1; a = "x" as any; pick(a);`,
  });
  expect.soft(calls('bad.ts')).toMatchObject([{ target: null }]);
  expect(calls('entry.ts')).toMatchObject([
    { target: null }, { target: file('api.ts').records[1]!.id }, { target: null }, { target: null },
  ]);
});

it('does not use array shapes erased by the closed compiler as signature evidence', async () => {
  const { calls, file } = await bindings({
    'types.ts': 'export type Items = string[]; export type Count = number;',
    'entry.ts': `import type { Items, Count } from "./types";
      function safe(value: Count) {}
      function run(value: string[]): void;
      function run(value: null): void;
      function run(value: string[] | null) {}
      function single(value: Items) {}
      function union(value: Items | null) {}
      function intersection(value: Items & number) {}
      function generic<T extends Items>(value: T) {}
      function inferred(value = ["x"]) {}
      function narrowed(value: Items) { if (typeof value === "number") safe(value); }
      run(42); single(42); union(42); intersection(42); generic(42); inferred(42); safe(42);`,
  });
  expect(calls('entry.ts')).toMatchObject([
    { target: null }, { state: 'ambiguous', target: null }, { state: 'unsupported', target: null },
    { target: null }, { target: null }, { target: null }, { target: null }, { target: file('entry.ts').records[0]!.id },
  ]);
});

it('distinguishes primitive defaults from literals requiring an absent library type', async () => {
  const { calls, file } = await bindings({
    'entry.ts': `function pattern(value = /x/) {}
      function count(value = 1) {}
      function flag(value = true) {}
      pattern(42); count(42); flag(false);`,
  });
  const records = file('entry.ts').records;
  expect(calls('entry.ts')).toMatchObject([
    { target: null }, { target: records[1]!.id }, { target: records[2]!.id },
  ]);
});

it('checks the implementation as well as the exposed signatures for unavailable types', async () => {
  const { calls, file } = await bindings({
    'entry.ts': `function safe(value: number): void;
      function safe(value: any) {}
      function broken(value: number): void;
      function broken(value: string[]) {}
      type Values = string[];
      function result(value: number): Values { return []; }
      broken(42); result(42); safe(42);`,
  });
  expect(calls('entry.ts')).toMatchObject([
    { target: null }, { target: null }, { target: file('entry.ts').records[0]!.id },
  ]);
});

it('rejects redeclared argument symbols but not a separate binding with the same name', async () => {
  const { calls, file } = await bindings({
    'api.ts': api,
    'entry.ts': `import { pick } from "./api";
      function single(value: number) {}
      function direct(v: number) { var v: number = "text" as any; pick(v); single(v); }
      function object(v: number) { var { v } = { v: "text" as any }; pick(v); }
      function renamed(v: number) { var { other: v } = { other: "text" as any }; single(v); }
      function array(v: number) { var [v] = ["text" as any]; pick(v); }
      function repeated(v: number) { var v: number; pick(v); }
      function safe(v: number) { function shadow() { var v: number = "text" as any; } pick(v); }`,
  });
  expect(calls('entry.ts')).toMatchObject([
    { state: 'ambiguous', target: null }, { state: 'unsupported', target: null },
    { target: null }, { target: null }, { target: null }, { target: null },
    { state: 'resolved', target: file('api.ts').records[1]!.id },
  ]);
});

it('follows default and re-export aliases to an exact TSX module, but not optional calls or generic aliases', async () => {
  const { calls, file } = await bindings({
    'api.tsx': `type Mode = ("on" | "off");
      type Box<T> = T;
      export default function show(mode: Mode) {}
      export function wrap(mode: Box<Mode>) {}`,
    'bridge.ts': 'export { default as render, wrap } from "./api.tsx";',
    'entry.ts': `import show from "./api.tsx";
      import { render, wrap } from "./bridge";
      show("on"); render("off"); render?.("on"); wrap("on");`,
  });
  const target = file('api.tsx').records.find(record => record.title === 'show')!.id;
  expect(calls('entry.ts')).toMatchObject([
    { state: 'resolved', target }, { state: 'resolved', target },
    { state: 'unsupported', target: null }, { state: 'unsupported', target: null },
  ]);
});

it('distinguishes constant arguments from mutable, computed and reassigned values', async () => {
  const { calls, file } = await bindings({
    'entry.ts': `function take(v: number) {}
      const fixed = 1; let mutable = 1; const computed = fixed + 1;
      take(fixed); take((-2)); take(mutable); take(computed);
      function update(v: number) { ({v} = {v: 2}); take(v); }
      function increment(v: number) { v++; take(v); }
      function decrement(v: number) { --v; take(v); }
      function loop(v: number) { for (v of [2]) take(v); }
      function fallback(v: number = 1) { take(v); }`,
  });
  const target = file('entry.ts').records[0]!.id;
  expect(calls('entry.ts')).toMatchObject([
    { state: 'resolved', target }, { state: 'resolved', target },
    ...Array(7).fill({ state: 'unsupported', target: null }),
  ]);
});

it('selects overloads by arity but abstains on optional or uncertain parameters', async () => {
  const { calls, file } = await bindings({
    'entry.ts': `function sized(): void;
      function sized(n: number): void;
      function sized(n?: number) {}
      function optional(n?: number): void;
      function optional(n: string): void;
      function optional(n?: number | string) {}
      function loose(n: any): void;
      function loose(n: number): void;
      function loose(n: any) {}
      function single(n: unknown) {}
      sized(1); optional(1); loose(1); single(1);`,
  });
  expect(calls('entry.ts')).toMatchObject([
    { state: 'resolved', target: file('entry.ts').records[1]!.id }, { state: 'ambiguous', target: null },
    { state: 'ambiguous', target: null }, { state: 'unsupported', target: null },
  ]);
});

it('rejects duplicate inputs without poisoning a later binding or including declaration libraries', async () => {
  const unit = await compilerUnit('entry.ts', 'function run() {} run(); external();');
  const library = await compilerUnit('lib.d.ts', 'declare function external(): void;');
  expect(() => bindTypescript([unit, unit])).toThrow('Duplicate compiler input');
  expect(bindTypescript([unit, library])).toMatchObject([
    { state: 'resolved', target: unit.targets[0]!.id }, { state: 'missing', target: null },
  ]);
});

it('rebinds if a previous approved compiler input did not yield its own shard', async () => {
  const texts = { 'entry.ts': 'import {pick} from "./lib/bridge"; pick(1);', 'api.ts': api };
  const withBridge = { ...texts, 'lib/bridge.ts': 'export {pick} from "../api";' };
  const original = await fixture(withBridge);
  expect(original.calls('entry.ts')[0]?.target).toBe(original.file('api.ts').records[1]!.id);
  expect((await fixture(texts, original.snapshot)).tree).toEqual((await fixture(texts)).tree);
  const narrow = await fixture(withBridge, original.snapshot, directory => directory === '.');
  expect(narrow.calls('entry.ts')).toMatchObject([{ state: 'missing', target: null }]);
});

it('abstains on competing target spans and records calls from unsupported ambient contexts', async () => {
  const unit = await compilerUnit('entry.ts', 'export function run() {} run();');
  const targets = [...unit.targets, { ...unit.targets[0]!, id: 'b'.repeat(64) }];
  expect.soft(bindTypescript([{ ...unit, targets }])).toMatchObject([{ target: null }]);
  const ambient = 'declare global {function run():void;} run(); export {};';
  expect(bindTypescript([{ path: 'entry.ts', text: ambient, targets: [] }]))
    .toMatchObject([{ state: 'unsupported', target: null }]);
});

it('invalidates an unchanged caller on edits, removal, moves and scope changes, matching a fresh build', async () => {
  const texts = { 'caller.ts': 'import { pick } from "./lib/api.ts"; export const result = pick(1);', 'lib/api.ts': api };
  const original = await fixture(texts);
  const target = original.calls('caller.ts')[0]?.target;
  expect(target).toBe(original.file('lib/api.ts').records[1]!.id);
  expect((await fixture(texts, original.snapshot)).kind).toBe('unchanged');
  const edited = await fixture({ ...texts, 'lib/api.ts': api + '\n// change' }, original.snapshot);
  expect(edited.calls('caller.ts')[0]?.target).toBe(edited.file('lib/api.ts').records[1]!.id);
  expect(edited.calls('caller.ts')[0]?.target).not.toBe(target);
  for (const changed of [{ ...texts, 'lib/api.ts': api.replaceAll('pick', 'other') },
    { 'caller.ts': texts['caller.ts'], 'moved.ts': api }, { 'caller.ts': texts['caller.ts'] }]) {
    const refreshed = await fixture(changed, original.snapshot);
    expect(refreshed.calls('caller.ts')).toMatchObject([{ target: null }]);
    expect(refreshed.tree).toEqual((await fixture(changed)).tree);
  }
  const narrow = await fixture(texts, original.snapshot, directory => directory === '.');
  expect(narrow.calls('caller.ts')).toMatchObject([{ target: null }]);
  expect((await fixture(texts, narrow.snapshot)).tree).toEqual(original.tree);
});

it('rejects invented targets, incompatible compiler environments and internally consistent forgeries on adoption', async () => {
  const { manifest, tree, snapshot, input } = await fixture({ 'api.ts': api + '\npick(1);' });
  const metadata = manifest.indexMetadata;
  expect(metadata.typescriptVersion).toBe('6.0.3');
  const changed = new Map(tree).set('manifest.json', canonicalJson({ ...manifest,
    indexMetadata: { ...metadata, typescriptVersion: '7.0.0' } }));
  expect(() => inspectTree(changed, pin, input.author, true, input.encoder.descriptor)).toThrow('INCOMPATIBLE');
  const file = snapshot.files[0]!;
  const original = file.records[1]!.id;
  const forge = (target: string) => {
    const text = canonicalJson({ ...file,
      bindings: file.bindings?.map(binding => ({ ...binding, target })),
      edges: file.edges.map(edge => edge.kind === 'call' && edge.target === original ? { ...edge, target } : edge),
    });
    const shard = metadata.shards[0]!;
    shard.digest = sha256Hex(text);
    return new Map(tree).set(shard.path, text).set('manifest.json', canonicalJson(manifest));
  };
  expect(() => validateSnapshot(forge('0'.repeat(64)))).toThrow();
  const forged = validateSnapshot(forge(file.records[0]!.id));
  await expect(rebuildImported(forged, input, signal, () => {})).rejects.toThrow('FOREIGN_BRANCH');
});

it('bounds compiler work and aborts a running job without partial results', async () => {
  const { resolveTypescript } = await import('./typescript-resolution.js');
  const controller = new AbortController();
  const text = 'function f() {}' + 'f();'.repeat(4097);
  const file = { path: 'test.ts', blob: pin.commit, size: text.length };
  await expect(extractDeclarations(file, text)).rejects.toMatchObject({ limit: { resource: 'References', actual: 4097 } });
  const inputs = [{ path: file.path, text, targets: [] }];
  const pending = resolveTypescript(inputs, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await expect(resolveTypescript(inputs, signal)).rejects.toMatchObject({
    message: 'LIMIT_EXCEEDED', limit: { resource: 'References', maximum: 4096, actual: 4097 },
  });
});

it('binds without a system host, config, library, emit, network or project build', async () => {
  const { default: ts } = await import('typescript');
  const text = `import * as service from "./api.ts"; import "uninstalled"; service.pick(3);`;
  const targets = (await extractDeclarations({ path: 'api.ts', blob: pin.commit, size: Buffer.byteLength(api) }, api)).records;
  const denied = () => { throw new Error('Host access'); };
  const spies = [
    vi.spyOn(ts.sys, 'readFile'), vi.spyOn(ts.sys, 'fileExists'), vi.spyOn(ts.sys, 'directoryExists'),
    vi.spyOn(ts.sys, 'readDirectory'), vi.spyOn(ts.sys, 'getDirectories'), vi.spyOn(ts.sys, 'writeFile'),
    vi.spyOn(ts.sys, 'getCurrentDirectory'), vi.spyOn(globalThis, 'fetch'),
  ];
  try {
    for (const spy of spies) spy.mockImplementation(denied);
    const result = bindTypescript([{ path: 'client.ts', text, targets: [] }, { path: 'api.ts', text: api, targets }]);
    expect(result).toMatchObject([{ source: sha256Hex('client.ts'), target: targets[1]!.id }]);
    expect(JSON.stringify(result)).not.toContain('client.ts');
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
