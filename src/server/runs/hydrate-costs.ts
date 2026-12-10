import { addAbortListener } from 'node:events';
import type { createRunStore } from '../persistence/run-store.js';
import { captureCost, costObservationMarker, recoverPersistedCosts } from './costs.js';
import type { AgentTask, RunAccess, SessionRecord, SessionUsage } from './types.js';

const maxCandidates = 50;
const passTimeoutMs = 30_000;
const sourceTimeoutMs = 5_000;
const measured = (usage: SessionUsage | null) => usage !== null &&
  [usage.aiCredits, usage.premiumRequests].some((value) => value !== null && Number.isFinite(value) && value >= 0);

type SignalScope = <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>;

async function bounded<T>(signal: AbortSignal, scope: SignalScope, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(sourceTimeoutMs)]);
  deadline.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const listener = addAbortListener(deadline, () => cancelled.reject(deadline.reason));
  try {
    return await Promise.race([scope(deadline, () => work(deadline)), cancelled.promise]);
  } finally {
    listener[Symbol.dispose]();
  }
}

// Only the latest pass can be associated with a source's current cumulative value.
function stillLatest(store: ReturnType<typeof createRunStore>, row: SessionRecord): boolean {
  const checkpoints = store.costCheckpoints(row.runId).filter((entry) => entry.sourceId === row.sessionId);
  const matches = store.sessions(row.runId).filter((other) => other.sessionId === row.sessionId ||
    checkpoints.some((entry) => entry.runSessionId === other.id));
  return matches.at(-1)?.id === row.id && matches.at(-1)?.sessionId === row.sessionId;
}

export async function hydrateCosts(deps: {
  store: ReturnType<typeof createRunStore>; access: RunAccess; signal: AbortSignal;
  now?: () => number; random?: () => number;
  signalScope?: SignalScope;
  onCostCaptured?: (runId: string) => void;
}): Promise<void> {
  const { store, access, now = Date.now, random = Math.random, signalScope = (_signal, work) => work(), onCostCaptured } = deps;
  const costSignature = (runId: string) => JSON.stringify(
    store.costCheckpoints(runId).map((checkpoint) => [
      checkpoint.stage, checkpoint.runSessionId, checkpoint.source, checkpoint.sourceId,
      checkpoint.usage.aiCredits, checkpoint.usage.premiumRequests,
      checkpoint.sourceCoverage?.aiCredits ?? null, checkpoint.sourceCoverage?.premiumRequests ?? null,
    ]),
  );
  const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(passTimeoutMs)]);
  let captured = 0;
  let unavailable = 0;
  let failed = 0;
  const candidates = store.costHydrationCandidates(maxCandidates, random);
  for (const row of candidates) {
    if (signal.aborted) break;
    const sourceId = row.sessionId;
    const run = store.run(row.runId);
    if (!run || !sourceId || sourceId.length > 200) { unavailable++; continue; }
    try {
      const beforeCosts = onCostCaptured ? costSignature(row.runId) : '';
      recoverPersistedCosts(store, row.runId, sourceId);
      const ports = await bounded(signal, signalScope, (s) => access.open(run, s));
      let task: AgentTask | null = null;
      const taskMarker = costObservationMarker(store, row.runId, now());
      try {
        task = await bounded(signal, signalScope, () => ports.tasks.task(sourceId));
      } catch {
        if (signal.aborted) break;
      }
      if (signal.aborted) break;
      if (!stillLatest(store, row)) { unavailable++; continue; }
      if (task && (task.id !== sourceId || (task.creatorId !== null && task.creatorId !== run.requesterGithubId))) {
        unavailable++;
        continue;
      }
      const checkpoints = store.costCheckpoints(row.runId).filter((entry) => entry.sourceId === sourceId);
      const matching = store.sessions(row.runId).filter((other) => other.sessionId === sourceId ||
        checkpoints.some((entry) => entry.runSessionId === other.id));
      const previous = matching.at(-2);
      if (task && measured(task.usage)) {
        if (previous) {
          const current = matching.at(-1)!;
          const baseline = checkpoints.find((checkpoint) =>
            checkpoint.runSessionId === previous.id && checkpoint.source === 'tasks_api' && checkpoint.sourceId === sourceId);
          if (!baseline?.sourceCoverage || current.readMarker === null) { unavailable++; continue; }
        }
        captureCost(store, row, 'tasks_api', sourceId, task.usage!, taskMarker);
        captured++;
        if (onCostCaptured && costSignature(row.runId) !== beforeCosts) onCostCaptured(row.runId);
        continue;
      }
      // SDK metrics may also be cumulative. Without a persisted boundary they cannot be assigned to a reused session.
      const reused = matching.length > 1;
      if (row.workMode !== 'factory_managed' || reused || !ports.sessions.readUsage) { unavailable++; continue; }
      const marker = costObservationMarker(store, row.runId, now());
      const usage = await bounded(signal, signalScope, (s) => ports.sessions.readUsage!(sourceId, s));
      if (signal.aborted) break;
      if (measured(usage) && stillLatest(store, row)) {
        captureCost(store, row, 'sdk', sourceId, usage!, marker);
        captured++;
        if (onCostCaptured && costSignature(row.runId) !== beforeCosts) onCostCaptured(row.runId);
      } else unavailable++;
    } catch {
      if (signal.aborted) break;
      failed++;
    }
  }
  if (!deps.signal.aborted) {
    console.info('Cost hydration completed.', { selected: candidates.length, captured, unavailable, failed, timedOut: signal.aborted });
  }
}
