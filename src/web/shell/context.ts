import { getContext, setContext } from 'svelte';

export interface ShellPorts { locationChanged(): void }

const key = Symbol('shell');
const standalone: ShellPorts = { locationChanged() {} };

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
