import Type from 'typebox';
import Value from 'typebox/value';
import {
  CloudTaskStatusResponse,
  type CloudTaskStatusDto,
  type RecordedCloudOutcomeDto,
} from '../../../shared/slices/tasks/schemas.js';
import { bearerHeaders } from '../../core/provider/http.js';
import { isGitHubName } from '../identity/github-hosts.js';
import { verifiedCloudSessionUrl } from './cloud-session-link.js';
import { CLOUD_STATUS_TIMEOUT_MS, GITHUB_AGENTS_API_VERSION } from './constants.js';

/** Target repository, owner, and session coordinates verified before querying GitHub cloud task status. */
export type CloudStatusTarget = {
  owner: string;
  repository: string;
  repositoryId: string;
  ownerId: string;
  sessionId: string;
  sessionUrl: string;
};

const githubId = Type.Object({ id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) });
const statusProof = Type.Object({
  id: Type.String(),
  html_url: Type.String(),
  creator_type: Type.Literal('user'),
  creator: githubId,
  owner: githubId,
  repository: githubId,
  state: CloudTaskStatusResponse.properties.state,
  sessions: Type.Optional(Type.Unknown()),
});
const sessionIdentifier = Type.Object({ id: Type.String() });
const sessionProof = Type.Object({
  task_id: Type.String(),
  user: githubId,
  owner: githubId,
  repository: githubId,
  usage: Type.Optional(Type.Unknown()),
  state: Type.Optional(Type.Unknown()),
  completed_at: Type.Optional(Type.Unknown()),
});
const usageProof = Type.Object({
  type: Type.Enum(['ai_credits', 'premium_requests']),
  amount: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
});

/** Verified terminal outcome and completion timestamp for a GitHub Copilot cloud task. */
export type CloudOutcome = RecordedCloudOutcomeDto & { terminalAt: number };

/** Combined status and optional terminal outcome evidence returned by {@link readCloudTaskEvidence}. */
export type CloudTaskEvidence = { status: CloudTaskStatusDto; outcome?: CloudOutcome };

const outcomes = new Map<string, CloudOutcome['state']>([
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['timed_out', 'failed'],
  ['cancelled', 'stopped'],
]);
const unavailable: CloudTaskEvidence = { status: { state: null } };
const pathSegment = (value: string) => isGitHubName(value) && value !== '.' && value !== '..';

function linkedSession(sessions: unknown, target: CloudStatusTarget) {
  if (!Array.isArray(sessions)) return undefined;
  const matches = sessions.filter(
    (session: unknown) => Value.Check(sessionIdentifier, session) && session.id === target.sessionId,
  );
  if (matches.length !== 1) return undefined;
  const session: unknown = matches[0];
  if (
    !Value.Check(sessionProof, session)
    || session.task_id !== target.sessionId
    || String(session.user.id) !== target.ownerId
    || String(session.owner.id) !== target.ownerId
    || String(session.repository.id) !== target.repositoryId
  ) {
    return undefined;
  }
  return session;
}

function terminalOutcome(
  state: CloudTaskStatusDto['state'],
  session: ReturnType<typeof linkedSession>,
): CloudOutcome | undefined {
  const mapped = outcomes.get(state ?? '');
  const timestamp = session?.completed_at;
  if (
    !mapped
    || session?.state !== state
    || typeof timestamp !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(timestamp)
  ) {
    return undefined;
  }
  const terminalAt = Date.parse(timestamp);
  const canonical = timestamp.length === 20 ? `${timestamp.slice(0, -1)}.000Z` : timestamp;
  if (!Number.isFinite(terminalAt) || new Date(terminalAt).toISOString() !== canonical) return undefined;
  return { state: mapped, terminalAt };
}

/**
 * Fetches `/agents/repos/:owner/:repo/tasks/:id` using a GitHub App user token (`ghu_`/`gho_`) and
 * returns verified status, usage, and terminal outcome evidence without importing transcripts.
 */
export async function readCloudTaskEvidence(
  target: CloudStatusTarget,
  token: string,
  fetcher: typeof fetch,
): Promise<CloudTaskEvidence> {
  if (
    !verifiedCloudSessionUrl(target.sessionId, target.sessionUrl)
    || !pathSegment(target.owner)
    || !pathSegment(target.repository)
    || !/^(?:ghu|gho)_[A-Za-z0-9_]+$/.test(token)
  ) {
    return unavailable;
  }
  const [owner, repo, id] = [target.owner, target.repository, target.sessionId].map(encodeURIComponent);
  try {
    const response = await fetcher(`https://api.github.com/agents/repos/${owner}/${repo}/tasks/${id}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(CLOUD_STATUS_TIMEOUT_MS),
      headers: {
        ...bearerHeaders(token),
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_AGENTS_API_VERSION,
      },
    });
    if (!response.ok) return unavailable;
    const body: unknown = await response.json();
    if (
      !Value.Check(statusProof, body)
      || body.id !== target.sessionId
      || body.html_url !== `https://github.com/${owner}/${repo}/copilot/tasks/${id}`
      || String(body.owner.id) !== target.ownerId
      || String(body.creator.id) !== target.ownerId
      || String(body.repository.id) !== target.repositoryId
    ) {
      return unavailable;
    }
    const session = linkedSession(body.sessions, target);
    const usage = session?.usage;
    const outcome = terminalOutcome(body.state, session);
    return {
      status: {
        state: body.state,
        ...(Value.Check(usageProof, usage) && { usage: { unit: usage.type, amount: usage.amount } }),
      },
      ...(outcome && { outcome }),
    };
  } catch {
    return unavailable;
  }
}
