import { lstatSync, readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { parseAgentMd } from '../../../shared/slices/agents/format.js';
import type { AgentPhase } from '../../../shared/slices/agents/schemas.js';
import {
  loadBuiltInSkillFromPackage,
  resolveBuiltInSkillsRoot,
  type BuiltInSkill,
} from '../skills/module.js';
import { CANONICAL_BUILT_IN_AGENT_PACKAGES } from './constants.js';

/** Bundled factory-default `.agent.md` definition. */
export interface BuiltInAgent {
  name: string;
  phase: AgentPhase;
  agentMd: string;
}

/** Bundled Open Plugin package containing one phase agent, trust-boundary rules, skills, and helper scripts. */
export interface BuiltInAgentPackage {
  packageName: string;
  agentName: string;
  phase: AgentPhase;
  pluginDir: string;
  agentPath: string;
  rulesPath: string;
  agent: BuiltInAgent;
  skills: BuiltInSkill[];
  scripts: string[];
}

const normalizeLineEndings = (text: string) => text.replace(/\r\n/g, '\n');

/**
 * Resolves the bundled `agents/` directory from an explicit `rootDir`, compiled `dist/agents`,
 * or the repository root `agents/` directory across any `src/server/**` or `dist/server/**` module depth.
 */
export const resolveBuiltInAgentsRoot = resolveBuiltInSkillsRoot;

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

function assertRegularDirectory(dirPath: string, label: string): void {
  if (!statEntry(dirPath, label).isDirectory()) {
    throw new Error(`Expected directory for built-in ${label}: ${dirPath}`);
  }
}

function readRegularTextFile(filePath: string, label: string): string {
  if (!statEntry(filePath, label).isFile()) {
    throw new Error(`Expected regular file for built-in ${label}: ${filePath}`);
  }
  return normalizeLineEndings(readFileSync(filePath, 'utf8'));
}

/** Loads and validates all 4 bundled Open Plugin phase packages from `rootDir` (or default `agents/`). */
export function loadBuiltInAgentPackages(rootDir?: string): readonly BuiltInAgentPackage[] {
  const root = resolveBuiltInAgentsRoot(rootDir);
  return CANONICAL_BUILT_IN_AGENT_PACKAGES.map((spec): BuiltInAgentPackage => {
    const pluginDir = join(root, spec.packageName);
    assertRegularDirectory(pluginDir, `package ${spec.packageName}`);
    const copilotDir = join(pluginDir, 'com.github.copilot');
    assertRegularDirectory(copilotDir, `copilot directory for ${spec.packageName}`);
    const agentsDir = join(copilotDir, 'agents');
    assertRegularDirectory(agentsDir, `agents directory for ${spec.packageName}`);
    const rulesDir = join(copilotDir, 'rules');
    assertRegularDirectory(rulesDir, `rules directory for ${spec.packageName}`);
    const skillsRootDir = join(pluginDir, 'skills');
    assertRegularDirectory(skillsRootDir, `skills directory for ${spec.packageName}`);
    const agentPath = join(agentsDir, `${spec.agentName}.agent.md`);
    const rulesPath = join(rulesDir, 'trust-boundaries.md');
    const agentMd = readRegularTextFile(agentPath, `agent ${spec.agentName}`);
    readRegularTextFile(rulesPath, `rules for ${spec.packageName}`);

    const parsedAgent = parseAgentMd(agentMd);
    if (parsedAgent.name !== spec.agentName) {
      throw new Error(`Built-in agent name mismatch in ${agentPath}: expected ${spec.agentName}, got ${parsedAgent.name}`);
    }
    if (parsedAgent.phase !== spec.phase) {
      throw new Error(`Built-in agent phase mismatch in ${agentPath}: expected ${spec.phase}, got ${parsedAgent.phase}`);
    }

    const skills: BuiltInSkill[] = [];
    const scripts: string[] = [];
    for (const skillName of spec.skillNames) {
      const loaded = loadBuiltInSkillFromPackage(pluginDir, skillName);
      skills.push(loaded.skill);
      scripts.push(...loaded.scripts);
    }

    return {
      packageName: spec.packageName,
      agentName: spec.agentName,
      phase: spec.phase,
      pluginDir,
      agentPath,
      rulesPath,
      agent: { name: spec.agentName, phase: spec.phase, agentMd },
      skills,
      scripts,
    };
  });
}

/** Loaded canonical Open Plugin packages (`planner`, `implementer`, `reviewer`, `merger`). */
export const builtInAgentPackages: readonly BuiltInAgentPackage[] = loadBuiltInAgentPackages();

/** Canonical factory-default `.agent.md` definitions extracted from {@link builtInAgentPackages}. */
export const builtInAgents: readonly BuiltInAgent[] = builtInAgentPackages.map((pkg) => pkg.agent);
