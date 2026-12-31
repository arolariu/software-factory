import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { LocalConnectDto, LocalInspectionDto, LocalSelectionsDto } from '../../../shared/slices/repo-connectors/local-git.js';
import { PortalReadError, readPortal } from '../../shell/http/client.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';

const base = '/api/connectors/local';

async function post(path: string, body: object, signal: AbortSignal, valid?: () => boolean) {
  const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal);
  signal.throwIfAborted();
  if (valid && !valid()) throw new PortalReadError('NOT_FOUND', 404);
  const response = await tracedFetch(`${base}/${path}`, {
    method: 'POST', signal, headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await PortalReadError.from(response);
  return response;
}

export const listLocalSelections = (signal: AbortSignal) => readPortal<LocalSelectionsDto>(`${base}/selections`, signal);

export async function pickLocal(signal: AbortSignal): Promise<{ selectionId: string } | null> {
  const response = await post('pick', {}, signal);
  return response.status === 204 ? null : response.json();
}

export async function inspectLocal(selectionId: string, signal: AbortSignal, targetBranch?: string): Promise<LocalInspectionDto> {
  return (await post('inspect', { selectionId, targetBranch }, signal)).json();
}

export async function connectLocal(input: LocalConnectDto, signal: AbortSignal, valid?: () => boolean): Promise<{ connectionId: string }> {
  return (await post('connect', input, signal, valid)).json();
}

const problems: Record<string, string> = {
  LOCAL_GIT_NOT_ROOT: 'Choose the root folder of a Git repository, not a subfolder.',
  LOCAL_GIT_EMPTY: 'Create the first commit on a local branch, then choose the folder again.',
  LOCAL_GIT_UNSAFE: 'Choose an independent local repository outside factory storage.',
  LOCAL_GIT_UNAVAILABLE: 'Check Git and repository permissions on the factory host.',
  LOCAL_GIT_CHANGED: 'The folder or branch changed. Select the repository again.',
  LOCAL_GIT_DRIFT: 'The tracker has changed. Restore its verified history before reconnecting.',
  ARTIFACT_BRANCH_DRIFTED: 'Multiple artifact branches were found. Check the tracker before connecting.',
  LOCAL_GIT_CHECKED_OUT: 'Switch every worktree away from the artifact branch before connecting.',
  CONNECTION_ACCOUNT_CONFLICT: 'Select the original tracker for this owner. Use Reconnect for an existing connection.',
  NOT_FOUND: 'This selection expired. Register or choose the folder again.',
  AUTH_REQUIRED: 'Sign in again before selecting a repository.',
  ACCESS_DENIED: 'Only the factory owner can connect a local repository.',
};

export function localGitProblem(error: unknown): string {
  return (error instanceof PortalReadError && problems[error.code]) ||
    'Could not confirm the repository. Check Repositories before retrying.';
}
