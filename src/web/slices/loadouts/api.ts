import type { RolePreview } from '../../../shared/slices/loadouts/schemas.js';
import { LOADOUT_FIELD_MESSAGES, LOADOUT_PROBLEM_TEMPLATES } from './constants.js';

/** Display names of the skills, plugins, and tools sent per role in a `PUT /api/copilot/default-loadouts` request. */
export type LoadoutNames = Readonly<
  Record<
    string,
    {
      skills: readonly (string | undefined)[];
      plugins?: readonly (string | undefined)[];
      tools: readonly (string | undefined)[];
    }
  >
>;

/** Subject category referenced by a resolved loadout preview problem code. */
export type LoadoutProblemSubject = 'skill' | 'plugin' | 'server' | 'tool' | 'secret';

function entrySubject(
  role: string,
  kind: 'skills' | 'plugins' | 'tools',
  index: number,
  names: LoadoutNames | undefined,
): string {
  const name = names?.[role]?.[kind]?.[index] ?? `${kind.slice(0, -1)} ${index + 1}`;
  return `${role.charAt(0).toUpperCase()}${role.slice(1)} · ${name}`;
}

/** Formats a default-loadout save validation field problem into an actionable sentence naming its role and entry. */
export function fieldMessage(
  problem: { field: string; code: string },
  sent: { roles?: LoadoutNames } = {},
): string {
  const lacking = /^roles\.([a-z]+)\.tools$/.exec(problem.field);
  if (lacking !== null) return `${problem.code.toLowerCase()} is required for ${lacking[1]}.`;

  const entry = /^roles\.([a-z]+)\.(skills|plugins|tools)\[(\d+)\]$/.exec(problem.field);
  if (entry !== null) {
    const place = entrySubject(
      entry[1]!,
      entry[2] as 'skills' | 'plugins' | 'tools',
      Number(entry[3]),
      sent.roles,
    );
    const message = LOADOUT_FIELD_MESSAGES[problem.code] ?? problem.code;
    return `${place}: ${message}`;
  }

  return LOADOUT_FIELD_MESSAGES[problem.code] ?? problem.code;
}

/** Formats a resolved {@link RolePreview} blocking problem into its subject category and owner-facing sentence. */
export function formatLoadoutProblem(
  problem: RolePreview['problems'][number],
): { about: LoadoutProblemSubject; sentence: string } {
  const template = LOADOUT_PROBLEM_TEMPLATES[problem.code];
  return {
    about: template.about,
    sentence: `${template.prefix}${problem.subject}${template.suffix}`,
  };
}
