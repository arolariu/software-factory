import { getContext, setContext } from 'svelte';
import type { ToastInput, ToastNotification } from './feedback/toasts.svelte.js';
import type { ConfirmRequest } from './feedback/confirm.svelte.js';
import type { ShellPulse } from './shell-pulse.svelte.js';
import type { Freshness } from './layout/freshness.js';
import type { ReadKey } from './http/route-read.svelte.js';
import type { Outcome } from './http/pending.js';
import type { RegisterId, RegisterPage } from './http/register-read.svelte.js';

function draftStore(canUse: () => boolean) {
  const slots = new Map<string, unknown>();
  let active = true;
  return {
    hasAny: () => active && canUse() && slots.size > 0,
    has: (key: string) => active && canUse() && slots.has(key),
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

/**
 * Creates an in-memory draft and queue-scroll store scoped to the active owner and connected repositories.
 */
export function createDrafts(canUse = () => true) {
  const owner = draftStore(canUse);
  const repositories = new Map<string, ReturnType<typeof draftStore>>();
  let queues = draftStore(canUse);
  return {
    ...owner,
    hasAny: () => owner.hasAny() || [...repositories.values()].some((store) => store.hasAny()),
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

export interface PortalEntry {
  scope?: string | null;
  queue?: string;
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
  readonly url: URL;
  readonly entry: PortalEntry;
  readonly connectionsCount: number | null;
  readonly copilotCount: number | null;
  signOut(): Promise<void>;
  sessionExpired?(): void;
  invalidate?(key: ReadKey): Promise<void>;
  /** Update display state without leaving the current editor. */
  replaceView(href: string): void;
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
  /** Reports the current page's data freshness indicator to the top bar. */
  reportFreshness(freshness: Freshness | null): void;
  reportCatalog?(id: RegisterId, page: Outcome<RegisterPage>): void;
  /** Displays save feedback in the shared stack. */
  notifyToast(notification: ToastNotification): void;
  /** Show a timed notice with an optional action. */
  pushToast?(input: ToastInput): number;
  /** Enqueues an actionable or informational toast in the bottom-right toast host. */
  showToast(message: string, activate?: () => void): void;
  /** Navigates to `href` inside the SPA router. */
  navigate(href: string, options?: { remount?: boolean }): void;
  /** Refreshes top-bar run and online-runner summary counts. */
  refreshSummary?(): void;
  /** Reloads authenticated owner, Copilot account, and connection session state. */
  refreshSession?(): void | Promise<void>;
}

const key = Symbol('shell');
const standalone: Omit<ShellPorts, 'drafts'> = {
  connectionsCount: null, copilotCount: null, signOut: () => Promise.resolve(),
  get url() { return new URL(location.href); }, entry: {}, replaceView() {}, scope: null, scopeName: null, setScope() {},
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
    const shell = useShell();
    const { drafts } = shell;
    const id = shell.entry.queue;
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
        const queue = shell.entry.queue;
        if (queue) drafts.queues.put(`queue:${queue}`, new Position(link, control, capture()));
      }
      link.addEventListener('click', keep);
      return { destroy: () => link.removeEventListener('click', keep) };
    }
    return { saved: saved?.filters, remember };
  };
}

/** Builds a Svelte `mount(..., { context })` map pre-populated with partial {@link ShellPorts} overrides for tests. */
export function shellContext(ports: Partial<ShellPorts>): Map<unknown, unknown> {
  const defaults: ShellPorts = {
    ...standalone, drafts: createDrafts(),
    replaceView(href) { history.replaceState(history.state, '', href); },
  };
  return new Map([[key, Object.defineProperties(defaults, Object.getOwnPropertyDescriptors(ports))]]);
}
