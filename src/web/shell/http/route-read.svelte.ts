import { onDestroy, tick, untrack } from 'svelte';
import { useShell } from '../context.js';
import { beginRead, type Outcome, type Pending, type Read } from './pending.js';

export type ReadKey = `factory:${string}`;
export type Source<T> = Read<T> | Pending<T>;

/** Cancel superseded GETs, never commands that belong to the whole page. */
export function createReadController<T>(apply: (outcome: Outcome<T>) => void | Promise<void>) {
  const lifetime = new AbortController();
  let active: Pending<T> | undefined;
  let pending = $state(false);
  function cancel() {
    active?.cancel();
    active = undefined;
    pending = false;
  }
  async function start(source: Source<T>) {
    cancel();
    if (lifetime.signal.aborted) return;
    // Kit can retain page data while a change of authority remounts the shell's child.
    const request = typeof source === 'function' ? beginRead(source)
      : source.signal.aborted ? beginRead(source.read) : source;
    active = request;
    pending = true;
    try {
      const outcome = await request.result;
      if (active === request) await apply(outcome);
    } finally {
      if (active === request) pending = false;
    }
  }
  return {
    start, cancel, signal: lifetime.signal,
    get pending() { return pending; },
    dispose() { cancel(); lifetime.abort(); },
  };
}

/** Bind Kit's current read to a mounted view. Only the source changes start a transport. */
export function bindRouteRead<T>(
  key: ReadKey | null,
  source: () => Source<T>,
  apply: (outcome: Outcome<T>) => void | Promise<void>,
) {
  const { invalidate } = useShell();
  const controller = createReadController(apply);
  let applied: Promise<void>;
  let refreshing = $state(false);
  let version = 0;
  $effect(() => {
    const read = source();
    applied = untrack(() => controller.start(read));
  });
  onDestroy(controller.dispose);
  return {
    signal: controller.signal,
    cancel: controller.cancel,
    get pending() { return refreshing || controller.pending; },
    async refresh() {
      if (controller.signal.aborted) return;
      const ticket = ++version;
      controller.cancel();
      refreshing = true;
      try {
        if (invalidate && key) {
          await invalidate(key);
          await tick();
          await applied;
        } else {
          await controller.start(source());
        }
      } finally {
        if (version === ticket) refreshing = false;
      }
    },
  };
}
