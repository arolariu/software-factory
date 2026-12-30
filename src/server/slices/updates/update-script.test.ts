import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bash } from '../../core/bash.test-helper.js';

const root = resolve(import.meta.dirname, '../../../..');
const updateScript = join(root, 'scripts/update.sh');
const finish = 'Start the server again. Your data upgrades by itself at the next start, after a backup.';

let temp: string | undefined;
afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

const identity = {
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com',
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, ...identity }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const gitOrNull = (cwd: string, ...args: string[]): string | null => {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
};

/** A stand-in for npm that records where it ran and fails on request, and leaves what a real install and build leave. */
const fakeNpm = `#!/usr/bin/env bash
printf '%s | %s\\n' "$*" "$(basename "$PWD")" >> "$FAKE_NPM_LOG"
case "$1" in
  ci)
    [[ \${FAKE_NPM_FAIL:-} != ci ]] || { echo 'npm ci failed' >&2; exit 1; }
    mkdir -p node_modules
    echo new > node_modules/marker
    mkdir -p node_modules/@vscode/tree-sitter-wasm
    ;;
  prune)
    [[ \${FAKE_NPM_FAIL:-} != prune ]] || exit 1
    [[ "$*" == *--omit=dev* ]] && rm -rf node_modules/@vscode/tree-sitter-wasm
    ;;
  run)
    if [[ -f scripts/stage-model.mjs ]]; then
      case "$2" in
        build) bash -c "$(node -p 'require("./package.json").scripts.build')"; exit $? ;;
        model:prepare) shift 2; if [[ $1 == -- ]]; then shift; fi; exec node scripts/prepare-model.mjs "$@" ;;
        build:app) node scripts/stage-model.mjs || exit 1 ;;
        *) exit 1 ;;
      esac
    fi
    mkdir -p dist
    echo partial > dist/index.txt
    [[ \${FAKE_NPM_FAIL:-} != build ]] || { echo 'npm run build failed' >&2; exit 1; }
    echo new > dist/index.txt
    ;;
esac
`;

interface Fixture {
  base: string;
  origin: string;
  seed: string;
  clone: string;
  /** The commits that are v0.3.0 and v0.4.0. The clone starts on the first. */
  old: string;
  next: string;
  npmLog: string;
}

function commit(seed: string, version: string, text: string): string {
  mkdirSync(join(seed, 'scripts'), { recursive: true });
  const build = existsSync(join(seed, 'scripts/stage-model.mjs'))
    ? execFileSync(process.execPath, ['-p', 'require("./package.json").scripts.build'], { cwd: root, encoding: 'utf8' }).trim()
    : undefined;
  writeFileSync(join(seed, 'package.json'), `${JSON.stringify({ name: 'fixture', version, type: 'module', scripts: { build } })}\n`);
  writeFileSync(join(seed, 'app.txt'), `${text}\n`);
  writeFileSync(join(seed, 'scripts/verify-parser-runtime.mjs'), `
    import { existsSync } from 'node:fs';
    if (process.env.FAKE_NPM_FAIL === 'runtime' || process.argv[2] !== 'dist' || !existsSync('dist/index.txt') ||
      existsSync('node_modules/@vscode/tree-sitter-wasm')) process.exit(1);
  `);
  writeFileSync(join(seed, '.gitignore'), 'node_modules/\ndist/\ndata/\n');
  // Each release has its own copy of the script, as in life: Git replaces the file while Bash is still running it.
  const script = readFileSync(updateScript, 'utf8');
  writeFileSync(join(seed, 'scripts/update.sh'), script.replace('\n', `\n# ${version} ${'x'.repeat(version.length * 31)}\n`));
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', `Release ${version}`);
  return git(seed, 'rev-parse', 'HEAD');
}

function makeFixture(): Fixture {
  temp = mkdtempSync(join(tmpdir(), 'factory-update-'));
  const origin = join(temp, 'origin.git');
  const seed = join(temp, 'seed');
  const clone = join(temp, 'clone');
  git(temp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(temp, 'init', '-q', '-b', 'main', seed);
  git(seed, 'remote', 'add', 'origin', origin);
  const old = commit(seed, '0.3.0', 'one');
  git(seed, 'tag', 'v0.3.0');
  git(seed, 'push', '-q', 'origin', 'main', '--tags');
  git(temp, 'clone', '-q', origin, clone);
  const next = commit(seed, '0.4.0', 'two');
  git(seed, 'tag', 'v0.4.0');
  git(seed, 'push', '-q', 'origin', 'main', '--tags');

  for (const [file, text] of [['node_modules/marker', 'old'], ['dist/index.txt', 'old'], ['data/db.txt', 'data']] as const) {
    mkdirSync(dirname(join(clone, file)), { recursive: true });
    writeFileSync(join(clone, file), text);
  }
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), fakeNpm);
  chmodSync(join(bin, 'npm'), 0o755);
  return { base: temp, origin, seed, clone, old, next, npmLog: join(temp, 'npm.log') };
}

function update(fx: Fixture, tag: string, extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...identity, FAKE_NPM_LOG: fx.npmLog, SF_BUILD_MODEL_DIR: undefined, ...extra };
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
  env[key] = `${join(fx.base, 'bin')}${delimiter}${env[key] ?? ''}`;
  return spawnSync(bash, [join(fx.clone, 'scripts/update.sh'), tag], { cwd: fx.clone, encoding: 'utf8', env });
}

const read = (fx: Fixture, file: string): string | null =>
  existsSync(join(fx.clone, file)) ? readFileSync(join(fx.clone, file), 'utf8').trim() : null;
const npmCalls = (fx: Fixture): string[] =>
  existsSync(fx.npmLog) ? readFileSync(fx.npmLog, 'utf8').trim().split('\n') : [];

/** Everything the update may change, and `data/`, which it must not. */
function snapshot(fx: Fixture) {
  return {
    head: git(fx.clone, 'rev-parse', 'HEAD'),
    branch: gitOrNull(fx.clone, 'symbolic-ref', '--short', 'HEAD'),
    status: git(fx.clone, 'status', '--porcelain'),
    modules: read(fx, 'node_modules/marker'),
    dist: read(fx, 'dist/index.txt'),
    data: read(fx, 'data/db.txt'),
  };
}

/** The staging folder and its worktree are gone, so the checkout is the only thing left. */
function expectNoLeftovers(fx: Fixture) {
  expect(readdirSync(fx.base).filter((name) => name.startsWith('clone.update-'))).toEqual([]);
  expect(git(fx.clone, 'worktree', 'list').split('\n')).toHaveLength(1);
}

function modelReleases() {
  const fx = makeFixture();
  for (const file of ['scripts/build-artifacts.mjs', 'scripts/prepare-model.mjs', 'scripts/stage-model.mjs',
    'scripts/licenses/MIT.txt', 'src/server/slices/repository-information/model-assets.ts']) {
    mkdirSync(dirname(join(fx.seed, file)), { recursive: true });
    copyFileSync(join(root, file), join(fx.seed, file));
  }
  for (const version of ['0.4.1', '0.4.2', '0.4.3']) {
    commit(fx.seed, version, 'with model');
    git(fx.seed, 'tag', `v${version}`);
  }
  git(fx.seed, 'push', '-q', 'origin', 'main', '--tags');
  return fx;
}

describe('scripts/update.sh', () => {
  it('bootstraps a clean build from an explicit prepared directory and reuses the installed model on the next upgrade', () => {
    const fx = modelReleases();
    const source = join(root, '.models/granite');
    const first = update(fx, 'v0.4.1', { SF_BUILD_MODEL_DIR: source });
    expect(first.status, first.stderr).toBe(0);
    expect(npmCalls(fx).slice(0, 2)).toEqual(['ci --include=dev --ignore-scripts --strict-peer-deps | new', 'run build | new']);
    expect(npmCalls(fx).at(-1)).toBe('prune --omit=dev --offline --ignore-scripts --strict-peer-deps --no-audit --no-fund | new');
    expect(existsSync(join(fx.clone, '.models'))).toBe(false);
    const installed = 'dist/server/models/granite';
    const manifest = readFileSync(join(source, 'assets.json'), 'utf8').trim();
    expect(read(fx, `${installed}/assets.json`)).toBe(manifest);
    const next = update(fx, 'v0.4.2');
    expect(next.status, next.stderr).toBe(0);
    expect(read(fx, `${installed}/assets.json`)).toBe(manifest);
    writeFileSync(join(fx.clone, installed, 'LICENSE.txt'), 'damaged');
    const before = snapshot(fx);
    expect(update(fx, 'v0.4.3').status).toBe(1);
    expect(snapshot(fx)).toEqual(before);
    expectNoLeftovers(fx);
  });

  it('keeps plain verification read-only and refuses relative or invalid build inputs', () => {
    const fx = modelReleases();
    const source = join(root, '.models/granite');
    const prepare = (dir: string, ...args: string[]) => spawnSync(process.execPath, ['scripts/prepare-model.mjs', ...args],
      { cwd: fx.seed, env: { ...process.env, SF_BUILD_MODEL_DIR: dir } });
    expect(prepare(source).status).toBe(1);
    expect(prepare(relative(fx.seed, source), '--build').status).toBe(1);
    expect(prepare(fx.seed, '--build').status).toBe(1);
    expect(existsSync(join(fx.seed, '.models'))).toBe(false);
    expect(prepare(source, '--build').status).toBe(0);
    expect(prepare(fx.seed, '--build').status).toBe(1);
    expect(prepare(fx.seed).status).toBe(0);
  });

  it('provisions the release build from the checkout’s model cache without fetching it again', () => {
    const fx = makeFixture();
    writeFileSync(join(fx.seed, 'scripts/prepare-model.mjs'), '');
    commit(fx.seed, '0.4.1', 'with model');
    git(fx.seed, 'tag', 'v0.4.1');
    git(fx.seed, 'push', '-q', 'origin', 'main', '--tags');
    mkdirSync(join(fx.clone, '.models/granite'), { recursive: true });
    const done = update(fx, 'v0.4.1');
    expect(done.status, done.stderr).toBe(0);
    expect(npmCalls(fx)).toEqual([
      'ci --include=dev --ignore-scripts --strict-peer-deps | new',
      expect.stringMatching(/^run model:prepare -- --from .*\/clone\/\.models\/granite \| new$/),
      'run build | new',
      'prune --omit=dev --offline --ignore-scripts --strict-peer-deps --no-audit --no-fund | new',
    ]);
    expectNoLeftovers(fx);
  });

  it('fast-forwards a clean branch to the release, so a later pull still works', () => {
    const fx = makeFixture();
    const done = update(fx, 'v0.4.0');
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout.trimEnd().split('\n').at(-1)).toBe(finish);

    expect(snapshot(fx)).toEqual({ head: fx.next, branch: 'main', status: '', modules: 'new', dist: 'new', data: 'data' });
    // Installed and built away from the checkout, with the lock file and without scripts.
    expect(existsSync(join(fx.clone, 'node_modules/@vscode/tree-sitter-wasm'))).toBe(false);
    expect(npmCalls(fx)).toEqual(['ci --include=dev --ignore-scripts --strict-peer-deps | new', 'run build | new',
      'prune --omit=dev --offline --ignore-scripts --strict-peer-deps --no-audit --no-fund | new']);
    expectNoLeftovers(fx);

    const later = commit(fx.seed, '0.4.1', 'three');
    git(fx.seed, 'push', '-q', 'origin', 'main');
    git(fx.clone, 'pull', '-q', '--ff-only');
    expect(git(fx.clone, 'rev-parse', 'HEAD')).toBe(later);
  });

  it('detaches at the release when the checkout is detached', () => {
    const fx = makeFixture();
    git(fx.clone, 'checkout', '-q', '--detach', 'v0.3.0');
    const done = update(fx, 'v0.4.0');
    expect(done.status, done.stderr).toBe(0);
    expect(snapshot(fx)).toEqual({ head: fx.next, branch: null, status: '', modules: 'new', dist: 'new', data: 'data' });
    expectNoLeftovers(fx);
  });

  it('does nothing when the checkout is already on the release', () => {
    const fx = makeFixture();
    git(fx.clone, 'pull', '-q', '--ff-only');
    const before = snapshot(fx);
    const done = update(fx, 'v0.4.0');
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain('Already on v0.4.0');
    expect(snapshot(fx)).toEqual(before);
    expect(npmCalls(fx)).toEqual([]);
  });

  describe('refuses, with the checkout as it was and no install or build', () => {
    const cases: Array<{ name: string; tag: string; reason: RegExp; prepare?: (fx: Fixture) => void }> = [
      { name: 'local changes to a file', tag: 'v0.4.0', reason: /local changes/i, prepare: (fx) => writeFileSync(join(fx.clone, 'app.txt'), 'mine\n') },
      { name: 'a new file that is not ignored', tag: 'v0.4.0', reason: /local changes/i, prepare: (fx) => writeFileSync(join(fx.clone, 'notes.txt'), 'mine\n') },
      { name: 'a tag that is not on origin', tag: 'v9.9.9', reason: /v9\.9\.9.*origin/i },
      {
        name: 'a tag that only this checkout has',
        tag: 'v0.5.0',
        reason: /v0\.5\.0.*origin/i,
        prepare: (fx) => git(fx.clone, 'tag', 'v0.5.0'),
      },
      {
        name: 'a branch with commits that the tag lacks',
        tag: 'v0.4.0',
        reason: /commits/i,
        prepare: (fx) => git(fx.clone, 'commit', '-q', '--allow-empty', '-m', 'Mine'),
      },
      {
        name: 'a tag that is not newer than the checkout',
        tag: 'v0.3.0',
        reason: /not newer/i,
        prepare: (fx) => git(fx.clone, 'pull', '-q', '--ff-only'),
      },
      { name: 'a version without the v', tag: '0.4.0', reason: /v0\.4\.0/ },
      { name: 'a version that is not three numbers', tag: 'v0.4', reason: /v0\.4\.0/ },
    ];

    it.each(cases)('$name', ({ tag, reason, prepare }) => {
      const fx = makeFixture();
      prepare?.(fx);
      const before = snapshot(fx);
      const refused = update(fx, tag);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(reason);
      expect(refused.stderr.trim().split('\n')).toHaveLength(1);
      expect(snapshot(fx)).toEqual(before);
      expect(npmCalls(fx)).toEqual([]);
      expectNoLeftovers(fx);
    });
  });

  it.each(['ci', 'build', 'prune', 'runtime'])('leaves the checkout whole when the staged %s step fails', (step) => {
    const fx = makeFixture();
    const before = snapshot(fx);
    const failed = update(fx, 'v0.4.0', { FAKE_NPM_FAIL: step });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/nothing was changed/i);
    expect(snapshot(fx)).toEqual(before);
    expect(before).toMatchObject({ head: fx.old, modules: 'old', dist: 'old', data: 'data' });
    expectNoLeftovers(fx);
  });

  it('puts the old install and build back when the checkout cannot move', () => {
    const fx = makeFixture();
    const before = snapshot(fx);
    // A held index lock stops the fast-forward, after the new install and build are already in place.
    const lock = join(fx.clone, '.git/index.lock');
    writeFileSync(lock, '');
    const failed = update(fx, 'v0.4.0');
    rmSync(lock);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/could not move/i);
    expect(snapshot(fx)).toEqual(before);
    expectNoLeftovers(fx);
  });

  it.each([
    { checkout: 'a branch', step: 'merge', branch: 'main' },
    { checkout: 'a detached checkout', step: 'checkout', branch: null },
  ])('keeps the release whole when it is stopped right after $checkout moved', ({ step, branch }) => {
    const fx = makeFixture();
    if (branch === null) git(fx.clone, 'checkout', '-q', '--detach', 'v0.3.0');
    // Git runs as usual, and the script gets TERM as soon as the checkout is on the release, before it notes that.
    // A function, because Git's Bash on Windows puts its own Git ahead of the path.
    const stop = join(fx.base, 'stop.sh');
    writeFileSync(stop, `git() {\n  command git "$@" || return\n  if [[ $1 == ${step} ]]; then kill -TERM "$$"; fi\n}\n`);
    const stopped = update(fx, 'v0.4.0', { BASH_ENV: stop.replaceAll('\\', '/') });
    expect(stopped.status).toBe(143);
    expect(stopped.stderr).toMatch(/interrupted.*v0\.4\.0/i);
    expect(snapshot(fx)).toEqual({ head: fx.next, branch, status: '', modules: 'new', dist: 'new', data: 'data' });
    expectNoLeftovers(fx);
  });

  it('keeps the release when a hook of the checkout fails after the checkout moved', () => {
    const fx = makeFixture();
    git(fx.clone, 'checkout', '-q', '--detach', 'v0.3.0');
    // Git gives a failed post-checkout hook's status as its own, although HEAD has moved. The hook fails only in
    // the checkout, not in the staging folder, where it also runs.
    writeFileSync(join(fx.clone, '.git/hooks/post-checkout'), '#!/bin/sh\ncase "$PWD" in *.update-*) exit 0 ;; esac\necho "hook failed" >&2\nexit 1\n');
    chmodSync(join(fx.clone, '.git/hooks/post-checkout'), 0o755);
    const done = update(fx, 'v0.4.0');
    expect(done.status, done.stderr).toBe(0);
    expect(done.stderr).not.toMatch(/nothing was changed/i);
    expect(snapshot(fx)).toEqual({ head: fx.next, branch: null, status: '', modules: 'new', dist: 'new', data: 'data' });
    expectNoLeftovers(fx);
  });
});
