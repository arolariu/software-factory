import Value from 'typebox/value';
import {
  renderInstruction,
  type InstructionBlueprint,
  type RenderInstructionResult,
} from '../../../instructions/blueprint.js';
import { formatTypeBoxDiagnostics } from '../../../instructions/primitives.js';
import { bindPassFacts, guidance } from '../../../instructions/pass-facts.js';
import { conditionalSections as copy, localSections, type PassSections } from '../../../instructions/pass-sections.generated.js';
import { documentPaths } from '../../../instructions/document-contracts.js';
import {
  canAutolink,
  code,
  formatDiagnosticLine,
  LocalInstructionSpecSchema,
  localSdkProfile,
  MAX_REQUESTER_COMMENTS,
  oneLine,
  passSchemas,
  safeCode,
  type LocalFailingCheck,
  type LocalInstructionSpec,
  type LocalPiecePosition,
  type LocalPieceProgressItem,
  type LocalPlanContextSpec,
  type LocalPlanPieceSpec,
} from './prompts.js';

export {
  LocalInstructionSpecSchema,
  localSdkProfile,
  type LocalFailingCheck,
  type LocalInstructionSpec,
  type LocalPiecePosition,
  type LocalPieceProgressItem,
  type LocalPlanContextSpec,
  type LocalPlanPieceSpec,
};

const SHELL_SAFE_ARG = /^[A-Za-z0-9._/@:+-]+$/;

function needsVisualEvidence(spec: LocalInstructionSpec): boolean {
  if (spec.pass === 'fix_visual_evidence') return true;
  if (spec.pass === 'implement_piece' || spec.pass === 'fix_piece') {
    return spec.visualEvidence && spec.piece.visualEvidenceRequired;
  }
  return false;
}

function formatBundledScriptInvocation(
  spec: LocalInstructionSpec,
  script: { readonly name: string; readonly path: string },
  wsPath: string | undefined,
): string | null {
  const scriptPath = oneLine(script.path);
  const wsArg = wsPath ? oneLine(wsPath) : '.';

  switch (script.name) {
    case 'validate-plan.mjs': {
      if (
        spec.pass !== 'planner_initial' &&
        spec.pass !== 'planner_revise' &&
        spec.pass !== 'planner_fix' &&
        spec.pass !== 'planner_replan'
      ) {
        return null;
      }
      const docs = documentPaths(spec.issueNumber);
      return `node "${scriptPath}" --plan "${docs.plan}" --adr "${docs.adr}" --issue ${spec.issueNumber}`;
    }
    case 'check-scope.mjs': {
      if (spec.pass !== 'implement_piece' && spec.pass !== 'fix_piece') return null;
      if (!spec.startSha) throw new Error('Invalid local instruction spec: $.startSha is required for check-scope.mjs.');
      const rawTargets = spec.piece.targetPaths ?? [];
      let targets = '';
      if (rawTargets.length && rawTargets.every((entry) => SHELL_SAFE_ARG.test(entry))) {
        const paths = rawTargets.join(',');
        // Node's parseArgs treats a separate leading-dash value as another option.
        targets = ` --target-paths${paths.startsWith('-') ? '=' : ' '}"${paths}"`;
      }
      const allowEmpty = spec.pass === 'fix_piece' ? ' --allow-empty-fix' : '';
      return `node "${scriptPath}" --workspace "${wsArg}" --base "${spec.startSha}"${targets}${allowEmpty}`;
    }
    case 'stage-evidence.mjs': {
      if (!needsVisualEvidence(spec)) return null;
      return `node "${scriptPath}" --workspace "${wsArg}"`;
    }
    case 'validate-verdict.mjs': {
      if (spec.pass !== 'review_piece') return null;
      return `node "${scriptPath}" --review "${oneLine(spec.reviewPath)}" --piece-id "${spec.piece.id}" --round ${spec.round} --head-sha "${spec.headSha}" --checks ${spec.piece.acceptanceChecks.length} --workspace "${wsArg}"`;
    }
    case 'check-merge-state.mjs': {
      if (spec.pass !== 'resolve_conflicts') return null;
      const baseName = oneLine(spec.baseBranch);
      const baseRef = baseName.startsWith('refs/') ? baseName : `refs/remotes/origin/${baseName}`;
      const baseRefArg = SHELL_SAFE_ARG.test(baseRef) ? ` --base-ref "${baseRef}"` : '';
      return `node "${scriptPath}" --workspace "${wsArg}" --mode active-merge${baseRefArg} --expected-head "${spec.headSha}" --expected-base "${spec.baseSha}"`;
    }
    default:
      return `node "${scriptPath}"`;
  }
}

export function workspaceConflictGuidance(code: string | null): string | null {
  if (code === null || code !== code.toUpperCase()) return null;
  const sections: Readonly<Record<string, string>> = copy;
  return sections[`delivery/workspace/${code.toLowerCase()}`] ?? null;
}

export function buildWorkspaceBlueprint(spec: LocalInstructionSpec, sections: PassSections): InstructionBlueprint {
  if (!Value.Check(LocalInstructionSpecSchema, spec)) {
    const raw: unknown = spec;
    const pass =
      typeof raw === 'object' && raw !== null && 'pass' in raw && typeof raw.pass === 'string'
        ? raw.pass
        : null;
    const schema =
      pass !== null && Object.hasOwn(passSchemas, pass)
        ? passSchemas[pass as keyof typeof passSchemas]
        : LocalInstructionSpecSchema;
    const diagnostics = formatTypeBoxDiagnostics(schema, raw);
    const details = diagnostics.map((item) => `${item.path}: ${item.message}`).join('; ');
    throw new Error(`Invalid local instruction spec: ${details}`);
  }
  const blueprint = bindPassFacts(spec, sections, {
    safeCode, oneLine, formatDiagnosticLine, canAutolink,
    visual: { required: copy['delivery/local-evidence'], unexpected: copy['delivery/local-unexpected'] },
  });
  if (spec.pass === 'planner_initial') {
    blueprint.context.unshift({ label: 'Repository', value: safeCode(spec.repository) });
    const issue: InstructionBlueprint['untrusted'] = [
      { source: 'issue-title', preamble: 'Issue title:', format: 'text', content: spec.issue.title, truncatable: false },
      guidance('issue-body', 'Issue body:', spec.issue.body, 5, 20_000),
    ];
    if (spec.issue.labels?.length) {
      issue.push({ source: 'issue-labels', preamble: 'Issue labels:', format: 'json', content: spec.issue.labels, truncatable: false });
    }
    for (const comment of spec.requesterComments.slice(0, MAX_REQUESTER_COMMENTS)) {
      issue.push(guidance('requester-comment', 'Owner comment on the issue:', comment, 4));
    }
    blueprint.untrusted.unshift(...issue);
  }
  if (spec.pass === 'resolve_conflicts') {
    if (spec.conflictedFiles.length) {
      blueprint.context.push({ label: 'Conflicted files', value: String(spec.conflictedFiles.length) });
      blueprint.untrusted.push({
        source: 'conflicted-files', preamble: 'Paths reported as conflicted:',
        format: 'json', content: spec.conflictedFiles, truncatable: false,
      });
    }
    if (spec.failureGuidance?.trim()) {
      blueprint.untrusted.push(guidance('failure-guidance', copy['shared/previous-failure'], spec.failureGuidance.trim(), 3));
    }
    if (spec.ownerGuidance?.trim()) {
      blueprint.untrusted.push(guidance('owner-guidance', copy['shared/retry'], spec.ownerGuidance.trim(), 4));
    }
  }
  return blueprint;
}

export function renderLocalInstruction(spec: LocalInstructionSpec): RenderInstructionResult {
  const blueprint = buildWorkspaceBlueprint(spec, localSections[spec.pass]);
  const wsPath = spec.workspacePath?.trim();
  if (wsPath) {
    blueprint.context.unshift({ label: 'Workspace root', value: safeCode(wsPath) });
    blueprint.opening.push(copy['delivery/local-paths']);
  }
  if (spec.bundledScripts && spec.bundledScripts.length > 0) {
    const applicableScripts = spec.bundledScripts
      .map((script) => ({
        name: script.name,
        command: formatBundledScriptInvocation(spec, script, wsPath),
      }))
      .filter((entry): entry is { name: string; command: string } => entry.command !== null);
    if (applicableScripts.length > 0) {
      blueprint.context.push({
        label: 'Bundled verification scripts',
        value: applicableScripts.map(({ name, command }) => {
          const invocation = `${safeCode(name)}: ${code(command)}`;
          return name === 'stage-evidence.mjs'
            ? `${invocation} + agent-supplied arguments: \`--before\` and \`--after\` (captured paths), \`--before-alt\` and \`--after-alt\` (descriptions).`
            : invocation;
        }),
      });
      blueprint.verification.push(copy['delivery/local-scripts']);
    }
  }
  return renderInstruction(blueprint, localSdkProfile);
}
