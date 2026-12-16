import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type SQLite from 'better-sqlite3';
import { lockDataDirectory } from '../../core/persistence/instance-lock.js';
import { hasCurrentSchema } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import { createGitHubDeviceFlow, githubDeviceApproval } from '../identity/device-flow.js';
import { createRegistry, type Registration } from '../identity/github-hosts.js';
import { createIdentitySessionPort, type IdentitySessionPort } from '../identity/module.js';
import { createOAuthTransport } from '../identity/oauth.js';
import {
  CANDIDATE_GITHUB_CLIENT_ID_PATTERN,
  DEVICE_SLOW_DOWN_BACKOFF_MS,
  FACTORY_DATABASE_FILENAME,
  GITHUB_DOTCOM_HOST,
} from './constants.js';
import { createSetupStore, managementOrigin } from './setup.js';

type Approve = (registration: Registration, showCode: (code: string) => void) => Promise<string>;

async function approveGitHubAccount(registration: Registration, showCode: (code: string) => void) {
  const device = createGitHubDeviceFlow();
  const flow = await device.start(registration.clientId);
  showCode(flow.userCode);
  let interval = flow.intervalMs;
  while (Date.now() + interval < flow.expiresAt) {
    await wait(interval);
    if (Date.now() >= flow.expiresAt) break;
    const result = await device.poll(registration.clientId, flow.deviceCode);
    if (result.kind === 'authorized') {
      return (await createOAuthTransport().verifyIdentity(registration, result.tokens, null))
        .subject;
    }
    if (result.kind === 'denied') throw new Error('GitHub denied replacement authorization.');
    if (result.kind === 'expired') break;
    if (result.kind === 'slow_down') interval += DEVICE_SLOW_DOWN_BACKOFF_MS;
  }
  throw new Error('Replacement approval expired.');
}

function registration(clientId: string) {
  return createRegistry([
    { hostname: GITHUB_DOTCOM_HOST, label: 'GitHub', deviceClientId: clientId },
  ]).registration(GITHUB_DOTCOM_HOST, 'portal');
}

/**
 * Rebinds `management_owner` on a stopped Factory data directory to a replacement GitHub App
 * Client ID after interactive device-flow proof by the existing owner, revoking bound sessions
 * through `identity`'s synchronous `IdentitySessionPort` inside the shared SQLite transaction.
 */
export async function rebindManagedOwner(
  dataDir: string,
  origin: string,
  currentId: string | undefined,
  candidateId: string | undefined,
  interactive: boolean,
  show: (message: string) => void,
  approve: Approve = approveGitHubAccount,
  createSessions: (db: SQLite.Database) => IdentitySessionPort = createIdentitySessionPort,
) {
  if (!interactive) throw new Error('Owner rebind requires an interactive operator terminal.');
  managementOrigin(origin);
  if (
    !currentId ||
    !candidateId ||
    candidateId === currentId ||
    !CANDIDATE_GITHUB_CLIENT_ID_PATTERN.test(candidateId)
  ) {
    throw new Error('Supply the current and a different replacement public GitHub App Client ID.');
  }
  const file = join(dataDir, FACTORY_DATABASE_FILENAME);
  if (!existsSync(file)) throw new Error('Use an existing, stopped Factory data directory.');
  const release = lockDataDirectory(dataDir);
  let opened: ReturnType<typeof openDatabase> | undefined;
  try {
    const db = openDatabase(file);
    opened = db;
    if (!hasCurrentSchema(db)) throw new Error('Migrate the Factory database before rebinding.');
    const sessions = createSessions(db);
    const owner = createSetupStore(db, Date.now, sessions).owner();
    if (
      !owner ||
      owner.host !== GITHUB_DOTCOM_HOST ||
      owner.registrationId !== registration(currentId).binding
    ) {
      throw new Error('The current GitHub App must match the existing owner registration.');
    }
    const candidate = registration(candidateId);
    const subject = await approve(candidate, (code) =>
      show(`Open ${githubDeviceApproval} and enter ${code}.`),
    );
    if (subject !== owner.subject) {
      throw new Error('The replacement GitHub App was not approved by the existing owner.');
    }
    db.transaction(() => {
      const applied = db
        .prepare(`UPDATE management_owner SET registration_id=?
        WHERE singleton=1 AND provider=? AND host=? AND subject=? AND registration_id=?`)
        .run(candidate.binding, owner.provider, owner.host, owner.subject, owner.registrationId);
      if (applied.changes !== 1) {
        throw new Error('The Factory owner changed while waiting for GitHub approval.');
      }
      const anonymousFlowSessionHashes = db
        .prepare<[string], string>(
          `SELECT session_hash FROM management_flows
           WHERE state IN ('pending','ready') AND json_extract(context,'$.host')=?`,
        )
        .pluck()
        .all(owner.host);
      sessions.revokeSessionsForRebind(owner.registrationId, anonymousFlowSessionHashes);
      // Leave provisional credential references for the normal expiry sweep.
      db.prepare(
        `UPDATE management_flows SET expires_at=0 WHERE state IN ('pending','ready') AND json_extract(context,'$.host')=?`,
      ).run(owner.host);
      db.prepare(`INSERT INTO management_audit (actor,action,occurred_at)
        SELECT user_id,'GITHUB_OWNER_REBOUND',? FROM identities WHERE provider=? AND issuer=? AND subject=?`).run(
        Date.now(),
        owner.provider,
        `portal:${owner.host}`,
        owner.subject,
      );
    }).immediate();
  } finally {
    try {
      opened?.close();
    } finally {
      release();
    }
  }
}
