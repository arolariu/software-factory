import { getContext, setContext } from 'svelte';
import type { Freshness } from './freshness.js';
import type { ToastNotification } from './toast.js';

export interface ShellPorts {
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
const standalone: ShellPorts = {
  locationChanged() {}, scope: null, scopeName: null, setScope() {},
  accessVersion: 0, checkAccess: () => Promise.resolve(), reportFreshness() {}, notifyToast() {}, showToast() {}, navigate() {},
  refreshSummary() {}, refreshSession() {},
};

export function provideShell(ports: ShellPorts): void {
  setContext(key, ports);
}

// The shell's ports, or standalone no-ops when a page mounts alone.
export function useShell(): ShellPorts {
  return getContext<ShellPorts | undefined>(key) ?? standalone;
}

// A mount() context for tests.
export function shellContext(ports: Partial<ShellPorts>): Map<unknown, unknown> {
  return new Map([[key, { ...standalone, ...ports }]]);
}
