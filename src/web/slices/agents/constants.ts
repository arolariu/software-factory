import type { AgentPhase } from '../../../shared/slices/agents/format.js';

/** Base API endpoint for agent catalog CRUD operations. */
export const AGENTS_API_PATH = '/api/settings/agents';

/** API endpoint for tool-less AI `.agent.md` proposal generation. */
export const AGENTS_GENERATE_API_PATH = '/api/settings/agents/generate';

/** Maximum character length accepted for an AI-generated `.agent.md` response body (`256 KiB`). */
export const MAX_GENERATED_AGENT_MD_CHARS = 262_144;

/** Compact phase badge labels rendered on agent cards and detail views. */
export const AGENT_PHASE_CHIP_LABELS: Record<AgentPhase, string> = {
  planning: '01 Planning',
  implementation: '02 Implementation',
  review: '03 Review',
  merging: '04 Merging',
  general: 'General',
};

/** Filter pill descriptors rendered on the Agents catalog page. */
export const AGENT_PHASE_FILTER_LABELS: readonly { id: 'all' | AgentPhase; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'planning', label: 'Planning' },
  { id: 'implementation', label: 'Implementation' },
  { id: 'review', label: 'Review' },
  { id: 'merging', label: 'Merging' },
  { id: 'general', label: 'General' },
];

/** Human-readable phase labels rendered inside the structured `.agent.md` editor. */
export const AGENT_PHASE_EDITOR_LABELS: Record<AgentPhase, string> = {
  planning: '01 · Planning phase',
  implementation: '02 · Implementation phase',
  review: '03 · Review phase',
  merging: '04 · Merging phase',
  general: 'General / standalone',
};

/** Default Markdown prompt body populated when creating a new custom agent. */
export const AGENT_STARTER_BODY =
  '# Custom Agent\n\nDescribe this agent’s responsibilities and boundaries.\n';

/** Plain-English validation guidance mapped from static `.agent.md` field codes. */
export const AGENT_FIELD_MESSAGES: Record<string, string> = {
  FRONTMATTER_MISSING:
    'Start with YAML frontmatter: a --- line, name and description, then another --- line.',
  FRONTMATTER_INVALID:
    'Frontmatter YAML could not be parsed. Check syntax and avoid YAML anchors or aliases.',
  NAME_INVALID:
    'The name must be 1 to 64 lowercase letters, digits and hyphens, with no hyphen at the start or end and none doubled.',
  NAME_MISMATCH:
    'The name in frontmatter must stay unchanged. To use another name, create or duplicate an entry.',
  DESCRIPTION_INVALID: 'The description must be 1 to 1,024 characters.',
  PHASE_INVALID: 'Phase must be planning, implementation, review, merging, or general.',
  MODEL_INVALID:
    'Model must be factory-default or a valid model identifier (up to 128 characters, no spaces).',
  SKILLS_INVALID: 'Skills must be a list of up to 50 valid skill slugs.',
  TOOLS_INVALID: 'Tools must be a list of up to 100 valid tool identifiers.',
};
