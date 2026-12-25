import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AGENT_GIT_BRANCH } from '../../../shared/slices/agents/constants.js';
import { createAgentGitMirror, GitUnavailableError, type AgentGitMirror } from './git-mirror.js';

describe('agent-git', () => {
  it('commits agent definitions on the software-factory/agents branch and deletes cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-agent-git-'));
    try {
      const mirror = createAgentGitMirror(dir);
      expect(mirror.branch).toBe(AGENT_GIT_BRANCH);

      const first = mirror.writeFile('agents/defaults/planner.agent.md', '---\nname: planner\n---\n', 'Seed planner');
      expect(first.branch).toBe(AGENT_GIT_BRANCH);
      expect(first.path).toBe('agents/defaults/planner.agent.md');
      expect(first.commitSha).toMatch(/^[0-9a-f]{40}$/);

      const same = mirror.writeFile('agents/defaults/planner.agent.md', '---\nname: planner\n---\n', 'No-op');
      expect(same.commitSha).toBe(first.commitSha);

      const second = mirror.writeFile('agents/security-auditor.agent.md', '---\nname: security-auditor\n---\nBody\n', 'Add security-auditor');
      expect(second.commitSha).not.toBe(first.commitSha);
      expect(existsSync(join(dir, 'agents', 'security-auditor.agent.md'))).toBe(true);

      const branchName = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
      expect(branchName).toBe(AGENT_GIT_BRANCH);

      const deletedSha = mirror.deleteFile('agents/security-auditor.agent.md', 'Delete security-auditor');
      expect(deletedSha).toMatch(/^[0-9a-f]{40}$/);
      expect(deletedSha).not.toBe(second.commitSha);
      expect(existsSync(join(dir, 'agents', 'security-auditor.agent.md'))).toBe(false);

      expect(mirror.deleteFile('agents/security-auditor.agent.md', 'Delete again')).toBeNull();

      execFileSync('git', ['checkout', '-B', 'other-branch'], { cwd: dir });
      const reopened = createAgentGitMirror(dir);
      const batchSha = reopened.writeBatch([
        { path: 'agents/ui-helper.agent.md', content: '---\nname: ui-helper\n---\n' },
        { path: 'agents/sql-helper.agent.md', content: '---\nname: sql-helper\n---\n' },
      ], 'Seed batch');
      expect(batchSha).toMatch(/^[0-9a-f]{40}$/);
      expect(reopened.writeBatch([
        { path: 'agents/ui-helper.agent.md', content: '---\nname: ui-helper\n---\n' },
      ], 'No-op batch')).toBe(batchSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A power failure can do that, or an app that quits. The next start does the same work again.
  it.each<[string, (dir: string) => void]>([
    ['the files were committed', (dir) => execFileSync('git', ['init', '-q', '-b', AGENT_GIT_BRANCH], { cwd: dir })],
    ['Git gave its locks back', (dir) => {
      execFileSync('git', ['init', '-q', '-b', AGENT_GIT_BRANCH], { cwd: dir });
      mkdirSync(dirname(join(dir, '.git', 'refs', 'heads', AGENT_GIT_BRANCH)), { recursive: true });
      for (const lock of ['index', 'HEAD', `refs/heads/${AGENT_GIT_BRANCH}`]) writeFileSync(join(dir, '.git', `${lock}.lock`), '');
    }],
    ['the repository was finished', (dir) => {
      mkdirSync(join(dir, '.git', 'refs'), { recursive: true });
      writeFileSync(join(dir, '.git', 'HEAD'), `ref: refs/heads/${AGENT_GIT_BRANCH}\n`);
      writeFileSync(join(dir, '.git', 'config.lock'), '');
    }],
  ])('goes on where it was cut off, before %s', (_when, leaveBehind) => {
    const files = [
      { path: 'agents/defaults/planner.agent.md', content: '---\nname: planner\n---\n' },
      { path: 'agents/defaults/tester.agent.md', content: '---\nname: tester\n---\n' },
    ];
    for (const write of [
      (mirror: AgentGitMirror) => mirror.writeBatch(files, 'Seed'),
      (mirror: AgentGitMirror) => mirror.writeFile(files[0]!.path, files[0]!.content, 'Seed').commitSha,
    ]) {
      const dir = mkdtempSync(join(tmpdir(), 'factory-agent-git-cut-'));
      try {
        mkdirSync(join(dir, 'agents', 'defaults'), { recursive: true });
        for (const { path, content } of files) writeFileSync(join(dir, path), content);
        leaveBehind(dir);
        const sha = write(createAgentGitMirror(dir));
        const saved = execFileSync('git', ['show', `${sha}:${files[0]!.path}`], { cwd: dir, encoding: 'utf8' });
        expect(saved).toBe(files[0]!.content);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('says so if Git is missing, and only then', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-agent-git-none-'));
    const write = () => createAgentGitMirror(dir).writeFile('agents/helper.agent.md', 'x', 'Add helper');
    try {
      vi.stubEnv('PATH', dir);
      expect(write).toThrow(GitUnavailableError);
      vi.unstubAllEnvs();
      // Git works, but this isn't its folder.
      mkdirSync(join(dir, '.git', 'objects', 'info'), { recursive: true });
      writeFileSync(join(dir, '.git', 'HEAD'), 'nonsense');
      expect(write).toThrow();
      expect(write).not.toThrow(GitUnavailableError);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe paths outside the agents namespace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-agent-git-bad-'));
    try {
      const mirror = createAgentGitMirror(dir);
      expect(() => mirror.writeFile('../escape.agent.md', 'x', 'bad')).toThrow(TypeError);
      expect(() => mirror.deleteFile('README.md', 'bad')).toThrow(TypeError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
