import type { Context } from '@opentelemetry/api';
import type { AgentPage } from '../../../shared/slices/agents/schemas.js';
import type { LoadoutPreview } from '../../../shared/slices/loadouts/schemas.js';
import type { SkillPage } from '../../../shared/slices/skills/schemas.js';
import { PortalReadError, readStore, sendStore } from '../../shell/http/client.js';
import { triggerDownload } from '../../shell/ui/download.js';
import { DEFAULT_LOADOUTS_PREVIEW_API_PATH, SKILLS_CATALOG_API_PATH } from '../loadouts/constants.js';
import {
  AGENT_FIELD_MESSAGES,
  AGENTS_API_PATH,
  AGENTS_GENERATE_API_PATH,
  MAX_GENERATED_AGENT_MD_CHARS,
} from './constants.js';

export function listAgents(cursor: string | undefined, signal: AbortSignal, traceContext?: Context): Promise<AgentPage> {
  const suffix = cursor ? `?${new URLSearchParams({ cursor })}` : '';
  return readStore(`${AGENTS_API_PATH}${suffix}`, signal, traceContext);
}

export type ReferenceKind = 'skills' | 'tools';

export async function referenceNames(kind: ReferenceKind, signal: AbortSignal): Promise<string[]> {
  const names = kind === 'skills'
    ? (await readStore<SkillPage>(SKILLS_CATALOG_API_PATH, signal)).items.filter((skill) => !skill.archived).map((skill) => skill.name)
    : Object.values((await readStore<LoadoutPreview>(DEFAULT_LOADOUTS_PREVIEW_API_PATH, signal)).roles)
      .flatMap((role) => role.tools.filter((tool) => tool.source !== 'missing').map((tool) => tool.name));
  return [...new Set(names.filter((name) => name.trim() && !/[,\r\n]/.test(name)))].sort();
}

/** Requests a validated `.agent.md` proposal from `POST /api/settings/agents/generate`. */
export async function generateAgent(
  description: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<string> {
  const result = await sendStore<unknown>(
    AGENTS_GENERATE_API_PATH,
    'POST',
    { description },
    signal,
    traceContext,
  );
  if (
    typeof result !== 'object' ||
    result === null ||
    Object.keys(result).length !== 1 ||
    !('agentMd' in result) ||
    typeof result.agentMd !== 'string' ||
    !result.agentMd.trim() ||
    result.agentMd.length > MAX_GENERATED_AGENT_MD_CHARS
  ) {
    throw new PortalReadError('GENERATION_RESPONSE_INVALID', 502);
  }
  return result.agentMd;
}

/** Triggers a browser download of `text` as a UTF-8 Markdown file named `filename`. */
export function downloadTextFile(filename: string, text: string): void {
  triggerDownload(filename, 'text/markdown;charset=utf-8', text);
}

/** Formats a server field error into an actionable plain-English sentence for the owner. */
export function fieldMessage(problem: { field: string; code: string }): string {
  if (problem.code === 'TEXT_INVALID') {
    return `${problem.field} isn't valid text: it holds control characters or broken Unicode.`;
  }
  if (problem.code === 'FILE_TOO_LARGE') {
    return `${problem.field} exceeds the 256 KiB limit for an .agent.md file.`;
  }
  return AGENT_FIELD_MESSAGES[problem.code] ?? problem.code;
}
