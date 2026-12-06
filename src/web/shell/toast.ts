export type ToastKind = 'success' | 'error';

export interface ToastNotification {
  kind: ToastKind;
  message: string;
}

export interface ActiveToast extends ToastNotification {
  id: number;
}

export class ToastController {
  private sequence = 0;
  private active: ActiveToast | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly update: (toast: ActiveToast | null) => void;

  constructor(update: (toast: ActiveToast | null) => void) {
    this.update = update;
  }

  show(notification: ToastNotification): void {
    this.clearTimer();
    const toast = { ...notification, id: ++this.sequence };
    this.active = toast;
    this.update(toast);
    this.timer = setTimeout(() => {
      if (this.active?.id === toast.id) this.dismiss(toast.id);
    }, notification.kind === 'success' ? 5_000 : 10_000);
  }

  dismiss(id = this.active?.id): void {
    if (id === undefined || this.active?.id !== id) return;
    this.clearTimer();
    this.active = null;
    this.update(null);
  }

  dispose(): void {
    this.clearTimer();
    this.active = null;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
