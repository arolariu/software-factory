import type { ApiDto } from '../../shared/api/schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { RepositoryAccess } from './provider.js';

type Connection = ApiDto<'connections'>['items'][number];

// A connection checked this recently isn't checked again unless it's named.
export const recentCheck = 5 * 60_000;

export interface AccessCheckPorts {
  connections(requester: Requester): ApiDto<'connections'>;
  resolve(id: string, requester: Requester): RepositoryAccess | undefined;
  checkedAt(id: string, requester: Requester): number | null;
  verify(connection: RepositoryAccess, requester: Requester): Promise<void>;
  deny(id: string, requester: Requester, generation: number): void;
  recordVerification(id: string, requester: Requester, generation: number): void;
  now?: () => number;
}

export function createAccessChecks(ports: AccessCheckPorts):
  (requester: Requester, connectionId: string | null) => Promise<ApiDto<'connections'>> {
  const { now = Date.now } = ports;

  function due(requester: Requester, items: Connection[]) {
    const at = now();
    return items.filter(({ id, access, state }) => {
      if (access === 'denied' || state === 'removing') return false;
      const checkedAt = ports.checkedAt(id, requester);
      // A check recorded after now (the clock moved back) is due, as readGrant counts it unverified.
      return checkedAt === null || at < checkedAt || at - checkedAt >= recentCheck;
    }).map(({ id }) => id);
  }

  // Records the outcome against the generation the check resolved. Any failure but a denial leaves the connection as it was.
  async function check(id: string, requester: Requester) {
    const connection = ports.resolve(id, requester);
    if (!connection) return;
    try {
      await ports.verify(connection, requester);
    } catch (error) {
      if (error instanceof ApiFailure && error.code === 'ACCESS_DENIED') ports.deny(id, requester, connection.generation);
      return;
    }
    ports.recordVerification(id, requester, connection.generation);
  }

  return async (requester, connectionId) => {
    const { items } = ports.connections(requester);
    if (connectionId !== null && !items.some(({ id }) => id === connectionId)) throw new ApiFailure('NOT_FOUND');
    const ids = connectionId === null ? due(requester, items) : [connectionId];
    await Promise.allSettled(ids.map((id) => check(id, requester)));
    return ports.connections(requester);
  };
}
