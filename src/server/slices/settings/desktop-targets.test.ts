import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

type DesktopTarget = {
  target: string;
  archive: string;
  sha256: string;
  nodeExecutable: string;
  sqlitePrebuild: string;
  copilotPackage: string;
  bundle: string;
};

const expectedTargets: DesktopTarget[] = [
  {
    target: 'x86_64-unknown-linux-gnu',
    archive: 'node-v24.22.3-linux-x64.tar.xz',
    sha256: '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb',
    nodeExecutable: 'bin/node',
    sqlitePrebuild: 'linux-x64.node',
    copilotPackage: '@github/copilot-sdk-linux-x64',
    bundle: 'appimage',
  },
  {
    target: 'x86_64-pc-windows-msvc',
    archive: 'node-v24.22.3-win-x64.zip',
    sha256: 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f',
    nodeExecutable: 'node.exe',
    sqlitePrebuild: 'win32-x64.node',
    copilotPackage: '@github/copilot-sdk-win32-x64',
    bundle: 'nsis',
  },
  {
    target: 'aarch64-apple-darwin',
    archive: 'node-v24.22.3-darwin-arm64.tar.gz',
    sha256: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
    nodeExecutable: 'bin/node',
    sqlitePrebuild: 'darwin-arm64.node',
    copilotPackage: '@github/copilot-sdk-darwin-arm64',
    bundle: 'dmg',
  },
];

function validateTargets(value: unknown): asserts value is DesktopTarget[] {
  if (!Array.isArray(value) || value.length !== expectedTargets.length) {
    throw new Error('Desktop targets must contain exactly three rows');
  }

  const supported = new Set(expectedTargets.map(({ target }) => target));
  const uniqueFields = ['target', 'bundle', 'archive'] as const;
  const seen = {
    target: new Set<string>(),
    bundle: new Set<string>(),
    archive: new Set<string>(),
  };

  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') {
      throw new Error('Desktop target rows must be objects');
    }
    const row = candidate as Record<string, unknown>;
    for (const field of Object.keys(expectedTargets[0]!)) {
      if (typeof row[field] !== 'string') {
        throw new Error(`Desktop target field ${field} must be a string`);
      }
    }
    const target = row['target'] as string;
    if (!supported.has(target)) throw new Error(`Unknown desktop target: ${target}`);
    for (const field of uniqueFields) {
      const item = row[field] as string;
      if (seen[field].has(item)) throw new Error(`Duplicate desktop ${field}: ${item}`);
      seen[field].add(item);
    }
  }
}

function replaceRow<K extends keyof DesktopTarget>(
  rows: DesktopTarget[],
  index: number,
  field: K,
  value: DesktopTarget[K],
): DesktopTarget[] {
  const copy = rows.map((row) => ({ ...row }));
  copy[index]![field] = value;
  return copy;
}

it('pins_one_exact_runtime_and_bundle_per_supported_target', () => {
  const manifestPath = fileURLToPath(new URL('../../../../scripts/desktop-targets.json', import.meta.url));
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));

  validateTargets(manifest);
  expect(manifest).toEqual(expectedTargets);
  expect(() => validateTargets(
    replaceRow(manifest, 1, 'target', 'x86_64-unknown-plan9'),
  )).toThrow('Unknown desktop target');

  for (const field of ['target', 'bundle', 'archive'] as const) {
    expect(() => validateTargets(
      replaceRow(manifest, 1, field, manifest[0]![field]),
    )).toThrow(`Duplicate desktop ${field}`);
  }
});

it('keeps the desktop packager compatible with the macOS system Bash', () => {
  const scriptPath = fileURLToPath(new URL('../../../../scripts/package-desktop-sidecar.sh', import.meta.url));
  const script = readFileSync(scriptPath, 'utf8');

  expect(script).not.toContain('mapfile ');
});
