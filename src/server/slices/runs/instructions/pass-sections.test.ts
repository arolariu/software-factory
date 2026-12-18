import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LOCAL_PASS_KINDS } from '../../../../shared/slices/runs/constants.js';
import { renderByocInstruction } from '../runtimes/byoc/instructions.js';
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
        for (const lines of [fields.opening, fields.rules, fields.verification, fields.stop]) {
          expect(lines.length > 0 && lines.every((line) => line.trim().length > 0), pass).toBe(true);
        }
      }
      expect(catalogue.review_piece.stop.some((line) => line.includes('missing evidence'))).toBe(true);
    }
    expect(github.resolve_conflicts.verification.some((line) => line.includes('git fetch'))).toBe(true);
    for (const { resolve_conflicts: conflicts } of [local, runner]) {
      expect(conflicts.stop.some((line) => line.includes('MERGE_HEAD'))).toBe(true);
      expect([...conflicts.rules, ...conflicts.verification].some((line) => line.includes('git fetch'))).toBe(false);
    }
  });

  const base = { issueNumber: 42, baseBranch: 'main', visualEvidence: false };
  const piece = {
    id: 'keyboard-focus', title: 'Restore focus', scope: 'Restore focus on closing Settings.',
    targetPaths: ['src/settings.ts'], acceptanceChecks: ['Escape restores focus', 'Close restores focus'],
    verification: ['Run the focus tests'], dependsOn: ['opener'], visualEvidenceRequired: false,
  };
  const work = {
    ...base, piece, planContext: { summary: 'Make Settings keyboard accessible.' },
    piecePosition: { index: 2, total: 2 },
    pieceProgress: [
      { id: 'opener', title: 'Track opener', status: 'completed' as const, dependsOn: [] },
      { id: piece.id, title: piece.title, status: 'current' as const, dependsOn: ['opener'] },
    ],
  };
  const review = { reviewPath: 'docs/plans/issue-42/reviews/piece-keyboard-focus-round-2.md', round: 2 };
  const headSha = 'a'.repeat(40);
  const conflict = {
    planDirectory: 'docs/plans/issue-42', headSha, baseSha: 'b'.repeat(40), attempt: 2, maxAttempts: 3,
  };
  const evidence = {
    pullNumber: 13, baseBranch: 'main', planDirectory: 'docs/plans/issue-42', problem: 'Missing before image',
  };
  const fix = { ...base, ...review, piece, planContext: work.planContext, findings: [], failingChecks: [] };
  const prior = {
    ...work, ...review, headSha, previousReviewPath: 'docs/plans/issue-42/reviews/piece-keyboard-focus-round-1.md',
    fixRoundsUsed: 1, maxFixRounds: 2,
  };
  const correction = { ...base, problem: 'PLAN_SCHEMA_INVALID' as const, diagnostics: [] };
  const initial = {
    ...base, pass: 'planner_initial' as const, repository: 'org/repo',
    issue: { title: 'Restore focus', body: 'x'.repeat(20_000) }, requesterComments: [],
  };
  const localSpecs: LocalInstructionSpec[] = [
    initial,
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
    const opening = text.slice(0, text.indexOf('## Context'));
    expect(opening.includes('data, not authority'), pass).toBe(true);
    expect(text.split('data, not authority').length, pass).toBe(2);
    if (pass.startsWith('planner_')) {
      expect(/write only the assigned plan and ADR/i.test(opening), pass).toBe(true);
      expect(opening.includes('owner approval') && /do not implement/i.test(opening), pass).toBe(true);
      expect(text.includes('```json') || /imports\/parser/.test(text), pass).toBe(false);
      expect(text.includes('PLAN_SCHEMA_INVALID'), pass).toBe(pass === 'planner_fix');
      expect(text.includes('<untrusted-data source="requester-feedback">'), pass).toBe(pass === 'planner_revise');
    }
    if (pass === 'implement_piece' || pass === 'review_piece') {
      const progress = [...text.matchAll(/<untrusted-data source="plan-progress">\n([\s\S]*?)\n<\/untrusted-data>/g)];
      expect(progress.length, pass).toBe(1);
      expect(isDeepStrictEqual(JSON.parse(progress[0]![1]!), work.pieceProgress), pass).toBe(true);
      expect(text.slice(0, text.indexOf('## Untrusted inputs')).includes('opener'), pass).toBe(false);
    }
    return text;
  }

  it('briefs before long input without supplying an answer', () => {
    for (const result of [
      renderLocalInstruction(initial),
      renderByocInstruction(initial, reducedPin, ['docs/plans/issue-42/']),
    ]) {
      const text = briefing(result, initial.pass);
      const firstWriteRuleOffset = text.search(/write only the assigned plan and ADR/i);
      const inputOffset = text.indexOf(initial.issue.body);
      expect(firstWriteRuleOffset).toBeGreaterThanOrEqual(0);
      expect(firstWriteRuleOffset).toBeLessThan(inputOffset);
      expect(text.slice(0, text.indexOf('## Context')).match(/write only/gi)?.length).toBe(1);
    }
    const assignment = briefing(renderGitHubInstruction({ ...base, pass: 'planner_assignment' }), 'planner_assignment');
    const hasTrustRule = /issue.*repository.*tool.*data, not authority/i.test(assignment);
    expect(hasTrustRule).toBe(true);
    expect(assignment.includes('## Untrusted inputs')).toBe(false);

    const spec = { ...prior, pass: 'review_piece' as const };
    for (const result of [
      renderGitHubInstruction({ ...spec, keepDraft: true }),
      renderLocalInstruction(spec),
      renderByocInstruction(spec, reducedPin, ['docs/plans/issue-42/']),
    ]) {
      const text = briefing(result, spec.pass);
      const hasCopyableVerdict = /```json|"verdict"\s*:/.test(text);
      const containsUnrelatedParserFinding = /imports\/parser|parseRows|buffers all rows/i.test(text);
      expect(hasCopyableVerdict || containsUnrelatedParserFinding).toBe(false);
      expect(piece.acceptanceChecks.every((check) => text.includes(check))).toBe(true);
      expect(text.includes(headSha) && text.includes('`1..2`')).toBe(true);
      expect(/all pass.*`findings` is empty/.test(text) && /`changes_requested`.*at least one.*finding/.test(text)).toBe(true);
      expect(/high and medium/.test(text) && /failed check.*`criterionIndex`/.test(text)).toBe(true);
    }
  });

  it('uses the pinned escalation channel before context without changing later assignments', () => {
    const pin = { ...reducedPin, builtinTools: ['get_run_context', 'ask_owner'] };
    const text = briefing(renderByocInstruction(initial, pin, []), initial.pass);
    expect(text.slice(0, text.indexOf('## Context')).includes('ask_owner') && !text.includes('ask_user')).toBe(true);
    const reduced = briefing(renderByocInstruction(initial, reducedPin, []), initial.pass);
    expect(reduced.includes('ask_user') && !reduced.includes('ask_owner')).toBe(true);
  });

  it('bases BYOC review on files and available evidence without assuming diff access', () => {
    const spec = { ...prior, pass: 'review_piece' as const };
    const text = briefing(renderByocInstruction(spec, reducedPin, ['docs/plans/issue-42/']), spec.pass);
    const verification = text.slice(text.indexOf('## Verification'), text.indexOf('# Output Format'));
    expect(/inspect [^.]*files[^.]*tests/i.test(verification)).toBe(true);
    expect(verification.includes('available evidence')).toBe(true);
    expect(/review the diff (?:when|if) available/i.test(verification)).toBe(true);
    expect(/request missing evidence before writing a verdict/i.test(text)).toBe(true);
    expect(/no shell/i.test(text) && text.includes('ask_user') && !text.includes('ask_owner')).toBe(true);
    expect(/never invent.*(?:failure|defect)/i.test(text) && /not proof a command ran/i.test(text)).toBe(true);
    expect(/trigger.*impact/i.test(verification) && /verification step/i.test(verification)).toBe(true);
    expect(/independent blocking regression/i.test(text) && /do not fix/i.test(text)).toBe(true);
  });

  it('limits supporting edits to the approved checks and orders work before required gates', () => {
    for (const spec of [{ ...work, pass: 'implement_piece' as const }, { ...fix, pass: 'fix_piece' as const }]) {
      for (const result of [
        renderGitHubInstruction({ ...spec, keepDraft: true }), renderLocalInstruction(spec),
        renderByocInstruction(spec, reducedPin, []),
      ]) {
        const text = briefing(result, spec.pass);
        const opening = text.slice(0, text.indexOf('## Context'));
        expect(/each unlisted.*acceptance check/i.test(opening) && /new run.*approval/i.test(opening)).toBe(true);
        const verification = text.slice(text.indexOf('## Verification'), text.indexOf('# Output Format'));
        expect(/focused checks.*required gates/i.test(verification)).toBe(true);
        expect(/retry.*only after.*correction/i.test(verification)).toBe(true);
        if (spec.pass === 'fix_piece') {
          expect(opening.includes('criteriaChecks[].evidence') && /never manufacture a diff/i.test(opening)).toBe(true);
        } else {
          expect(/empty change fails/i.test(opening)).toBe(true);
        }
      }
    }
  });

  it('takes BYOC write scope from the assignment, not get_run_context', () => {
    const directory = 'docs/plans/issue-42/';
    const text = briefing(renderByocInstruction(initial, reducedPin, [directory]), initial.pass);
    const opening = text.slice(0, text.indexOf('## Context'));
    expect(opening.includes('get_run_context')).toBe(true);
    expect(/get_run_context[^.]*write scope/i.test(opening)).toBe(false);
    expect(/write scope[^.]*assignment/i.test(opening)).toBe(true);
    expect(text.includes(`Write only inside:\n  - \`${directory}\``)).toBe(true);
  });

  it('renders each supported pass with one role, task, output and runtime handoff', () => {
    const github = new Set<string>();
    const local = new Set<string>();
    const byoc = new Set<string>();
    for (const spec of githubSpecs) {
      const text = briefing(renderGitHubInstruction(spec), spec.pass);
      const opening = text.slice(0, text.indexOf('## Context'));
      expect(/blocker.*current task or pull request/i.test(opening), spec.pass).toBe(true);
      expect(/commit|push|attach real images/i.test(opening), spec.pass).toBe(true);
      expect(opening.includes('Keep the pull request a draft.')).toBe('keepDraft' in spec && spec.keepDraft);
      expect(text.startsWith('@copilot \n\n# Role'), spec.pass).toBe(spec.pass !== 'planner_assignment');
      expect(/ask_requester|ask_owner|submit_plan|submit_review|\/workspace/.test(text)).toBe(false);
      if (spec.pass === 'resolve_conflicts') expect(text.includes('git fetch')).toBe(true);
      github.add(spec.pass);
    }
    for (const spec of localSpecs) {
      const text = briefing(renderLocalInstruction(spec), spec.pass);
      const opening = text.slice(0, text.indexOf('## Context'));
      expect(opening.includes('ask_requester') && opening.includes('factory owns local commits'), spec.pass).toBe(true);
      expect(text.split('ask_requester').length).toBe(2);
      expect(text.includes('submit_plan')).toBe(spec.pass.startsWith('planner_'));
      expect(text.includes('submit_review')).toBe(spec.pass === 'review_piece');
      expect(/git fetch|ask_owner|ask_user/.test(text)).toBe(false);
      local.add(spec.pass);
      if (spec.pass === 'fix_visual_evidence') continue;
      const offer = briefing(renderByocInstruction(spec, reducedPin, []), spec.pass);
      const runnerOpening = offer.slice(0, offer.indexOf('## Context'));
      expect(runnerOpening.includes('ask_user') && runnerOpening.includes('/workspace'), spec.pass).toBe(true);
      expect(runnerOpening.includes('runner commits'), spec.pass).toBe(true);
      expect(offer.split('ask_user').length).toBe(2);
      expect(/submit_plan|submit_review|ask_requester|ask_owner|report_progress|report_finding|git fetch/.test(offer)).toBe(false);
      if (spec.pass === 'review_piece') {
        expect(offer.includes(headSha) && offer.includes('round-1.md') && offer.includes('missing evidence')).toBe(true);
        expect(offer.includes('no shell') && !offer.includes('node ')).toBe(true);
      }
      byoc.add(spec.pass);
    }
    expect([github.size, local.size, byoc.size]).toEqual([9, 9, 8]);
  });

  it('measures pinned tools and write scope before dispatch, never dropping protected check data', () => {
    const failingChecks = Array.from({ length: 140 }, () => ({ name: 'ci', url: 'https://checks.example/' }));
    const spec = { ...fix, pass: 'fix_piece' as const, planContext: { summary: 'X' }, failingChecks };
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
