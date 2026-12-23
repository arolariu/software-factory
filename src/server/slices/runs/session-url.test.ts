import { expect, it } from 'vitest';
import { verifiedSessionUrl } from './session-url.js';

const run = { repoOwner: 'org', repoName: 'repo' };
const verified = (sessionId: string | null, sessionUrl: string | null) => verifiedSessionUrl(run, { sessionId, sessionUrl });

it("accepts the cloud session's own URL", () => {
  expect(verified('session-1', 'https://github.com/copilot/tasks/session-1')).toBe('https://github.com/copilot/tasks/session-1');
});

it("accepts the task URL in the run's repository, whose owner and name compare case-insensitively", () => {
  for (const url of ['https://github.com/org/repo/copilot/tasks/task-1', 'https://github.com/ORG/Repo/copilot/tasks/task-1']) {
    expect(verified('task-1', url)).toBe(url);
  }
});

it('rejects another repository, another session, extra path segments and missing values', () => {
  const rejected = [
    ['task-1', 'https://github.com/org/other/copilot/tasks/task-1'],
    ['task-1', 'https://github.com/other/repo/copilot/tasks/task-1'],
    ['task-2', 'https://github.com/org/repo/copilot/tasks/task-1'],
    ['session-2', 'https://github.com/copilot/tasks/session-1'],
    ['task-1', 'https://github.com/org/repo/pull/61/copilot/tasks/task-1'],
    ['task-1', 'https://github.com/org/repo/copilot/tasks/task-1/logs'],
    ['session-1', 'https://github.com/copilot/tasks/session-1/'],
    ['invalid/id', 'https://github.com/copilot/tasks/invalid%2Fid'],
    ['task-1', 'https://example.com/org/repo/copilot/tasks/task-1'],
    ['task-1', 'http://github.com/org/repo/copilot/tasks/task-1'],
    ['task-1', null],
    [null, 'https://github.com/copilot/tasks/task-1'],
    [null, null],
  ] as const;
  for (const [sessionId, url] of rejected) expect(verified(sessionId, url)).toBeNull();
});
