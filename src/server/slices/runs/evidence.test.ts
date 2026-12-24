import { expect, it } from 'vitest';
import { isCopilotLogin, linkEvidence } from './evidence.js';
import type { AgentTask, PullInfo } from './types.js';

const task: AgentTask = {
  id: 'task-1', state: 'completed', createdAt: 0, updatedAt: 0, creatorId: '42', pullNumbers: [61],
  url: 'https://github.com/octo/app/copilot/tasks/task-1', usage: null, error: null,
};
const pull: PullInfo = {
  number: 61, url: 'https://github.com/octo/app/pull/61', headSha: 'abc123', headRef: 'copilot/page-cursor', headRepoId: '81',
  baseRef: 'main', state: 'open', merged: false, draft: true, authorLogin: 'Copilot',
};
const expected = { issueNumber: 57, repoId: '81', requesterId: '42' };

it('links the PR when the requester, repository and closing issue all match', () => {
  expect(linkEvidence({ task, pull, closing: [57], expected })).toEqual({ linked: true, pull });
});

it('refuses a task that another user created, before anything else', () => {
  expect(linkEvidence({ task: { ...task, creatorId: '43', pullNumbers: [] }, pull: null, closing: [], expected }))
    .toEqual({ linked: false, reason: 'other_requester' });
  expect(linkEvidence({ task: { ...task, creatorId: null }, pull, closing: [57], expected }))
    .toEqual({ linked: false, reason: 'other_requester' });
});

it('waits for the task to report a pull artifact', () => {
  expect(linkEvidence({ task: { ...task, pullNumbers: [] }, pull: null, closing: [], expected }))
    .toEqual({ linked: false, reason: 'no_pull_artifact' });
});

it('reports a PR that does not exist', () => {
  expect(linkEvidence({ task, pull: null, closing: [57], expected })).toEqual({ linked: false, reason: 'pull_missing' });
});

it("refuses a PR that is not one of the task's pull artifacts", () => {
  expect(linkEvidence({ task, pull: { ...pull, number: 99, url: 'https://github.com/octo/app/pull/99' }, closing: [57], expected }))
    .toEqual({ linked: false, reason: 'pull_missing' });
});

it("links a PR from any of the task's pull artifacts", () => {
  const second = { ...pull, number: 62, url: 'https://github.com/octo/app/pull/62' };
  expect(linkEvidence({ task: { ...task, pullNumbers: [61, 62] }, pull: second, closing: [57], expected }))
    .toEqual({ linked: true, pull: second });
});

it('refuses a PR whose head is in another repository', () => {
  expect(linkEvidence({ task, pull: { ...pull, headRepoId: '99' }, closing: [], expected }))
    .toEqual({ linked: false, reason: 'other_repository' });
});

it('never adopts a PR that does not close the sub-issue', () => {
  expect(linkEvidence({ task, pull, closing: [], expected })).toEqual({ linked: false, reason: 'not_closing' });
  expect(linkEvidence({ task, pull, closing: [7, 58], expected })).toEqual({ linked: false, reason: 'not_closing' });
});

it.each(['Copilot', 'copilot-swe-agent[bot]', 'app/copilot-swe-agent', 'GitHub-Copilot', 'github-copilot-enterprise', 'App/Copilot[bot]'])(
  'recognises the Copilot login %s', (login) => {
    expect(isCopilotLogin(login)).toBe(true);
  },
);

it.each(['octocat', 'copilot-swe-agent-helper', 'my-copilot', 'apps/copilot', 'github-app/copilot'])(
  'does not mistake %s for Copilot', (login) => {
    expect(isCopilotLogin(login)).toBe(false);
  },
);
