import type { AgentTask, PullInfo } from './types.js';

type UnlinkedReason = 'no_pull_artifact' | 'pull_missing' | 'not_closing' | 'other_repository' | 'other_requester';

const copilotLogins = ['copilot', 'copilot-swe-agent', 'github-copilot', 'github-copilot-enterprise'];

/** Verifies whether a provider `AgentTask` and `PullInfo` belong to the expected issue and requester. */
export function linkEvidence(input: {
  task: AgentTask; pull: PullInfo | null; closing: readonly number[];
  expected: { issueNumber: number; repoId: string; requesterId: string };
}): { linked: true; pull: PullInfo } | { linked: false; reason: UnlinkedReason } {
  const { task, pull, closing, expected } = input;
  if (task.creatorId !== expected.requesterId) return { linked: false, reason: 'other_requester' };
  if (task.pullNumbers.length === 0) return { linked: false, reason: 'no_pull_artifact' };
  if (pull === null || !task.pullNumbers.includes(pull.number)) return { linked: false, reason: 'pull_missing' };
  if (pull.headRepoId !== expected.repoId) return { linked: false, reason: 'other_repository' };
  if (!closing.includes(expected.issueNumber)) return { linked: false, reason: 'not_closing' };
  return { linked: true, pull };
}

/** Returns `true` when `login` matches a known GitHub Copilot bot account. */
export function isCopilotLogin(login: string): boolean {
  return copilotLogins.includes(login.toLowerCase().replace(/\[bot\]$/, '').replace(/^app\//, ''));
}
