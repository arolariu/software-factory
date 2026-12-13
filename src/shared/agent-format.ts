import { isAlias, parseDocument, stringify, visit } from 'yaml';
import { skillNamePattern } from './api/skill-name.js';

export const agentPhases = ['planning', 'implementation', 'review', 'merging', 'general'] as const;
export type AgentPhase = (typeof agentPhases)[number];

export const AGENT_GIT_BRANCH = 'software-factory/agents';

export const agentNameRegex = new RegExp(skillNamePattern);
export const agentLimits = {
  agentMdBytes: 262_144,
  maxDescriptionLength: 1_024,
  maxModelLength: 128,
  maxSkills: 50,
  maxTools: 100,
  maxItemLength: 128,
} as const;

export interface AgentFrontmatter {
  name: string;
  description: string;
  phase: AgentPhase;
  model: string | null;
  skills: string[];
  tools: string[];
}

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

export class AgentInvalid extends Error {
  readonly fields: { field: string; code: string }[];

  constructor(fields: { field: string; code: string }[]) {
    super(`Agent definition is invalid: ${fields.map(({ field, code }) => `${field} ${code}`).join(', ')}.`);
    this.fields = fields;
  }
}

const hiddenCharacter =
  /[\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const phaseSet = new Set<string>(agentPhases);
const inheritedModels = new Set(['factory-default', 'inherit', 'default']);
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const itemPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const withoutBom = (text: string) => text.replace(/^\uFEFF/, '');
const textInvalid = (text: string) => !text.isWellFormed() || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text);
const countHidden = (text: string) => text.match(hiddenCharacter)?.length ?? 0;
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

export function agentGitPath(name: string, origin: 'builtin' | 'owner'): string {
  return origin === 'builtin' ? `agents/defaults/${name}.agent.md` : `agents/${name}.agent.md`;
}

function splitAgentMd(source: string): { frontmatterRaw: string; body: string } | null {
  const parts = source.split(/(\r?\n)/);
  if (parts[0] !== '---') return null;
  const close = parts.findIndex((part, index) => index > 0 && index % 2 === 0 && (part === '---' || part === '...'));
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
    if (!trimmed || trimmed.length > agentLimits.maxItemLength || !itemPattern.test(trimmed)) return null;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function parseAgentMd(source: string): ParsedAgent {
  const fields: { field: string; code: string }[] = [];
  const report = (field: string, code: string) => {
    fields.push({ field, code });
  };

  if (textInvalid(source)) report('agentMd', 'TEXT_INVALID');
  if (utf8Bytes(source) > agentLimits.agentMdBytes) report('agentMd', 'FILE_TOO_LARGE');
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
  if (!name || name.length > 64 || !agentNameRegex.test(name)) report('name', 'NAME_INVALID');

  const descRaw = record['description'];
  const description = typeof descRaw === 'string' ? descRaw.trim() : '';
  if (!description || description.length > agentLimits.maxDescriptionLength) report('description', 'DESCRIPTION_INVALID');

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
        if (trimmed.length > agentLimits.maxModelLength || !modelPattern.test(trimmed)) {
          report('model', 'MODEL_INVALID');
        } else {
          model = trimmed;
        }
      }
    }
  }

  const skills = parseStringList(record['skills'], agentLimits.maxSkills);
  if (skills === null) report('skills', 'SKILLS_INVALID');

  const tools = parseStringList(record['tools'], agentLimits.maxTools);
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

// Re-export isAlias check helper only if needed; keep alias validation encapsulated inside parseAgentMd.
export const isYamlAlias = isAlias;
