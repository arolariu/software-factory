import { untrack } from 'svelte';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import type { ConnectionItemDto, SnapshotRefreshRequestDto } from '../../../shared/slices/repositories/schemas.js';
import type { TruncatedSnapshot } from './scope-sync.js';
import { watchVisibleRefresh } from './visible-refresh.js';
import { splitScopeConnections } from './scope-sync.js';
import { VISIBLE_REFRESH_RETRY_MS } from './constants.js';

const HARD_EXPIRY_MS = 900_000;

interface Queue {
  source: SnapshotRefreshRequestDto['source'];
  signal: AbortSignal;
  connections(): readonly ConnectionItemDto[];
  scope(): string | null;
  authorized(): boolean;
  readFailed(): boolean;
  view(): string;
  fetched(): ReadonlyMap<string, string> | undefined;
  blocked(): boolean;
  refresh(): Promise<void>;
  signedOut(): void;
}

/** Retain route-local reading depth, not provider rows or authorization decisions. */
export function createQueueRefresh(queue: Queue) {
  const depth = new Map<string, number>();
  const withheld = new SvelteSet<string>();
  const expired = new SvelteSet<string>();
  const lostDuringRead = new Set<string>();
  const states = new SvelteMap<string, string>();
  let pending = $state(false);
  const scope = $derived(splitScopeConnections(queue.connections().map(c =>
    withheld.has(c.id) ? { ...c, access: 'unchecked' as const } : c), queue.scope()));
  const manual = $derived(splitScopeConnections(queue.connections(), queue.scope()).checked);
  const targets = $derived(queue.authorized() ? manual
    .filter(c => queue.fetched()?.has(c.id)) : []);
  const bindings = $derived(targets.length ? JSON.stringify([queue.view(), targets.map(c => [c.id, c.generation, c.state, c.provider])]) : '');
  const message = $derived.by(() => {
    if (pending) return 'Updates available. Finish editing to refresh the queue.';
    const labels = [...states.values()];
    if (labels.includes('failed')) return 'Refresh failed. Use Sync to retry.';
    if (labels.includes('refreshing')) return 'Refreshing in the background…';
    if (labels.includes('deferred')) return 'Refresh delayed. Showing the last available snapshot.';
    return '';
  });

  $effect(() => {
    const active = bindings.length > 0;
    return untrack(() => {
      states.clear();
      pending = false;
      if (!active) return;
      return watchVisibleRefresh({
        source: queue.source, targets, signal: queue.signal,
        fetchedAt: id => queue.fetched()?.get(id),
        async refresh() { pending = true; },
        accessLost(id, signedOut) {
          if (signedOut) return queue.signedOut();
          lostDuringRead.add(id);
          expired.delete(id);
          withheld.add(id);
          pending = true;
        },
        report(id, state) { states.set(id, state); },
      });
    });
  });

  $effect(() => {
    if (!pending || queue.blocked()) return;
    pending = false;
    untrack(() => void queue.refresh());
  });

  $effect(() => {
    if (!queue.readFailed() || !queue.fetched()?.size) return;
    const retry = () => {
      if (document.visibilityState === 'visible') pending = true;
    };
    const timer = setTimeout(retry, VISIBLE_REFRESH_RETRY_MS);
    document.addEventListener('visibilitychange', retry);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', retry);
    };
  });

  $effect(() => {
    const stamps = queue.fetched();
    const checked = splitScopeConnections(queue.connections(), queue.scope()).checked;
    let timer: ReturnType<typeof setTimeout>;
    function expire() {
      clearTimeout(timer);
      let next = Infinity;
      let changed = false;
      for (const { id, generation } of checked) {
        const fetched = stamps?.get(id);
        if (!generation || !fetched || withheld.has(id)) continue;
        const remaining = Date.parse(fetched) + HARD_EXPIRY_MS - Date.now();
        if (remaining <= 0) {
          withheld.add(id);
          expired.add(id);
          changed = true;
        } else next = Math.min(next, remaining);
      }
      if (changed && document.visibilityState === 'visible') pending = true;
      if (Number.isFinite(next)) timer = setTimeout(expire, next);
    }
    untrack(expire);
    document.addEventListener('visibilitychange', expire);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', expire);
    };
  });

  return {
    depth, withheld, expired,
    get manual() { return manual; },
    get scope() { return scope; },
    get message() { return message; },
    beginRead() { lostDuringRead.clear(); },
    accepted(stamps?: ReadonlyMap<string, string>) {
      for (const [id, fetched] of stamps ?? []) {
        expired.delete(id);
        if (!fetched || lostDuringRead.has(id)) withheld.add(id);
        else if (Date.parse(fetched) + HARD_EXPIRY_MS > Date.now()) withheld.delete(id);
      }
    },
    more(list: readonly TruncatedSnapshot[]) {
      for (const { connection: { id } } of list) depth.set(id, (depth.get(id) ?? 1) + 1);
    },
  };
}
