import { spawn } from 'node:child_process';
import { hash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bound, IndexLimit, maxSourceBytes } from '../../../shared/slices/repository-information/limits.js';
import { SHA256_ALGORITHM } from '../../core/security/constants.js';
import { sha256Hex } from '../../core/security/digest.js';
import { byteOffsets } from './lexical.js';
import type { ApprovedUnit, VerifiedReference } from './types.js';

export const csharpVersion = '5.0.0-2.25567.12+6c4a46a31302167b425d5e0a31ea83c9a9aa1d09';
export const dotnetVersion = '10.0.16';
const identity = Buffer.from(`SF2/${csharpVersion}/${dotnetVersion}\n`);
const maximumOutput = identity.length + 5000 * 4 + 262_144 * 20;
const platforms = new Map([
  ['win32-x64', { rid: 'win-x64', executable: 'Factory.Binding.exe' }],
  ['linux-x64', { rid: 'linux-x64', executable: 'Factory.Binding' }],
  ['darwin-arm64', { rid: 'osx-arm64', executable: 'Factory.Binding' }],
]);
const assemblies = [
  ['Microsoft.CodeAnalysis.CSharp.dll', 6839608, '36f5ac8da30a6107f53a2ca6509b61e284c08eb59aa1b22956d4e200e4514aa5'],
  ['Microsoft.CodeAnalysis.dll', 3059000, '10f489db67b8ac7489e58d392166c928302ba5698506dd652311da5d89f0a0f8'],
] as const;

function failure() {
  return new Error('C# analysis failed');
}

// One bounded binary frame. The compiler receives no names of files, paths or evidence IDs.
function encode(inputs: readonly ApprovedUnit[]) {
  bound('Source files', 'items', inputs.length, 5000);
  const names = new Set<string>();
  const scopes = new Map<string, number>();
  const head = Buffer.alloc(4);
  head.writeInt32LE(inputs.length);
  const chunks = [head];
  let total = 0;
  for (const { path, text, targets } of inputs) {
    if (!path.endsWith('.cs') || names.has(path)) throw failure();
    names.add(path);
    const directory = posix.dirname(path);
    if (!scopes.has(directory)) scopes.set(directory, scopes.size);
    const bytes = Buffer.byteLength(text);
    bound('Source files', 'bytes', bytes, maxSourceBytes);
    bound('Source files', 'bytes', total += bytes, 64 * 1024 ** 2);
    bound('Declarations', 'items', targets.length, 4096);
    const header = Buffer.alloc(8);
    header.writeInt32LE(scopes.get(directory)!);
    header.writeInt32LE(bytes, 4);
    chunks.push(header, Buffer.from(text));
  }
  return Buffer.concat(chunks);
}

async function checkedDirectory(signal: AbortSignal) {
  const platform = platforms.get(`${process.platform}-${process.arch}`);
  if (!platform) throw failure();
  const development = `../../../../.csharp/${platform.rid}/`;
  const cwd = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? development : '../../csharp/', import.meta.url));
  for (const [name, size, digest] of assemblies) {
    const path = join(cwd, name);
    const stat = await fs.lstat(path);
    if (!stat.isFile() || stat.size !== size ||
        hash(SHA256_ALGORITHM, await fs.readFile(path, { signal })) !== digest) throw failure();
  }
  signal.throwIfAborted();
  return { cwd, executable: join(cwd, platform.executable) };
}

async function invoke(input: Buffer, signal: AbortSignal) {
  const { cwd, executable } = await checkedDirectory(signal);
  const child = spawn(executable, [], {
    cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { DOTNET_EnableDiagnostics: '0', DOTNET_GCHeapHardLimit: '20000000' },
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  let failed = false;
  const stop = () => {
    if (failed) return;
    failed = true;
    child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const exit = new Promise<number | null>(resolve => {
      child.on('error', stop);
      child.stdin.on('error', stop);
      child.stdout.on('error', stop);
      child.stdout.on('data', (chunk: Buffer) => {
        if ((bytes += chunk.length) > maximumOutput) stop();
        else chunks.push(chunk);
      });
      child.once('close', resolve);
      child.stdin.end(input);
    });
    const code = await exit;
    signal.throwIfAborted();
    if (failed || code !== 0) throw failure();
    return Buffer.concat(chunks);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function sourceInfo(unit: ApprovedUnit) {
  const targets = new Map<string, string | null>();
  for (const { start, end, id } of unit.targets) {
    const span = `${start}:${end}`;
    targets.set(span, targets.has(span) ? null : id);
  }
  let at: ReturnType<typeof byteOffsets> | undefined;
  return { source: sha256Hex(unit.path), scope: posix.dirname(unit.path), targets,
    span(from: number, to: number) {
      at ??= byteOffsets(unit.text);
      const start = at(from), end = at(to);
      if (!(start < end) || (!start && from !== 0)) throw failure();
      return { start, end };
    } };
}

function binding(files: ReturnType<typeof sourceInfo>[], scope: string, index: number, from: number, to: number) {
  if (index < 0) {
    const state = (['missing', 'unsupported', 'ambiguous'] as const)[-index - 1];
    if (!state || from !== 0 || to !== 0) throw failure();
    return { state, target: null };
  }
  const file = files[index];
  if (file?.scope !== scope) throw failure();
  const { start, end } = file.span(from, to);
  const target = file.targets.get(`${start}:${end}`);
  return target ? { state: 'resolved', target } as const : { state: 'unsupported', target: null } as const;
}

function decode(inputs: readonly ApprovedUnit[], output: Buffer) {
  if (!output.subarray(0, identity.length).equals(identity)) throw failure();
  let cursor = identity.length;
  const next = () => output.readInt32LE((cursor += 4) - 4);
  const files = inputs.map(sourceInfo);
  const references: VerifiedReference[] = [];
  for (const file of files) {
    const count = next();
    if (count < 0) throw failure();
    bound('References', 'items', count, 4096);
    bound('References', 'items', references.length + count, 262_144);
    let lastStart = -1, lastEnd = -1;
    for (let i = 0; i < count; i++) {
      const { start, end } = file.span(next(), next());
      if (start < lastStart || (start === lastStart && end <= lastEnd)) throw failure();
      references.push({ source: file.source, start, end, ...binding(files, file.scope, next(), next(), next()) });
      lastStart = start;
      lastEnd = end;
    }
  }
  if (cursor !== output.length) throw failure();
  return references;
}

export async function resolveCsharp(inputs: readonly ApprovedUnit[], signal: AbortSignal): Promise<readonly VerifiedReference[]> {
  signal.throwIfAborted();
  if (!inputs.length) return [];
  const cancellation = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  try {
    return decode(inputs, await invoke(encode(inputs), cancellation));
  } catch (error) {
    cancellation.throwIfAborted();
    if (error instanceof IndexLimit) throw error;
    throw failure();
  }
}
