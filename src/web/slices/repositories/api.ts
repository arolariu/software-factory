import type { Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { readOwner, readPortal, sendStore } from '../../shell/http/client.js';
import { supersedeGet } from '../../shell/http/shared-get.js';
import type { SessionReads } from '../../shell/session.js';
import { trackAction } from '../../shell/telemetry/actions.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';
import { readSettings } from '../settings/api.js';
import type { ArtifactBranchAction } from './types.js';

export const readRepositories = (session: SessionReads, signal: AbortSignal) =>
  readSettings(session, signal, 'repositories');

export const fetchConnections = (signal: AbortSignal, ctx?: Context) =>
  readPortal<ConnectionsDto>('/api/connections', signal, undefined, ctx);

export const disconnectRepositoryAction = (
  connectionId: string,
  signal: AbortSignal,
  review: {
    ownerId: string;
    isCurrent(): boolean;
    onConnections(items: ConnectionsDto['items']): void;
    afterDisconnect(): Promise<void>;
  },
) =>
  trackAction(
    'ui.action.repositories.disconnect',
    { 'ui.component': 'Repositories', 'connection.id': connectionId },
    async (ctx) => {
      // Revalidation must not join layout or provisioning reads started before consent.
      supersedeGet('/api/me');
      const owner = await readOwner(signal, ctx);
      if (signal.aborted || owner?.user.id !== review.ownerId || !review.isCurrent()) return false;
      supersedeGet('/api/connections');
      const { items } = await fetchConnections(signal, ctx);
      if (signal.aborted || !review.isCurrent()) return false;
      if (!Array.isArray(items)) throw new Error('Invalid repository list');
      review.onConnections(items);
      if (!review.isCurrent()) return false;
      const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, ctx);
      if (signal.aborted || !review.isCurrent()) return false;
      const result = await tracedFetch(`/api/connections/${encodeURIComponent(connectionId)}/authorization`, {
        method: 'DELETE', signal, headers: { 'X-CSRF-Token': csrfToken },
      }, ctx);
      if (!result.ok) throw new Error('Repository disconnect failed');
      await review.afterDisconnect();
      return true;
    },
  );

export function runArtifactBranchLifecycleAction(
  connectionId: string,
  action: ArtifactBranchAction,
  signal: AbortSignal,
  onConnections: (items: ConnectionsDto['items']) => void,
) {
  return trackAction(
    `ui.action.artifact_branch.${action}`,
    { 'ui.component': 'Repositories', 'connection.id': connectionId },
    async (ctx) => {
      try {
        await sendStore(`/api/connections/${encodeURIComponent(connectionId)}/artifacts/branch/${action}`, 'POST', undefined, signal, ctx);
      } finally {
        // The server can commit a drift diagnosis even when it rejects the operation.
        if (!signal.aborted) onConnections((await fetchConnections(signal, ctx)).items);
      }
    },
  );
}
