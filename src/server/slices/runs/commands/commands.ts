import { createHmac, randomUUID } from 'node:crypto';
import type { Requester } from '../../../../shared/core/types.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { FactoryInstanceIdentity } from '../../settings/types.js';
import type { ActivityIngestPort } from '../activity/types.js';
import type { RunCapabilities } from '../capabilities.js';
import type { RunEngine } from '../engine/types.js';
import type { RunEffects } from '../store/run-effects.js';
import type { RequestKind, RunStore } from '../store/store.js';
import type { RunRecord } from '../types.js';
import { createDecisionsAndActionsCommands } from './decisions-and-actions.js';
import {
  createArtifactTakeoverPort,
  createTakeoverCommands,
  type ArtifactTakeoverPortDeps,
  type RemoteRunSnapshot,
  type RunTakeoverPort,
} from './merge-and-takeover.js';
import { createStartRunCommand } from './start.js';

export {
  createArtifactTakeoverPort,
  type ArtifactTakeoverPortDeps,
  type RemoteRunSnapshot,
  type RunTakeoverPort,
};

/** Dependencies required to compose the `runs` command suite (`start`, `decide`, `act`, `stop`, `takeoverPreview`, `takeover`). */
export interface RunCommandsDeps {
  store: RunStore;
  effects: RunEffects;
  capabilities: RunCapabilities;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  withCurrentRun?: RunEngine['withCurrentRun'];
  currentBinding?: (run: RunRecord) => boolean;
  requestKey: Uint8Array;
  activityIngest?: ActivityIngestPort;
  onRejected?: (runId: string) => void;
  pinLoadout?: (requester: Requester, runId: string) => void;
  onStopByoc?: (runId: string) => void;
  selectOnlineRunner?: (requester: Requester, preferredRunnerId: string | null) => string | null;
  instance?: { get(): FactoryInstanceIdentity };
  takeover?: RunTakeoverPort;
  localTakeover?: (owner: Requester, run: RunRecord) => RunTakeoverPort | undefined;
  onRunChanged?: (
    runId: string,
    change: { urgent: boolean; initial?: boolean; stateChanged?: boolean; versionBumped?: boolean },
  ) => void;
  newId?: () => string;
  now?: () => number;
}

/**
 * Composes all owner-intent run commands (`start`, `decide`, `act`, `stop`, `takeoverPreview`, `takeover`)
 * with HMAC-signed idempotency receipts and mirrored-run write guards.
 */
export function createRunCommands(deps: RunCommandsDeps) {
  const { store, requestKey, newId = randomUUID, now = Date.now } = deps;

  const fingerprint = (kind: RequestKind, target: string, input: unknown): string => {
    // The new action bodies are flat. Ignore field order without changing any pre-existing receipt format.
    const payload = kind === 'action' && input && typeof input === 'object' && ('decisionId' in input || 'holdId' in input)
      ? Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : 1)) : input;
    return createHmac('sha256', requestKey).update(JSON.stringify([kind, target, payload])).digest('hex');
  };

  function owned(requester: Requester, runId: string): RunRecord {
    const run = store.run(runId);
    if (!run || run.requesterId !== requester.id || deps.access(run.connectionId, requester) === 'denied') {
      throw new ApiFailure('NOT_FOUND');
    }
    return run;
  }

  const start = createStartRunCommand({
    store,
    capabilities: deps.capabilities,
    fingerprint,
    pinLoadout: deps.pinLoadout,
    instance: deps.instance,
    onRunChanged: deps.onRunChanged,
  });

  const decisionsAndActions = createDecisionsAndActionsCommands({
    store,
    effects: deps.effects,
    owned,
    fingerprint,
    withCurrentRun: deps.withCurrentRun,
    checkAuthority(run) {
      const requester = { id: run.requesterId };
      if (deps.access(run.connectionId, requester) !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
      if (!deps.capabilities.offered(requester, run.connectionId, run.workMode) || deps.currentBinding?.(run) === false) {
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
    },
    activityIngest: deps.activityIngest,
    onRejected: deps.onRejected,
    onStopByoc: deps.onStopByoc,
    selectOnlineRunner: deps.selectOnlineRunner,
    onRunChanged: deps.onRunChanged,
    newId,
    now,
  });

  const takeoverCommands = createTakeoverCommands({
    store,
    owned,
    fingerprint,
    instance: deps.instance,
    takeover: deps.takeover,
    localTakeover: deps.localTakeover,
    now,
  });

  return {
    start,
    ...decisionsAndActions,
    ...takeoverCommands,
  };
}
