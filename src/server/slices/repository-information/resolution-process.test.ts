import { promises as fs } from 'node:fs';
import { isAbsolute } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
import { csharpVersion, dotnetVersion, resolveCsharp } from './csharp-resolution.js';
import { collectInventory, selectInventory } from './inventory.js';
import { syntheticEncoder } from './encoder.test-helper.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import type { SourceReader } from './types.js';

const probe = vi.hoisted(() => ({ script: '', count: 0, started: () => {}, sent: (): number => 0 }));
vi.mock('node:child_process', async original => {
  const child = await original<typeof import('node:child_process')>();
  return { ...child, spawn(file: string, args: string[], options: import('node:child_process').SpawnOptions) {
    expect(isAbsolute(file)).toBe(true);
    expect(args).toEqual([]);
    expect(options.cwd).not.toBe(process.cwd());
    expect(options.env).toEqual({ DOTNET_EnableDiagnostics: '0', DOTNET_GCHeapHardLimit: '20000000' });
    probe.count++;
    const launched = probe.script ? child.spawn(process.execPath, ['-e', probe.script], options) :
      child.spawn(file, args, options);
    const input = vi.spyOn(launched.stdin!, 'end');
    probe.sent = () => (input.mock.calls[0]?.[0] as Buffer).readInt32LE(0);
    launched.on('spawn', probe.started);
    return launched;
  } };
});

const signal = new AbortController().signal;
const text = 'class Api { void Run() {} void Call() { Run(); } }';
const units = ['one', 'two'].map(folder => ({
  path: `${folder}/Api.cs`, text, targets: [{ start: 17, end: 20, id: 'f'.repeat(64) }],
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  probe.script = '';
  probe.count = 0;
  probe.started = () => {};
  probe.sent = () => 0;
});

it('only sends calling folders, keeping their declaration-only siblings as targets', async () => {
  const files = new Map([
    ['active/Api.cs', 'static class Api { public static void Run() {} }'],
    ['active/View.cs', 'class View { void Call() { Api.Run(); } }'],
    ...Array.from({ length: 24 }, (_, index) => [`unused${index}/Api.cs`, 'class Api { void Run() {} }'] as const),
  ]);
  const pin = { repositoryId: '42', ref: 'refs/heads/main', commit: 'a'.repeat(40) };
  const reader: SourceReader = {
    pin: async () => pin,
    list: async () => [...files].map(([path, code]) => ({ path, size: code.length, blob: sha256Hex(code).slice(0, 40) })),
    read: async (_, file) => Buffer.from(files.get(file.path)!),
  };
  const review = await collectInventory(reader, pin, signal);
  const inventory = selectInventory(review, review.groups.map(g => g.position));
  const result = await buildSnapshot({ pin, reader, inventory, prior: null, encoder: syntheticEncoder(),
    author: 'Fixture', now: () => new Date(0) }, signal);
  const indexed = validateSnapshot(result.tree).files;
  expect(indexed).toHaveLength(26);
  expect(indexed.find(f => f.file.path === 'active/Api.cs')!.inbound).toBe(1);
  expect(probe.count).toBe(1);
  expect(probe.sent()).toBe(2);
});

it('reports a call hidden by a conditional even with no active invocations', async () => {
  const code = 'class Api { void Call() {\n#if FLAG\nCall();\n#endif\n} }';
  const start = code.lastIndexOf('Call');
  expect(await resolveCsharp([{ path: 'Api.cs', text: code, targets: [] }], signal))
    .toMatchObject([{ start, end: start + 4, state: 'unsupported', target: null }]);
});

it('does not try a Linux compiler on an unsupported host', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'freebsd' } }));
  const metadata = vi.spyOn(fs, 'lstat');
  await expect(resolveCsharp(units, signal)).rejects.toThrow('C# analysis failed');
  expect(metadata).not.toHaveBeenCalled();
  expect(probe.count).toBe(0);
});

it('supervises one isolated C# child for multiple approved groups and none for empty work', async () => {
  expect(await resolveCsharp([], signal)).toEqual([]);
  expect(probe.count).toBe(0);
  expect(await resolveCsharp(units, signal)).toMatchObject([{ state: 'resolved' }, { state: 'resolved' }]);
  expect(probe.count).toBe(1);
});

it('rejects a substituted compiler before sending work to a process', async () => {
  vi.spyOn(fs, 'readFile').mockResolvedValueOnce(Buffer.from('substitute'));
  await expect(resolveCsharp(units, signal)).rejects.toThrow('C# analysis failed');
  expect(probe.count).toBe(0);
});

it('refuses duplicate source paths, non-C# units and oversized text before starting a child', async () => {
  const first = units[0]!;
  await expect(resolveCsharp([first, first], signal)).rejects.toThrow('C# analysis failed');
  await expect(resolveCsharp([{ ...first, path: 'Api.ts' }], signal)).rejects.toThrow('C# analysis failed');
  await expect(resolveCsharp([{ ...first, text: 'é'.repeat(262_145) }], signal))
    .rejects.toMatchObject({ limit: { actual: 524_290, maximum: 524_288 } });
  expect(probe.count).toBe(0);
});

it('terminates a running C# child on cancellation and on deadline', async () => {
  probe.script = 'setInterval(() => {}, 1000)';
  for (const deadline of [false, true]) {
    const controller = new AbortController();
    probe.started = () => controller.abort();
    if (deadline) vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    await expect(resolveCsharp(units, deadline ? signal : controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  }
  expect(probe.count).toBe(2);
});

it('rejects a wrong identity, truncated frame, foreign scope, invalid spans, overflow and failed child without echo', async () => {
  const header = JSON.stringify(`SF2/${csharpVersion}/${dotnetVersion}\n`);
  const frame = (...values: number[]) =>
    `process.stdout.write(${header}); process.stdout.write(Buffer.from(new Int32Array([${values.join(',')}]).buffer))`;
  for (const script of [
    'process.stdout.write("not a compiler")',
    `process.stdout.write(${header})`,
    frame(-1),
    frame(0, 0, 0),
    frame(1, 40, 43, 1, 17, 20, 0),
    frame(1, 0, 999, -2, 0, 0, 0),
    frame(1, 40, 43, -4, 0, 0, 0),
    frame(1, 40, 43, -1, 17, 20, 0),
    frame(1, 40, 43, -1, 0, 20, 0),
    frame(2, 40, 43, 0, 17, 20, 40, 43, 0, 17, 20, 0),
    frame(2, 40, 43, 0, 17, 20, 10, 11, 0, 17, 20, 0),
    'process.stdout.write(Buffer.alloc(6 * 1024 ** 2))',
    'console.error("private failure"); process.exitCode = 1',
  ]) {
    probe.script = `process.stdin.resume(); process.stdin.on('end', () => { ${script} });`;
    await expect(resolveCsharp(units, signal)).rejects.toMatchObject({ message: 'C# analysis failed' });
  }
});

it('rejects a compiler position in the middle of a surrogate pair', async () => {
  const header = JSON.stringify(`SF2/${csharpVersion}/${dotnetVersion}\n`);
  probe.script = `process.stdin.resume(); process.stdin.on('end', () => {
    process.stdout.write(${header}); process.stdout.write(Buffer.from(new Int32Array([1,1,2,-1,0,0]).buffer));
  });`;
  await expect(resolveCsharp([{ ...units[0]!, text: '🌙' }], signal)).rejects.toThrow('C# analysis failed');
});
