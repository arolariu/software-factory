import { TOAST_DEFAULT_DURATION_MS, TOAST_ERROR_DURATION_MS } from '../constants.js';

/** Default auto-dismissal duration in milliseconds for stacked toast entries. */
export const toastDurationMs = TOAST_DEFAULT_DURATION_MS;

/** Feedback accepted by existing save handlers. */
export interface ToastNotification { kind: 'success' | 'error'; message: string }

/** Feedback in the shared stack. Action callbacks are single use. */
export interface ToastInput {
  readonly message: string;
  readonly tone?: 'success' | 'info' | 'action' | 'error';
  readonly activate?: () => void;
  readonly action?: { label: string; onAction: () => void };
  readonly durationMs?: number;
}

/** Timer state is shared with the visual countdown. */
export interface ToastEntry extends ToastInput {
  readonly id: number;
  readonly tone: NonNullable<ToastInput['tone']>;
  readonly durationMs: number;
  repeatCount: number;
  paused: boolean;
  remaining: number;
}

type ToastHold = 'hidden' | 'modal';

/** The host holds the whole queue; hover and focus pause individual entries. */
export interface ToastQueue {
  readonly entries: readonly ToastEntry[];
  push(input: ToastInput): number;
  show(message: string, activate?: () => void): void;
  dismiss(id: number): void;
  runActivation(id: number): void;
  hold(reason: ToastHold, active: boolean): void;
  setConcealed(id: number, hidden: boolean): void;
  pause(id: number): void;
  resume(id: number): void;
  dispose(): void;
}

/** Creates a reactive {@link ToastQueue} with per-entry auto-dismiss timers. */
export function createToastQueue(durationMs = toastDurationMs): ToastQueue {
  let nextId = 0;
  let entries = $state<ToastEntry[]>([]);
  const timers = new Map<number, { timer: ReturnType<typeof setTimeout>; expires: number }>();
  const holds = new Set<ToastHold>();
  const interacting = new Set<number>();
  const concealed = new Set<number>();
  const consumed = new WeakSet<() => void>();
  const activation = (toast: ToastInput) => toast.action?.onAction ?? toast.activate;

  function stop(id: number) {
    clearTimeout(timers.get(id)?.timer);
    timers.delete(id);
  }

  function remove(matches: (entry: ToastEntry) => boolean) {
    entries = entries.filter((entry) => {
      if (!matches(entry)) return true;
      stop(entry.id);
      interacting.delete(entry.id);
      concealed.delete(entry.id);
      return false;
    });
  }

  function dismiss(id: number) {
    remove((entry) => entry.id === id);
  }

  function start(entry: ToastEntry) {
    stop(entry.id);
    if (entry.paused) return;
    timers.set(entry.id, {
      expires: Date.now() + entry.remaining,
      timer: setTimeout(() => dismiss(entry.id), entry.remaining),
    });
  }

  function syncPause(entry: ToastEntry) {
    const paused = holds.size > 0 || interacting.has(entry.id) || concealed.has(entry.id);
    if (entry.paused === paused) return;
    entry.paused = paused;
    if (!paused) return start(entry);
    entry.remaining = Math.max(0, timers.get(entry.id)!.expires - Date.now());
    stop(entry.id);
  }

  function interact(id: number, active: boolean) {
    const entry = entries.find((item) => item.id === id);
    if (!entry) return;
    if (active) interacting.add(id);
    else interacting.delete(id);
    syncPause(entry);
  }

  function push(input: ToastInput) {
    const tone = input.tone ?? 'success';
    const duration = input.durationMs ?? (tone === 'error' ? TOAST_ERROR_DURATION_MS : durationMs);
    const run = activation(input);
    if (run && consumed.has(run)) input = { message: input.message };
    const last = entries.at(-1);
    if (last && last.tone === tone && last.message === input.message &&
        last.activate === input.activate && last.action?.onAction === input.action?.onAction) {
      last.repeatCount++;
      last.remaining = last.durationMs;
      start(last);
      return last.id;
    }
    const entry = { ...input, tone, id: ++nextId, repeatCount: 1, durationMs: duration, remaining: duration, paused: holds.size > 0 };
    entries.push(entry);
    start(entry);
    return entry.id;
  }

  function runActivation(id: number) {
    const toast = entries.find((entry) => entry.id === id);
    const run = toast && activation(toast);
    if (!run) return;
    consumed.add(run);
    remove((entry) => activation(entry) === run);
    run();
  }

  return {
    get entries() { return entries; },
    push,
    show(message, activate) { push({ message, ...(activate && { activate }) }); },
    dismiss,
    runActivation,
    hold(reason, active) {
      if (holds.has(reason) === active) return;
      if (active) holds.add(reason);
      else holds.delete(reason);
      entries.forEach(syncPause);
    },
    setConcealed(id, hidden) {
      if (!hidden && !concealed.has(id)) return;
      const entry = entries.find((item) => item.id === id);
      if (!entry || (entry.tone !== 'error' && !activation(entry))) return;
      if (hidden) concealed.add(id);
      else concealed.delete(id);
      syncPause(entry);
    },
    pause(id) { interact(id, true); },
    resume(id) { interact(id, false); },
    dispose() {
      for (const { timer } of timers.values()) clearTimeout(timer);
      timers.clear();
      // Session retirement reuses the host, so its document holds still apply.
      interacting.clear();
      concealed.clear();
      entries = [];
    },
  };
}
