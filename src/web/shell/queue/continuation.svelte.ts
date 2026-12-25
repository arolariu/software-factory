import { accessProblem } from '../http/client.js';

/** A continuation belongs to one snapshot, not the whole page lifetime. */
export function createContinuation() {
  let controller: AbortController | undefined;
  const state = $state({ loading: false, failed: false });

  function reset() {
    controller?.abort();
    state.loading = false;
    state.failed = false;
  }

  async function load<T>(
    loader: { readonly signal: AbortSignal; readonly data: unknown; readonly pending: boolean; markSignedOut(): void },
    read: (signal: AbortSignal) => Promise<T>,
    apply: (value: T) => void,
  ) {
    if (loader.pending || state.loading || loader.signal.aborted) return;
    controller = new AbortController();
    const signal = AbortSignal.any([loader.signal, controller.signal]);
    const snapshot = loader.data;
    const current = () => !signal.aborted && snapshot === loader.data;
    state.loading = true;
    state.failed = false;
    let value: T;
    try {
      value = await read(signal);
    } catch (error) {
      if (!current()) return;
      if (accessProblem(error) === 'AUTH_REQUIRED') loader.markSignedOut();
      else state.failed = true;
      return;
    } finally {
      if (!signal.aborted) state.loading = false;
    }
    if (current()) apply(value);
  }

  return { state, reset, load };
}
