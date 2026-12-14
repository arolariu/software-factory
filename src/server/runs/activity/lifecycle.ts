import { createHash } from 'node:crypto';
import { fitActivityPayload, MAX_ACTIVITY_PAYLOAD_JSON_CHARS, redactSecrets } from './redact.js';
import type { ActivityEventInput } from './types.js';

export interface LifecycleActivitySource {
  occurredAt: number;
  kind: string;
  pieceId: string | null;
  label: string;
}

export function lifecycleActivitySdkType(kind: string): string {
  return kind === 'state' ? 'engine.state_changed' : `engine.${kind}`;
}

export function lifecycleActivitySourceVersion(
  item: LifecycleActivitySource,
  occurrence = 0,
): string {
  const digest = createHash('sha256')
    .update(`${item.occurredAt}\0${item.kind}\0${item.pieceId ?? ''}\0${item.label}\0${occurrence}`)
    .digest('hex');
  return `lifecycle:${digest}`;
}

export function buildLifecycleActivityEvent(
  runId: string,
  item: LifecycleActivitySource,
  occurrence = 0,
  options?: { mirrored?: boolean },
): ActivityEventInput {
  const sourceVersion = lifecycleActivitySourceVersion(item, occurrence);
  const sdkType = lifecycleActivitySdkType(item.kind);
  const redactedTitle = redactSecrets(item.label).trim();
  const title = (redactedTitle || sdkType).slice(0, 300);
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
