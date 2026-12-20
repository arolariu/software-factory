import type { IssuesSnapshotDto } from '../../../shared/slices/issues/schemas.js';
import type { PullRequestsResponseDto } from '../../../shared/slices/pull-requests/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type { RunsDto } from '../../../shared/slices/runs/schemas.js';
import { readPortal } from '../../shell/http/client.js';
import { resolveRead, type Outcome } from '../../shell/http/pending.js';
import type { WorkbenchView } from '../../shell/routing/routes.js';
import { readRuns } from '../runs/api.js';

export type Connection = ConnectionsDto['items'][number];
export type Snapshot = IssuesSnapshotDto | PullRequestsResponseDto;

export interface WorkbenchData {
  connections: Connection[];
  selected: Connection | undefined;
  signal: AbortSignal;
  runs?: Promise<Outcome<RunsDto>>;
  snapshot?: Promise<Outcome<Snapshot>>;
}

export function readSnapshot(id: string, kind: Exclude<WorkbenchView, 'runs'>, closed: boolean, signal: AbortSignal, cursor?: string) {
  const query = new URLSearchParams({ state: closed ? 'closed' : kind === 'issues' ? 'open' : 'active' });
  if (cursor) query.set('cursor', cursor);
  return readPortal<Snapshot>(`/api/connections/${encodeURIComponent(id)}/${kind}?${query}`, signal);
}

export async function readWorkbench(
  id: string | null, kind: WorkbenchView, closed: boolean, scope: string | null, signal: AbortSignal,
  known?: Connection[], probe?: AbortSignal,
): Promise<WorkbenchData> {
  const connections = known ?? (await readPortal<ConnectionsDto>('/api/connections', signal)).items;
  signal.throwIfAborted();
  const selected = id ? connections.find((repo) => repo.id === id)
    : connections.find((repo) => repo.repoId === scope) ?? connections[0];
  const data: WorkbenchData = { connections, selected, signal };
  if (selected?.state === 'connected') {
    const runsSignal = kind === 'runs' ? signal : probe;
    if (runsSignal) data.runs = resolveRead((s) => readRuns(selected.id, null, s), runsSignal);
    if (kind !== 'runs') data.snapshot = resolveRead((s) => readSnapshot(selected.id, kind, closed, s), signal);
  }
  return data;
}

export function workbenchSource(connectionId: string | null, kind: WorkbenchView = 'issues') {
  return { connectionId, kind, read: (...args: Parameters<typeof readWorkbench>) => readWorkbench(...args) };
}
