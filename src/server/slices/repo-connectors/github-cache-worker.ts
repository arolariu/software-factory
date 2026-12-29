import type { Requester } from '../../../shared/core/types.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { domainOperation, markActiveDomainFailure } from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { RefreshForRun, RefreshOutcome } from '../runs/types.js';
import type { createGitHubCache } from './github-cache.js';

const intervalMs = 15 * 60_000;
type Connection = Pick<ConnectionItemDto, 'id' | 'provider' | 'host' | 'access' | 'state' | 'generation'>;

export function createGitHubCacheWorker(deps: {
  cache: Pick<ReturnType<typeof createGitHubCache>, 'prepare' | 'refreshForRun' | 'stop'>;
  connections(owner: Requester): readonly Connection[];
  owner(): Requester | null;
}) {
  let timer: NodeJS.Timeout | undefined;
  let lifecycle = new AbortController();
  let busy = false;
  let startupOwed = false;

  async function sweep(signal: AbortSignal) {
    const owner = deps.owner();
    if (!owner) return;
    for (const item of deps.connections(owner)) {
      if (signal.aborted || deps.owner()?.id !== owner.id) return;
      if (item.provider !== 'github' || item.host !== 'github.com' || item.access !== 'checked' ||
        item.state !== 'connected' || !item.generation) continue;
      // Enqueue only one repository at a time, leaving room for launches between connections.
      await domainOperation('repo.cache.background', {}, () => deps.cache.prepare(owner, item.id, item.generation),
        undefined, false).catch(error => logEvent('warn', 'REPOSITORY_REFRESH_FAILED', {}, error));
    }
  }
  function tick() {
    if (busy) return;
    busy = true;
    startupOwed = false;
    void sweep(lifecycle.signal)
      .catch(error => logEvent('warn', 'REPOSITORY_SWEEP_FAILED', {}, error))
      .finally(() => {
        busy = false;
        // A restart during a stopped sweep still owes its startup sweep; missed interval ticks are not replayed.
        if (startupOwed && !lifecycle.signal.aborted) tick();
      });
  }
  const refreshForRun: RefreshForRun = async (owner, id, generation, signal) => {
    lifecycle.signal.throwIfAborted();
    const abort = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
    return domainOperation<RefreshOutcome>('repo.cache.launch', {}, async () => {
      const result = await deps.cache.refreshForRun(owner, id, generation, abort);
      if (result.kind !== 'fresh') markActiveDomainFailure();
      return result;
    });
  };
  return {
    refreshForRun,
    start() {
      if (timer) return;
      lifecycle = new AbortController();
      timer = setInterval(tick, intervalMs).unref();
      startupOwed = true;
      tick();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      lifecycle.abort();
      deps.cache.stop();
    },
  };
}
