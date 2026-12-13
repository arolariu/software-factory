import { describe, expect, it } from 'vitest';
import { maxConsoleInlineChars, redactAndTruncate, redactSecrets, truncateConsoleText } from './redact.js';

describe('redactSecrets (Review Focus #4)', () => {
  it('redacts GitHub tokens, Authorization headers, JWTs, PEM keys, and explicit runtime secrets', () => {
    const rawToken = 'ghu_SuperSecretRuntimeToken1234567890';
    const explicitSecret = 'custom-secret-value-987654321';
    const b64Secret = Buffer.from(`x-access-token:${explicitSecret}`, 'utf8').toString('base64');
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----';
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const input = [
      `ghp: ghp_1234567890abcdefghijklmnop`,
      `pat: github_pat_11ABCDEFGH0123456789_xyz9876543210`,
      `ghu: ${rawToken}`,
      `header1: Authorization: Bearer some-bearer-token-value`,
      `header2: Authorization: Basic dXNlcjpwYXNz`,
      `jsonBasic: {"Authorization":"Basic am9objpzZWNyZXQ="}`,
      `jsonBearer: {"authorization": "Bearer json-bearer-secret", "ok": true}`,
      `escapedJsonBasic: {\\"Authorization\\":\\"Basic ZXNjYXBlZDpwYXNz\\"}`,
      `escapedShellHeader: {"command":"curl -H \\"Authorization: Bearer escaped-bearer-secret\\" https://example.test"}`,
      `singleQuoted: {'Authorization': 'token single-quoted-secret'}`,
      `jwt: ${jwt}`,
      `pem: ${pem}`,
      `explicit: ${explicitSecret}`,
      `explicitB64: ${b64Secret}`,
      `safe: normal output line`,
    ].join('\n');

    const output = redactSecrets(input, [explicitSecret, b64Secret, 'short']);

    expect(output).not.toContain('ghp_1234567890');
    expect(output).not.toContain('github_pat_11');
    expect(output).not.toContain(rawToken);
    expect(output).not.toContain('some-bearer-token-value');
    expect(output).not.toContain('dXNlcjpwYXNz');
    expect(output).not.toContain('am9objpzZWNyZXQ=');
    expect(output).not.toContain('json-bearer-secret');
    expect(output).not.toContain('ZXNjYXBlZDpwYXNz');
    expect(output).not.toContain('escaped-bearer-secret');
    expect(output).not.toContain('single-quoted-secret');
    expect(output).not.toContain('eyJhbGci');
    expect(output).not.toContain('MIIEvQIBADAN');
    expect(output).not.toContain(explicitSecret);
    expect(output).not.toContain(b64Secret);
    expect(output).toContain('[REDACTED]');
    expect(output).toContain('safe: normal output line');
  });

  it('truncates oversized console text with originalChars metadata', () => {
    const short = truncateConsoleText('hello', 10);
    expect(short).toEqual({ text: 'hello', truncated: false });

    const longInput = 'a'.repeat(maxConsoleInlineChars + 50);
    const clipped = truncateConsoleText(longInput);
    expect(clipped.truncated).toBe(true);
    expect(clipped.originalChars).toBe(maxConsoleInlineChars + 50);
    expect(clipped.text.length).toBeLessThanOrEqual(maxConsoleInlineChars);
  });

  it('redacts before truncating in redactAndTruncate', () => {
    const res = redactAndTruncate(`token=gho_abcdefghijklmnopqrstuvwxyz1234 ${'x'.repeat(200)}`, { maxChars: 60 });
    expect(res.truncated).toBe(true);
    expect(res.text).toContain('[REDACTED]');
    expect(res.text).not.toContain('gho_');
  });
});
