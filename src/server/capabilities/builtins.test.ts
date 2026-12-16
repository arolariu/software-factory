import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAgentMd } from '../../shared/slices/agents/format.js';
import { migrate } from '../persistence/migrations.js';
import { createAgentStore } from '../slices/agents/module.js';
import { assertInstanceOwner } from '../slices/settings/module.js';
import { createSkillStore, parseSkill } from '../slices/skills/module.js';
import {
  builtInAgentPackages,
  builtInAgents,
  builtInServer,
  builtInSkills,
  loadBuiltInAgentPackages,
  requiredTools,
  resolveBuiltInAgentsRoot,
} from './builtins.js';

const owner = { id: 'owner' };
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function copyCommittedAgents(): string {
  const dir = makeTempDir('factory-builtins-');
  cpSync(resolveBuiltInAgentsRoot(), dir, { recursive: true });
  return dir;
}

function createSymlinkOrJunction(target: string, linkPath: string, targetIsDir = false): void {
  try {
    symlinkSync(target, linkPath, targetIsDir ? 'dir' : 'file');
  } catch (error) {
    // On Windows without Developer Mode, file symlinks require elevation; directory junctions do not and still report isSymbolicLink().
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      const junctionTarget = targetIsDir ? target : makeTempDir('factory-symlink-target-');
      symlinkSync(junctionTarget, linkPath, 'junction');
      return;
    }
    throw error;
  }
}

function setupDb(): SQLite.Database {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
    INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
  return db;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('builtins disk-backed package loader', () => {
  it('loads all 4 standalone Open Plugin packages from disk with valid agents, 5 skills, rules, and scripts', () => {
    expect(builtInAgentPackages.map((pkg) => pkg.packageName)).toEqual([
      'factory-planner',
      'factory-implementer',
      'factory-reviewer',
      'factory-merger',
    ]);
    expect(builtInAgents.map((agent) => [agent.name, agent.phase])).toEqual([
      ['planner', 'planning'],
      ['implementer', 'implementation'],
      ['reviewer', 'review'],
      ['merger', 'merging'],
    ]);
    expect(builtInSkills.map((skill) => skill.name)).toEqual([
      'factory-planner',
      'factory-implementer',
      'factory-visual-evidence',
      'factory-reviewer',
      'factory-merger',
    ]);

    const expectedScripts: Record<string, string> = {
      'factory-planner': 'scripts/validate-plan.mjs',
      'factory-implementer': 'scripts/check-scope.mjs',
      'factory-visual-evidence': 'scripts/stage-evidence.mjs',
      'factory-reviewer': 'scripts/validate-verdict.mjs',
      'factory-merger': 'scripts/check-merge-state.mjs',
    };

    for (const pkg of builtInAgentPackages) {
      expect(existsSync(pkg.pluginDir)).toBe(true);
      expect(existsSync(pkg.agentPath)).toBe(true);
      expect(existsSync(pkg.rulesPath)).toBe(true);
      expect(pkg.agent.agentMd).not.toContain('\r\n');
      const parsedAgent = parseAgentMd(pkg.agent.agentMd);
      expect(parsedAgent.name).toBe(pkg.agentName);
      expect(parsedAgent.phase).toBe(pkg.phase);
      expect(parsedAgent.model).toBeNull();
      expect(parsedAgent.tools).toEqual([]);
      expect(parsedAgent.hiddenCharacters).toBe(0);
      const frontmatterBlock = pkg.agent.agentMd.split('\n---\n')[0] ?? '';
      expect(frontmatterBlock).not.toMatch(/^model:/m);
      expect(frontmatterBlock).not.toMatch(/^tools:/m);
      expect(pkg.scripts.length).toBe(pkg.skills.length);
      for (const scriptPath of pkg.scripts) {
        expect(existsSync(scriptPath)).toBe(true);
      }
    }

    for (const skill of builtInSkills) {
      const parsed = parseSkill(skill.files);
      expect(parsed.name).toBe(skill.name);
      expect(parsed.hiddenCharacters).toBe(0);
      expect(skill.files.map((file) => file.path)).toEqual(['SKILL.md', expectedScripts[skill.name]!]);
      for (const file of skill.files) {
        expect(file.text).not.toContain('\r\n');
      }
    }

    expect(builtInServer.name).toBe('software-factory');
    expect(builtInServer.declaredTools.map((tool) => tool.name)).toContain('ask_owner');
    expect(builtInServer.declaredTools.map((tool) => tool.name)).toContain('submit_plan');
    expect(builtInServer.declaredTools.map((tool) => tool.name)).toContain('submit_review');
    expect(requiredTools.planner).toContain('get_run_context');
    expect(requiredTools.implementer).toContain('get_run_context');
    expect(requiredTools.reviewer).toContain('get_run_context');
  });

  it('resolves explicit rootDir, compiled dist/agents layout, and repo agents fallback', () => {
    const custom = makeTempDir('factory-root-resolve-');
    expect(resolveBuiltInAgentsRoot(custom)).toBe(resolve(custom));
    expect(basename(resolveBuiltInAgentsRoot())).toBe('agents');

    const distLayout = makeTempDir('factory-dist-layout-');
    const fakeBuiltinsJs = join(distLayout, 'dist', 'server', 'capabilities', 'builtins.js');
    mkdirSync(join(distLayout, 'dist', 'server', 'capabilities'), { recursive: true });
    const moduleUrl = pathToFileURL(fakeBuiltinsJs).href;

    // Without dist/agents, falls back to ../../../agents (<root>/agents).
    expect(resolveBuiltInAgentsRoot(undefined, moduleUrl)).toBe(join(distLayout, 'agents'));

    // With dist/agents present, resolves ../../agents (<root>/dist/agents).
    mkdirSync(join(distLayout, 'dist', 'agents'), { recursive: true });
    expect(resolveBuiltInAgentsRoot(undefined, moduleUrl)).toBe(join(distLayout, 'dist', 'agents'));
  });

  it('ignores OS clutter and normalizes CRLF to LF when loading from a custom rootDir', () => {
    const root = copyCommittedAgents();
    const plannerSkillDir = join(root, 'factory-planner', 'skills', 'factory-planner');
    writeFileSync(join(plannerSkillDir, '.DS_Store'), 'junk');
    writeFileSync(join(plannerSkillDir, 'Thumbs.db'), 'junk');
    writeFileSync(join(plannerSkillDir, 'desktop.ini'), 'junk');
    mkdirSync(join(plannerSkillDir, '__MACOSX'), { recursive: true });
    writeFileSync(join(plannerSkillDir, '__MACOSX', 'shadow.txt'), 'junk');
    writeFileSync(join(plannerSkillDir, 'scripts', '.DS_Store'), 'junk');

    // Rewrite agent and SKILL.md with CRLF line endings to verify OS-independent hashing.
    const plannerAgentPath = join(root, 'factory-planner', 'com.github.copilot', 'agents', 'planner.agent.md');
    const plannerSkillMdPath = join(plannerSkillDir, 'SKILL.md');
    writeFileSync(plannerAgentPath, readFileSync(plannerAgentPath, 'utf8').replace(/\r?\n/g, '\r\n'));
    writeFileSync(plannerSkillMdPath, readFileSync(plannerSkillMdPath, 'utf8').replace(/\r?\n/g, '\r\n'));

    const loaded = loadBuiltInAgentPackages(root);
    const plannerPkg = loaded[0]!;
    expect(plannerPkg.agent.agentMd).toBe(builtInAgentPackages[0]!.agent.agentMd);
    expect(plannerPkg.skills[0]!.files.map((file) => file.path)).toEqual(['SKILL.md', 'scripts/validate-plan.mjs']);
    expect(parseSkill(plannerPkg.skills[0]!.files).contentHash)
      .toBe(parseSkill(builtInAgentPackages[0]!.skills[0]!.files).contentHash);
  });

  it('rejects missing required package files, symlinks, and agent/skill metadata mismatches', () => {
    // Missing planner.agent.md
    const missingAgentRoot = copyCommittedAgents();
    unlinkSync(join(missingAgentRoot, 'factory-planner', 'com.github.copilot', 'agents', 'planner.agent.md'));
    expect(() => loadBuiltInAgentPackages(missingAgentRoot)).toThrow(/planner\.agent\.md/);

    // Missing trust-boundaries.md
    const missingRulesRoot = copyCommittedAgents();
    unlinkSync(join(missingRulesRoot, 'factory-reviewer', 'com.github.copilot', 'rules', 'trust-boundaries.md'));
    expect(() => loadBuiltInAgentPackages(missingRulesRoot)).toThrow(/trust-boundaries\.md/);

    // Missing skill directory
    const missingSkillRoot = copyCommittedAgents();
    rmSync(join(missingSkillRoot, 'factory-implementer', 'skills', 'factory-visual-evidence'), { recursive: true, force: true });
    expect(() => loadBuiltInAgentPackages(missingSkillRoot)).toThrow(/factory-visual-evidence/);

    // Non-directory where skill directory is expected
    const fileAsSkillDirRoot = copyCommittedAgents();
    const visualDir = join(fileAsSkillDirRoot, 'factory-implementer', 'skills', 'factory-visual-evidence');
    rmSync(visualDir, { recursive: true, force: true });
    writeFileSync(visualDir, 'not a dir');
    expect(() => loadBuiltInAgentPackages(fileAsSkillDirRoot)).toThrow(/directory/i);

    // Non-file where agent file is expected
    const dirAsAgentRoot = copyCommittedAgents();
    const agentFile = join(dirAsAgentRoot, 'factory-planner', 'com.github.copilot', 'agents', 'planner.agent.md');
    unlinkSync(agentFile);
    mkdirSync(agentFile);
    expect(() => loadBuiltInAgentPackages(dirAsAgentRoot)).toThrow(/regular file/i);

    // Symlinked entry inside skill directory
    const symlinkScriptRoot = copyCommittedAgents();
    const targetScript = join(symlinkScriptRoot, 'factory-planner', 'skills', 'factory-planner', 'scripts', 'validate-plan.mjs');
    const symlinkPath = join(symlinkScriptRoot, 'factory-planner', 'skills', 'factory-planner', 'scripts', 'linked-entry.mjs');
    createSymlinkOrJunction(targetScript, symlinkPath);
    expect(() => loadBuiltInAgentPackages(symlinkScriptRoot)).toThrow(/symlink/i);

    // Symlinked skill directory
    const symlinkSkillDirRoot = copyCommittedAgents();
    const originalMergerSkill = join(symlinkSkillDirRoot, 'factory-merger', 'skills', 'factory-merger');
    const relocatedMergerSkill = makeTempDir('factory-relocated-skill-');
    cpSync(originalMergerSkill, relocatedMergerSkill, { recursive: true });
    rmSync(originalMergerSkill, { recursive: true, force: true });
    createSymlinkOrJunction(relocatedMergerSkill, originalMergerSkill, true);
    expect(() => loadBuiltInAgentPackages(symlinkSkillDirRoot)).toThrow(/symlink/i);

    // Symlinked agent file (or directory junction at agentPath)
    const symlinkAgentRoot = copyCommittedAgents();
    const agentPath = join(symlinkAgentRoot, 'factory-merger', 'com.github.copilot', 'agents', 'merger.agent.md');
    const targetAgent = join(symlinkAgentRoot, 'factory-planner', 'com.github.copilot', 'agents', 'planner.agent.md');
    unlinkSync(agentPath);
    createSymlinkOrJunction(targetAgent, agentPath);
    expect(() => loadBuiltInAgentPackages(symlinkAgentRoot)).toThrow(/symlink/i);

    // Agent name mismatch
    const wrongAgentNameRoot = copyCommittedAgents();
    const plannerPath = join(wrongAgentNameRoot, 'factory-planner', 'com.github.copilot', 'agents', 'planner.agent.md');
    writeFileSync(plannerPath, readFileSync(plannerPath, 'utf8').replace('name: planner', 'name: other-agent'));
    expect(() => loadBuiltInAgentPackages(wrongAgentNameRoot)).toThrow(/name mismatch/i);

    // Agent phase mismatch
    const wrongAgentPhaseRoot = copyCommittedAgents();
    const reviewerPath = join(wrongAgentPhaseRoot, 'factory-reviewer', 'com.github.copilot', 'agents', 'reviewer.agent.md');
    writeFileSync(reviewerPath, readFileSync(reviewerPath, 'utf8').replace('phase: review', 'phase: planning'));
    expect(() => loadBuiltInAgentPackages(wrongAgentPhaseRoot)).toThrow(/phase mismatch/i);

    // Skill name mismatch
    const wrongSkillNameRoot = copyCommittedAgents();
    const mergerSkillMd = join(wrongSkillNameRoot, 'factory-merger', 'skills', 'factory-merger', 'SKILL.md');
    writeFileSync(mergerSkillMd, readFileSync(mergerSkillMd, 'utf8').replace('name: factory-merger', 'name: wrong-merger'));
    expect(() => loadBuiltInAgentPackages(wrongSkillNameRoot)).toThrow(/skill name mismatch/i);
  });

  it('seeds all 5 built-in skills with their scripts into SkillStore and all 4 agents into AgentStore idempotently', () => {
    const db = setupDb();
    try {
      const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
      const skillStore = createSkillStore(db, { assertOwner, clock: () => 1_700_000_000_000 });
      const agentStore = createAgentStore(db, { assertOwner, clock: () => 1_700_000_000_000 });

      skillStore.seedBuiltIns(builtInSkills, 'rel-1');
      skillStore.seedBuiltIns(builtInSkills, 'rel-1');
      agentStore.seedBuiltIns(builtInAgents, 'rel-1');
      agentStore.seedBuiltIns(builtInAgents, 'rel-1');

      const seededSkills = skillStore.list(owner, {}).items;
      expect(seededSkills.map((skill) => [skill.name, skill.origin, skill.latestVersion, skill.sourceRelease])).toEqual([
        ['factory-implementer', 'builtin', 1, 'rel-1'],
        ['factory-merger', 'builtin', 1, 'rel-1'],
        ['factory-planner', 'builtin', 1, 'rel-1'],
        ['factory-reviewer', 'builtin', 1, 'rel-1'],
        ['factory-visual-evidence', 'builtin', 1, 'rel-1'],
      ]);

      const expectedScriptBySkill: Record<string, string> = {
        'factory-implementer': 'scripts/check-scope.mjs',
        'factory-merger': 'scripts/check-merge-state.mjs',
        'factory-planner': 'scripts/validate-plan.mjs',
        'factory-reviewer': 'scripts/validate-verdict.mjs',
        'factory-visual-evidence': 'scripts/stage-evidence.mjs',
      };
      for (const row of seededSkills) {
        const version = skillStore.readVersion(owner, row.id, 1);
        expect(version.files.map((file) => file.path)).toEqual(['SKILL.md', expectedScriptBySkill[row.name]!]);
      }

      const seededAgents = agentStore.list(owner).items;
      expect(seededAgents.map((agent) => [agent.name, agent.phase, agent.origin, agent.model, agent.latestVersion, agent.skills]))
        .toEqual([
          ['planner', 'planning', 'builtin', null, 1, ['factory-planner']],
          ['implementer', 'implementation', 'builtin', null, 1, ['factory-implementer', 'factory-visual-evidence']],
          ['reviewer', 'review', 'builtin', null, 1, ['factory-reviewer']],
          ['merger', 'merging', 'builtin', null, 1, ['factory-merger']],
        ]);
    } finally {
      db.close();
    }
  });
});
