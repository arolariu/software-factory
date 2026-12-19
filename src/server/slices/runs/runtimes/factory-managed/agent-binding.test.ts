import { existsSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { builtInAgentPackages, type BuiltInAgentPackage } from '../../../agents/module.js';
import { localPassKinds, type LocalPassKind } from '../../types.js';
import { buildPhaseSessionAgentConfig, resolvePhaseAgent } from './agent-binding.js';

describe('resolvePhaseAgent and buildPhaseSessionAgentConfig', () => {
  it('maps every LocalPassKind to its exact factory-bundled Open Plugin package, skills, and scripts', () => {
    const expected: Record<
      LocalPassKind,
      { packageName: string; agentName: string; skills: readonly string[]; scripts: readonly string[] }
    > = {
      planner_initial: {
        packageName: 'factory-planner',
        agentName: 'planner',
        skills: ['factory-planner'],
        scripts: ['validate-plan.mjs'],
      },
      planner_revise: {
        packageName: 'factory-planner',
        agentName: 'planner',
        skills: ['factory-planner'],
        scripts: ['validate-plan.mjs'],
      },
      planner_fix: {
        packageName: 'factory-planner',
        agentName: 'planner',
        skills: ['factory-planner'],
        scripts: ['validate-plan.mjs'],
      },
      planner_replan: {
        packageName: 'factory-planner',
        agentName: 'planner',
        skills: ['factory-planner'],
        scripts: ['validate-plan.mjs'],
      },
      implement_piece: {
        packageName: 'factory-implementer',
        agentName: 'implementer',
        skills: ['factory-implementer', 'factory-visual-evidence'],
        scripts: ['check-scope.mjs', 'stage-evidence.mjs'],
      },
      fix_piece: {
        packageName: 'factory-implementer',
        agentName: 'implementer',
        skills: ['factory-implementer', 'factory-visual-evidence'],
        scripts: ['check-scope.mjs', 'stage-evidence.mjs'],
      },
      fix_visual_evidence: {
        packageName: 'factory-implementer',
        agentName: 'implementer',
        skills: ['factory-implementer', 'factory-visual-evidence'],
        scripts: ['check-scope.mjs', 'stage-evidence.mjs'],
      },
      review_piece: {
        packageName: 'factory-reviewer',
        agentName: 'reviewer',
        skills: ['factory-reviewer'],
        scripts: ['validate-verdict.mjs'],
      },
      resolve_conflicts: {
        packageName: 'factory-merger',
        agentName: 'merger',
        skills: ['factory-merger'],
        scripts: ['check-merge-state.mjs'],
      },
    };

    expect(Object.keys(expected).sort()).toEqual([...localPassKinds].sort());

    for (const passKind of localPassKinds) {
      const resolved = resolvePhaseAgent(passKind);
      const spec = expected[passKind];

      expect(resolved.packageName).toBe(spec.packageName);
      expect(resolved.agentName).toBe(spec.agentName);
      expect(resolved.sdkAgentId).toBe(spec.agentName);
      expect(resolved.skills).toEqual(spec.skills);
      expect(resolved.scripts.map((s) => s.name)).toEqual(spec.scripts);

      expect(isAbsolute(resolved.pluginDir)).toBe(true);
      expect(existsSync(resolved.pluginDir)).toBe(true);
      expect(resolved.pluginDir).toBe(realpathSync(resolved.pluginDir));

      expect(isAbsolute(resolved.skillDir)).toBe(true);
      expect(existsSync(resolved.skillDir)).toBe(true);
      expect(resolved.skillDir).toBe(realpathSync(resolved.skillDir));

      expect(isAbsolute(resolved.rulesDir)).toBe(true);
      expect(existsSync(resolved.rulesDir)).toBe(true);
      expect(resolved.rulesDir).toBe(realpathSync(resolved.rulesDir));

      for (const script of resolved.scripts) {
        expect(isAbsolute(script.path)).toBe(true);
        expect(existsSync(script.path)).toBe(true);
        expect(script.path).toBe(realpathSync(script.path));
        expect(basename(script.path)).toBe(script.name);
        expect(script.path.startsWith(resolved.skillDir)).toBe(true);
      }

      expect(resolved.customAgent.name).toBe(spec.agentName);
      expect(resolved.customAgent.description.length).toBeGreaterThan(0);
      expect(resolved.customAgent.prompt.length).toBeGreaterThan(0);
      expect(resolved.customAgent.prompt).toContain('# Trust Boundaries');
      expect(resolved.customAgent.skills).toEqual(spec.skills);
    }
  });

  it('builds SDK session agent config compatible with Copilot SDK mode: empty', () => {
    const resolved = resolvePhaseAgent('implement_piece');
    const config = buildPhaseSessionAgentConfig(resolved);

    expect(config).toEqual({
      enableConfigDiscovery: false,
      enableSkills: true,
      pluginDirectories: [resolved.pluginDir],
      skillDirectories: [resolved.skillDir],
      agent: resolved.sdkAgentId,
      customAgents: [resolved.customAgent],
    });
  });

  it('gives a conflict turn the prepared-merge procedure rather than a standalone sync', () => {
    const { customAgent } = resolvePhaseAgent('resolve_conflicts');
    expect(customAgent.prompt.includes('MERGE_HEAD')).toBe(true);
    expect(customAgent.prompt.includes('--mode clean')).toBe(false);
    expect(customAgent.prompt.includes('ask_requester')).toBe(true);
  });

  it('resolves relative script paths and missing disk roots cleanly when given custom packages', () => {
    const plannerPkg = builtInAgentPackages.find((pkg) => pkg.packageName === 'factory-planner')!;
    const syntheticDir = resolve('nonexistent-synthetic-plugin-root', 'factory-planner');
    const customPkg: BuiltInAgentPackage = {
      ...plannerPkg,
      pluginDir: syntheticDir,
      rulesPath: resolve(syntheticDir, 'com.github.copilot', 'rules', 'trust-boundaries.md'),
      scripts: ['factory-planner/scripts/validate-plan.mjs'],
    };

    const resolved = resolvePhaseAgent('planner_initial', [customPkg]);
    expect(resolved.pluginDir).toBe(syntheticDir);
    expect(resolved.skillDir).toBe(resolve(syntheticDir, 'skills'));
    expect(resolved.rulesDir).toBe(resolve(syntheticDir, 'com.github.copilot', 'rules'));
    expect(resolved.scripts).toEqual([
      {
        name: 'validate-plan.mjs',
        path: resolve(syntheticDir, 'skills', 'factory-planner', 'scripts', 'validate-plan.mjs'),
      },
    ]);
    expect(resolved.customAgent.prompt).toContain('# Planner Agent');
    expect(resolved.customAgent.prompt).not.toContain('# Trust Boundaries');
  });

  it('throws a clear error when the required phase package is missing from custom packages', () => {
    const withoutMerger = builtInAgentPackages.filter((pkg) => pkg.packageName !== 'factory-merger');
    expect(() => resolvePhaseAgent('resolve_conflicts', withoutMerger)).toThrow(
      /factory-merger.*resolve_conflicts|resolve_conflicts.*factory-merger/,
    );
    expect(() => resolvePhaseAgent('review_piece', [])).toThrow(/factory-reviewer/);
  });
});
