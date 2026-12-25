// `String.fromCharCode` takes one argument per byte, so a large file would overflow the call stack.
const CHUNK_BYTES = 0x8000;

/** Encodes `bytes` as standard base64. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(start, start + CHUNK_BYTES));
  }
  return btoa(binary);
}
