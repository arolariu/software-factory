import type SQLite from 'better-sqlite3';
import {
  LAPSE_WINDOW_MS,
  MAX_CONSECUTIVE_DECLINES,
  OFFER_TIMEOUT_MS,
} from './constants.js';
import { createToolAuditStore } from './store/audit-store.js';
import {
  createLeasesQuestionsStore,
  type LeasesQuestionsStore,
} from './store/leases-questions-store.js';
import type {
  ByocErrorCategory,
  ByocLeaseOfferPayload,
  ByocLeasePassKind,
  ByocLeaseRecord,
  ByocLeaseRole,
  ByocLeaseState,
  ByocQuestionRecord,
  ByocQuestionState,
  LeaseOfferParams,
  LeaseValidationResult,
  NewByocLeaseInput,
  ToolAuditEntry,
} from './types.js';

export { LAPSE_WINDOW_MS, MAX_CONSECUTIVE_DECLINES, OFFER_TIMEOUT_MS };

export type {
  ByocErrorCategory,
  ByocLeaseOfferPayload,
  ByocLeasePassKind,
  ByocLeaseRecord,
  ByocLeaseRole,
  ByocLeaseState,
  ByocQuestionRecord,
  ByocQuestionState,
  LeaseValidationResult,
  NewByocLeaseInput,
};

/** Combined lease, question, and `byoc_tool_audit` persistence contract exposed to BYOC coordinators and schedulers. */
export interface ByocLeaseStore extends LeasesQuestionsStore {
  recordToolAudit(entry: ToolAuditEntry): void;
  listToolAuditForRun(runId: string): ToolAuditEntry[];
}

/** Projects a persisted {@link ByocLeaseRecord} into outbound JSON-RPC `lease.offer` parameters. */
export function toLeaseOfferParams(lease: ByocLeaseRecord): LeaseOfferParams {
  return {
    leaseId: lease.id,
    epoch: lease.epoch,
    runId: lease.runId,
    sessionId: lease.sessionRowId,
    role: lease.role,
    passKind: lease.passKind,
    repoUrl: lease.offer.repoUrl,
    defaultBranch: lease.offer.defaultBranch,
    branchName: lease.offer.branchName,
    baseSha: lease.offer.baseSha,
    expectedHeadSha: lease.offer.expectedHeadSha,
    headMustExist: lease.offer.headMustExist,
    ...(lease.offer.allowedWritePrefixes !== undefined
      ? { allowedWritePrefixes: lease.offer.allowedWritePrefixes }
      : {}),
    model: lease.offer.model,
    reasoningEffort: lease.offer.reasoningEffort,
    instructions: lease.offer.instructions,
    prompt: lease.offer.prompt,
    loadoutDigest: lease.offer.loadoutDigest,
    author: lease.offer.author,
    commitMessage: lease.offer.commitMessage,
    pushBranch: lease.offer.pushBranch,
    timeoutSecs: lease.offer.timeoutSecs,
  };
}

/** Creates a {@link ByocLeaseStore} backed by `store/leases-questions-store.ts` and `store/audit-store.ts`. */
export function createByocLeaseStore(
  db: SQLite.Database,
  now: () => number = Date.now,
): ByocLeaseStore {
  const leasesQuestions = createLeasesQuestionsStore(db, now);
  const audit = createToolAuditStore(db);
  return {
    ...leasesQuestions,
    recordToolAudit: (entry) => audit.recordToolAudit(entry),
    listToolAuditForRun: (runId) => audit.listToolAuditForRun(runId),
  };
}
