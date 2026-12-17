import Type, { type Static } from 'typebox';
import { at, id, nullable, page, pagination, strictObject } from '../../core/schemas.js';
import { SKILL_NAME_PATTERN } from '../skills/skill-name.js';
import {
  AGENT_CONTENT_HASH_PATTERN,
  AGENT_GIT_SHA_PATTERN,
  AGENT_NOTE_PATTERN,
  AGENT_PHASES,
  MAX_AGENT_GENERATION_DESCRIPTION_LENGTH,
  MAX_AGENT_MD_BYTES,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_NOTE_LENGTH,
  NON_WHITESPACE_AGENT_DESCRIPTION_PATTERN,
} from './constants.js';

const count = Type.Integer({ minimum: 0 });
const version = Type.Integer({ minimum: 1 });
const sha256 = Type.String({ pattern: AGENT_CONTENT_HASH_PATTERN });
const gitSha = Type.String({ pattern: AGENT_GIT_SHA_PATTERN });
const agentName = Type.String({ pattern: SKILL_NAME_PATTERN, maxLength: MAX_AGENT_NAME_LENGTH });
const note = Type.String({ maxLength: MAX_AGENT_NOTE_LENGTH, pattern: AGENT_NOTE_PATTERN });

/** Execution phase enum schema for `.agent.md` definitions. */
export const AgentPhase = Type.Enum([...AGENT_PHASES]);
export type AgentPhase = Static<typeof AgentPhase>;

/** Wire schema for parsed `.agent.md` YAML frontmatter. */
export const AgentFrontmatter = strictObject({
  name: agentName,
  description: Type.String(),
  phase: AgentPhase,
  model: nullable(Type.String()),
  skills: Type.Array(Type.String()),
  tools: Type.Array(Type.String()),
});
export type AgentFrontmatter = Static<typeof AgentFrontmatter>;

/** Summary row for a built-in or owner-authored agent in catalog responses. */
export const AgentRow = strictObject({
  id,
  name: agentName,
  origin: Type.Enum(['builtin', 'owner']),
  phase: AgentPhase,
  model: nullable(Type.String()),
  skills: Type.Array(Type.String()),
  tools: Type.Array(Type.String()),
  latestVersion: version,
  description: Type.String(),
  sourceAgent: nullable(Type.String()),
  sourceRelease: nullable(Type.String()),
  hiddenCharacters: count,
  gitBranch: Type.String({ minLength: 1 }),
  gitPath: Type.String({ minLength: 1 }),
  gitCommitSha: nullable(gitSha),
  updatedAt: at,
});
export type AgentRow = Static<typeof AgentRow>;

/** Cursor-paginated agent catalog response. */
export const AgentPage = page(AgentRow);
export type AgentPage = Static<typeof AgentPage>;

/** Query parameters for `GET /api/settings/agents`. */
export const AgentListQuery = strictObject({ ...pagination });
export type AgentListQuery = Static<typeof AgentListQuery>;

/** Metadata summary of an immutable agent version. */
export const AgentVersionSummary = strictObject({
  version,
  contentHash: sha256,
  author: Type.Enum(['release', 'owner']),
  note: nullable(Type.String()),
  createdAt: at,
  sourceRelease: nullable(Type.String()),
  hiddenCharacters: count,
  gitBranch: Type.String({ minLength: 1 }),
  gitCommitSha: nullable(gitSha),
});
export type AgentVersionSummary = Static<typeof AgentVersionSummary>;

/** Detailed agent payload including full version history. */
export const AgentDetail = strictObject({
  agent: AgentRow,
  versions: Type.Array(AgentVersionSummary),
});
export type AgentDetail = Static<typeof AgentDetail>;

/** Full `.agent.md` source, parsed frontmatter, body, and Git provenance for one version. */
export const AgentVersionContent = strictObject({
  version,
  agentMd: Type.String(),
  frontmatter: AgentFrontmatter,
  body: Type.String(),
  gitBranch: Type.String({ minLength: 1 }),
  gitPath: Type.String({ minLength: 1 }),
  gitCommitSha: nullable(gitSha),
});
export type AgentVersionContent = Static<typeof AgentVersionContent>;

/** Request payload for `POST /api/settings/agents`. */
export const CreateAgent = strictObject({
  agentMd: Type.String({ minLength: 1 }),
  note: Type.Optional(note),
});
export type CreateAgent = Static<typeof CreateAgent>;

/** Request payload for `POST /api/settings/agents/:id/versions`. */
export const AddAgentVersion = strictObject({
  baseVersion: version,
  agentMd: Type.String({ minLength: 1 }),
  note: Type.Optional(note),
});
export type AddAgentVersion = Static<typeof AddAgentVersion>;

/** Request payload for `POST /api/settings/agents/:id/duplicate`. */
export const DuplicateAgent = strictObject({ name: agentName });
export type DuplicateAgent = Static<typeof DuplicateAgent>;

/** Request payload for `POST /api/settings/agents/generate`. */
export const GenerateAgent = strictObject({
  description: Type.String({
    minLength: 1,
    maxLength: MAX_AGENT_GENERATION_DESCRIPTION_LENGTH,
    pattern: NON_WHITESPACE_AGENT_DESCRIPTION_PATTERN,
  }),
});
export type GenerateAgent = Static<typeof GenerateAgent>;

/** Response payload for `POST /api/settings/agents/generate`. */
export const GeneratedAgent = strictObject({
  agentMd: Type.String({ minLength: 1, maxLength: MAX_AGENT_MD_BYTES }),
});
export type GeneratedAgent = Static<typeof GeneratedAgent>;

/** Save receipt returned when creating, duplicating, or adding a version to an agent. */
export const AgentSaved = strictObject({
  detail: AgentDetail,
  version,
  created: Type.Boolean(),
});
export type AgentSaved = Static<typeof AgentSaved>;
