export type Read<T> = (signal: AbortSignal) => Promise<T>;
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
export interface Pending<T> {
  result: Promise<Outcome<T>>;
  readonly signal: AbortSignal;
  readonly read: Read<T>;
  cancel(): void;
}

export async function resolveRead<T>(read: Read<T>, signal: AbortSignal): Promise<Outcome<T>> {
  try {
    const value = await read(signal);
    signal.throwIfAborted();
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Start before mount, including a rejection handler for an abandoned navigation. */
export function beginRead<T>(read: Read<T>): Pending<T> {
  const controller = new AbortController();
  return { result: resolveRead(read, controller.signal), read, signal: controller.signal, cancel: () => controller.abort() };
}
