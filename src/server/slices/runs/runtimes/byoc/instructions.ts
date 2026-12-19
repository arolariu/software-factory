import { renderInstruction, type RenderInstructionResult } from '../../instructions/blueprint.js';
import { conditionalSections, runnerSections } from '../../instructions/pass-sections.generated.js';
import { buildWorkspaceBlueprint, localSdkProfile, type LocalInstructionSpec } from '../factory-managed/instructions/builders.js';
import type { InstructionPin } from './context.js';

export type ByocInstructionSpec = Exclude<LocalInstructionSpec, { pass: 'fix_visual_evidence' }>;

export function renderByocInstruction(
  spec: ByocInstructionSpec,
  pin: InstructionPin,
  allowedWritePrefixes: readonly string[],
): RenderInstructionResult {
  const sections = runnerSections[spec.pass];
  if (!sections) throw new Error('Unsupported BYOC instruction pass.');
  const brief = buildWorkspaceBlueprint(
    'visualEvidence' in spec ? { ...spec, visualEvidence: false } : spec, sections,
  );
  brief.context.push({ label: 'Available factory tools', value: [...pin.builtinTools] });
  if (allowedWritePrefixes.length) {
    brief.context.push({ label: 'Write only inside', value: allowedWritePrefixes.map((path) => `\`${path}\``) });
  }
  brief.opening.push(pin.builtinTools.includes('ask_owner')
    ? conditionalSections['delivery/owner-question']
    : conditionalSections['delivery/native-question']);
  return renderInstruction(brief, localSdkProfile);
}
