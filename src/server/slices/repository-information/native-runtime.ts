import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';

// The locked onnxruntime-node tarball supplies every target. Never run its optional provider installer.
export const runtime = '1.30.0';
const binding = 'onnxruntime_binding.node';
const windowsGpu = ['DirectML.dll', 'dxcompiler.dll', 'dxil.dll'];
type Pin = readonly [bytes: number, sha256: string];
const dylib: Pin = [44589928, '685d2be5dba1309c89d3a5324b7fd06a5c42f1a61bfea32d14c4cc28d072121d'];
const cpu: Record<string, Record<string, Pin>> = {
  'win32-x64': {
    [binding]: [298848, 'ddd428464069b84414d34ec1796c7c2a69c33a976e4b0390692629e394f92fa1'],
    'onnxruntime.dll': [28754232, '508c362f5673483dd3a086379c392795b2e42d10d5e6f3f90ebd7ac21c97af67'],
  },
  'win32-arm64': {
    [binding]: [422200, 'd8179924f15c2d3c1c8a75c50adf1671ec28c7f1cb0da9fc28b17daa02c5ecf5'],
    'onnxruntime.dll': [29815136, '6c3a2abf5c6aca11c48a0d338a91af309f2266f25ce2e4084e6a87bbcb0fbfd0'],
  },
  'linux-x64': {
    [binding]: [389488, 'ccdc60b981d93a490cf9513d3f583547252b6e285b72988a96a494f2f006c7b8'],
    'libonnxruntime.so.1': [45828512, 'ffb75a925ba05e47b235bb66e3e3911714a80b328a9c9425539feb204aa32a23'],
  },
  'linux-arm64': {
    [binding]: [394648, 'afec78dc11d38dc81605b068cefe1fc73ffe77ca240c15468aa40786150beac8'],
    'libonnxruntime.so.1': [25135496, '1f549d46250b005580b597f4164984aaf75b3bcb9f3aeb07c7f8a8fe60b23c76'],
  },
  'darwin-arm64': {
    [binding]: [266840, 'a3f993357759b06ae2411f70af60f5e041d04521ea7f0d12cb7546e411a527dd'],
    'libonnxruntime.1.dylib': dylib,
    'libonnxruntime.1.30.0.dylib': dylib,
  },
};

async function digest(bytes: Buffer) {
  const hash = createHash('sha256');
  const chunk = 1024 * 1024;
  for (let i = 0; i < bytes.length; i += chunk) {
    hash.update(bytes.subarray(i, i + chunk));
    await setImmediate();
  }
  return hash.digest('hex');
}

// Re-sealing the .app may replace the Mach-O signature. Pin everything before it,
// except the signature size and the two __LINKEDIT sizes, at these exact build offsets.
async function verifySigned(file: string, bytes: Buffer) {
  const [segment, signature, end, expected] = basename(file) === binding
    ? [1288, 1864, 264624, '22bf87cc4f26b7a77bd65cabccada8a2f2b4523fb1621c1326e1dc392d339394'] as const
    : [2088, 3744, 44244128, 'b846a11a7d87e7aec03c82e8e8597ec4d156c1b26401a8173b859b5cc0680795'] as const;
  const fileSize = bytes.readBigUInt64LE(segment + 48);
  const mappedSize = bytes.readBigUInt64LE(segment + 32);
  if (bytes.length <= end || bytes.readUInt32LE(signature + 12) !== bytes.length - end ||
      bytes.readBigUInt64LE(segment + 40) + fileSize !== BigInt(bytes.length) ||
      mappedSize < fileSize || mappedSize - fileSize >= 16384n) {
    throw new Error('Invalid native signature layout');
  }
  bytes.fill(0, segment + 32, segment + 40);
  bytes.fill(0, segment + 48, segment + 56);
  bytes.fill(0, signature + 12, signature + 16);
  if (await digest(bytes.subarray(0, end)) !== expected) throw new Error('Native payload mismatch');
  await promisify(execFile)('/usr/bin/codesign', ['--verify', '--strict', file], { env: {}, timeout: 10_000 });
}

async function verifyFile(file: string, [size, expected]: Pin) {
  const signed = process.platform === 'darwin' && file.includes('.app/Contents/Resources/runtime/node_modules/');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || (signed ? stat.size > size + 1024 * 1024 : stat.size !== size)) throw new Error('Invalid native file');
  const bytes = await fs.readFile(file);
  if (await digest(bytes) === expected) return;
  if (!signed) throw new Error('Native file mismatch');
  await verifySigned(file, bytes);
}

export async function verifyNative(folder: string) {
  const platform = basename(dirname(folder));
  const files = cpu[`${platform}-${basename(folder)}`];
  if (!files) throw new Error('Unsupported native target');
  if (relative(await fs.realpath(folder), folder)) throw new Error('Invalid native directory');
  const entries = await fs.readdir(folder, { withFileTypes: true });
  const extras = entries.filter(entry => !Object.hasOwn(files, entry.name)).map(entry => entry.name);
  if (entries.some(entry => !entry.isFile()) ||
      (extras.length && (platform !== 'win32' || extras.length !== windowsGpu.length || extras.some(name => !windowsGpu.includes(name))))) {
    throw new Error('Invalid native inventory');
  }
  for (const [name, pin] of Object.entries(files)) await verifyFile(join(folder, name), pin);
  return extras;
}

export async function verifyInstalledNative() {
  const root = resolve(import.meta.dirname, '../../../../node_modules/onnxruntime-node');
  const fromTransformers = createRequire(import.meta.resolve('@huggingface/transformers'));
  if (relative(join(root, 'dist/index.js'), fromTransformers.resolve('onnxruntime-node'))) throw new Error('Unexpected native package');
  const folder = join(root, 'bin/napi-v6', process.platform, process.arch);
  await verifyNative(folder);
  return folder;
}

// Only the empty-environment encoder worker inspects the loader, never the HTTP thread.
// Keep the report in-process: neither its contents nor library paths cross the port.
export async function verifyLoadedNative(folder: string) {
  const { sharedObjects } = process.report.getReport() as { sharedObjects: string[] };
  const loaded = sharedObjects.filter(path => /^(?:lib)?onnxruntime[._-]/iu.test(basename(path)));
  const library = process.platform === 'win32' ? 'onnxruntime.dll' :
    process.platform === 'darwin' ? 'libonnxruntime.1.dylib' : 'libonnxruntime.so.1';
  const expected = new Set([binding, library].map(name => join(folder, name)));
  for (const path of loaded) {
    if (!expected.delete(await fs.realpath(path))) throw new Error('Unexpected native library');
  }
  if (expected.size) throw new Error('Missing native library');
}
