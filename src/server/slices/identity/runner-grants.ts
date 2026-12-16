import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { RUNNER_COPILOT_GRANT_PURPOSE } from './constants.js';
import { withVaultCompensation, type CredentialVault } from './credentials.js';
import type { Tokens } from './types.js';

/** Lifecycle state of a BYOC runner's dedicated GitHub Copilot credential grant. */
export type RunnerCopilotGrantState = 'active' | 'needs_reauth' | 'revoked';

/** Input required to stage a vault-backed Copilot grant upsert for a BYOC runner. */
export interface RunnerCopilotGrantUpsertInput {
  runnerId: string;
  userId: string;
  identityId: string;
  hostId: string;
  registrationBinding: string;
  tokens: Tokens;
}

/** Staged runner Copilot grant upsert supporting transactional SQLite commit and rollback compensation. */
export interface PreparedGrantUpsert {
  applyInTransaction(at?: number): void;
  cleanupAfterCommit(): void;
  compensate(): void;
}

/** Staged runner Copilot grant revocation supporting transactional SQLite update and post-commit vault deletion. */
export interface PreparedGrantRevoke {
  priorTokens: Tokens | null;
  applyInTransaction(at?: number): void;
  cleanupAfterCommit(): void;
}

/** Hydrated active BYOC runner Copilot grant and decrypted token bundle. */
export interface ActiveRunnerGrant {
  grantId: string;
  userId: string;
  identityId: string;
  hostId: string;
  registrationBinding: string;
  state: 'active';
  tokens: Tokens;
}

/** Persistence port managing `runner_copilot_grants` and paired vault entries. */
export interface RunnerCopilotGrantStore {
  getState(runnerId: string): RunnerCopilotGrantState | null;
  listStatesForUser(userId: string): Map<string, RunnerCopilotGrantState>;
  prepareUpsert(input: RunnerCopilotGrantUpsertInput): PreparedGrantUpsert;
  prepareRevoke(runnerId: string): PreparedGrantRevoke;
  readGrant(runnerId: string): ActiveRunnerGrant | null;
  replaceTokens(runnerId: string, expectedGrantId: string, tokens: Tokens): boolean;
  markNeedsReauth(runnerId: string, expectedGrantId: string): void;
}

interface ActiveGrantRow {
  id: string;
  runner_id: string;
  user_id: string;
  identity_id: string;
  host_id: string;
  registration_binding: string;
  credential_ref: string | null;
}

const copilotGrantBinding = (
  userId: string,
  hostId: string,
  identityId: string,
  registrationBinding: string,
  grantId: string,
) =>
  JSON.stringify([
    userId,
    RUNNER_COPILOT_GRANT_PURPOSE,
    hostId,
    identityId,
    registrationBinding,
    grantId,
  ]);

/** Creates the `runner_copilot_grants` store enforcing vault-first write discipline and rollback compensation. */
export function createRunnerCopilotGrantStore(
  db: SQLite.Database,
  vault: CredentialVault,
  now: () => number = Date.now,
): RunnerCopilotGrantStore {
  const selectStateByRunner = db.prepare<[string], { state: RunnerCopilotGrantState }>(
    'SELECT state FROM runner_copilot_grants WHERE runner_id = ?',
  );
  const selectStatesByUser = db.prepare<
    [string],
    { runner_id: string; state: RunnerCopilotGrantState }
  >('SELECT runner_id, state FROM runner_copilot_grants WHERE user_id = ?');
  const selectCredentialRefByRunner = db.prepare<[string], { credential_ref: string | null }>(
    'SELECT credential_ref FROM runner_copilot_grants WHERE runner_id = ?',
  );
  const selectActiveGrantByRunner = db.prepare<[string], ActiveGrantRow>(
    `SELECT id, runner_id, user_id, identity_id, host_id, registration_binding, credential_ref
     FROM runner_copilot_grants
     WHERE runner_id = ? AND state <> 'revoked'`,
  );
  const selectOnlyActiveGrantByRunner = db.prepare<[string], ActiveGrantRow>(
    `SELECT id, runner_id, user_id, identity_id, host_id, registration_binding, credential_ref
     FROM runner_copilot_grants
     WHERE runner_id = ? AND state = 'active' AND credential_ref IS NOT NULL`,
  );
  const selectActiveGrantByRunnerAndId = db.prepare<[string, string], ActiveGrantRow>(
    `SELECT id, runner_id, user_id, identity_id, host_id, registration_binding, credential_ref
     FROM runner_copilot_grants
     WHERE runner_id = ? AND id = ? AND state = 'active' AND credential_ref IS NOT NULL`,
  );
  const selectActiveCredentialRefByRunner = db.prepare<[string], { credential_ref: string | null }>(
    "SELECT credential_ref FROM runner_copilot_grants WHERE runner_id = ? AND state <> 'revoked'",
  );
  const updateGrantCredentialRef = db.prepare<[string, number, string, string]>(
    "UPDATE runner_copilot_grants SET credential_ref = ?, updated_at = ? WHERE runner_id = ? AND id = ? AND state = 'active'",
  );
  const markGrantNeedsReauth = db.prepare<[number, string, string]>(
    "UPDATE runner_copilot_grants SET state = 'needs_reauth', updated_at = ? WHERE runner_id = ? AND id = ? AND state = 'active'",
  );
  const upsertGrant = db.prepare(`
    INSERT INTO runner_copilot_grants (
      id, runner_id, user_id, identity_id, host_id, registration_binding,
      credential_ref, state, created_at, updated_at, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)
    ON CONFLICT(runner_id) DO UPDATE SET
      id = excluded.id,
      user_id = excluded.user_id,
      identity_id = excluded.identity_id,
      host_id = excluded.host_id,
      registration_binding = excluded.registration_binding,
      credential_ref = excluded.credential_ref,
      state = 'active',
      updated_at = excluded.updated_at,
      revoked_at = NULL
  `);
  const revokeGrantByRunner = db.prepare(
    "UPDATE runner_copilot_grants SET state = 'revoked', credential_ref = NULL, revoked_at = ?, updated_at = ? WHERE runner_id = ? AND state <> 'revoked'",
  );

  return {
    getState(runnerId: string): RunnerCopilotGrantState | null {
      return selectStateByRunner.get(runnerId)?.state ?? null;
    },

    listStatesForUser(userId: string): Map<string, RunnerCopilotGrantState> {
      const states = new Map<string, RunnerCopilotGrantState>();
      for (const row of selectStatesByUser.all(userId)) {
        states.set(row.runner_id, row.state);
      }
      return states;
    },

    prepareUpsert(input: RunnerCopilotGrantUpsertInput): PreparedGrantUpsert {
      const grantId = randomUUID();
      const newRef = vault.put(
        copilotGrantBinding(
          input.userId,
          input.hostId,
          input.identityId,
          input.registrationBinding,
          grantId,
        ),
        input.tokens,
      );
      let replacedRef: string | null = null;

      return {
        applyInTransaction(at: number = now()): void {
          const prior = selectCredentialRefByRunner.get(input.runnerId);
          replacedRef = prior?.credential_ref ?? null;
          upsertGrant.run(
            grantId,
            input.runnerId,
            input.userId,
            input.identityId,
            input.hostId,
            input.registrationBinding,
            newRef,
            at,
            at,
          );
        },

        cleanupAfterCommit(): void {
          if (replacedRef !== null) {
            vault.delete(replacedRef);
            replacedRef = null;
          }
        },

        compensate(): void {
          vault.delete(newRef);
        },
      };
    },

    prepareRevoke(runnerId: string): PreparedGrantRevoke {
      const existing = selectActiveGrantByRunner.get(runnerId);
      const priorTokens = existing?.credential_ref
        ? vault.get<Tokens>(
            existing.credential_ref,
            copilotGrantBinding(
              existing.user_id,
              existing.host_id,
              existing.identity_id,
              existing.registration_binding,
              existing.id,
            ),
          )
        : null;
      const refsToDelete = new Set<string>();

      return {
        priorTokens,

        applyInTransaction(at: number = now()): void {
          const current = selectActiveCredentialRefByRunner.get(runnerId);
          if (current?.credential_ref) {
            refsToDelete.add(current.credential_ref);
          }
          revokeGrantByRunner.run(at, at, runnerId);
        },

        cleanupAfterCommit(): void {
          for (const ref of refsToDelete) {
            vault.delete(ref);
          }
          refsToDelete.clear();
        },
      };
    },

    readGrant(runnerId: string): ActiveRunnerGrant | null {
      const row = selectOnlyActiveGrantByRunner.get(runnerId);
      if (!row?.credential_ref) return null;
      const tokens = vault.get<Tokens>(
        row.credential_ref,
        copilotGrantBinding(
          row.user_id,
          row.host_id,
          row.identity_id,
          row.registration_binding,
          row.id,
        ),
      );
      if (!tokens) return null;
      return {
        grantId: row.id,
        userId: row.user_id,
        identityId: row.identity_id,
        hostId: row.host_id,
        registrationBinding: row.registration_binding,
        state: 'active',
        tokens,
      };
    },

    replaceTokens(runnerId: string, expectedGrantId: string, tokens: Tokens): boolean {
      const existing = selectActiveGrantByRunnerAndId.get(runnerId, expectedGrantId);
      if (!existing) return false;

      // ADR 0022 vault-first write discipline: store new secret before SQLite update,
      // compensate on rollback/no-op, and delete prior secret only after commit.
      try {
        return withVaultCompensation(vault, (staged) => {
          const newRef = staged.put(
            copilotGrantBinding(
              existing.user_id,
              existing.host_id,
              existing.identity_id,
              existing.registration_binding,
              existing.id,
            ),
            tokens,
          );
          const priorRef = db.transaction(() => {
            const current = selectActiveGrantByRunnerAndId.get(runnerId, expectedGrantId);
            if (!current?.credential_ref) {
              return null;
            }
            updateGrantCredentialRef.run(newRef, now(), runnerId, expectedGrantId);
            return current.credential_ref;
          }).immediate();

          if (priorRef === null) {
            throw new Error('grant_inactive');
          }
          staged.deleteAfterCommit(priorRef);
          return true;
        });
      } catch {
        return false;
      }
    },

    markNeedsReauth(runnerId: string, expectedGrantId: string): void {
      markGrantNeedsReauth.run(now(), runnerId, expectedGrantId);
    },
  };
}
