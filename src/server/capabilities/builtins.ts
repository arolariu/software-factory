import { existsSync, lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgentMd, type AgentPhase } from '../../shared/agent-format.js';
import type { DeclaredTool, Role } from './mcp-format.js';
import { parseSkill } from './skill-format.js';

export interface BuiltInSkill {
  name: string;
  files: { path: string; text: string }[];
}

export interface BuiltInAgent {
  name: string;
  phase: AgentPhase;
  agentMd: string;
}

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

interface PackageSpec {
  packageName: string;
  agentName: string;
  phase: AgentPhase;
  skillNames: readonly string[];
}

const canonicalPackages: readonly PackageSpec[] = [
  { packageName: 'factory-planner', agentName: 'planner', phase: 'planning', skillNames: ['factory-planner'] },
  {
    packageName: 'factory-implementer',
    agentName: 'implementer',
    phase: 'implementation',
    skillNames: ['factory-implementer', 'factory-visual-evidence'],
  },
  { packageName: 'factory-reviewer', agentName: 'reviewer', phase: 'review', skillNames: ['factory-reviewer'] },
  { packageName: 'factory-merger', agentName: 'merger', phase: 'merging', skillNames: ['factory-merger'] },
];

const ignoredEntries = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '__MACOSX', '.git']);
const byPath = (a: { path: string }, b: { path: string }) => Number(a.path > b.path) - Number(a.path < b.path);
const normalizeLineEndings = (text: string) => text.replace(/\r\n/g, '\n');

export function resolveBuiltInAgentsRoot(rootDir?: string, moduleUrl: string | URL = import.meta.url): string {
  if (rootDir !== undefined) return resolve(rootDir);
  const compiledRoot = fileURLToPath(new URL('../../agents', moduleUrl));
  if (existsSync(compiledRoot)) return compiledRoot;
  return fileURLToPath(new URL('../../../agents', moduleUrl));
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

function collectSkillFiles(skillName: string, dirPath: string, prefix: string, out: { path: string; text: string }[]): void {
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

export function loadBuiltInAgentPackages(rootDir?: string): readonly BuiltInAgentPackage[] {
  const root = resolveBuiltInAgentsRoot(rootDir);
  return canonicalPackages.map((spec): BuiltInAgentPackage => {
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
      const skillDir = join(pluginDir, 'skills', skillName);
      assertRegularDirectory(skillDir, `skill ${skillName}`);
      const files: { path: string; text: string }[] = [];
      collectSkillFiles(skillName, skillDir, '', files);
      files.sort(byPath);
      const parsedSkill = parseSkill(files);
      if (parsedSkill.name !== skillName) {
        throw new Error(`Built-in skill name mismatch in ${skillDir}: expected ${skillName}, got ${parsedSkill.name}`);
      }
      skills.push({ name: skillName, files });
      for (const file of files) {
        if (file.path.startsWith('scripts/')) {
          scripts.push(join(skillDir, ...file.path.split('/')));
        }
      }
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

export const builtInAgentPackages: readonly BuiltInAgentPackage[] = loadBuiltInAgentPackages();
export const builtInAgents: readonly BuiltInAgent[] = builtInAgentPackages.map((pkg) => pkg.agent);
export const builtInSkills: readonly BuiltInSkill[] = builtInAgentPackages.flatMap((pkg) => pkg.skills);

// The factory's own tools for agents. A runner serves them and binds each call to its session's run and role. Until their schemas
// ship, they're declared tools.
export const builtInServer: { name: string; declaredTools: DeclaredTool[] } = {
  name: 'software-factory',
  declaredTools: [
    {
      name: 'get_run_context',
      description: 'Returns the parent issue and the approved plan summary. For implementers and reviewers, it also returns the ' +
        "piece's scope and acceptance checks. Everything comes back as data marked off from instructions.",
      roles: ['planner', 'implementer', 'reviewer'],
    },
    {
      name: 'submit_plan',
      description: 'Submits a plan revision, validated against the plan rules of team runs. Ends the turn.',
      roles: ['planner'],
    },
    {
      name: 'submit_review',
      description: 'Submits a verdict and findings for the head commit that was reviewed, validated against the review rules of ' +
        'team runs. Ends the turn.',
      roles: ['reviewer'],
    },
    { name: 'report_progress', description: 'Adds a short status line to the run view.', roles: ['implementer'] },
    {
      name: 'ask_requester',
      description: 'Asks the requester a question. The session waits for the answer.',
      roles: ['planner', 'implementer', 'reviewer'],
    },
    {
      name: 'report_finding',
      description: "Notes a problem outside the piece's scope as a suggestion for the requester. Capped per run.",
      roles: ['planner', 'implementer', 'reviewer'],
    },
  ],
};

// The software-factory tools each role can't work without. Every loadout includes them.
export const requiredTools: Record<Role, readonly string[]> = {
  planner: ['get_run_context', 'submit_plan'],
  implementer: ['get_run_context'],
  reviewer: ['get_run_context', 'submit_review'],
};
