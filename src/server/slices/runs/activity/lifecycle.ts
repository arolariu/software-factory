import {
  fitActivityPayload,
  lifecycleActivitySdkType,
  lifecycleActivitySourceVersion,
  MAX_ACTIVITY_PAYLOAD_JSON_CHARS,
  MAX_ACTIVITY_TITLE_CHARS,
  redactSecrets,
  type LifecycleActivitySource,
} from '../../../core/security/activity-redact.js';
import type { ActivityEventInput } from './types.js';

export { lifecycleActivitySdkType, lifecycleActivitySourceVersion, type LifecycleActivitySource };

/** Projects a run-engine lifecycle activity row into a sanitized, deduplicated {@link ActivityEventInput}. */
export function buildLifecycleActivityEvent(
  runId: string,
  item: LifecycleActivitySource,
  occurrence = 0,
  options?: { mirrored?: boolean },
): ActivityEventInput {
  const sourceVersion = lifecycleActivitySourceVersion(item, occurrence);
  const sdkType = lifecycleActivitySdkType(item.kind);
  const redactedTitle = redactSecrets(item.label).trim();
  const title = (redactedTitle || sdkType).slice(0, MAX_ACTIVITY_TITLE_CHARS);
  const payload = fitActivityPayload(
    {
      kind: item.kind,
      label: item.label,
      ...(options?.mirrored ? { mirrored: true } : {}),
      ...(item.pieceId !== null ? { pieceId: item.pieceId } : {}),
    },
    MAX_ACTIVITY_PAYLOAD_JSON_CHARS,
  );
  return {
    runId,
    pieceId: item.pieceId,
    sessionRowId: null,
    runtimeSource: 'engine',
    eventId: sourceVersion,
    sourceVersion,
    parentEventId: null,
    sdkType,
    category: 'lifecycle',
    level: 3,
    status: 'info',
    title,
    payload,
    occurredAt: item.occurredAt,
  };
}
