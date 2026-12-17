import { existsSync, lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_BUILT_IN_SKILL_PACKAGES,
  IGNORED_BUILT_IN_SKILL_ENTRIES,
} from './constants.js';
import { parseSkill } from './format.js';

/** Bundled factory skill loaded from disk (`agents/<package>/skills/<name>/`). */
export interface BuiltInSkill {
  name: string;
  files: { path: string; text: string }[];
}

const ignoredEntries = new Set<string>(IGNORED_BUILT_IN_SKILL_ENTRIES);
const byPath = (a: { path: string }, b: { path: string }) => Number(a.path > b.path) - Number(a.path < b.path);
const normalizeLineEndings = (text: string) => text.replace(/\r\n/g, '\n');

/**
 * Resolves the bundled `agents/` directory from an explicit `rootDir`, compiled `dist/agents`,
 * or the repository root `agents/` directory across any `src/server/**` or `dist/server/**` module depth.
 */
export function resolveBuiltInSkillsRoot(rootDir?: string, moduleUrl: string | URL = import.meta.url): string {
  if (rootDir !== undefined) return resolve(rootDir);
  let dir = dirname(fileURLToPath(moduleUrl));
  while (basename(dir) !== 'server' && dirname(dir) !== dir) {
    dir = dirname(dir);
  }
  const tierRoot = dirname(dir);
  const compiledRoot = join(tierRoot, 'agents');
  if (existsSync(compiledRoot)) return compiledRoot;
  return resolve(tierRoot, '..', 'agents');
}

function statEntry(targetPath: string, label: string): Stats {
  let stat: Stats;
  try {
    stat = lstatSync(targetPath);
  } catch {
    throw new Error(`Missing built-in ${label}: ${targetPath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Symlink is not allowed in built-in ${label}: ${targetPath}`);
  }
  return stat;
}

function collectSkillFiles(
  skillName: string,
  dirPath: string,
  prefix: string,
  out: { path: string; text: string }[],
): void {
  for (const entry of readdirSync(dirPath)) {
    if (ignoredEntries.has(entry)) continue;
    const fullPath = join(dirPath, entry);
    const relativePath = prefix ? `${prefix}/${entry}` : entry;
    const stat = statEntry(fullPath, `skill ${skillName}`);
    if (stat.isDirectory()) {
      collectSkillFiles(skillName, fullPath, relativePath, out);
    } else {
      out.push({ path: relativePath, text: normalizeLineEndings(readFileSync(fullPath, 'utf8')) });
    }
  }
}

/**
 * Loads and validates one bundled skill directory (`<pluginDir>/skills/<skillName>`), returning
 * the normalized {@link BuiltInSkill} and any `scripts/*` filesystem paths.
 */
export function loadBuiltInSkillFromPackage(
  pluginDir: string,
  skillName: string,
): { skill: BuiltInSkill; scripts: string[] } {
  const skillDir = join(pluginDir, 'skills', skillName);
  if (!statEntry(skillDir, `skill ${skillName}`).isDirectory()) {
    throw new Error(`Expected directory for built-in skill ${skillName}: ${skillDir}`);
  }
  const files: { path: string; text: string }[] = [];
  collectSkillFiles(skillName, skillDir, '', files);
  files.sort(byPath);
  const parsedSkill = parseSkill(files);
  if (parsedSkill.name !== skillName) {
    throw new Error(`Built-in skill name mismatch in ${skillDir}: expected ${skillName}, got ${parsedSkill.name}`);
  }
  const scripts: string[] = [];
  for (const file of files) {
    if (file.path.startsWith('scripts/')) {
      scripts.push(join(skillDir, ...file.path.split('/')));
    }
  }
  return { skill: { name: skillName, files }, scripts };
}

/** Loads and validates all canonical built-in skills from `rootDir` (or the default bundled `agents/` directory). */
export function loadBuiltInSkills(rootDir?: string): readonly BuiltInSkill[] {
  const root = resolveBuiltInSkillsRoot(rootDir);
  const skills: BuiltInSkill[] = [];
  for (const pkg of CANONICAL_BUILT_IN_SKILL_PACKAGES) {
    const pluginDir = join(root, pkg.packageName);
    for (const skillName of pkg.skillNames) {
      skills.push(loadBuiltInSkillFromPackage(pluginDir, skillName).skill);
    }
  }
  return skills;
}

/** Canonical built-in skills bundled with this Software Factory release. */
export const builtInSkills: readonly BuiltInSkill[] = loadBuiltInSkills();
