import type { RunAcceptedDto, StartRunDto } from '../../../../shared/slices/runs/schemas.js';
import type { Requester } from '../../../../shared/core/types.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { FactoryInstanceIdentity } from '../../settings/types.js';
import type { RunCapabilities } from '../capabilities.js';
import type { Receipt, RequestKind, RunStore } from '../store/store.js';

/** Dependencies required to construct the `start` run command handler. */
export interface StartRunCommandDeps {
  readonly store: RunStore;
  readonly capabilities: RunCapabilities;
  fingerprint(kind: RequestKind, target: string, input: unknown): string;
  readonly pinLoadout?: ((requester: Requester, runId: string) => void) | undefined;
  readonly instance?: { get(): FactoryInstanceIdentity } | undefined;
  readonly onRunChanged?:
    | ((
        runId: string,
        change: { urgent: boolean; initial?: boolean; stateChanged?: boolean; versionBumped?: boolean },
      ) => void)
    | undefined;
}

const accepted = ({ runId }: Receipt): RunAcceptedDto => ({ runId, state: 'planning' });

/**
 * Builds the idempotent `start` command handler admitting a new run on `connectionId`,
 * pinning BYOC loadouts when applicable, and recording the request receipt atomically.
 */
export function createStartRunCommand(deps: StartRunCommandDeps) {
  const { store, capabilities, fingerprint } = deps;

  return async function start(
    requester: Requester,
    connectionId: string,
    input: StartRunDto,
  ): Promise<RunAcceptedDto> {
    const signed = fingerprint('start', connectionId, input);
    const receipt = store.receipt(requester.id, input.startRequestId, 'start', signed);
    if (receipt) return accepted(receipt);
    const run = await capabilities.admit(requester, connectionId, input);
    const localInstance = deps.instance?.get();
    let createdRunId: string | null = null;
    const outcome = store.atomic(() => {
      const existing = store.receipt(requester.id, input.startRequestId, 'start', signed);
      if (existing) return existing;
      if (store.activeRunForIssue(run.repoId, run.workItemKey)) {
        throw new ApiFailure('RUN_ALREADY_ACTIVE');
      }
      const runId = store.createRun({
        ...run,
        ...(localInstance && {
          ownerDeviceId: localInstance.instanceId,
          ownerDeviceName: localInstance.deviceLabel,
        }),
      });
      if (run.workMode === 'byoc') deps.pinLoadout?.(requester, runId);
      createdRunId = runId;
      return store.recordRequest(requester.id, input.startRequestId, 'start', signed, runId);
    });
    if (createdRunId !== null) {
      deps.onRunChanged?.(createdRunId, { urgent: true, initial: true, stateChanged: true });
    }
    return accepted(outcome);
  };
}
