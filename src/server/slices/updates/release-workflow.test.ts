import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { bash } from '../../core/bash.test-helper.js';

const root = resolve(import.meta.dirname, '../../../..');
const text = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  environment?: string | { name: string };
  permissions?: Record<string, string> | string;
  strategy?: { matrix?: { include?: Array<{ target: string }> } };
  steps: Step[];
}
const workflow = parse(text) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const jobs = Object.entries(workflow.jobs);
const stepsOf = (name: string): Step[] => workflow.jobs[name]!.steps;
const needs = (name: string): string[] => [workflow.jobs[name]!.needs ?? []].flat();

/** The text of each job, to find what a job mentions. */
const textOf = (name: string): string => JSON.stringify(workflow.jobs[name]);
const mentionedOnlyIn = (pattern: RegExp): string[] => jobs.filter(([name]) => pattern.test(textOf(name))).map(([name]) => name);

describe('the release workflow', () => {
  it('runs on a pushed version tag, and on nothing else', () => {
    expect(workflow.on).toEqual({ push: { tags: ['v*'] } });
  });

  it('gives the update key to the packaging job only', () => {
    const named = jobs.filter(([, job]) => job.environment !== undefined).map(([name, job]) => [name, job.environment]);
    expect(named).toEqual([['package', 'release']]);
    expect(mentionedOnlyIn(/secrets\.TAURI_SIGNING_PRIVATE_KEY/)).toEqual(['package']);
    expect(mentionedOnlyIn(/FACTORY_SIGN_UPDATE/)).toEqual(['package']);
  });

  it('lets only the draft write, and only after the update was proved', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const writers = jobs.filter(([, job]) => JSON.stringify(job.permissions ?? {}).includes('write')).map(([name]) => name);
    expect(writers).toEqual(['draft']);
    expect(workflow.jobs['draft']!.permissions).toEqual({ contents: 'write' });
    expect(needs('draft')).toContain('prove');
    expect(needs('prove')).toContain('package');
    expect(needs('package')).toContain('verify');
  });

  it('makes a draft and never publishes it, with the update file uploaded last', () => {
    const runs = stepsOf('draft').map((step) => step.run ?? '');
    const created = runs.filter((run) => run.includes('gh release create'));
    expect(created).toHaveLength(1);
    expect(created[0]).toContain('--draft');
    for (const run of runs) {
      expect(run).not.toMatch(/gh release edit|--draft=false|--latest|--prerelease=false/);
    }
    // The file that installed apps read comes after every package it points at.
    const lines = created[0]!.split('\n').filter((line) => line.includes('gh release create'));
    expect(lines.join('\n')).not.toContain('latest.json');
    const uploads = runs.map((run, index) => ({ run, index })).filter(({ run }) => run.includes('gh release upload'));
    expect(uploads.at(-1)!.run).toContain('latest.json');
    expect(uploads.at(-1)!.index).toBe(runs.length - 1);
    expect(runs.findIndex((run) => run.includes('gh release create'))).toBeLessThan(uploads.at(-1)!.index);
  });

  it('pins every action by commit, and gives no checkout the token', () => {
    const steps = jobs.flatMap(([, job]) => job.steps);
    const used = steps.flatMap((step) => (step.uses ? [step.uses] : []));
    expect(used.length).toBeGreaterThan(0);
    for (const action of used) expect(action, action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}(?: #.*)?$/);
    const checkouts = steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const checkout of checkouts) expect(checkout.with?.['persist-credentials']).toBe(false);
  });

  it('builds and proves the three systems that the update file lists', () => {
    const targets = (name: string) => workflow.jobs[name]!.strategy!.matrix!.include!.map(({ target }) => target).sort();
    const expected = ['aarch64-apple-darwin', 'x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu'];
    expect(targets('package')).toEqual(expected);
    expect(targets('prove')).toEqual(expected);
  });

  it('keeps the proof out of everything that is released', () => {
    for (const pattern of [/update-proof/, /FACTORY_UPDATE_PROOF/, /tauri\.update-test/]) {
      expect(mentionedOnlyIn(pattern).filter((name) => name !== 'prove'), String(pattern)).toEqual([]);
    }
    expect(mentionedOnlyIn(/FACTORY_UPDATE_PROOF/)).toEqual(['prove']);
    // The old build of the proof is made from the same commit, at a version below the release.
    const runs = stepsOf('prove').map((step) => step.run ?? '').join('\n');
    expect(runs).toContain('scripts/set-version.sh 0.0.0');
    expect(runs).toContain('scripts/prove-update.sh');
  });

  describe('verify', () => {
    let temp: string | undefined;
    afterEach(() => {
      if (temp) rmSync(temp, { recursive: true, force: true });
      temp = undefined;
    });

    const step = stepsOf('verify').find((candidate) => candidate.run?.includes('package.json') && candidate.env?.['TAG'] !== undefined);

    /** Runs the step that compares the tag with the version of the checkout, in a checkout with this version. */
    function verify(tag: string, version = '0.4.0') {
      temp ??= mkdtempSync(join(tmpdir(), 'factory-release-verify-'));
      writeFileSync(join(temp, 'package.json'), `${JSON.stringify({ name: 'fixture', version })}\n`);
      return spawnSync(bash, ['-c', step!.run!], { cwd: temp, encoding: 'utf8', env: { ...process.env, TAG: tag } });
    }

    it('has a step that compares the tag with the version', () => {
      expect(step).toBeDefined();
    });

    it('lets a tag that names the version of the checkout through', () => {
      expect(verify('v0.4.0').status).toBe(0);
    });

    it.each([
      { name: 'a tag of another version', tag: 'v0.5.0' },
      { name: 'a pre-release tag', tag: 'v0.4.0-rc1' },
      { name: 'a tag without the v', tag: '0.4.0' },
      { name: 'a tag that is not three numbers', tag: 'v0.4' },
    ])('fails on $name', ({ tag }) => {
      const failed = verify(tag);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain(tag);
    });

    it('checks that the files agree with each other, and the code', () => {
      const runs = stepsOf('verify').map((candidate) => candidate.run ?? '').join('\n');
      expect(runs).toContain('version-sync.test.ts');
      expect(runs).toContain('npm run check');
    });
  });
});
