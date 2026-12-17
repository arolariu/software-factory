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

/** Reactive stacked toast queue supporting hover/focus pause and optional click activation. */
export interface ToastQueue {
  readonly entries: readonly ToastEntry[];
  push(input: ToastInput): number;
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
  const timers = new Map<number, { timer: ReturnType<typeof setTimeout>; expires: number }>();

  function stop(id: number) {
    clearTimeout(timers.get(id)?.timer);
    timers.delete(id);
  }

  function dismiss(id: number) {
    stop(id);
    entries = entries.filter((toast) => toast.id !== id);
  }

  function start(entry: ToastEntry) {
    stop(entry.id);
    if (entry.paused) return;
    timers.set(entry.id, {
      expires: Date.now() + entry.remaining,
      timer: setTimeout(() => dismiss(entry.id), entry.remaining),
    });
  }

  function push(input: ToastInput) {
    const tone = input.tone ?? 'success';
    const duration = input.durationMs ?? (tone === 'error' ? TOAST_ERROR_DURATION_MS : durationMs);
    const last = entries.at(-1);
    if (last && last.tone === tone && last.message === input.message &&
        last.activate === input.activate && last.action?.onAction === input.action?.onAction) {
      last.repeatCount++;
      last.remaining = last.durationMs;
      start(last);
      return last.id;
    }
    const entry = { ...input, tone, id: ++nextId, repeatCount: 1, durationMs: duration, remaining: duration, paused: false };
    entries.push(entry);
    start(entry);
    return entry.id;
  }

  function runActivation(id: number) {
    const toast = entries.find((entry) => entry.id === id);
    const run = toast?.action?.onAction ?? toast?.activate;
    if (!run) return;
    dismiss(id);
    run();
  }

  return {
    get entries() { return entries; },
    push,
    show(message, activate) { push({ message, ...(activate && { activate }) }); },
    dismiss,
    runActivation,
    pause(id) {
      const entry = entries.find((item) => item.id === id);
      const running = timers.get(id);
      if (!entry || !running) return;
      entry.paused = true;
      entry.remaining = Math.max(0, running.expires - Date.now());
      stop(id);
    },
    resume(id) {
      const entry = entries.find((item) => item.id === id);
      if (!entry?.paused) return;
      entry.paused = false;
      start(entry);
    },
    dispose() {
      for (const { timer } of timers.values()) clearTimeout(timer);
      timers.clear();
      entries = [];
    },
  };
}
