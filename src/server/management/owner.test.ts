import SQLite from 'better-sqlite3';
import { expect, it } from 'vitest';
import { migrate } from '../persistence/migrations.js';
import { assertInstanceOwner } from './owner.js';

it('accepts only the bound instance owner with a live portal grant', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db);
    db.exec(`INSERT INTO users VALUES ('owner'), ('guest');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES
        ('owner-id','owner','github','portal:github.com','42'), ('guest-id','guest','github','portal:github.com','43');
      INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref) VALUES
        ('owner-grant','owner','owner-id','github.com','portal','app','ref'), ('guest-grant','guest','guest-id','github.com','portal','app','ref');
      INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
    expect(() => assertInstanceOwner(db, { id: 'owner' })).not.toThrow();
    expect(() => assertInstanceOwner(db, { id: 'guest' })).toThrow('ACCESS_DENIED');
    db.exec("UPDATE delegated_grants SET revoked_at=1 WHERE id='owner-grant'");
    expect(() => assertInstanceOwner(db, { id: 'owner' })).toThrow('ACCESS_DENIED');
  } finally {
    db.close();
  }
});
