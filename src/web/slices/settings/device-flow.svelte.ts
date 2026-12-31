import type { Context } from '@opentelemetry/api';
import type { AuthorizationIntent } from '../../../shared/slices/identity/schemas.js';
import type { FlowStatus } from '../../../shared/slices/settings/schemas.js';
import { cancelDeviceFlowAction, checkDeviceFlowAction, startDeviceFlowAction } from './api.js';
import type { DeviceApprovalFlow } from './types.js';

/** The session has one resumable GitHub approval, whichever workspace opened it. */
export function createDeviceFlow(
  signal: AbortSignal,
  perform: (work: () => Promise<void>) => Promise<void>,
  complete: (connectionId?: string) => Promise<void>,
  cancelled?: (ctx: Context) => Promise<void>,
) {
  let flow = $state<DeviceApprovalFlow>();
  let state = $state<FlowStatus['state']>('pending');
  function resume(next: DeviceApprovalFlow | undefined) {
    if (next?.flowId !== flow?.flowId) state = 'pending';
    flow = next;
  }
  return {
    get flow() { return flow; },
    get state() { return state; },
    resume,
    start: (intent: AuthorizationIntent) => perform(async () => {
      const next = await startDeviceFlowAction(intent, signal);
      if (!signal.aborted) resume(next);
    }),
    check: (current: DeviceApprovalFlow) => perform(async () => {
      await checkDeviceFlowAction(current.flowId, signal, async (connectionId) => {
        if (signal.aborted) return;
        resume(undefined);
        await complete(connectionId);
      }, (next) => { state = next; });
    }),
    cancel: (current: DeviceApprovalFlow) => perform(() =>
      cancelDeviceFlowAction(current.flowId, signal, async (ctx) => {
        if (signal.aborted) return;
        resume(undefined);
        await cancelled?.(ctx);
      })),
  };
}
