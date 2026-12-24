import { describe, expect, it } from 'vitest';
import { buildLifecycleActivityEvent } from './lifecycle.js';
import {
  fitActivityPayload,
  lifecycleActivitySdkType,
  lifecycleActivitySourceVersion,
  redactAndTruncate,
  redactSecrets,
} from '../../../core/security/activity-redact.js';

describe('runs activity redaction and lifecycle projection', () => {
  it('redacts known secrets and inline tokens through the shared security kernel', () => {
    const secret = 'super-secret-value-12345';
    expect(redactSecrets(`Authorization: Bearer ${secret}`, [secret])).toBe('Authorization: Bearer [REDACTED]');
    const bounded = redactAndTruncate(`token=${secret}`, { maxChars: 64, knownSecrets: [secret] });
    expect(bounded.text).not.toContain(secret);
    expect(fitActivityPayload({ apiKey: secret, note: 'safe' }, 1024, [secret])).toEqual({
      apiKey: '[REDACTED]',
      note: 'safe',
    });
  });

  it('builds deterministic deduplicated engine lifecycle activity events with secret-scrubbed titles', () => {
    const source = {
      occurredAt: 1_700_000_000_000,
      kind: 'state',
      pieceId: 'piece-1',
      label: 'Authorization: Bearer synthetic-value',
    };
    const ev = buildLifecycleActivityEvent('run-1', source, 2, { mirrored: true });
    expect(ev.sdkType).toBe(lifecycleActivitySdkType('state'));
    expect(ev.sourceVersion).toBe(lifecycleActivitySourceVersion(source, 2));
    expect(ev.title).toBe('Authorization: Bearer [REDACTED]');
    expect(ev.payload).toMatchObject({
      kind: 'state',
      label: 'Authorization: Bearer [REDACTED]',
      mirrored: true,
      pieceId: 'piece-1',
    });
  });
});
