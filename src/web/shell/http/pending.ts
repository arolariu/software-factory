export type Read<T> = (signal: AbortSignal) => Promise<T>;
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
export interface Pending<T> {
  result: Promise<Outcome<T>>;
  readonly signal: AbortSignal;
  readonly read: Read<T>;
  cancel(): void;
}

/** Start before mount, including a rejection handler for an abandoned navigation. */
export function beginRead<T>(read: Read<T>): Pending<T> {
  const controller = new AbortController();
  async function run(): Promise<Outcome<T>> {
    try {
      const value = await read(controller.signal);
      controller.signal.throwIfAborted();
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error };
    }
  }
  return { result: run(), read, signal: controller.signal, cancel: () => controller.abort() };
}
