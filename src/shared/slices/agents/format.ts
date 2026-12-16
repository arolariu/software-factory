import { parseDocument, stringify, visit } from 'yaml';
import { SKILL_NAME_PATTERN } from '../skills/skill-name.js';
import {
  AGENT_GIT_BRANCH,
  AGENT_ITEM_REGEX,
  AGENT_MODEL_REGEX,
  AGENT_PHASES,
  DISALLOWED_C0_CONTROL_REGEX,
  HIDDEN_CHARACTER_REGEX,
  INHERITED_AGENT_MODELS,
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_ITEM_LENGTH,
  MAX_AGENT_MD_BYTES,
  MAX_AGENT_MODEL_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SKILLS,
  MAX_AGENT_TOOLS,
} from './constants.js';

export { AGENT_GIT_BRANCH };

/** Ordered tuple of supported `.agent.md` phases. */
export const agentPhases = AGENT_PHASES;

/** Union of supported `.agent.md` execution phases. */
export type AgentPhase = (typeof AGENT_PHASES)[number];

/** Compiled regex validating `.agent.md` `name` slugs. */
export const agentNameRegex = new RegExp(SKILL_NAME_PATTERN);

/** Byte and field-length limits enforced when parsing `.agent.md` definitions. */
export const agentLimits = {
  agentMdBytes: MAX_AGENT_MD_BYTES,
  maxDescriptionLength: MAX_AGENT_DESCRIPTION_LENGTH,
  maxModelLength: MAX_AGENT_MODEL_LENGTH,
  maxSkills: MAX_AGENT_SKILLS,
  maxTools: MAX_AGENT_TOOLS,
  maxItemLength: MAX_AGENT_ITEM_LENGTH,
} as const;

/** Normalized YAML frontmatter fields extracted from an `.agent.md` file. */
export interface AgentFrontmatter {
  name: string;
  description: string;
  phase: AgentPhase;
  model: string | null;
  skills: string[];
  tools: string[];
}

/** Validated `.agent.md` definition including frontmatter, body, and hidden-character count. */
export interface ParsedAgent {
  name: string;
  description: string;
  phase: AgentPhase;
  model: string | null;
  skills: string[];
  tools: string[];
  frontmatter: AgentFrontmatter;
  body: string;
  hiddenCharacters: number;
}

/** Validation error thrown by {@link parseAgentMd} with structured field error codes. */
export class AgentInvalid extends Error {
  readonly fields: { field: string; code: string }[];

  constructor(fields: { field: string; code: string }[]) {
    super(`Agent definition is invalid: ${fields.map(({ field, code }) => `${field} ${code}`).join(', ')}.`);
    this.fields = fields;
  }
}

const phaseSet = new Set<string>(AGENT_PHASES);
const inheritedModels = new Set<string>(INHERITED_AGENT_MODELS);
const withoutBom = (text: string) => text.replace(/^\uFEFF/, '');
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** Returns `true` when `text` contains lone UTF-16 surrogates or disallowed C0 control bytes. */
export const textInvalid = (text: string): boolean =>
  !text.isWellFormed() || DISALLOWED_C0_CONTROL_REGEX.test(text);

/** Counts invisible, bidirectional, and Unicode tag characters in `text`. */
export const countHidden = (text: string): number =>
  text.match(HIDDEN_CHARACTER_REGEX)?.length ?? 0;

/** Computes the canonical Git mirror path for a built-in or owner-authored `.agent.md` definition. */
export function agentGitPath(name: string, origin: 'builtin' | 'owner'): string {
  return origin === 'builtin' ? `agents/defaults/${name}.agent.md` : `agents/${name}.agent.md`;
}

function splitAgentMd(source: string): { frontmatterRaw: string; body: string } | null {
  const parts = source.split(/(\r?\n)/);
  if (parts[0] !== '---') return null;
  const close = parts.findIndex(
    (part, index) => index > 0 && index % 2 === 0 && (part === '---' || part === '...'),
  );
  if (close < 0) return null;
  return {
    frontmatterRaw: parts.slice(2, close).join(''),
    body: parts.slice(close + 2).join(''),
  };
}

function parseStringList(value: unknown, max: number): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > MAX_AGENT_ITEM_LENGTH || !AGENT_ITEM_REGEX.test(trimmed)) return null;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Parses and validates an `.agent.md` document, throwing {@link AgentInvalid} on malformed input. */
export function parseAgentMd(source: string): ParsedAgent {
  const fields: { field: string; code: string }[] = [];
  const report = (field: string, code: string) => {
    fields.push({ field, code });
  };

  if (textInvalid(source)) report('agentMd', 'TEXT_INVALID');
  if (utf8Bytes(source) > MAX_AGENT_MD_BYTES) report('agentMd', 'FILE_TOO_LARGE');
  if (fields.length > 0) throw new AgentInvalid(fields);

  const clean = withoutBom(source);
  const split = splitAgentMd(clean);
  if (!split) throw new AgentInvalid([{ field: 'agentMd', code: 'FRONTMATTER_MISSING' }]);

  const doc = parseDocument(split.frontmatterRaw, { prettyErrors: false, uniqueKeys: true });
  let hasAlias = false;
  visit(doc, {
    Alias() {
      hasAlias = true;
    },
  });
  if (doc.errors.length > 0 || hasAlias) {
    throw new AgentInvalid([{ field: 'agentMd', code: 'FRONTMATTER_INVALID' }]);
  }
  const raw = doc.toJS() as unknown;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AgentInvalid([{ field: 'agentMd', code: 'FRONTMATTER_INVALID' }]);
  }
  const record = raw as Record<string, unknown>;

  const nameRaw = record['name'];
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  if (!name || name.length > MAX_AGENT_NAME_LENGTH || !agentNameRegex.test(name)) report('name', 'NAME_INVALID');

  const descRaw = record['description'];
  const description = typeof descRaw === 'string' ? descRaw.trim() : '';
  if (!description || description.length > MAX_AGENT_DESCRIPTION_LENGTH) report('description', 'DESCRIPTION_INVALID');

  const phaseRaw = record['phase'];
  let phase: AgentPhase = 'general';
  if (phaseRaw !== undefined && phaseRaw !== null && phaseRaw !== '') {
    if (typeof phaseRaw === 'string' && phaseSet.has(phaseRaw)) {
      phase = phaseRaw as AgentPhase;
    } else {
      report('phase', 'PHASE_INVALID');
    }
  }

  const modelRaw = record['model'];
  let model: string | null = null;
  if (modelRaw !== undefined && modelRaw !== null && modelRaw !== '') {
    if (typeof modelRaw !== 'string') {
      report('model', 'MODEL_INVALID');
    } else {
      const trimmed = modelRaw.trim();
      if (trimmed && !inheritedModels.has(trimmed.toLowerCase())) {
        if (trimmed.length > MAX_AGENT_MODEL_LENGTH || !AGENT_MODEL_REGEX.test(trimmed)) {
          report('model', 'MODEL_INVALID');
        } else {
          model = trimmed;
        }
      }
    }
  }

  const skills = parseStringList(record['skills'], MAX_AGENT_SKILLS);
  if (skills === null) report('skills', 'SKILLS_INVALID');

  const tools = parseStringList(record['tools'], MAX_AGENT_TOOLS);
  if (tools === null) report('tools', 'TOOLS_INVALID');

  if (fields.length > 0 || skills === null || tools === null) throw new AgentInvalid(fields);

  const frontmatter: AgentFrontmatter = { name, description, phase, model, skills, tools };
  return {
    name,
    description,
    phase,
    model,
    skills,
    tools,
    frontmatter,
    body: split.body,
    hiddenCharacters: countHidden(clean),
  };
}

/** Serializes structured agent metadata and prompt instructions into a canonical `.agent.md` document. */
export function serializeAgentMd(input: {
  name: string;
  description: string;
  phase: AgentPhase;
  model?: string | null;
  skills?: readonly string[];
  tools?: readonly string[];
  body: string;
}): string {
  const doc: Record<string, unknown> = {
    name: input.name.trim(),
    description: input.description.trim(),
    phase: input.phase,
    model: input.model?.trim() || 'factory-default',
  };
  const skills = (input.skills ?? []).map((entry) => entry.trim()).filter(Boolean);
  const tools = (input.tools ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (skills.length > 0) doc['skills'] = skills;
  if (tools.length > 0) doc['tools'] = tools;
  const frontmatter = stringify(doc, { lineWidth: 0 }).trimEnd();
  const body = input.body.replace(/^\r?\n+/, '');
  return body ? `---\n${frontmatter}\n---\n\n${body}` : `---\n${frontmatter}\n---\n`;
}

/** Parses `agentMd` and re-emits it with frontmatter `name` replaced by `name`. */
export function renameAgentMd(agentMd: string, name: string): string {
  const parsed = parseAgentMd(agentMd);
  return serializeAgentMd({
    name,
    description: parsed.description,
    phase: parsed.phase,
    model: parsed.model,
    skills: parsed.skills,
    tools: parsed.tools,
    body: parsed.body,
  });
}
