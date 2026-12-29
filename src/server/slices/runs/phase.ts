import type { RunStore } from './store/store.js';
import type { RunEngineDeps } from './engine/types.js';
import type { ActivityIngestPort } from './activity/types.js';
import type { EffectsRunner } from './effects-runner.js';
import type { RunPorts, RunRecord } from './types.js';

export interface PhaseContext {
  run: RunRecord; ports: RunPorts; store: RunStore; effects: EffectsRunner;
  now: () => number; newId: () => string; signal: AbortSignal | undefined;
  activityIngest?: ActivityIngestPort;
  verifyOwnershipBeforeWrite?: RunEngineDeps['verifyOwnershipBeforeWrite'];
  supportsConflictResolution?: boolean;
  visualEvidenceEnabled?: boolean;
}
export type Phase = (ctx: PhaseContext) => Promise<void>;
