import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseAgentMd } from '../../../../../shared/slices/agents/format.js';
import { builtInAgentPackages, type BuiltInAgentPackage } from '../../../agents/module.js';
import type { LocalPassKind } from '../../types.js';

export interface PhaseScript {
  name: string;
  path: string;
}

export interface PhaseCustomAgent {
  name: string;
  description: string;
  prompt: string;
  skills?: readonly string[];
}

export interface ResolvedPhaseAgent {
  packageName: string;
  agentName: string;
  sdkAgentId: string;
  pluginDir: string;
  skills: readonly string[];
  scripts: readonly PhaseScript[];
  customAgent: PhaseCustomAgent;
  skillDir: string;
  rulesDir: string;
}

/** Copilot SDK `session.create` configuration binding a factory-managed turn to its bundled phase agent and skills. */
export interface PhaseSessionAgentConfig {
  enableConfigDiscovery: false;
  enableSkills: true;
  pluginDirectories: readonly string[];
  skillDirectories: readonly string[];
  agent: string;
  customAgents: readonly PhaseCustomAgent[];
}

const PASS_KIND_TO_PACKAGE: Record<LocalPassKind, string> = {
  planner_initial: 'factory-planner',
  planner_revise: 'factory-planner',
  planner_fix: 'factory-planner',
  planner_replan: 'factory-planner',
  implement_piece: 'factory-implementer',
  fix_piece: 'factory-implementer',
  fix_visual_evidence: 'factory-implementer',
  review_piece: 'factory-reviewer',
  resolve_conflicts: 'factory-merger',
};

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function readOptionalText(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').trim();
  } catch {
    return null;
  }
}

/** Resolves the bundled factory Open Plugin agent package, skills, and scripts for `passKind`. */
export function resolvePhaseAgent(
  passKind: LocalPassKind,
  packages: readonly BuiltInAgentPackage[] = builtInAgentPackages,
): ResolvedPhaseAgent {
  const packageName = PASS_KIND_TO_PACKAGE[passKind];
  const pkg = packages.find((candidate) => candidate.packageName === packageName);
  if (!pkg) {
    throw new Error(`Missing built-in agent package "${packageName}" required for pass kind "${passKind}".`);
  }

  const parsed = parseAgentMd(pkg.agent.agentMd);
  const pluginDir = canonicalizePath(pkg.pluginDir);
  const skillDir = canonicalizePath(join(pluginDir, 'skills'));
  const rulesDir = canonicalizePath(dirname(pkg.rulesPath));

  const skills = pkg.skills.map((skill) => skill.name);
  const scripts: PhaseScript[] = pkg.scripts.map((entry) => {
    const resolvedPath = isAbsolute(entry)
      ? canonicalizePath(entry)
      : canonicalizePath(resolve(pluginDir, 'skills', entry));
    return { name: basename(resolvedPath), path: resolvedPath };
  });

  const body = parsed.body.trim();
  const rulesText = readOptionalText(pkg.rulesPath);
  const prompt = rulesText ? `${body}\n\n${rulesText}` : body;

  return {
    packageName: pkg.packageName,
    agentName: pkg.agentName,
    sdkAgentId: pkg.agentName,
    pluginDir,
    skills,
    scripts,
    customAgent: {
      name: pkg.agentName,
      description: parsed.description,
      prompt,
      skills,
    },
    skillDir,
    rulesDir,
  };
}

/**
 * Under @github/copilot-sdk@1.0.34 in mode:'empty', session.create validates `agent` against
 * `customAgents` (pluginDirectories alone fails with "Custom agent '<name>' not found", and
 * empty mode patches installedPlugins:[] after create). Supplying customAgents + skillDirectories
 * alongside pluginDirectories activates the phase agent and preloads its skills cleanly.
 */
export function buildPhaseSessionAgentConfig(resolved: ResolvedPhaseAgent): PhaseSessionAgentConfig {
  return {
    enableConfigDiscovery: false,
    enableSkills: true,
    pluginDirectories: [resolved.pluginDir],
    skillDirectories: [resolved.skillDir],
    agent: resolved.sdkAgentId,
    customAgents: [resolved.customAgent],
  };
}
