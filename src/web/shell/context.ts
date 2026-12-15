import { getContext, setContext } from 'svelte';
import type { Freshness } from './freshness.js';
import type { ToastNotification } from './toast.js';

function draftStore(canUse: () => boolean) {
  const slots = new Map<string, unknown>();
  let active = true;
  return {
    read<T>(key: string, accepts: (value: unknown) => value is T): T | undefined {
      const value = slots.get(key);
      return active && canUse() && accepts(value) ? value : undefined;
    },
    put(key: string, value: unknown) {
      if (active && canUse()) slots.set(key, value);
    },
    drop(key: string) { slots.delete(key); },
    retire() { active = false; slots.clear(); },
  };
}

export function createDrafts(canUse = () => true) {
  const owner = draftStore(canUse);
  const repositories = new Map<string, ReturnType<typeof draftStore>>();
  let queues = draftStore(canUse);
  return {
    ...owner,
    get queues() { return queues; },
    forConnection(id: string) {
      let store = repositories.get(id);
      if (!store) {
        store = draftStore(canUse);
        repositories.set(id, store);
      }
      return store;
    },
    retireConnection(id: string) {
      repositories.get(id)?.retire();
      repositories.delete(id);
      // A queue can contain results from several repositories.
      queues.retire();
      queues = draftStore(canUse);
    },
    retire() {
      owner.retire();
      queues.retire();
      for (const store of repositories.values()) store.retire();
      repositories.clear();
    },
  };
}

export interface ShellPorts {
  readonly drafts: ReturnType<typeof createDrafts>;
  guardLeave?(unsafe: () => boolean): () => void;
  locationChanged(): void;
  readonly scope: string | null;        // a repository ID, or null for all repositories
  readonly scopeName: string | null;    // the scoped connection's name
  setScope(repoId: string | null): void;
  readonly accessVersion: number;       // increases whenever a check changes any connection's access
  checkAccess(connectionId: string): Promise<void>;
  reportFreshness(freshness: Freshness | null): void;
  notifyToast(notification: ToastNotification): void;
  showToast(message: string, activate?: () => void): void;
  navigate(href: string): void;
  refreshSummary?(): void;
  refreshSession?(): void;
}

const key = Symbol('shell');
const standalone: Omit<ShellPorts, 'drafts'> = {
  locationChanged() {}, scope: null, scopeName: null, setScope() {},
  accessVersion: 0, checkAccess: () => Promise.resolve(), reportFreshness() {}, notifyToast() {}, showToast() {}, navigate() {},
  refreshSummary() {}, refreshSession() {},
};

export function provideShell(ports: ShellPorts): void {
  setContext(key, ports);
}

// The shell's ports, or standalone no-ops when a page mounts alone.
export function useShell(): ShellPorts {
  return getContext<ShellPorts | undefined>(key) ?? { ...standalone, drafts: createDrafts() };
}

// Each queue owns its snapshot type. Only an opaque lookup key travels with the history entry.
export function defineQueue<T>() {
  class Position {
    readonly href: string;
    readonly control: string;
    readonly filters: T;
    constructor(link: HTMLAnchorElement, control: string, filters: T) {
      this.href = link.href;
      this.control = control;
      this.filters = filters;
    }
  }
  return (capture: () => T) => {
    const { drafts, locationChanged } = useShell();
    const id: unknown = history.state?.queue;
    const saved = typeof id === 'string'
      ? drafts.queues.read(`queue:${id}`, (item): item is Position => item instanceof Position)
      : undefined;
    let pending = saved;

    function remember(link: HTMLAnchorElement, control = '') {
      if (pending?.href === link.href && pending.control === control) {
        pending = undefined;
        // The row may arrive after the owner has already focused a different control.
        if (document.activeElement?.id === 'workspace') link.focus();
      }
      function keep(event: MouseEvent) {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || link.target) return;
        const entry: unknown = history.state?.queue;
        const queue = typeof entry === 'string' ? entry : crypto.randomUUID();
        drafts.queues.put(`queue:${queue}`, new Position(link, control, capture()));
        history.replaceState({ ...history.state, queue }, '');
        locationChanged();
      }
      link.addEventListener('click', keep);
      return { destroy: () => link.removeEventListener('click', keep) };
    }
    return { saved: saved?.filters, remember };
  };
}

// A mount() context for tests.
export function shellContext(ports: Partial<ShellPorts>): Map<unknown, unknown> {
  return new Map([[key, { ...standalone, drafts: createDrafts(), ...ports }]]);
}
