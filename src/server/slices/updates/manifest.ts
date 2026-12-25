import { VERSION_PATTERN } from '../../../shared/core/constants.js';
import { MAX_MANIFEST_BYTES } from './constants.js';

/**
 * The version a release's update file offers, or null if the file is too big, isn't JSON or doesn't carry a strict `x.y.z`.
 * Nothing else in the file is read: not its notes and not any address.
 */
export function readManifest(text: string): { version: string } | null {
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { version } = parsed as { version?: unknown };
  if (typeof version !== 'string') return null;
  const bare = version.startsWith('v') ? version.slice(1) : version;
  return VERSION_PATTERN.test(bare) ? { version: bare } : null;
}
