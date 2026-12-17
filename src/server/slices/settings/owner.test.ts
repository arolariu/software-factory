import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import SQLite from 'better-sqlite3';
import { expect, it } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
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

// The bound owner's identity with the given delegated_grants rows: (id, purpose, registration_binding, revoked_at).
function withOwnerGrants(grants: string): SQLite.Database {
  const db = openMigratedTestDb();
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,purpose,registration_binding,revoked_at,user_id,identity_id,host_id,credential_ref)
      SELECT column1,column2,column3,column4,'owner','owner-id','github.com','ref' FROM (VALUES ${grants});
    INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
  return db;
}

it('denies an owner whose only live grant isn\'t for the portal', () => {
  const db = withOwnerGrants("('portal-grant','portal','app',1), ('repo-grant','repository','app',NULL), ('copilot-grant','copilot','app',NULL)");
  try {
    expect(() => assertInstanceOwner(db, { id: 'owner' })).toThrow('ACCESS_DENIED');
    db.exec("UPDATE delegated_grants SET revoked_at=NULL WHERE id='portal-grant'");
    expect(() => assertInstanceOwner(db, { id: 'owner' })).not.toThrow();
  } finally {
    db.close();
  }
});

it('denies an owner whose only live portal grant belongs to the registration the instance was rebound from', () => {
  const db = withOwnerGrants("('stale-grant','portal','previous-app',NULL)");
  try {
    expect(() => assertInstanceOwner(db, { id: 'owner' })).toThrow('ACCESS_DENIED');
    db.exec("UPDATE management_owner SET registration_id='previous-app'");
    expect(() => assertInstanceOwner(db, { id: 'owner' })).not.toThrow();
  } finally {
    db.close();
  }
});
