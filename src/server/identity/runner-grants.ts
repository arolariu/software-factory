import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { CredentialVault, Tokens } from './credentials.js';

export type RunnerCopilotGrantState = 'active' | 'needs_reauth' | 'revoked';

export interface RunnerCopilotGrantUpsertInput {
  runnerId: string;
  userId: string;
  identityId: string;
  hostId: string;
  registrationBinding: string;
  tokens: Tokens;
}

export interface PreparedGrantUpsert {
  applyInTransaction(at?: number): void;
  cleanupAfterCommit(): void;
  compensate(): void;
}

export interface PreparedGrantRevoke {
  priorTokens: Tokens | null;
  applyInTransaction(at?: number): void;
  cleanupAfterCommit(): void;
}

export interface RunnerCopilotGrantStore {
  getState(runnerId: string): RunnerCopilotGrantState | null;
  listStatesForUser(userId: string): Map<string, RunnerCopilotGrantState>;
  prepareUpsert(input: RunnerCopilotGrantUpsertInput): PreparedGrantUpsert;
  prepareRevoke(runnerId: string): PreparedGrantRevoke;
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
) => JSON.stringify([userId, 'runner_copilot', hostId, identityId, registrationBinding, grantId]);

export function createRunnerCopilotGrantStore(
  db: SQLite.Database,
  vault: CredentialVault,
  now: () => number = Date.now,
): RunnerCopilotGrantStore {
  const selectStateByRunner = db.prepare<[string], { state: RunnerCopilotGrantState }>(
    'SELECT state FROM runner_copilot_grants WHERE runner_id = ?',
  );
  const selectStatesByUser = db.prepare<[string], { runner_id: string; state: RunnerCopilotGrantState }>(
    'SELECT runner_id, state FROM runner_copilot_grants WHERE user_id = ?',
  );
  const selectCredentialRefByRunner = db.prepare<[string], { credential_ref: string | null }>(
    'SELECT credential_ref FROM runner_copilot_grants WHERE runner_id = ?',
  );
  const selectActiveGrantByRunner = db.prepare<[string], ActiveGrantRow>(
    `SELECT id, runner_id, user_id, identity_id, host_id, registration_binding, credential_ref
     FROM runner_copilot_grants
     WHERE runner_id = ? AND state <> 'revoked'`,
  );
  const selectActiveCredentialRefByRunner = db.prepare<[string], { credential_ref: string | null }>(
    "SELECT credential_ref FROM runner_copilot_grants WHERE runner_id = ? AND state <> 'revoked'",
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
        copilotGrantBinding(input.userId, input.hostId, input.identityId, input.registrationBinding, grantId),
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
  };
}
