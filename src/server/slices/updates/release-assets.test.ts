import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bash } from '../../core/bash.test-helper.js';
import { readManifest } from './manifest.js';

const root = resolve(import.meta.dirname, '../../../..');
const assets = join(root, 'scripts/release-assets.sh');
const packager = join(root, 'scripts/package-desktop-sidecar.sh');
const download = 'https://github.com/arolariu/software-factory/releases/download/v0.4.0';

/** What each system's package is called in the release, and the key that `latest.json` files it under. */
const platforms = [
  { key: 'linux-x86_64', file: 'software-factory_0.4.0_linux_x64.AppImage' },
  { key: 'windows-x86_64', file: 'software-factory_0.4.0_windows_x64.exe' },
  { key: 'darwin-aarch64', file: 'software-factory_0.4.0_macos_arm64.app.tar.gz' },
] as const;

type Manifest = { version: string; pub_date: string; platforms: Record<string, { url: string; signature: string }> };

let temp: string | undefined;
const scratch = (): string => (temp ??= mkdtempSync(join(tmpdir(), 'factory-release-assets-')));
const fresh = (name: string): string => {
  const folder = join(scratch(), name);
  mkdirSync(folder, { recursive: true });
  return folder;
};

afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

const run = (script: string, args: string[], env: Record<string, string | undefined> = {}) =>
  spawnSync(bash, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
const release = (...args: string[]) => run(assets, args);
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** A folder of the finished release files, as `stage` leaves them. */
function finishedAssets(without?: string): string {
  const dir = fresh('assets');
  for (const { file } of platforms) {
    if (file !== without) writeFileSync(join(dir, file), `package ${file}`);
    if (`${file}.sig` !== without) writeFileSync(join(dir, `${file}.sig`), `signature of ${file}\n`);
  }
  return dir;
}

const readLatest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8')) as Manifest;

describe('release-assets.sh manifest', () => {
  it('writes the update file that the server and the updater read, and the checksums', () => {
    const dir = finishedAssets();
    const done = release('manifest', '0.4.0', dir);
    expect(done.status, done.stderr).toBe(0);

    const text = readFileSync(join(dir, 'latest.json'), 'utf8');
    expect(readManifest(text)).toEqual({ version: '0.4.0' });
    const latest = readLatest(dir);
    expect(latest.version).toBe('0.4.0');
    expect(latest.pub_date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(Number.isNaN(Date.parse(latest.pub_date))).toBe(false);
    expect(Object.keys(latest.platforms).sort()).toEqual(platforms.map(({ key }) => key).sort());
    for (const { key, file } of platforms) {
      expect(latest.platforms[key], key).toEqual({ url: `${download}/${file}`, signature: `signature of ${file}` });
    }

    const sums = readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trimEnd().split('\n');
    const files = readdirSync(dir).filter((name) => name !== 'latest.json' && name !== 'SHA256SUMS').sort();
    expect(sums).toEqual(files.map((name) => `${sha256(join(dir, name))}  ${name}`));
  });

  it.each(platforms.flatMap(({ key, file }) => [
    { name: `the ${key} package`, missing: file },
    { name: `the ${key} signature`, missing: `${file}.sig` },
  ]))('writes nothing when $name is missing', ({ missing }) => {
    const dir = finishedAssets(missing);
    const refused = release('manifest', '0.4.0', dir);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(missing);
    expect(existsSync(join(dir, 'latest.json'))).toBe(false);
    expect(existsSync(join(dir, 'SHA256SUMS'))).toBe(false);
  });

  it('refuses a signature with nothing in it', () => {
    const dir = finishedAssets();
    writeFileSync(join(dir, `${platforms[1].file}.sig`), '\n');
    expect(release('manifest', '0.4.0', dir).status).toBe(1);
    expect(existsSync(join(dir, 'latest.json'))).toBe(false);
  });

  it('refuses a version that is not three numbers', () => {
    const dir = finishedAssets();
    for (const bad of ['v0.4.0', '0.4', '0.4.0-rc1', '']) {
      const refused = release('manifest', bad, dir);
      expect(refused.status, bad).toBe(1);
      expect(refused.stderr, bad).toMatch(/version/i);
    }
    expect(existsSync(join(dir, 'latest.json'))).toBe(false);
  });

  it('points only the addresses elsewhere with --base-url', () => {
    const plain = finishedAssets();
    release('manifest', '0.4.0', plain);
    const local = fresh('local');
    for (const name of readdirSync(plain)) writeFileSync(join(local, name), readFileSync(join(plain, name)));
    rmSync(join(local, 'latest.json'));
    rmSync(join(local, 'SHA256SUMS'));

    const done = release('manifest', '0.4.0', local, '--base-url', 'http://127.0.0.1:18765/');
    expect(done.status, done.stderr).toBe(0);
    const expected = readLatest(plain);
    const changed = readLatest(local);
    for (const { key, file } of platforms) {
      expect(changed.platforms[key]!.url, key).toBe(`http://127.0.0.1:18765/${file}`);
      expect(changed.platforms[key]!.signature, key).toBe(expected.platforms[key]!.signature);
    }
    expect(changed.version).toBe(expected.version);
  });
});

describe('release-assets.sh stage', () => {
  const targets = [
    { target: 'x86_64-unknown-linux-gnu', made: ['Software Factory_0.4.0_amd64.AppImage'], names: ['software-factory_0.4.0_linux_x64.AppImage'] },
    { target: 'x86_64-pc-windows-msvc', made: ['Software Factory_0.4.0_x64-setup.exe'], names: ['software-factory_0.4.0_windows_x64.exe'] },
    {
      target: 'aarch64-apple-darwin',
      made: ['Software Factory.app.tar.gz', 'Software Factory_0.4.0_aarch64.dmg'],
      names: ['software-factory_0.4.0_macos_arm64.app.tar.gz', 'software-factory_0.4.0_macos_arm64.dmg'],
    },
  ];

  /** What Tauri writes in a `.sig`: a minisign signature, whose trusted comment can record the version, as base64. */
  const sigFor = (name: string, version: string | null = '0.4.0') => {
    const comment = `timestamp:1700000000\tfile:${name}${version === null ? '' : `\tversion:${version}`}`;
    const text = `untrusted comment: signature from tauri secret key\nRUQ=\ntrusted comment: ${comment}\nZmFrZQ==\n`;
    return Buffer.from(text).toString('base64');
  };

  /** The folder that the packager fills: each package, a `.sig` for the ones the updater installs, and the checksum. */
  function packaged(made: string[], version: string | null = '0.4.0'): string {
    const dir = fresh('package');
    writeFileSync(join(dir, 'package.sha256'), 'checksum');
    for (const name of made) {
      writeFileSync(join(dir, name), `bytes of ${name}`);
      if (!name.endsWith('.dmg')) writeFileSync(join(dir, `${name}.sig`), sigFor(name, version));
    }
    return dir;
  }

  it.each(targets)('gives the $target package its release name', ({ target, made, names }) => {
    const out = join(scratch(), 'out');
    const done = release('stage', '0.4.0', target, packaged(made), out);
    expect(done.status, done.stderr).toBe(0);
    const expected = names.flatMap((name) => (name.endsWith('.dmg') ? [name] : [name, `${name}.sig`]));
    expect(readdirSync(out).sort()).toEqual(expected.sort());
    for (const [index, name] of made.entries()) {
      expect(readFileSync(join(out, names[index]!), 'utf8')).toBe(`bytes of ${name}`);
      if (!name.endsWith('.dmg')) expect(readFileSync(join(out, `${names[index]}.sig`), 'utf8')).toBe(sigFor(name));
    }
  });

  it('refuses a target it does not build, and a package without its signature', () => {
    const out = join(scratch(), 'out');
    const linux = targets[0]!;
    expect(release('stage', '0.4.0', 'x86_64-unknown-plan9', packaged(linux.made), out).status).toBe(1);

    const unsigned = packaged(linux.made);
    rmSync(join(unsigned, `${linux.made[0]}.sig`));
    const refused = release('stage', '0.4.0', linux.target, unsigned, out);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/sig/i);
    expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
  });

  // The app asks the signature which version it was made for, and refuses a release whose signature says none.
  it.each([
    { name: 'records no version', version: null },
    { name: 'records another version', version: '0.3.0' },
  ])('refuses a signature that $name', ({ version }) => {
    const out = join(scratch(), 'out');
    const linux = targets[0]!;
    const refused = release('stage', '0.4.0', linux.target, packaged(linux.made, version), out);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/version/i);
    expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
  });

  it('refuses a signature that is not a Tauri signature', () => {
    const out = join(scratch(), 'out');
    const linux = targets[0]!;
    const garbled = packaged(linux.made);
    writeFileSync(join(garbled, `${linux.made[0]}.sig`), 'not a signature');
    expect(release('stage', '0.4.0', linux.target, garbled, out).status).toBe(1);
    expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
  });
});

// The packager asks Git for the checkout it is in, and the image build's source has no `.git`.
const inCheckout = existsSync(join(root, '.git'));

describe.skipIf(!inCheckout)('package-desktop-sidecar.sh with FACTORY_SIGN_UPDATE', () => {
  // A target this host can't build, so that a script that gets past its checks stops at the host check, not in a build.
  const foreign = process.platform === 'linux' ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-gnu';
  const unset = { TAURI_SIGNING_PRIVATE_KEY: undefined };

  it('stops before building when there is no signing key', () => {
    const refused = run(packager, [foreign, join(scratch(), 'package')], { ...unset, FACTORY_SIGN_UPDATE: '1' });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('Desktop packaging failed: FACTORY_SIGN_UPDATE=1 needs TAURI_SIGNING_PRIVATE_KEY');
  });

  it('packages as before without FACTORY_SIGN_UPDATE', () => {
    const plain = run(packager, [foreign, join(scratch(), 'package')], { ...unset, FACTORY_SIGN_UPDATE: undefined });
    expect(plain.status).toBe(1);
    expect(plain.stderr).not.toContain('TAURI_SIGNING_PRIVATE_KEY');
    expect(plain.stderr).toContain('matching native host');
  });
});

describe.skipIf(!inCheckout)('package-desktop-sidecar.sh with FACTORY_UPDATE_PROOF', () => {
  const foreign = process.platform === 'linux' ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-gnu';

  it('refuses to make a release package that has the proof in it', () => {
    const refused = run(packager, [foreign, join(scratch(), 'package')], {
      FACTORY_UPDATE_PROOF: '1',
      FACTORY_SIGN_UPDATE: '1',
      TAURI_SIGNING_PRIVATE_KEY: 'a throwaway key',
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('Desktop packaging failed: FACTORY_UPDATE_PROOF=1');
  });

  it('makes a test build on its own', () => {
    const plain = run(packager, [foreign, join(scratch(), 'package')], {
      FACTORY_UPDATE_PROOF: '1',
      FACTORY_SIGN_UPDATE: undefined,
    });
    expect(plain.status).toBe(1);
    expect(plain.stderr).toContain('matching native host');
  });
});
