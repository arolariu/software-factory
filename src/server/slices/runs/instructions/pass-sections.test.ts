import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOCAL_PASS_KINDS } from '../../../../shared/slices/runs/constants.js';
import { renderLocalInstruction, type LocalInstructionSpec } from '../runtimes/factory-managed/instructions/builders.js';
import { renderGitHubInstruction, type GitHubInstructionSpec } from '../runtimes/github-managed/instructions.js';
import type { RenderInstructionResult } from './blueprint.js';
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

  const base = { issueNumber: 42, baseBranch: 'main', visualEvidence: false };
  const piece = {
    id: 'rows', title: 'Read rows', scope: 'Stream from disk', acceptanceChecks: ['One row at a time'],
    dependsOn: [], visualEvidenceRequired: false,
  };
  const work = {
    ...base, piece, planContext: { summary: 'X' },
    piecePosition: { index: 1, total: 1 },
    pieceProgress: [{ id: piece.id, title: piece.title, status: 'current' as const, dependsOn: [] }],
  };
  const review = { reviewPath: 'docs/plans/issue-42/reviews/piece-rows-round-2.md', round: 2 };
  const headSha = 'a'.repeat(40);
  const conflict = {
    planDirectory: 'docs/plans/issue-42', headSha, baseSha: 'b'.repeat(40), attempt: 2, maxAttempts: 3,
  };
  const evidence = {
    pullNumber: 13, baseBranch: 'main', planDirectory: 'docs/plans/issue-42', problem: 'Missing before image',
  };
  const fix = { ...base, ...review, piece, planContext: work.planContext, findings: [], failingChecks: [] };
  const prior = {
    ...work, ...review, headSha, previousReviewPath: 'docs/plans/issue-42/reviews/piece-rows-round-1.md',
    fixRoundsUsed: 1, maxFixRounds: 2,
  };
  const correction = { ...base, problem: 'PLAN_SCHEMA_INVALID' as const, diagnostics: [] };
  const localSpecs: LocalInstructionSpec[] = [
    { ...base, pass: 'planner_initial', repository: 'org/repo', issue: { title: 'Rows', body: 'Stream' }, requesterComments: [] },
    { ...base, pass: 'planner_revise', feedback: 'Refine the scope.' },
    { ...correction, pass: 'planner_fix' },
    { ...base, pass: 'planner_replan' },
    { ...work, pass: 'implement_piece' },
    { ...prior, pass: 'review_piece' },
    { ...fix, pass: 'fix_piece' },
    { ...conflict, pass: 'resolve_conflicts', pullNumber: 13, baseBranch: 'main', conflictedFiles: [] },
    { ...evidence, pass: 'fix_visual_evidence' },
  ];
  const githubSpecs: GitHubInstructionSpec[] = [
    { ...base, pass: 'planner_assignment' },
    { ...base, pass: 'planner_revise', feedback: 'Refine the scope.', keepDraft: true },
    { ...correction, pass: 'planner_fix', keepDraft: true },
    { ...base, pass: 'planner_replan', keepDraft: true },
    { ...work, pass: 'implement_piece', keepDraft: true },
    { ...prior, pass: 'review_piece', keepDraft: true },
    { ...fix, pass: 'fix_piece', keepDraft: true },
    { ...conflict, pass: 'resolve_conflicts', baseRef: 'main', keepDraft: false },
    { ...evidence, pass: 'fix_visual_evidence', keepDraft: false },
  ];
  const reducedPin = { digest: 'pin', builtinTools: ['get_run_context'] };

  function briefing(rendered: RenderInstructionResult, pass: string): string {
    if (!rendered.ok) throw new Error(`Unexpected refusal: ${pass}`);
    const { text } = rendered;
    for (const heading of ['# Role', '# Task', '## Context', '## Constraints', '## Verification', '# Output Format', '## When to stop']) {
      expect(text.split('\n').filter((line) => line === heading).length, `${pass}: ${heading}`).toBe(1);
    }
    expect(/<\/?(?:poml|role|task|output-format)>/.test(text), pass).toBe(false);
    expect(Buffer.byteLength(text)).toBe(rendered.bytes);
    return text;
  }

  it('renders each supported pass with one role, task, output and runtime handoff', async () => {
    const github = new Set<string>();
    const local = new Set<string>();
    const byoc = new Set<string>();
    for (const spec of githubSpecs) {
      const text = briefing(renderGitHubInstruction(spec), spec.pass);
      expect(text.startsWith('@copilot \n\n# Role'), spec.pass).toBe(spec.pass !== 'planner_assignment');
      expect(/ask_requester|ask_owner|submit_plan|submit_review|\/workspace/.test(text)).toBe(false);
      if (spec.pass === 'resolve_conflicts') expect(text.includes('git fetch')).toBe(true);
      github.add(spec.pass);
    }
    const { renderByocInstruction } = await import('../runtimes/byoc/instructions.js');
    for (const spec of localSpecs) {
      const text = briefing(renderLocalInstruction(spec), spec.pass);
      expect(text.includes('ask_requester')).toBe(true);
      expect(text.includes('submit_plan')).toBe(spec.pass.startsWith('planner_'));
      expect(text.includes('submit_review')).toBe(spec.pass === 'review_piece');
      expect(/git fetch|ask_owner|ask_user/.test(text)).toBe(false);
      local.add(spec.pass);
      if (spec.pass === 'fix_visual_evidence') continue;
      const offer = briefing(renderByocInstruction(spec, reducedPin, []), spec.pass);
      expect(offer.includes('ask_user') && offer.includes('/workspace') && offer.includes('runner commits')).toBe(true);
      expect(/submit_plan|submit_review|ask_requester|ask_owner|report_progress|report_finding|git fetch/.test(offer)).toBe(false);
      if (spec.pass === 'review_piece') {
        expect(offer.includes(headSha) && offer.includes('round-1.md') && offer.includes('missing evidence')).toBe(true);
        expect(offer.includes('no shell') && !offer.includes('node ')).toBe(true);
      }
      byoc.add(spec.pass);
    }
    expect([github.size, local.size, byoc.size]).toEqual([9, 9, 8]);
  });

  it('measures pinned tools and write scope before dispatch, never dropping protected check data', async () => {
    const { renderByocInstruction } = await import('../runtimes/byoc/instructions.js');
    const failingChecks = Array.from({ length: 140 }, () => ({ name: 'ci', url: 'https://checks.example/' }));
    const spec = { ...fix, pass: 'fix_piece' as const, failingChecks };
    const initial = renderByocInstruction(spec, reducedPin, []);
    const limit = 261_120;
    let remaining = limit - initial.bytes;
    for (const check of failingChecks) {
      const extra = Math.min(1_900, remaining);
      check.url += 'x'.repeat(extra);
      remaining -= extra;
    }
    expect(remaining).toBe(0);
    expect(renderByocInstruction(spec, reducedPin, []).bytes).toBe(limit);
    const pin = { ...reducedPin, builtinTools: ['get_run_context', 'report_progress'] };
    for (const result of [renderByocInstruction(spec, pin, []), renderByocInstruction(spec, reducedPin, ['src/'])]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('INSTRUCTION_TOO_LARGE');
    }
  });
});
