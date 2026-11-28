import type SQLite from 'better-sqlite3';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';

export function assertInstanceOwner(db: SQLite.Database, requester: Requester): void {
  const owner = db.prepare(`SELECT 1 FROM management_owner o JOIN identities i
    ON i.provider=o.provider AND i.issuer='portal:'||o.host AND i.subject=o.subject
    JOIN delegated_grants g ON g.identity_id=i.id AND g.purpose='portal' AND
      g.registration_binding=o.registration_id AND g.revoked_at IS NULL
    WHERE i.user_id=?`).get(requester.id);
  if (!owner) throw new ApiFailure('ACCESS_DENIED');
}
