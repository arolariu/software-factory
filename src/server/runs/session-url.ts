import { verifiedCloudSessionUrl } from '../tasks/cloud-session-link.js';
import type { RunRecord, SessionRecord } from './types.js';

const githubRoot = 'https://github.com/';

// A run's session URL is verified only when it is exactly that session's URL: the cloud session form, or the agent task form
// in the run's repository, whose owner and name compare case-insensitively.
export function verifiedSessionUrl(run: Pick<RunRecord, 'repoOwner' | 'repoName'>,
  { sessionId, sessionUrl }: Pick<SessionRecord, 'sessionId' | 'sessionUrl'>): string | null {
  const cloud = verifiedCloudSessionUrl(sessionId, sessionUrl);
  if (cloud !== undefined) return cloud;
  if (!sessionId || !sessionUrl) return null;
  const task = `/copilot/tasks/${encodeURIComponent(sessionId)}`;
  const repository = `${encodeURIComponent(run.repoOwner)}/${encodeURIComponent(run.repoName)}`;
  return sessionUrl.startsWith(githubRoot) && sessionUrl.endsWith(task) &&
    sessionUrl.slice(githubRoot.length, -task.length).toLowerCase() === repository.toLowerCase() ? sessionUrl : null;
}
