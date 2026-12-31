import type { Context } from '@opentelemetry/api';
import type { AuthorizationIntent } from '../../../shared/slices/identity/schemas.js';
import type { FlowStart, FlowStatus } from '../../../shared/slices/settings/schemas.js';
import { cancelDeviceFlowAction, checkDeviceFlowAction, startDeviceFlowAction } from './api.js';

/** The session has one resumable GitHub approval, whichever workspace opened it. */
export function createDeviceFlow(
  signal: AbortSignal,
  perform: (work: () => Promise<void>) => Promise<void>,
  complete: (connectionId?: string) => Promise<void>,
  cancelled?: (ctx: Context) => Promise<void>,
) {
  let flow = $state<FlowStart>();
  let state = $state<FlowStatus['state']>('pending');
  function resume(next: FlowStart | undefined) {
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
    check: (current: FlowStart, canApprove?: () => boolean) => perform(async () => {
      const isCurrent = () => !signal.aborted && flow?.flowId === current.flowId && (!canApprove || canApprove());
      await checkDeviceFlowAction(current.flowId, signal, async (connectionId) => {
        if (signal.aborted || flow?.flowId !== current.flowId) return;
        resume(undefined);
        await complete(connectionId);
      }, (next) => { state = next; }, isCurrent);
    }),
    cancel: (current: FlowStart) => perform(() =>
      cancelDeviceFlowAction(current.flowId, signal, async (ctx) => {
        if (signal.aborted) return;
        resume(undefined);
        await cancelled?.(ctx);
      })),
  };
}
