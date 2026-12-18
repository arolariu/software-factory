/** The action, its consequence and the explicit owner choice. */
export interface ConfirmRequest {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'neutral';
}

/** Reject overlapping requests rather than applying one answer to two actions. */
export function createConfirmController() {
  let active = $state.raw<ConfirmRequest | null>(null);
  let finish: ((answer: boolean) => void) | undefined;
  function resolve(answer: boolean) {
    active = null;
    finish?.(answer);
    finish = undefined;
  }
  return {
    get active() { return active; },
    ask(request: ConfirmRequest): Promise<boolean> {
      if (active) return Promise.resolve(false);
      active = request;
      return new Promise((done) => { finish = done; });
    },
    resolve,
    dispose() { resolve(false); },
  };
}
