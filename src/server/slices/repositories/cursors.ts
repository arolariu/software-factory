import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiFailure } from '../../core/http/problems.js';

/** HMAC-signed cursor encoder/decoder binding pagination tokens to `(scope, revision, position)`. */
export interface CursorCodec {
  /** Encodes `(scope, revision, position)` into a tamper-evident `base64url.hmac` cursor token. */
  encode(scope: string, revision: string, position: number | string): string;
  /** Verifies and decodes `input` against `scope` and `revision`, throwing `SNAPSHOT_CHANGED` on mismatch. */
  decode<T extends number | string>(
    input: string | undefined,
    scope: string,
    revision: string,
    initial: T,
  ): T;
}

/** Creates an HMAC-SHA256 cursor codec keyed by `key` for snapshot and comment pagination. */
export function createCursorCodec(key: Uint8Array): CursorCodec {
  const mac = (encoded: string) => createHmac('sha256', key).update(encoded).digest();
  return {
    encode(scope: string, revision: string, position: number | string): string {
      const encoded = Buffer.from(JSON.stringify([scope, revision, position])).toString('base64url');
      return `${encoded}.${mac(encoded).toString('base64url')}`;
    },
    decode<T extends number | string>(
      input: string | undefined,
      scope: string,
      revision: string,
      initial: T,
    ): T {
      if (input === undefined) return initial;
      const [encoded, signature, extra] = input.split('.');
      if (!encoded || !signature || extra !== undefined) throw new ApiFailure('SNAPSHOT_CHANGED');
      const bytes = Buffer.from(signature, 'base64url');
      const expected = mac(encoded);
      if (bytes.length !== expected.length || !timingSafeEqual(bytes, expected)) {
        throw new ApiFailure('SNAPSHOT_CHANGED');
      }
      const [owner, current, value] = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf8'),
      ) as [string, string, T];
      if (owner !== scope || current !== revision || typeof value !== typeof initial) {
        throw new ApiFailure('SNAPSHOT_CHANGED');
      }
      return value;
    },
  };
}
