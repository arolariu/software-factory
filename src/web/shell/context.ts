import { getContext, setContext } from 'svelte';
import type { ToastInput, ToastNotification } from './feedback/toasts.svelte.js';
import type { ConfirmRequest } from './feedback/confirm.svelte.js';
import type { ShellPulse } from './shell-pulse.svelte.js';
import type { Freshness } from './layout/freshness.js';

export type DraftArea = 'Issues' | 'Jobs' | 'Agents' | 'Skills' | 'Plugins' | 'Runs';

function draftStore(canUse: () => boolean) {
  const slots = new Map<string, unknown>();
  const tags = new Map<string, DraftArea>();
  const readers = new Set<{ area: DraftArea; dirty: () => boolean }>();
  let active = true;
  return {
    hasAny: () => active && canUse() && slots.size > 0,
    hasLiveEdits: () => active && [...readers].some(({ dirty }) => dirty()),
    areas(): readonly DraftArea[] {
      if (!active || !canUse()) return [];
      const areas = new Set(tags.values());
      for (const { area, dirty } of readers) if (dirty()) areas.add(area);
      return [...areas];
    },
    watch(area: DraftArea, dirty: () => boolean): () => void {
      const reader = { area, dirty };
      if (active) readers.add(reader);
      return () => { readers.delete(reader); };
    },
    read<T>(key: string, accepts: (value: unknown) => value is T): T | undefined {
      const value = slots.get(key);
      return active && canUse() && accepts(value) ? value : undefined;
    },
    put(key: string, value: unknown, area?: DraftArea): void {
      if (!active || !canUse()) return;
      slots.set(key, value);
      if (area) tags.set(key, area);
      else tags.delete(key);
    },
    drop(key: string) { slots.delete(key); tags.delete(key); },
    retire() { active = false; slots.clear(); tags.clear(); readers.clear(); },
  };
}

/**
 * Creates an in-memory draft and queue-scroll store scoped to the active owner and connected repositories.
 */
export function createDrafts(canUse = () => true) {
  const owner = draftStore(canUse);
  const repositories = new Map<string, ReturnType<typeof draftStore>>();
  let queues = draftStore(canUse);
  let retired = false;
  return {
    ...owner,
    hasAny: () => owner.hasAny() || [...repositories.values()].some((store) => store.hasAny()),
    hasLiveEdits: () => owner.hasLiveEdits() || [...repositories.values()].some((store) => store.hasLiveEdits()),
    areas(): readonly DraftArea[] {
      const areas = new Set(owner.areas());
      for (const store of repositories.values()) for (const area of store.areas()) areas.add(area);
      return [...areas];
    },
    get queues() { return queues; },
    forConnection(id: string) {
      if (retired) return owner;
      let store = repositories.get(id);
      if (!store) {
        store = draftStore(canUse);
        repositories.set(id, store);
      }
      return store;
    },
    retireConnection(id: string) {
      if (retired) return;
      repositories.get(id)?.retire();
      repositories.delete(id);
      // A queue can contain results from several repositories.
      queues.retire();
      queues = draftStore(canUse);
    },
    retire() {
      retired = true;
      owner.retire();
      queues.retire();
      for (const store of repositories.values()) store.retire();
      repositories.clear();
    },
  };
}

/** One connection in the current session's access-check batch. */
export interface AccessProgress {
  id: string;
  state: 'waiting' | 'checking' | 'checked' | 'unconfirmed';
}

/** Typed Svelte context ports exposed by `AppShell` to portal pages and widgets. */
export interface ShellPorts {
  /** Ephemeral draft and queue-position cache retired on sign-out or connection loss. */
  readonly drafts: ReturnType<typeof createDrafts>;
  /** Current owner attention from the shared summary read. */
  readonly pulse?: ShellPulse;
  /** Report the last confirmed host label without fetching Settings again. */
  reportDeviceLabel?(label: string): void;
  /** Discard recoverable edits only when a confirmed navigation actually leaves the page. */
  guardLeave?(unsafe: () => boolean | string, onDiscard?: () => void): () => void;
  /** Ask before abandoning local changes or performing a destructive action. */
  confirm?(request: ConfirmRequest): Promise<boolean>;
  /** Synchronizes shell navigation state after direct `history.pushState` / `replaceState` updates. */
  locationChanged(): void;
  /** Active repository `repoId` filter, or `null` when viewing all repositories. */
  readonly scope: string | null;
  /** Display name of the scoped repository connection, or `null` when unscoped. */
  readonly scopeName: string | null;
  /** Updates the active repository scope (`null` selects all repositories). */
  setScope(repoId: string | null): void;
  /** Monotonic counter incremented whenever an access check mutates connection access states. */
  readonly accessVersion: number;
  /** Triggers an access verification check for `connectionId`. */
  checkAccess(connectionId: string): Promise<void>;
  checkRemaining?(ids: readonly string[]): Promise<void>;
  readonly accessProgress?: readonly AccessProgress[];
  /** Reports the current page's data freshness indicator to the top bar. */
  reportFreshness(freshness: Freshness | null): void;
  /** Displays save feedback in the shared stack. */
  notifyToast(notification: ToastNotification): void;
  /** Show a timed notice with an optional action. */
  pushToast?(input: ToastInput): number;
  /** Enqueues an actionable or informational toast in the bottom-right toast host. */
  showToast(message: string, activate?: () => void): void;
  /** Navigates to `href` inside the SPA router. */
  navigate(href: string): void;
  /** Refreshes top-bar run and online-runner summary counts. */
  refreshSummary?(): void;
  /** Reloads authenticated owner, Copilot account, and connection session state. */
  refreshSession?(): void;
}

const key = Symbol('shell');
const standalone: Omit<ShellPorts, 'drafts'> = {
  locationChanged() {}, scope: null, scopeName: null, setScope() {},
  accessVersion: 0, checkAccess: () => Promise.resolve(), reportFreshness() {}, notifyToast() {}, showToast() {}, navigate() {},
  refreshSummary() {}, refreshSession() {},
};

/** Installs `ports` into Svelte component context for descendant shell consumers. */
export function provideShell(ports: ShellPorts): void {
  setContext(key, ports);
}

/** Reads {@link ShellPorts} from Svelte context, falling back to standalone no-ops in isolated component mounts. */
export function useShell(): ShellPorts {
  return getContext<ShellPorts | undefined>(key) ?? { ...standalone, drafts: createDrafts() };
}

/**
 * Defines a typed list-queue history helper that restores filter state and focused row links across Back/Forward.
 */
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

/** Builds a Svelte `mount(..., { context })` map pre-populated with partial {@link ShellPorts} overrides for tests. */
export function shellContext(ports: Partial<ShellPorts>): Map<unknown, unknown> {
  return new Map([[key, { ...standalone, drafts: createDrafts(), ...ports }]]);
}
