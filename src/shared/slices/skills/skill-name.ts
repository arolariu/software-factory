import { MAX_SKILL_NAME_LENGTH, SKILL_NAME_PATTERN } from './constants.js';

export { SKILL_NAME_PATTERN };

/** Lowercase kebab-case pattern string shared by skill, agent, plugin, and MCP server names. */
export const skillNamePattern = SKILL_NAME_PATTERN;

/** Compiled regex matching {@link SKILL_NAME_PATTERN}. */
export const skillNameRegex = new RegExp(SKILL_NAME_PATTERN);

/** Returns `true` when `name` is `1..64` lowercase alphanumeric/single-hyphen characters. */
export function isValidSkillName(name: string): boolean {
  return name.length >= 1 && name.length <= MAX_SKILL_NAME_LENGTH && skillNameRegex.test(name);
}
