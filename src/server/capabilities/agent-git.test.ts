import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_GIT_BRANCH } from '../../shared/agent-format.js';
import { createAgentGitMirror } from './agent-git.js';

describe('agent-git', () => {
  it('commits agent definitions on the software-factory/agents branch and deletes cleanly', { timeout: 15_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-agent-git-'));
    try {
      const mirror = createAgentGitMirror(dir);
      expect(mirror.branch).toBe(AGENT_GIT_BRANCH);

      const first = mirror.writeFile('agents/defaults/planner.agent.md', '---\nname: planner\n---\n', 'Seed planner');
      expect(first.branch).toBe(AGENT_GIT_BRANCH);
      expect(first.path).toBe('agents/defaults/planner.agent.md');
      expect(first.commitSha).toMatch(/^[0-9a-f]{40}$/);

      // Writing identical content does not create an empty commit and returns the same HEAD SHA.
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

      // Deleting a non-existent file returns null cleanly.
      expect(mirror.deleteFile('agents/security-auditor.agent.md', 'Delete again')).toBeNull();

      // Re-opening an existing repo on another branch switches back cleanly and supports batch commits + no-op batches.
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
