import type SQLite from 'better-sqlite3';
import type { CredentialVault } from '../../identity/credentials.js';
import { createRunnerCopilotGrantStore } from '../../identity/runner-grants.js';
import type {
  ByocSettingsRecord,
  ClaimPairingResult,
  LinkPath,
  PairingRecord,
  PairingState,
  PendingCopilotFlowSecret,
  RelayMode,
  RunnerArch,
  RunnerCopilotFlowRecord,
  RunnerCopilotFlowState,
  RunnerCopilotGrantState,
  RunnerGrantsPort,
  RunnerPlatform,
  RunnerRecord,
  RunnerState,
  ToolAuditEntry,
  ToolAuditSink,
} from '../types.js';
import { createToolAuditStore, normalizeToolAuditEntry, type ToolAuditStore } from './audit-store.js';
import { createLeasesQuestionsStore, type LeasesQuestionsStore } from './leases-questions-store.js';
import { createRunnersStore, type ByocStore } from './runners-store.js';

export type {
  ByocSettingsRecord,
  ByocStore,
  ClaimPairingResult,
  LeasesQuestionsStore,
  LinkPath,
  PairingRecord,
  PairingState,
  PendingCopilotFlowSecret,
  RelayMode,
  RunnerArch,
  RunnerCopilotFlowRecord,
  RunnerCopilotFlowState,
  RunnerCopilotGrantState,
  RunnerGrantsPort,
  RunnerPlatform,
  RunnerRecord,
  RunnerState,
  ToolAuditEntry,
  ToolAuditSink,
  ToolAuditStore,
};

export {
  createLeasesQuestionsStore,
  createRunnersStore,
  createRunnersStore as createByocStore,
  createToolAuditStore,
  normalizeToolAuditEntry,
};

/** Options for {@link createRunnersPersistence}. */
export interface RunnersPersistenceOptions {
  readonly db: SQLite.Database;
  readonly vault: CredentialVault;
  readonly now?: (() => number) | undefined;
  readonly runnerGrants?: RunnerGrantsPort | undefined;
}

/** Composed persistence bundle for the `runners` slice, including the `ToolAuditSink` port for `mcp-gateway`. */
export interface RunnersPersistence {
  readonly runners: ByocStore;
  readonly leases: LeasesQuestionsStore;
  readonly audit: ToolAuditStore;
  readonly toolAuditSink: ToolAuditSink;
  readonly runnerGrants: RunnerGrantsPort;
}

/** Composes all `runners`-owned SQLite stores (`runners`, `leases`/`questions`, and `byoc_tool_audit`). */
export function createRunnersPersistence(options: RunnersPersistenceOptions): RunnersPersistence {
  const now = options.now ?? Date.now;
  const runnerGrants = options.runnerGrants ?? createRunnerCopilotGrantStore(options.db, options.vault, now);
  const runners = createRunnersStore(options.db, options.vault, now, runnerGrants);
  const leases = createLeasesQuestionsStore(options.db, now);
  const audit = createToolAuditStore(options.db);
  const toolAuditSink: ToolAuditSink = {
    record: (entry) => audit.record(entry),
  };
  return {
    runners,
    leases,
    audit,
    toolAuditSink,
    runnerGrants,
  };
}
