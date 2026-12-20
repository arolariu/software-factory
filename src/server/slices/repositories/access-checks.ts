import type { Requester } from '../../../shared/core/types.js';
import type {
  ConnectionItemDto,
  ConnectionsDto,
} from '../../../shared/slices/repositories/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { domainOperation, markActiveDomainFailure } from '../../core/telemetry/domain.js';
import { recordSafeFailure } from '../../core/telemetry/errors.js';
import { RECENT_ACCESS_CHECK_MS } from './constants.js';
import type { BoundRepositoryAccess as RepositoryAccess } from './types.js';

/** Minimum interval (4 minutes) before a bulk access check re-verifies a connection. */
export const recentCheck = RECENT_ACCESS_CHECK_MS;

/** Dependencies injected into {@link createAccessChecks}. */
export interface AccessCheckPorts {
  connections(requester: Requester): ConnectionsDto;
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

/**
 * Creates the single-flight repository access verifier backing `POST /api/access-checks`,
 * routing `connection_access` state updates through injected `identity` ports.
 */
export function createAccessChecks(
  ports: AccessCheckPorts,
): (requester: Requester, connectionId: string | null) => Promise<ConnectionsDto> {
  const { now = Date.now, onError = logUnexpected } = ports;
  const inFlight = new Map<string, Promise<void>>();

  function due(requester: Requester, items: ConnectionItemDto[]) {
    const at = now();
    return items
      .filter(({ id, access, state }) => {
        if (access === 'denied' || state === 'removing') return false;
        const checkedAt = ports.checkedAt(id, requester);
        return checkedAt === null || at < checkedAt || at - checkedAt >= RECENT_ACCESS_CHECK_MS;
      })
      .map(({ id }) => id);
  }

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
          if (connection && error.code === 'ACCESS_DENIED') {
            ports.deny(id, requester, connection.generation);
          }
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
    const task = runCheck(id, requester).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, task);
    return task;
  }

  return async (requester, connectionId) => {
    const { items } = ports.connections(requester);
    if (connectionId !== null && !items.some(({ id }) => id === connectionId)) {
      throw new ApiFailure('NOT_FOUND');
    }
    const ids = connectionId === null ? due(requester, items) : [connectionId];
    await Promise.allSettled(ids.map((id) => check(id, requester)));
    return ports.connections(requester);
  };
}
