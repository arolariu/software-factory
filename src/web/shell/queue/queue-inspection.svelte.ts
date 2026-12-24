import { tick, untrack } from 'svelte';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { createInspectionTracker } from './inspection-tracker.svelte.js';
import type { TruncatedSnapshot } from './scope-sync.js';

type Row = { connection: ConnectionItemDto; item: { key: string } };
type Inspection<T> = {
  expanded: () => string | null;
  close: (entry: T) => void;
  checked: () => readonly ConnectionItemDto[];
  partial: () => readonly TruncatedSnapshot[];
  unavailable: () => readonly ConnectionItemDto[];
};

/** Keep the reading order, not an old copy of the rows or their permissions. */
export function createQueueInspection<T extends Row>(
  read: () => readonly T[], key: (entry: T) => string, scopeKey: () => string, options: Inspection<T>,
) {
  const inspection = createInspectionTracker();
  const live = $derived(read());
  const view = $derived(scopeKey());
  const permissions = $derived(options.checked().map(({ id, repoId }) => JSON.stringify([id, repoId])).sort().join());
  let shown = $state.raw<readonly T[]>([]);
  let notice = $state('');
  let host: HTMLElement | undefined;
  let previousView: string | undefined, previousAccess: string | undefined;

  function track(node: HTMLElement) {
    host = node;
    const detach = inspection.track(node);
    return () => { detach(); if (host === node) host = undefined; };
  }

  function release() {
    shown = live;
    notice = '';
  }

  $effect.pre(() => {
    const sameView = previousView === view;
    const authorized = previousAccess === permissions;
    previousView = view;
    previousAccess = permissions;
    const expanded = options.expanded();
    const hold = inspection.active || !!expanded;
    const old = untrack(() => shown);
    if (!sameView || !authorized) {
      if (expanded && !authorized) {
        const prior = old.find((row) => key(row) === expanded);
        if (prior && !options.checked().some((c) => c.id === prior.connection.id && c.repoId === prior.connection.repoId)) {
          untrack(() => options.close(prior));
        }
      }
      release();
      return;
    }

    const focused = document.activeElement;
    const anchor = focused instanceof HTMLElement && host?.contains(focused) ? focused : null;
    const top = anchor?.getBoundingClientRect().top;
    const primary = anchor?.closest('tr');
    const button = primary?.querySelector('[data-row-primary]') ?? primary?.previousElementSibling?.querySelector('[data-row-primary]');
    const buttons = host?.querySelectorAll('[data-row-primary]');
    const index = button && buttons ? Array.from(buttons).indexOf(button) : -1;
    const inspected = expanded ? old.find((row) => key(row) === expanded) : old[index];
    const current = new Map(live.map((row) => [key(row), row]));
    if (inspected && !current.has(key(inspected))) {
      const id = inspected.connection.id;
      const partial = options.partial().some(({ connection }) => connection.id === id);
      const unavailable = options.unavailable().some((c) => c.id === id);
      if (partial && !unavailable) {
        notice = 'The inspected item is not loaded on this page. Showing the previous snapshot. Load more to check it.';
        current.set(key(inspected), inspected);
      } else {
        notice = unavailable ? 'The inspected item could not be refreshed.' : 'The inspected item is no longer in this queue.';
        if (expanded) untrack(() => options.close(inspected));
      }
    } else if (expanded && inspected) notice = '';

    if (hold || anchor) {
      const ordered: T[] = [];
      for (const row of old) {
        const next = current.get(key(row));
        if (next) { ordered.push(next); current.delete(key(row)); }
      }
      shown = [...ordered, ...current.values()];
    } else shown = live;
    if (anchor && top !== undefined) void tick().then(() => {
      if (!anchor.isConnected && document.activeElement === document.body && index >= 0) {
        const adjacent = host?.querySelectorAll<HTMLElement>('[data-row-primary]');
        adjacent?.[Math.min(index, adjacent.length - 1)]?.focus();
      } else if (anchor === document.activeElement && host) {
        host.scrollTop += anchor.getBoundingClientRect().top - top;
        window.scrollBy(0, anchor.getBoundingClientRect().top - top);
      }
    });
  });
  return { get rows() { return shown; }, get notice() { return notice; }, track, release };
}
