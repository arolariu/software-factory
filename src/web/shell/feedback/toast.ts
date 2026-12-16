import { TOAST_DEFAULT_DURATION_MS, TOAST_ERROR_DURATION_MS } from '../constants.js';

/** Severity level of a transient shell notification banner. */
export type ToastKind = 'success' | 'error';

/** Notification payload passed to {@link ToastController.show}. */
export interface ToastNotification {
  kind: ToastKind;
  message: string;
}

/** Active notification rendered by `Toast.svelte` with a unique sequence identifier. */
export interface ActiveToast extends ToastNotification {
  id: number;
}

/** Single-slot notification controller that auto-dismisses success and error banners after bounded timeouts. */
export class ToastController {
  private sequence = 0;
  private active: ActiveToast | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly update: (toast: ActiveToast | null) => void;

  constructor(update: (toast: ActiveToast | null) => void) {
    this.update = update;
  }

  /** Displays `notification`, replacing any previous banner and resetting the auto-dismiss timer. */
  show(notification: ToastNotification): void {
    this.clearTimer();
    const toast = { ...notification, id: ++this.sequence };
    this.active = toast;
    this.update(toast);
    this.timer = setTimeout(() => {
      this.dismiss(toast.id);
    }, notification.kind === 'success' ? TOAST_DEFAULT_DURATION_MS : TOAST_ERROR_DURATION_MS);
  }

  /** Dismisses the active banner if its `id` matches (or unconditionally when `id` is omitted). */
  dismiss(id = this.active?.id): void {
    if (id === undefined || this.active?.id !== id) return;
    this.clearTimer();
    this.active = null;
    this.update(null);
  }

  /** Cancels any pending auto-dismiss timer without invoking the subscriber callback. */
  dispose(): void {
    this.clearTimer();
    this.active = null;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
