import type { ApiDto } from '../../shared/api/schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { RepositoryAccess } from './provider.js';
import { domainOperation, markActiveDomainFailure } from '../telemetry/domain.js';
import { recordSafeFailure } from '../telemetry/errors.js';

type Connection = ApiDto<'connections'>['items'][number];

// A connection checked this recently isn't checked again unless it's named. Four minutes leaves a one-minute margin
// inside the 15-minute access window when tabs check every 10 minutes.
export const recentCheck = 4 * 60_000;

export interface AccessCheckPorts {
  connections(requester: Requester): ApiDto<'connections'>;
  resolve(id: string, requester: Requester): RepositoryAccess | undefined;
  checkedAt(id: string, requester: Requester): number | null;
  verify(connection: RepositoryAccess, requester: Requester): Promise<void>;
  deny(id: string, requester: Requester, generation: number): void;
  recordVerification(id: string, requester: Requester, generation: number): void;
  now?: () => number;
  onError?: (error: unknown, connectionId: string) => void;
}

const logUnexpected = (error: unknown, connectionId: string) => {
  recordSafeFailure(error, 'error', {
    'connection.id': connectionId,
    'error.code': 'REPOSITORY_ACCESS_CHECK_FAILED',
    'reason.code': 'REPOSITORY_ACCESS_CHECK_FAILED',
  });
};

export function createAccessChecks(ports: AccessCheckPorts):
  (requester: Requester, connectionId: string | null) => Promise<ApiDto<'connections'>> {
  const { now = Date.now, onError = logUnexpected } = ports;
  const inFlight = new Map<string, Promise<void>>();

  function due(requester: Requester, items: Connection[]) {
    const at = now();
    return items.filter(({ id, access, state }) => {
      if (access === 'denied' || state === 'removing') return false;
      const checkedAt = ports.checkedAt(id, requester);
      // A check recorded after now (the clock moved back) is due, as readGrant counts it unverified.
      return checkedAt === null || at < checkedAt || at - checkedAt >= recentCheck;
    }).map(({ id }) => id);
  }

  // Records the outcome against the generation the check resolved. Expected ApiFailure errors leave the connection as it was
  // (or deny it on ACCESS_DENIED); unexpected errors are logged and also leave it as it was.
  async function runCheck(id: string, requester: Requester) {
    return domainOperation('repo.access_check', { 'connection.id': id }, async () => {
      let connection: RepositoryAccess | undefined;
      try {
        connection = ports.resolve(id, requester);
        if (!connection) return;
        await ports.verify(connection, requester);
      } catch (error) {
        markActiveDomainFailure();
        if (error instanceof ApiFailure) {
          if (connection && error.code === 'ACCESS_DENIED') ports.deny(id, requester, connection.generation);
          return;
        }
        onError(error, id);
        return;
      }
      ports.recordVerification(id, requester, connection.generation);
    });
  }

  function check(id: string, requester: Requester) {
    const key = `${requester.id}\0${id}`;
    const running = inFlight.get(key);
    if (running) return running;
    const task = runCheck(id, requester).finally(() => { inFlight.delete(key); });
    inFlight.set(key, task);
    return task;
  }

  return async (requester, connectionId) => {
    const { items } = ports.connections(requester);
    if (connectionId !== null && !items.some(({ id }) => id === connectionId)) throw new ApiFailure('NOT_FOUND');
    const ids = connectionId === null ? due(requester, items) : [connectionId];
    await Promise.allSettled(ids.map((id) => check(id, requester)));
    return ports.connections(requester);
  };
}
