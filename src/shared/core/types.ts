/** Authenticated owner identity resolved from a verified portal session. */
export interface Requester {
  /** Opaque identifier of the signed-in portal owner. */
  readonly id: string;
}

/** Value that may be returned either synchronously or via a `Promise`. */
export type MaybePromise<T> = T | Promise<T>;
