import { TOAST_DEFAULT_DURATION_MS } from '../constants.js';

/** Default auto-dismissal duration in milliseconds for stacked toast entries. */
export const toastDurationMs = TOAST_DEFAULT_DURATION_MS;

/** Individual entry in the stacked bottom-right {@link ToastQueue}. */
export interface ToastEntry {
  readonly id: number;
  readonly message: string;
  readonly activate?: () => void;
}

/** Reactive stacked toast queue supporting hover/focus pause and optional click activation. */
export interface ToastQueue {
  readonly entries: readonly ToastEntry[];
  show(message: string, activate?: () => void): void;
  dismiss(id: number): void;
  runActivation(id: number): void;
  pause(id: number): void;
  resume(id: number): void;
  dispose(): void;
}

/** Creates a reactive {@link ToastQueue} with per-entry auto-dismiss timers. */
export function createToastQueue(durationMs = toastDurationMs): ToastQueue {
  let nextId = 0;
  let entries = $state<ToastEntry[]>([]);
  const timers = new Map<number, ReturnType<typeof setTimeout>>();

  function pause(id: number) {
    const timer = timers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(id);
  }

  function dismiss(id: number) {
    pause(id);
    entries = entries.filter((toast) => toast.id !== id);
  }

  function runActivation(id: number) {
    const toast = entries.find((entry) => entry.id === id);
    if (!toast?.activate) return;
    dismiss(id);
    toast.activate();
  }

  return {
    get entries() { return entries; },
    show(message, activate) {
      const id = ++nextId;
      entries = [...entries, { id, message, ...(activate && { activate }) }];
      timers.set(id, setTimeout(() => dismiss(id), durationMs));
    },
    dismiss,
    runActivation,
    pause,
    resume(id) {
      if (!entries.some((toast) => toast.id === id)) return;
      pause(id);
      timers.set(id, setTimeout(() => dismiss(id), durationMs));
    },
    dispose() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      entries = [];
    },
  };
}
