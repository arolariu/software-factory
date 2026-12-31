import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { informationOverride, informationSettings, type InformationOverrideDto,
  type InformationSettingsDto } from '../../../shared/slices/repository-information/configuration.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { groupId } from './inventory.js';
import type { WriteReceipt } from './publication.js';

interface Row extends WriteReceipt {
  sequence: number;
  fingerprint: string;
  head: string | null;
  state: 'staging' | 'sent' | 'confirmed' | 'failed';
  adopted: number;
  requestId: string;
  connectionId: string;
  generation: number;
  repositoryKey: string;
  scopeDigest: string | null;
  processingRevision: string | null;
}

interface Approval {
  ref: string;
  policy: number;
  expected: string;
  groups: readonly { directory: string; format: string }[];
  processingRevision?: string | null;
}

type Reservation = Omit<Row, 'sequence' | 'scopeDigest' | 'processingRevision'>;

export function receiptFingerprint(fingerprint: string, scopeDigest: string | null) {
  return scopeDigest === null ? fingerprint : sha256Hex(canonicalJson([fingerprint, scopeDigest]));
}

function approvals(db: SQLite.Database) {
  type Binding = [string, number, string, string, number];
  const binding = 'connection_id=? AND generation=? AND repository_key=? AND source_ref=? AND policy=?';
  const read = db.prepare<Binding, { group_digest: string; revision: string }>(
    `SELECT group_digest,revision FROM repository_information_scope WHERE ${binding} ORDER BY group_digest`);
  const remove = db.prepare<Binding>(`DELETE FROM repository_information_scope WHERE ${binding}`);
  const grant = db.prepare<[...Binding, string, string, string]>(`INSERT INTO repository_information_scope
    (connection_id,generation,repository_key,source_ref,policy,group_digest,revision,format) VALUES (?,?,?,?,?,?,?,?)`);
  const legacy = db.prepare<Binding>(`SELECT 1 FROM repository_information_scope WHERE ${binding} AND format IS NULL LIMIT 1`);
  const label = db.prepare<[string, ...Binding, string]>(`UPDATE repository_information_scope SET format=?
    WHERE ${binding} AND group_digest=? AND format IS NULL`);

  function scope(...key: Binding) {
    const rows = read.all(...key);
    const groups = rows.map(row => row.group_digest);
    const digest = sha256Hex(canonicalJson([key, rows]));
    return { groups, digest };
  }
  function scopeFor(id: string, generation: number, repositoryKey: string, ref: string, policy: number): readonly string[] {
    return scope(id, generation, repositoryKey, ref, policy).groups;
  }
  function replace(row: Reservation, approval: Approval) {
    const key: Binding = [row.connectionId, row.generation, row.repositoryKey, approval.ref, approval.policy];
    const current = scope(...key);
    if (current.digest !== approval.expected || !approval.groups.length) throw new ApiFailure('ACTION_UNAVAILABLE');
    const groups = new Map(approval.groups.map(group => [groupId(group), group.format]));
    if (current.groups.length === groups.size && current.groups.every(id => groups.has(id))) {
      if (legacy.get(...key)) for (const [id, format] of groups) label.run(format, ...key, id);
      return current.digest;
    }
    // A → B → A is a new decision: neither a cached stage nor an old review can revive the original A.
    remove.run(...key);
    const revision = randomUUID();
    for (const [id, format] of groups) grant.run(...key, id, revision, format);
    return scope(...key).digest;
  }
  return { scope, scopeFor, replace };
}

function configurationStore(db: SQLite.Database) {
  const narrow = db.prepare<[string, number, string, string]>(`DELETE FROM repository_information_scope
    WHERE connection_id=? AND generation=? AND repository_key=?
    AND (format IS NULL OR format NOT IN (SELECT value FROM json_each(?)))`);
  const defaults = db.prepare<[], { revision: number; settings: string }>(
    'SELECT revision,settings_json AS settings FROM repository_information_defaults WHERE singleton=1');
  const writeDefaults = db.prepare<[string]>(`INSERT INTO repository_information_defaults(singleton,revision,settings_json)
    VALUES (1,1,?) ON CONFLICT(singleton) DO UPDATE SET revision=revision+1,settings_json=excluded.settings_json`);
  const read = db.prepare<[string, number, string], {
    revision: number; override: string; processingRevision: string | null; queryRevision: string | null;
  }>(`SELECT revision,override_json AS override,processing_revision AS processingRevision,query_revision AS queryRevision
    FROM repository_information_configuration WHERE connection_id=? AND generation=? AND repository_key=?`);
  const write = db.prepare<[string, number, string, number, string, string | null, string | null]>(
    `INSERT INTO repository_information_configuration
      (connection_id,generation,repository_key,revision,override_json,processing_revision,query_revision) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(connection_id) DO UPDATE SET generation=excluded.generation,repository_key=excluded.repository_key,
      revision=excluded.revision,override_json=excluded.override_json,processing_revision=excluded.processing_revision,
      query_revision=excluded.query_revision`);
  const previous = db.prepare<[string], { fingerprint: string; state: string }>(
    'SELECT fingerprint,state FROM repository_information_requests WHERE request_id=?');
  const reserve = db.prepare<[string, string]>(
    "INSERT INTO repository_information_requests(request_id,fingerprint,state) VALUES (?,?,'reserved')");
  const finish = db.prepare<[string, string]>(
    "UPDATE repository_information_requests SET state=? WHERE request_id=? AND state='reserved'");
  return {
    defaults() {
      const row = defaults.get();
      if (!row) return;
      const settings: unknown = JSON.parse(row.settings);
      if (!Value.Check(informationSettings, settings)) throw new ApiFailure('ACTION_UNAVAILABLE');
      return { revision: row.revision, settings };
    },
    saveDefaults: (settings: InformationSettingsDto) => writeDefaults.run(canonicalJson(settings)),
    narrow(id: string, generation: number, key: string, formats: readonly string[]) {
      narrow.run(id, generation, key, canonicalJson(formats));
    },
    read(id: string, generation: number, key: string) {
      const row = read.get(id, generation, key);
      if (!row) return { revision: 0, override: {}, processingRevision: null, queryRevision: null };
      const override: unknown = JSON.parse(row.override);
      if (!Value.Check(informationOverride, override)) throw new ApiFailure('ACTION_UNAVAILABLE');
      return { ...row, override };
    },
    write(id: string, generation: number, key: string, revision: number, override: InformationOverrideDto,
      processing: string | null, query: string | null) {
      write.run(id, generation, key, revision, canonicalJson(override), processing, query);
    },
    begin(requestId: string, intent: unknown) {
      const fingerprint = sha256Hex(canonicalJson(intent));
      const prior = previous.get(requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
        if (prior.state !== 'confirmed') throw new ApiFailure('ACTION_UNAVAILABLE');
        return false;
      }
      reserve.run(requestId, fingerprint);
      return true;
    },
    finish: (requestId: string, success: boolean) => finish.run(success ? 'confirmed' : 'failed', requestId),
  };
}

export function informationStore(db: SQLite.Database) {
  const consent = approvals(db);
  const select = `SELECT sequence, connection_id AS connectionId, generation, request_id AS requestId,
    fingerprint, repository_key AS repositoryKey, source_commit AS source, parent, digest, marker,
    author_hash AS authorHash, state, head, adopted, scope_digest AS scopeDigest, processing_revision AS processingRevision
    FROM repository_information_operations`;
  const latest = db.prepare<[string, number], Row>(`${select} WHERE connection_id=? AND generation=?
    AND state='confirmed' ORDER BY sequence DESC LIMIT 1`);
  const previous = db.prepare<[string, number, string], Row>(`${select} WHERE connection_id=? AND generation=? AND request_id=?`);
  const pending = db.prepare<[string], Row>(`${select} WHERE repository_key=? AND state IN ('staging','sent')`);
  const published = db.prepare<[string]>('SELECT 1 FROM repository_information_operations WHERE repository_key=? AND state=\'confirmed\' LIMIT 1');
  const insert = db.prepare<Omit<Row, 'sequence'>>(`INSERT INTO repository_information_operations
    (connection_id,generation,request_id,fingerprint,repository_key,source_commit,parent,digest,marker,author_hash,state,head,adopted,scope_digest,processing_revision)
    VALUES (@connectionId,@generation,@requestId,@fingerprint,@repositoryKey,@source,@parent,@digest,@marker,@authorHash,@state,@head,@adopted,@scopeDigest,@processingRevision)`);
  const reserve = db.transaction((row: Reservation, approval: Approval) => {
    const scopeDigest = consent.replace(row, approval);
    const fingerprint = receiptFingerprint(row.fingerprint, scopeDigest);
    const sequence = Number(insert.run({ ...row, scopeDigest, fingerprint, processingRevision: approval.processingRevision ?? null }).lastInsertRowid);
    return { sequence, scopeDigest };
  });
  const dispatch = db.prepare<[string, number]>(`UPDATE repository_information_operations SET state='sent',digest=?,adopted=0
    WHERE sequence=? AND state='staging'`);
  const finish = db.prepare<[string | null, string, string | null, number]>(`UPDATE repository_information_operations
    SET head=?,state=?,digest=coalesce(?,digest)
    WHERE sequence=? AND state IN ('staging','sent')`);
  return {
    configuration: configurationStore(db),
    scope: consent.scope,
    scopeFor: consent.scopeFor,
    latest: (id: string, generation: number) => latest.get(id, generation),
    previous: (id: string, generation: number, request: string) => previous.get(id, generation, request),
    pending: (key: string) => pending.get(key),
    published: (key: string) => !!published.get(key),
    reserve: reserve.immediate,
    dispatch: (sequence: number, digest: string) => {
      if (!dispatch.run(digest, sequence).changes) throw new Error('UNVERIFIED');
    },
    finish: (sequence: number, head: string | null, verifiedDigest: string | null = null) =>
      finish.run(head, head ? 'confirmed' : 'failed', verifiedDigest, sequence),
  };
}
