import { isNode, LineCounter, parseDocument } from 'yaml';
import { readSkillFrontmatter } from '../../../shared/slices/skills/frontmatter.js';
import { isValidSkillName } from '../../../shared/slices/skills/skill-name.js';
import { fieldMessage } from './api.js';
import { SKILL_BUDGET_LIMITS } from './constants.js';

/** Skills read plain scalars as text; agents use typed YAML. Never expand aliases. */
export function readFrontmatter(text: string, kind: 'skill' | 'agent' = 'skill') {
  if (kind === 'skill') {
    const header = readSkillFrontmatter(text);
    return {
      body: header.bodyStart === null ? text : header.body,
      escapedHidden: header.ok ? header.escapedHidden : 0,
      problems: header.problems.map((problem) => `Line ${problem.line}: ${fieldMessage(problem)}`),
    };
  }
  const block = /^\uFEFF?---\r?\n([\s\S]*?)^(?:---|\.\.\.)\r?$/m.exec(text);
  const lines = new LineCounter();
  const doc = block?.index === 0
    ? parseDocument(block[1]!, {
      schema: 'core', lineCounter: lines, prettyErrors: false, uniqueKeys: true,
    }) : null;
  const field = (key: string) => {
    const value = doc?.get(key);
    return typeof value === 'string' ? value : '';
  };
  const line = (key: string) => {
    const node = doc?.get(key, true);
    return isNode(node) && node.range ? lines.linePos(node.range[0]).line + 1 : 2;
  };
  const name = field('name');
  const description = field('description');
  const problems: string[] = [];
  if (!doc) problems.push('Line 1: Enclose YAML frontmatter between two --- lines.');
  else if (doc.errors.length) {
    const at = lines.linePos(doc.errors[0]!.pos[0]).line + 1;
    problems.push(`Line ${at}: Check YAML syntax and duplicate keys.`);
  } else {
    if (!isValidSkillName(name)) problems.push(`Line ${line('name')}: Use a lowercase name with letters, digits and single hyphens (up to ${SKILL_BUDGET_LIMITS.name} characters).`);
    if (!description.trim() || description.length > SKILL_BUDGET_LIMITS.description) {
      problems.push(`Line ${line('description')}: Add a description of up to ${SKILL_BUDGET_LIMITS.description} characters.`);
    }
  }
  return { problems };
}
