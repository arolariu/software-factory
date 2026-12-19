import type { LocalInstructionSpec } from '../runtimes/factory-managed/instructions/prompts.js';
import type { GitHubInstructionSpec } from '../runtimes/github-managed/instructions.js';
import type { RevisionRecord } from '../types.js';
import type { InstructionBlueprint } from './blueprint.js';
import { documentPaths, planContract, reviewContract } from './document-contracts.js';
import { conditionalSections as copy, type PassSections } from './pass-sections.generated.js';
import { planProblemNote } from './plan-v2.js';
import type { ValidationDiagnostic } from './primitives.js';

type Pass = LocalInstructionSpec | GitHubInstructionSpec;
type PiecePass = Extract<Pass, { piece: unknown }>;
type Entry = InstructionBlueprint['untrusted'][number];

interface Formatting {
  safeCode(text: string): string;
  oneLine(text: string): string;
  formatDiagnosticLine(diagnostic: ValidationDiagnostic): string;
  canAutolink(url: string | null): boolean;
  visual: { required: string; unexpected: string };
}

function json(source: string, preamble: string, content: unknown): Entry {
  return { source, preamble, format: 'json', content, truncatable: false };
}

export function resolverIntent(revisions: readonly RevisionRecord[]): string | null {
  return revisions.find(({ decision }) => decision === 'approve')?.plan.summary ?? null;
}

export function guidance(
  source: string, preamble: string, content: string, truncationPriority: number, maxChars = 4_000,
): Entry {
  return { source, preamble, content, format: 'text', truncatable: true, truncationPriority, maxChars };
}

function addPieceFacts(brief: InstructionBlueprint, spec: PiecePass, format: Formatting) {
  const { piece, planContext: { summary, ...context } } = spec;
  const { safeCode } = format;
  const fields = ['scope', ...(piece.targetPaths ? ['targetPaths'] : []), 'acceptanceChecks',
    ...(piece.verification ? ['verification'] : [])];
  const list = fields.length === 2 ? fields.join(' and ') : `${fields.slice(0, -1).join(', ')}, and ${fields.at(-1)}`;
  brief.untrusted.push(json('plan-piece', `Approved piece data describing ${list}.`, piece));
  if (Object.keys(context).length) brief.untrusted.push(json('plan-context', 'Approved plan context:', context));
  brief.untrusted.push({
    source: 'plan-summary', preamble: 'Approved plan summary:', format: 'text',
    content: summary, truncatable: true, truncationPriority: 5,
  });

  const position = 'piecePosition' in spec ? ` (${spec.piecePosition.index} of ${spec.piecePosition.total})` : '';
  brief.context.push({ label: 'Piece', value: `${safeCode(piece.id)}${position}` });
  if ('pieceProgress' in spec) {
    brief.untrusted.push(json('plan-progress', 'Ordered piece progress:', spec.pieceProgress));
  }

  const acceptanceCheckCount = piece.acceptanceChecks.length;
  brief.context.push({ label: 'Acceptance checks to verify', value: `${acceptanceCheckCount} (indices 1..${acceptanceCheckCount})` });
  if (spec.pass === 'review_piece') {
    brief.context.push(
      { label: 'Reviewed commit (headSha)', value: safeCode(spec.headSha) },
      { label: 'Review file to write', value: safeCode(spec.reviewPath) },
      { label: 'Review round', value: `${spec.round} (fix rounds used: ${spec.fixRoundsUsed} of ${spec.maxFixRounds})` },
    );
    if (spec.previousReviewPath) {
      brief.context.push({ label: 'Previous review file', value: safeCode(spec.previousReviewPath) });
      brief.rules.push(copy['reviewer/prior']);
    }
    if (spec.visualEvidence) brief.rules.push(piece.visualEvidenceRequired ? copy['shared/visual-review'] : copy['shared/unexpected-review']);
    brief.outputContract = reviewContract({
      pieceId: piece.id, round: spec.round, headSha: spec.headSha, acceptanceCheckCount,
    }, safeCode(spec.reviewPath));
    return;
  }

  if (piece.verification) brief.verification.unshift(copy['shared/verification']);
  if (spec.visualEvidence) {
    if (piece.visualEvidenceRequired) brief.rules.push(copy['shared/capture'], format.visual.required);
    else brief.rules.push(format.visual.unexpected);
  }
  if (spec.pass === 'fix_piece') {
    brief.context.push({
      label: 'Review file for prior evidence (read only)', value: `${safeCode(spec.reviewPath)} (round ${spec.round})`,
    });
    if (spec.findings.length) brief.untrusted.push(json('review-findings', 'Findings from the piece review:', spec.findings));
    if ('reviewFeedback' in spec && spec.reviewFeedback?.length) {
      brief.untrusted.push(json('copilot-review-feedback', 'Copilot pull-request review feedback:', spec.reviewFeedback));
    }
    if (spec.failingChecks.length) {
      brief.context.push({ label: 'Failing checks', value: String(spec.failingChecks.length) });
      brief.untrusted.push(json('failing-checks', 'Failing check names and URLs:', spec.failingChecks.map(({ name, url }) =>
        ({ name, url: format.canAutolink(url) ? url : null }))));
    }
  }
}

/** Bind validated facts to a fresh copy, keeping generated policy independent of live inputs. */
export function bindPassFacts(spec: Pass, sections: PassSections, format: Formatting): InstructionBlueprint {
  const { safeCode, oneLine } = format;
  const brief: InstructionBlueprint = {
    ...sections, opening: [...sections.opening], rules: [...sections.rules],
    verification: [...sections.verification], stop: [...sections.stop],
    context: [], untrusted: [],
  };
  if ('issueNumber' in spec) {
    const paths = documentPaths(spec.issueNumber);
    brief.context.push(
      { label: 'Issue', value: `#${spec.issueNumber}` },
      { label: 'Base branch', value: safeCode(spec.baseBranch) },
      { label: 'Plan file', value: safeCode(paths.plan) },
      { label: 'ADR file', value: safeCode(paths.adr) },
      { label: 'piece' in spec ? 'Protected plan directory' : 'Plan directory', value: safeCode(`${paths.directory}/`) },
    );
    if ('piece' in spec) {
      addPieceFacts(brief, spec, format);
    } else {
      brief.outputContract = planContract(spec.issueNumber, paths);
      if (spec.visualEvidence) brief.rules.push(copy['shared/visual-plan']);
      if (spec.pass === 'planner_revise') {
        brief.untrusted.push({
          source: 'requester-feedback', preamble: 'Owner feedback on this plan:', format: 'text',
          content: spec.feedback, truncatable: true, truncationPriority: 2,
        });
      }
      if (spec.pass === 'planner_fix') {
        brief.context.push({ label: 'Validation problem', value: `${safeCode(spec.problem)}: ${oneLine(planProblemNote(spec.problem))}` });
        if (spec.diagnostics.length) {
          brief.context.push({ label: 'Validation diagnostics', value: spec.diagnostics.map(format.formatDiagnosticLine) });
        }
      }
    }
  } else {
    if ('pullNumber' in spec) brief.context.push({ label: 'Pull request', value: `#${spec.pullNumber}` });
    brief.context.push({ label: 'Protected plan directory', value: safeCode(`${spec.planDirectory.replace(/\/+$/, '')}/`) });
    if (spec.pass === 'resolve_conflicts') {
      const base = 'baseRef' in spec ? spec.baseRef : spec.baseBranch;
      brief.context.push(
        { label: 'Base branch', value: `${safeCode(base)} at ${safeCode(spec.baseSha)}` },
        { label: 'Bound PR head', value: safeCode(spec.headSha) },
        { label: 'Attempt', value: `${spec.attempt} of ${spec.maxAttempts}` },
      );
      if (spec.approvedIntent?.trim()) {
        brief.untrusted.push(guidance('approved-intent', 'Approved plan summary:', spec.approvedIntent.trim(), 5));
      }
    } else {
      brief.context.push(
        { label: 'Base branch', value: safeCode(spec.baseBranch) },
        { label: 'Validation finding', value: oneLine(spec.problem) },
      );
    }
  }
  if ('retryGuidance' in spec && spec.retryGuidance?.trim()) {
    brief.untrusted.push(guidance('requester-guidance', copy['shared/retry'], spec.retryGuidance.trim(), 3));
  }
  if (spec.customInstructions?.trim()) {
    brief.untrusted.push(guidance('owner-instructions', copy['shared/owner'], spec.customInstructions.trim(), 1));
  }
  return brief;
}
