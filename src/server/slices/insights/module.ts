import type { Requester } from '../../../shared/core/types.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type { InsightsSourcePort } from '../runs/types.js';
import { selectedUsage, summarizeInsights, type AttributedRun, type InsightsAllocation } from './attribution.js';
import { createInsightsReads, type InsightsReads } from './reads.js';

export {
  createInsightsReads,
  selectedUsage,
  summarizeInsights,
  type AttributedRun,
  type InsightsAllocation,
  type InsightsReads,
  type InsightsSourcePort,
};

/** Dependencies required to compose the `insights` vertical slice module. */
export interface InsightsModuleDeps {
  /** Read-only source port supplied by the `runs` module (`insightsMaterials` + `insightsRevision`). */
  readonly source: InsightsSourcePort;
  /** Resolves connected repositories for `requester`. */
  connections(requester: Requester): ConnectionsDto;
  /** Evaluates repository grant status for `connectionId` and `requester`. */
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  /** HMAC signing key for tamper-evident pagination cursors. */
  readonly cursorKey: Uint8Array;
  /** Optional deterministic clock override for testing. */
  readonly now?: (() => number) | undefined;
}

/** Public surface returned by {@link createInsightsModule}. */
export interface InsightsModule extends InsightsReads {
  readonly port: InsightsReads;
}

/** Composes the read-only `insights` projection slice over an injected {@link InsightsSourcePort}. */
export function createInsightsModule(deps: InsightsModuleDeps): InsightsModule {
  const reads = createInsightsReads({
    store: deps.source,
    connections: deps.connections,
    access: deps.access,
    cursorKey: deps.cursorKey,
    now: deps.now,
  });
  return {
    port: reads,
    ...reads,
  };
}
