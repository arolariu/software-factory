import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';

/**
 * Asserts that `requester` matches the singleton bound `management_owner` with a live, unrevoked
 * portal delegated grant for the active GitHub App registration.
 * @throws {ApiFailure} With `ACCESS_DENIED` (`403`) when `requester` is not the active owner.
 */
export function assertInstanceOwner(db: SQLite.Database, requester: Requester): void {
  const owner = db.prepare(`SELECT 1 FROM management_owner o JOIN identities i
    ON i.provider=o.provider AND i.issuer='portal:'||o.host AND i.subject=o.subject
    JOIN delegated_grants g ON g.identity_id=i.id AND g.purpose='portal' AND
      g.registration_binding=o.registration_id AND g.revoked_at IS NULL
    WHERE i.user_id=?`).get(requester.id);
  if (!owner) throw new ApiFailure('ACCESS_DENIED');
}
