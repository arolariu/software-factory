import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOCAL_PASS_KINDS } from '../../../../shared/slices/runs/constants.js';
import type { LocalInstructionSpec } from '../runtimes/factory-managed/instructions/prompts.js';
import type { GitHubInstructionSpec } from '../runtimes/github-managed/instructions.js';
import type { PassSections } from './pass-sections.generated.js';

describe('run pass catalogue', () => {
  it('covers the supported pass matrix with complete, self-contained sections', async () => {
    expect(existsSync(new URL('./pass-sections.generated.ts', import.meta.url))).toBe(true);
    const { githubSections, localSections, runnerSections } = await import('./pass-sections.generated.js');
    const github: Record<GitHubInstructionSpec['pass'], PassSections> = githubSections;
    const local: Record<LocalInstructionSpec['pass'], PassSections> = localSections;
    const runner: Record<Exclude<LocalInstructionSpec['pass'], 'fix_visual_evidence'>, PassSections> = runnerSections;
    expect(Object.keys(local).sort()).toEqual([...LOCAL_PASS_KINDS].sort());
    expect(Object.keys(github).sort()).toEqual(LOCAL_PASS_KINDS.map((pass) =>
      pass === 'planner_initial' ? 'planner_assignment' : pass).sort());
    expect(Object.keys(runner).sort()).toEqual(LOCAL_PASS_KINDS.filter((pass) => pass !== 'fix_visual_evidence').sort());
    for (const catalogue of [github, local, runner]) {
      for (const [pass, fields] of Object.entries<PassSections>(catalogue)) {
        expect(fields.role.startsWith('# Role\n'), pass).toBe(true);
        expect(fields.objective.startsWith('# Task\n'), pass).toBe(true);
        expect(fields.output.startsWith('# Output Format\n'), pass).toBe(true);
        for (const lines of [fields.rules, fields.verification, fields.stop]) {
          expect(lines.length > 0 && lines.every((line) => line.trim().length > 0), pass).toBe(true);
        }
      }
      expect(catalogue.review_piece.stop.some((line) => line.includes('missing evidence'))).toBe(true);
    }
    expect(github.resolve_conflicts.rules.some((line) => line.includes('git fetch'))).toBe(true);
    for (const { resolve_conflicts: conflicts } of [local, runner]) {
      expect(conflicts.stop.some((line) => line.includes('MERGE_HEAD'))).toBe(true);
      expect(conflicts.rules.some((line) => line.includes('git fetch'))).toBe(false);
    }
  });
});
