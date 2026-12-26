import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bash } from '../../core/bash.test-helper.js';

const script = join(resolve(import.meta.dirname, '../../../..'), 'scripts/prove-update.sh');

let temp: string | undefined;
afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

const stamp = (index: number) => `[2026-12-25][10:00:${String(index).padStart(2, '0')}][software_factory][INFO]`;
const logOf = (lines: string[]) => lines.map((line, index) => `${stamp(index)} ${line}`).join('\n') + '\n';

/** What the old app writes when the update goes well, and what the new one writes after it. */
const updated = [
  'Software Factory 0.0.0 started.',
  'The window opened 1.2s after the app started.',
  'The portal works.',
  'The update proof starts the update to 0.4.0.',
  'The update to 0.4.0 is installing.',
  'Software Factory 0.4.0 started.',
  'The portal works.',
];
const refused = [
  'Software Factory 0.0.0 started.',
  'The portal works.',
  'The update proof starts the update to 0.4.0.',
  "The update didn't download: Signature.",
];

/** Runs the checker on a log. The result is its exit code and what it said. */
function check(mode: 'updated' | 'refused', lines: string[], ...flags: string[]) {
  temp ??= mkdtempSync(join(tmpdir(), 'factory-prove-update-'));
  const file = join(temp, 'desktop.log');
  writeFileSync(file, logOf(lines));
  const run = spawnSync(bash, [script, '--check-log', mode, '0.0.0', '0.4.0', file, ...flags], { encoding: 'utf8' });
  return { status: run.status, said: run.stderr };
}

describe('prove-update.sh --check-log updated', () => {
  it('passes the log of an update that installed and started the new version', () => {
    expect(check('updated', updated)).toMatchObject({ status: 0 });
  });

  it.each([
    'Software Factory 0.0.0 started.',
    'The update proof starts the update to 0.4.0.',
    'The update to 0.4.0 is installing.',
    'Software Factory 0.4.0 started.',
  ])('fails without the line "%s"', (missing) => {
    const result = check('updated', updated.filter((line) => line !== missing));
    expect(result.status).toBe(1);
    expect(result.said).toContain(missing);
  });

  it('fails when the new version never gets its portal to work', () => {
    const result = check('updated', updated.slice(0, -1));
    expect(result.status).toBe(1);
    expect(result.said).toContain('The portal works.');
  });

  it('fails when the lines come in the wrong order', () => {
    const wrong = [...updated.slice(0, 4), updated[5]!, updated[4]!, updated[6]!];
    expect(check('updated', wrong).status).toBe(1);
  });

  it.each(["The update didn't download: Download.", "The update didn't install: Install."])(
    'fails when the log says "%s"',
    (problem) => {
      const result = check('updated', [...updated.slice(0, 4), problem, ...updated.slice(4)]);
      expect(result.status).toBe(1);
      expect(result.said).toContain(problem);
    },
  );

  // On a Mac the system asks for the keychain password after an update, and nobody answers in the workflow.
  it('lets the new version on a Mac stop before its portal works, but not before it starts', () => {
    expect(check('updated', updated.slice(0, -1), '--without-portal')).toMatchObject({ status: 0 });
    const noStart = updated.filter((line) => line !== 'Software Factory 0.4.0 started.').slice(0, -1);
    expect(check('updated', noStart, '--without-portal').status).toBe(1);
  });
});

describe('prove-update.sh --check-log refused', () => {
  it('passes the log of an update that the signature check refused', () => {
    expect(check('refused', refused)).toMatchObject({ status: 0 });
  });

  it.each([
    { name: 'the update was installed', lines: [...refused, 'The update to 0.4.0 is installing.'] },
    { name: 'the new version started', lines: [...refused, 'Software Factory 0.4.0 started.'] },
    { name: 'the reason was another one', lines: [...refused.slice(0, 3), "The update didn't download: Download."] },
    { name: 'the update never started', lines: refused.filter((line) => !line.includes('proof starts')) },
    { name: 'nothing was refused', lines: refused.slice(0, 3) },
  ])('fails when $name', ({ lines }) => {
    expect(check('refused', lines).status).toBe(1);
  });
});

describe('prove-update.sh', () => {
  it('only runs in the workflow, since it takes over the data folder of the app', () => {
    const run = spawnSync(bash, [script, 'x86_64-unknown-linux-gnu', 'old', 'new'], {
      encoding: 'utf8',
      env: { ...process.env, CI: undefined },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Only the workflow may do this');
  });
});
