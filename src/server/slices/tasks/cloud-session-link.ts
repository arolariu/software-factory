import { opaqueIdSegment } from '../../../shared/core/opaque-id.js';

const sessionIdentifier = new RegExp(`^${opaqueIdSegment}$`);

/**
 * Verifies that `raw` matches the exact canonical `https://github.com/copilot/tasks/<sessionId>` URL
 * for a valid opaque `sessionId`, returning `undefined` otherwise.
 */
export function verifiedCloudSessionUrl(sessionId: string | null, raw: unknown): string | undefined {
  if (!sessionId || !sessionIdentifier.test(sessionId)) return undefined;
  const expected = `https://github.com/copilot/tasks/${encodeURIComponent(sessionId)}`;
  return raw === expected ? expected : undefined;
}
