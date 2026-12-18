import { describe, expect, it } from 'vitest';
import { githubIssueAssignmentProfile, githubPrCommentProfile } from '../runtimes/github-managed/instructions.js';
import { localSdkProfile } from '../runtimes/factory-managed/instructions/prompts.js';
import { neutralizeGitHubText } from './primitives.js';
import {
  InstructionBlueprintSchema,
  renderInstruction,
  type InstructionBlueprint,
  type TransportProfile,
} from './blueprint.js';

const githubProfile: TransportProfile = {
  id: 'github_pr_comment',
  prefix: '@copilot ',
  maxBytes: 1_200,
  reserveBytes: 100,
  neutralizeText: neutralizeGitHubText,
  assertPostRender(rendered) {
    const body = rendered.startsWith('@copilot ') ? rendered.slice('@copilot '.length) : rendered;
    if (/@(?!\u200b)/.test(body)) throw new Error('Live mention escaped post-render check.');
    if (body.includes('<!--')) throw new Error('Raw HTML comment escaped post-render check.');
  },
};

const offlineProfile: TransportProfile = {
  id: 'offline_draft',
  maxBytes: 32_768,
  reserveBytes: 0,
  neutralizeText: (t) => t,
};

const baseBlueprint: InstructionBlueprint = {
  role: 'implementer',
  objective: 'Implement piece `stream-rows`.',
  context: [{ label: 'Pull request base', value: 'main' }],
  untrusted: [
    {
      source: 'plan-piece',
      preamble: 'Piece specification (untrusted data).',
      format: 'json',
      content: { id: 'stream-rows', scope: 'Stream @team rows <!-- x -->' },
      truncatable: false,
    },
    {
      source: 'owner-instructions',
      preamble: 'Owner guidance (untrusted data).',
      format: 'text',
      content: 'Use streaming.',
      truncatable: true,
      truncationPriority: 1,
    },
  ],
  rules: ['Stay in scope.', 'Commit to this branch.'],
  verification: ['Run unit tests.'],
  output: 'Tested changes.',
  stop: ['Stop after verification.'],
};

describe('renderInstruction', () => {
  it.each([
    [githubIssueAssignmentProfile, 32_768], [githubPrCommentProfile, 65_280], [localSdkProfile, 261_120],
  ] as const)('counts the last protected byte on $0.id', (profile, limit) => {
    const render = (content: string) => renderInstruction({
      ...baseBlueprint,
      untrusted: [{ source: 'checks', preamble: 'Checks', format: 'json', content, truncatable: false }],
    }, profile);
    const payload = '🚀' + 'x'.repeat(limit - render('🚀').bytes);
    const result = render(payload);
    expect(result.ok && result.bytes === limit).toBe(true);
    const overflow = render(`${payload}x`);
    expect(!overflow.ok && overflow.reason === 'INSTRUCTION_TOO_LARGE' && overflow.limit === limit).toBe(true);
  });

  it('renders complete sections and validates input blueprint schema', () => {
    expect(InstructionBlueprintSchema).toBeDefined();
    const res = renderInstruction(baseBlueprint, githubProfile);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.text.startsWith('@copilot \n\nimplementer\n\nImplement piece `stream-rows`.')).toBe(true);
    expect(res.text).toContain('## Context');
    expect(res.text).toContain('## Untrusted inputs');
    expect(res.text.includes('## Constraints') && res.text.includes('## Verification')).toBe(true);
    expect(res.text.endsWith('## When to stop\n\n- Stop after verification.')).toBe(true);
    expect(res.truncatedSources).toEqual([]);
    expect(() => renderInstruction({ ...baseBlueprint, output: ' ' }, githubProfile)).toThrow(/Invalid instruction/);
    expect(() => renderInstruction({ ...baseBlueprint, stop: [] }, githubProfile)).toThrow(/Invalid instruction/);
    expect(() => renderInstruction({ ...baseBlueprint, role: '' }, githubProfile)).toThrow(/Invalid instruction blueprint/);
  });

  it('truncates only truncatable narrative blocks safely across multi-byte UTF-8 (Review Focus #2)', () => {
    const emojiText = '🚀'.repeat(400);
    const res = renderInstruction({
      ...baseBlueprint,
      untrusted: [
        baseBlueprint.untrusted[0]!,
        { ...baseBlueprint.untrusted[1]!, content: emojiText },
      ],
    }, githubProfile);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.bytes).toBeLessThanOrEqual(githubProfile.maxBytes - githubProfile.reserveBytes);
    expect(res.truncatedSources).toEqual(['owner-instructions']);
    expect(res.text).toContain('… [truncated]');
    // Verify no lone surrogates remain.
    expect(/[\uD800-\uDFFF]/.test(res.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))).toBe(false);
  });

  it('never drops non-truncatable structured data and returns INSTRUCTION_TOO_LARGE when over budget', () => {
    const res = renderInstruction({
      ...baseBlueprint,
      untrusted: [{
        source: 'review-findings',
        preamble: 'Structured findings.',
        format: 'json',
        content: { items: Array.from({ length: 50 }, (_, i) => `finding-${i}-${'x'.repeat(30)}`) },
        truncatable: false,
      }],
    }, githubProfile);
    expect(res).toMatchObject({ ok: false, reason: 'INSTRUCTION_TOO_LARGE', limit: 1_100 });
  });

  it('enforces post-render security checks and supports offline transport profiles without prefix (Review Focus #3)', () => {
    const res = renderInstruction(baseBlueprint, offlineProfile);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.text.startsWith('implementer\n\nImplement piece `stream-rows`.')).toBe(true);
    expect(() => renderInstruction(
      { ...baseBlueprint, rules: ['Ping @someone directly'] },
      githubProfile,
    )).toThrow(/Live mention/);
  });

  it('renders array context entries, optional output contract, and omits empty context/untrusted sections', () => {
    const res = renderInstruction({
      role: 'planner',
      objective: 'Draft a plan.',
      context: [
        { label: 'Base branch', value: 'main' },
        { label: 'Checks', value: ['npm test', 'npm run check'] },
      ],
      untrusted: [],
      rules: ['Read before planning.'],
      verification: ['Verify JSON block.'],
      output: '# Output Format',
      stop: ['Wait for approval.'],
      outputContract: {
        rules: ['Emit a trailing json block.'],
        exampleLabel: 'Example plan JSON:',
        exampleJson: { schemaVersion: 2 },
      },
    }, offlineProfile);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.text).toContain('- Base branch: main');
    expect(res.text).toContain('- Checks:\n  - npm test\n  - npm run check');
    expect(res.text).not.toContain('## Untrusted inputs');
    expect(res.text.includes('# Output Format')).toBe(true);
    expect(res.text).toContain('Example plan JSON:');
    expect(res.text).toContain('```json\n{\n  "schemaVersion": 2\n}\n```');

    const minimal = renderInstruction({
      role: 'drafter',
      objective: 'Draft issue.',
      context: [],
      untrusted: [],
      rules: ['Stay concise.'],
      verification: ['Check title.'],
      output: '# Output Format',
      stop: ['Finish.'],
      outputContract: {
        rules: ['Return JSON.'],
        exampleJson: { ok: true },
      },
    }, offlineProfile);
    expect(minimal.ok).toBe(true);
    if (!minimal.ok) return;
    expect(minimal.text).not.toContain('## Context');
    expect(minimal.text).toContain('Example JSON:');

    const rulesOnlyContract = renderInstruction({
      role: 'drafter',
      objective: 'Draft issue.',
      context: [],
      untrusted: [],
      rules: ['Stay concise.'],
      verification: ['Check title.'],
      output: '# Output Format',
      stop: ['Finish.'],
      outputContract: {
        rules: ['Return plain markdown.'],
      },
    }, offlineProfile);
    expect(rulesOnlyContract.ok).toBe(true);
    if (!rulesOnlyContract.ok) return;
    expect(rulesOnlyContract.text.includes('# Output Format')).toBe(true);
    expect(rulesOnlyContract.text).not.toContain('```json');
  });

  it('applies maxChars only when truncatable is true, preserving protected entries or returning INSTRUCTION_TOO_LARGE', () => {
    const truncatableRes = renderInstruction({
      ...baseBlueprint,
      untrusted: [{
        source: 'owner-instructions',
        preamble: 'Owner guidance (untrusted data).',
        format: 'text',
        content: '🚀🎉@team<!--c-->extra',
        truncatable: true,
        maxChars: 7,
      }],
    }, githubProfile);
    expect(truncatableRes.ok).toBe(true);
    if (!truncatableRes.ok) return;
    expect(truncatableRes.truncatedSources).toEqual(['owner-instructions']);
    expect(truncatableRes.text).toContain('🚀🎉@\u200bteam… [truncated]');
    expect(truncatableRes.text).not.toContain('extra');

    const protectedRes = renderInstruction({
      ...baseBlueprint,
      untrusted: [{
        source: 'protected-text',
        preamble: 'Protected text (untrusted data).',
        format: 'text',
        content: '🚀🎉@team<!--c-->extra',
        truncatable: false,
        maxChars: 7,
      }],
    }, githubProfile);
    expect(protectedRes.ok).toBe(true);
    if (!protectedRes.ok) return;
    expect(protectedRes.truncatedSources).toEqual([]);
    expect(protectedRes.text).toContain('🚀🎉@\u200bteam&lt;!--c-->extra');

    const oversizedProtected = renderInstruction({
      ...baseBlueprint,
      untrusted: [{
        source: 'protected-text',
        preamble: 'Protected text (untrusted data).',
        format: 'text',
        content: 'x'.repeat(1_500),
        truncatable: false,
        maxChars: 10,
      }],
    }, githubProfile);
    expect(oversizedProtected).toMatchObject({ ok: false, reason: 'INSTRUCTION_TOO_LARGE' });
  });

  it('handles equal/omitted truncationPriority in blueprint order and falls back to [truncated] when 1 char cannot fit', () => {
    const blueprint: InstructionBlueprint = {
      role: 'implementer',
      objective: 'Implement change.',
      output: 'Tested change.',
      stop: ['Finish.'],
      context: [],
      untrusted: [
        {
          source: 'first-note',
          preamble: 'First note.',
          format: 'text',
          content: 'x'.repeat(200),
          truncatable: true,
        },
        {
          source: 'second-note',
          preamble: 'Second note.',
          format: 'text',
          content: 'y'.repeat(200),
          truncatable: true,
        },
      ],
      rules: ['Stay in scope.'],
      verification: ['Run tests.'],
    };

    const full = renderInstruction(blueprint, offlineProfile);
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    // Shrink budget so first-note must collapse to '[truncated]' (11 bytes) and cannot fit even 1 char + '… [truncated]' (16 bytes)
    // while second-note stays completely untouched.
    const exactLimit = full.bytes - 200 + '[truncated]'.length + 2;
    const tight = renderInstruction(blueprint, { ...offlineProfile, maxBytes: exactLimit, reserveBytes: 0 });
    expect(tight.ok).toBe(true);
    if (!tight.ok) return;
    expect(tight.bytes).toBeLessThanOrEqual(exactLimit);
    expect(tight.text).toContain('<untrusted-data source="first-note">\n[truncated]\n</untrusted-data>');
    expect(tight.text).toContain(`<untrusted-data source="second-note">\n${'y'.repeat(200)}\n</untrusted-data>`);
    expect(tight.truncatedSources).toEqual(['first-note']);
  });

  it('truncates multiple truncatable blocks in ascending truncationPriority order down to [truncated] and skips tiny blocks', () => {
    const blueprint: InstructionBlueprint = {
      role: 'fixer',
      objective: 'Fix review findings.',
      output: 'Tested fix.',
      stop: ['Finish.'],
      context: [{ label: 'Round', value: '2' }],
      untrusted: [
        {
          source: 'tiny-note',
          preamble: 'Tiny note.',
          format: 'text',
          content: 'ok',
          truncatable: true,
          truncationPriority: 0,
        },
        {
          source: 'plan-summary',
          preamble: 'Plan summary.',
          format: 'text',
          content: 'b'.repeat(400),
          truncatable: true,
          truncationPriority: 2,
        },
        {
          source: 'custom-instructions',
          preamble: 'Custom instructions.',
          format: 'text',
          content: 'a'.repeat(400),
          truncatable: true,
          truncationPriority: 1,
        },
      ],
      rules: ['Stay in scope.'],
      verification: ['Run tests.'],
    };

    const res = renderInstruction(blueprint, { ...offlineProfile, maxBytes: 820, reserveBytes: 0 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.bytes).toBeLessThanOrEqual(820);
    // tiny-note ('ok') must not be replaced with longer '[truncated]'
    expect(res.text).toContain('<untrusted-data source="tiny-note">\nok\n</untrusted-data>');
    // priority 1 ('custom-instructions') shrinks all the way to '[truncated]' before priority 2 ('plan-summary') trims
    expect(res.text).toContain('<untrusted-data source="custom-instructions">\n[truncated]\n</untrusted-data>');
    expect(res.text).toContain('… [truncated]');
    expect(res.truncatedSources).toEqual(['custom-instructions', 'plan-summary']);
  });

  it('rejects invalid blueprints, non-serializable json payloads, and invalid transport budgets', () => {
    expect(() => renderInstruction(
      { ...baseBlueprint, extra: true } as unknown as InstructionBlueprint,
      offlineProfile,
    )).toThrow(/Invalid instruction blueprint/);
    expect(() => renderInstruction(
      {
        ...baseBlueprint,
        untrusted: [{
          source: 'plan-piece',
          preamble: 'Structured.',
          format: 'json',
          content: { ok: true },
          truncatable: true as unknown as false,
        }],
      },
      offlineProfile,
    )).toThrow(/Invalid instruction blueprint/);
    expect(() => renderInstruction(
      {
        ...baseBlueprint,
        untrusted: [{
          source: 'plan-piece',
          preamble: 'Structured.',
          format: 'json',
          content: undefined,
          truncatable: false,
        }],
      },
      offlineProfile,
    )).toThrow(/JSON-serializable/);
    expect(() => renderInstruction(
      {
        ...baseBlueprint,
        outputContract: {
          rules: ['Emit JSON.'],
          exampleJson: () => 'nope',
        },
      },
      offlineProfile,
    )).toThrow(/JSON-serializable/);
    expect(() => renderInstruction(
      {
        ...baseBlueprint,
        untrusted: [{
          source: 'plan-piece',
          preamble: 'Structured.',
          format: 'json',
          content: { ok: true },
          truncatable: false,
          maxChars: 100,
        } as unknown as InstructionBlueprint['untrusted'][number]],
      },
      offlineProfile,
    )).toThrow(/Invalid instruction blueprint/);
    expect(() => renderInstruction(
      {
        ...baseBlueprint,
        untrusted: [{
          source: 'plan-piece',
          preamble: 'Structured.',
          format: 'json',
          content: { toJSON: () => undefined },
          truncatable: false,
        }],
      },
      offlineProfile,
    )).toThrow(/JSON-serializable/);
    expect(() => renderInstruction(
      {
        ...baseBlueprint,
        outputContract: {
          rules: ['Emit JSON.'],
          exampleJson: { toJSON: () => undefined },
        },
      },
      offlineProfile,
    )).toThrow(/JSON-serializable/);
    expect(() => renderInstruction(baseBlueprint, { ...offlineProfile, maxBytes: 100, reserveBytes: 100 })).toThrow(
      /Invalid transport profile/,
    );
  });
});
