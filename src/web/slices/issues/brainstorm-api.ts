import { context } from '@opentelemetry/api';
import type {
  BrainstormAcceptedDto, BrainstormCommandDto, BrainstormDetailDto, BrainstormLibraryDto,
  BrainstormHistoryDto, BrainstormOptionsDto, BrainstormRecoveryDto, BrainstormSummaryDto,
  BrainstormWorkspaceDto, StartBrainstormDto,
} from '../../../shared/slices/issues/brainstorm.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { NANO_AIU_PER_CREDIT } from '../../shell/constants.js';
import { PortalReadError, readPortal } from '../../shell/http/client.js';
import type { Status } from '../../shell/ui/status-families.js';
import { fetchCsrfToken } from './api.js';

const root = (id: string) => `/api/connections/${encodeURIComponent(id)}/issues/brainstorms`;
const room = (id: string, key: string) => `${root(id)}/${encodeURIComponent(key)}`;

export type BoardCommandOutcome = 'accepted' | 'rejected' | 'uncertain';

export function commandRejected(problem: unknown) {
  return problem instanceof PortalReadError && problem.status < 500 && problem.status !== 408 && problem.status !== 429;
}

export function supportsBrainstorm(connection: ConnectionItemDto) {
  return connection.provider === 'local_git' || (connection.provider === 'github' && connection.host === 'github.com');
}

export const brainstormRepositoryHint = 'Choose a GitHub.com or Classic Git repository to brainstorm.';

const lowEfforts = ['none', 'minimal', 'low'];

export function suggestBrainstormModel(models: BrainstormOptionsDto['models']) {
  let selected = models[0];
  let best = Infinity;
  let effortIndex = lowEfforts.length;
  for (const model of models) {
    const price = model.tokenPricing;
    if (price?.inputPrice == null || price.outputPrice == null) continue;
    // Peers read the shared brief and draft, then produce comparatively short responses.
    const units = price.unit === 'nano_aiu' ? NANO_AIU_PER_CREDIT : 1;
    const cost = (4 * price.inputPrice + price.outputPrice) / (price.batchSize * units);
    const supported = lowEfforts.findIndex(e => model.reasoning.includes(e));
    const rank = supported < 0 ? lowEfforts.length : supported;
    if (cost < best || (cost === best && rank < effortIndex)) {
      selected = model;
      best = cost;
      effortIndex = rank;
    }
  }
  return { id: selected?.id ?? '', effort: lowEfforts[effortIndex] ?? '', priced: Number.isFinite(best) };
}

async function post<T>(url: string, input: object, signal: AbortSignal) {
  const ctx = context.active();
  const csrfToken = await fetchCsrfToken(signal, ctx);
  signal.throwIfAborted();
  return readPortal<T>(url, signal, {
    method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }, ctx);
}

export const brainstormOptions = (id: string, signal: AbortSignal) =>
  post<BrainstormOptionsDto>(`${root(id)}/options`, {}, signal);
export const startBrainstorm = (id: string, input: StartBrainstormDto, signal: AbortSignal) =>
  post<BrainstormAcceptedDto>(root(id), input, signal);
export const sendBrainstormCommand = (id: string, key: string, input: BrainstormCommandDto, signal: AbortSignal) =>
  post<BrainstormAcceptedDto>(`${room(id, key)}/commands`, input, signal);
export const readRecovery = (id: string, key: string, signal: AbortSignal) =>
  post<BrainstormRecoveryDto>(`${room(id, key)}/recovery`, {}, signal);
export const readRounds = (id: string, key: string, before: number | null, signal: AbortSignal) =>
  readPortal<BrainstormHistoryDto>(`${room(id, key)}/rounds${before ? `?before=${before}` : ''}`, signal);

export function readLibrary(repo: string | null, state: BrainstormSummaryDto['state'] | null, cursor: string | null, signal: AbortSignal) {
  const query = new URLSearchParams();
  if (repo) query.set('repo', repo);
  if (state) query.set('state', state);
  if (cursor) query.set('cursor', cursor);
  return readPortal<BrainstormLibraryDto>(`/api/brainstorms${query.size ? `?${query}` : ''}`, signal);
}

export async function readWorkspace(key: string, signal: AbortSignal): Promise<BrainstormWorkspaceDto> {
  const result = await readPortal<BrainstormWorkspaceDto>(`/api/brainstorms/${encodeURIComponent(key)}`, signal);
  if (result.board.id !== key) throw new Error('Invalid brainstorm identity');
  if (result.board.nextCursor === null) return result;
  return { ...result, board: await readBoard(result.connectionId, key, signal, result.board) };
}

export async function readBoard(id: string, key: string, signal: AbortSignal, previous: BrainstormDetailDto) {
  const posts = [...previous.posts];
  let cursor = previous.nextCursor ?? previous.sequence;
  let page: BrainstormDetailDto;
  do {
    page = await readPortal<BrainstormDetailDto>(`${room(id, key)}?afterSeq=${cursor}`, signal);
    if (page.id !== key || page.sequence < cursor || (page.nextCursor !== null && page.nextCursor <= cursor)) {
      throw new Error('Invalid board cursor');
    }
    posts.push(...page.posts.filter(post => post.sequence > cursor));
    cursor = page.nextCursor ?? 0;
  } while (cursor);
  return { ...page, posts };
}

export function watchBoard(id: string, key: string, afterSeq: number, onChange: () => Promise<void>,
  signal: AbortSignal, onPolling: () => void, onReadFailure: (problem: unknown) => void) {
  let poll: ReturnType<typeof setInterval> | undefined;
  let source: EventSource | undefined;
  function refresh() {
    void onChange().catch(problem => {
      // EventSource has already advanced its cursor, but the view has not.
      onReadFailure(problem);
      fallback();
    });
  }
  function fallback() {
    source?.close();
    if (signal.aborted || poll) return;
    onPolling();
    poll = setInterval(refresh, 5_000);
  }
  if (typeof EventSource === 'function') {
    source = new EventSource(`${room(id, key)}/stream?afterSeq=${afterSeq}`);
    source.addEventListener('message', refresh);
    source.addEventListener('error', fallback);
  } else fallback();
  function close() {
    signal.removeEventListener('abort', close);
    source?.removeEventListener('message', refresh);
    source?.removeEventListener('error', fallback);
    source?.close();
    clearInterval(poll);
  }
  signal.addEventListener('abort', close, { once: true });
  return close;
}

export const boardStatuses: Record<BrainstormSummaryDto['state'], Status> = {
  discussing: { family: 'working', label: 'Discussing' },
  ready: { family: 'decision', label: 'Review consensus' },
  paused: { family: 'action', label: 'Paused' },
  publishing: { family: 'working', label: 'Creating work item' },
  uncertain: { family: 'action', label: 'Check creation' },
  published: { family: 'done', label: 'Created' },
  archived: { family: 'stopped', label: 'Archived' },
};

export function boardProblem(code?: string, source?: 'github-publication' | 'repository'): string {
  if (code === 'INVALID_REQUEST' && source === 'github-publication') {
    return 'GitHub rejected the issue. Check the title, description and labels, then use Refine to correct the draft before approving again.';
  }
  switch (code) {
    case 'COPILOT_REAUTH_REQUIRED': case 'DRAFT_AUTH':
      return 'Connect your Copilot account in Settings, then try again.';
    case 'CAPABILITY_UNAVAILABLE':
      return source === 'repository' ? brainstormRepositoryHint : 'Check your Copilot account and model availability, then try again.';
    case 'MODELS_UNAVAILABLE': case 'INVALID_REQUEST':
      return 'Check the selected Copilot models and reasoning effort, then try again.';
    case 'DRAFT_QUOTA': case 'DRAFT_RATE_LIMIT': case 'RATE_LIMITED':
      return 'Check your Copilot quota and try again later.';
    case 'BRAINSTORM_BUSY': return 'Not enough agents are available. Some may still be running or restarting. Try again shortly.';
    case 'BRAINSTORM_CHANGED': case 'BRAINSTORM_NO_CONSENSUS':
      return 'The discussion changed. Review the latest version before continuing.';
    case 'BRAINSTORM_CONTEXT_FULL':
      return 'The discussion is too long to include every instruction. Archive it and start with a shorter brief.';
    case 'BRAINSTORM_ROUND_TIMEOUT': return 'The round reached its time limit. Completed steps are saved.';
    case 'BRAINSTORM_REPLY_TOO_LONG': return 'An agent exceeded the reply limit. No automatic retry was sent. Ask for a shorter answer or review the retry estimate.';
    case 'BRAINSTORM_REPLY_WITHHELD': return 'An agent reply was withheld because it may contain sensitive information. No automatic retry was sent. Review the discussion, then choose Continue one round.';
    case 'DRAFT_INVALID_INPUT': return 'Remove sensitive information or shorten the text before posting.';
    case 'DRAFT_NETWORK': return 'The connection to Copilot failed. Check your connection before retrying.';
    case 'DRAFT_TIMEOUT': return 'The round timed out. Check the discussion before continuing.';
    case 'DRAFT_INVALID_RESPONSE': return 'An agent returned an invalid response. Valid replies are saved. Check the incomplete step before continuing.';
    case 'DRAFT_CANCELLED': return 'The discussion was interrupted. Continue when ready.';
    case 'LOCAL_GIT_CHECKED_OUT': return 'Switch every worktree away from the artifact branch before approving again.';
    case 'PROVIDER_ERROR': return 'Check that the repository and provider are reachable, then try again.';
    case 'ISSUE_NOT_CREATED': return 'The local issue was not created. Review the work item and approve again, or archive the discussion.';
    case 'ISSUE_UPDATE_UNCERTAIN': return 'Creation is unconfirmed. Recheck the original issue instead of submitting again.';
    case 'ACCESS_UNVERIFIED': case 'ACCESS_DENIED': case 'NOT_FOUND': case 'AUTH_REQUIRED':
      return 'Open Settings to check your sign-in. Check access to the original repository in Repositories.';
    default: return 'The request could not be completed. Review the latest board and try again.';
  }
}
