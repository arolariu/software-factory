import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_ACTIVITY_PAYLOAD_JSON_CHARS,
  containsSecrets,
  fitActivityPayload,
  lifecycleActivitySdkType,
  lifecycleActivitySourceVersion,
  MAX_CONSOLE_INLINE_CHARS,
  redactAndTruncate,
  redactSecrets,
  redactUrlQuerySecrets,
  truncateConsoleText,
} from './activity-redact.js';

describe('lifecycleActivitySdkType and lifecycleActivitySourceVersion', () => {
  it('maps state to engine.state_changed, prefixes custom kinds, and hashes source tuples deterministically', () => {
    expect(lifecycleActivitySdkType('state')).toBe('engine.state_changed');
    expect(lifecycleActivitySdkType('note')).toBe('engine.note');

    const first = lifecycleActivitySourceVersion({
      occurredAt: 1500,
      kind: 'state',
      pieceId: null,
      label: 'Planning',
    });
    const expectedDigest = createHash('sha256')
      .update(['1500', 'state', '', 'Planning', '0'].join('\0'))
      .digest('hex');
    expect(first).toBe(`lifecycle:${expectedDigest}`);

    const secondOccurrence = lifecycleActivitySourceVersion(
      { occurredAt: 1500, kind: 'state', pieceId: null, label: 'Planning' },
      1,
    );
    const withPiece = lifecycleActivitySourceVersion(
      { occurredAt: 1500, kind: 'state', pieceId: 'p1', label: 'Planning' },
      0,
    );
    expect(secondOccurrence).not.toBe(first);
    expect(withPiece).not.toBe(first);
  });
});

it('checks example headers recursively for credentials without relaxing activity redaction', () => {
  const example = { headers: { Accept: 'application/json' } };
  expect(containsSecrets(example)).toBe(false);
  expect(containsSecrets(JSON.stringify(example))).toBe(false);
  expect(redactSecrets(JSON.stringify(example))).toBe('{}');
  for (const name of ['Authorization', 'Proxy-Authorization', 'Cookie', 'X-API-Key', 'X-Auth-Token']) {
    expect(containsSecrets({ headers: { [name]: 'fixture' } })).toBe(true);
  }
  expect(containsSecrets({ headers: { 'X-Example': 'fixture-sensitive-value' } }, ['fixture-sensitive-value'])).toBe(true);
});

describe('activity redactSecrets and redactUrlQuerySecrets', () => {
  it('redacts PEM keys, GitHub tokens, JWTs, Authorization headers, and known secrets with base64', () => {
    const rawToken = 'ghu_SuperSecretRuntimeToken1234567890';
    const explicitSecret = 'custom-secret-value-987654321';
    const b64Secret = Buffer.from(explicitSecret, 'utf8').toString('base64');
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END RSA PRIVATE KEY-----';
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const input = [
      `ghp: ghp_1234567890abcdefghijklmnop`,
      `pat: github_pat_11ABCDEFGH0123456789_xyz9876543210`,
      `ghu: ${rawToken}`,
      `header1: Authorization: Bearer some-bearer-token-value`,
      `header2: Authorization: Basic dXNlcjpwYXNz`,
      `header3: {'Authorization': 'token single-quoted-secret'}`,
      `jsonBearer: {"authorization": "Bearer json-bearer-secret", "ok": true}`,
      `escapedShell: {"command":"curl -H \\"Authorization: Bearer escaped-bearer-secret\\" https://example.test"}`,
      `jwt: ${jwt}`,
      `pem: ${pem}`,
      `explicit: ${explicitSecret}`,
      `explicitB64: ${b64Secret}`,
      `url: https://api.example.com/v1?access_token=inline_tok_secret&ok=1`,
      `safe: normal output line`,
    ].join('\n');

    const output = redactSecrets(input, [explicitSecret, 'short']);

    expect(output).not.toContain('ghp_1234567890');
    expect(output).not.toContain('github_pat_11');
    expect(output).not.toContain(rawToken);
    expect(output).not.toContain('some-bearer-token-value');
    expect(output).not.toContain('dXNlcjpwYXNz');
    expect(output).not.toContain('single-quoted-secret');
    expect(output).not.toContain('json-bearer-secret');
    expect(output).not.toContain('escaped-bearer-secret');
    expect(output).not.toContain('eyJhbGci');
    expect(output).not.toContain('MIIEvQIBADAN');
    expect(output).not.toContain(explicitSecret);
    expect(output).not.toContain(b64Secret);
    expect(output).not.toContain('inline_tok_secret');
    expect(output).toContain('access_token=[REDACTED]&ok=1');
    expect(output).toContain('safe: normal output line');
  });

  it('redacts Basic headers embedded in ordinary and escaped JSON console text', () => {
    const header = JSON.stringify({ Authorization: 'Basic syntheticValue' });
    const output = redactSecrets(`plain: ${header}\nescaped: ${JSON.stringify(header)}`);
    expect(output).not.toContain('syntheticValue');
    expect(output.match(/\[REDACTED\]/g)).toHaveLength(2);
  });

  it('redacts all 12 sensitive URL query params while preserving non-sensitive params and punctuation', () => {
    const sensitiveParams = [
      'token',
      'access_token',
      'key',
      'api_key',
      'apikey',
      'secret',
      'password',
      'passwd',
      'sig',
      'signature',
      'auth',
      'credential',
    ];

    for (const param of sensitiveParams) {
      const url = `https://api.example.com/v1?page=2&${param}=val_${param}_123&ok=1#frag`;
      const redacted = redactUrlQuerySecrets(url);
      expect(redacted).toBe(`https://api.example.com/v1?page=2&${param}=[REDACTED]&ok=1#frag`);
      // Idempotent across repeated calls
      expect(redactUrlQuerySecrets(redacted)).toBe(redacted);
    }

    const mixed =
      'See [link](https://api.example.com/v1?ACCESS_TOKEN=sec1&ok=1&Api_Key=sec2&page=2&monkey=keep&token_type=bearer&token=#top) and {"u":"https://x.test?sig=s%2B1"}';
    const result = redactUrlQuerySecrets(mixed);
    expect(result).toBe(
      'See [link](https://api.example.com/v1?ACCESS_TOKEN=[REDACTED]&ok=1&Api_Key=[REDACTED]&page=2&monkey=keep&token_type=bearer&token=#top) and {"u":"https://x.test?sig=[REDACTED]"}',
    );
  });

  it('truncates console text and redacts before truncating in redactAndTruncate', () => {
    expect(truncateConsoleText('hello', 10)).toEqual({ text: 'hello', truncated: false });

    const longInput = 'a'.repeat(MAX_CONSOLE_INLINE_CHARS + 50);
    const clipped = truncateConsoleText(longInput);
    expect(clipped.truncated).toBe(true);
    expect(clipped.originalChars).toBe(MAX_CONSOLE_INLINE_CHARS + 50);
    expect(clipped.text.length).toBeLessThanOrEqual(MAX_CONSOLE_INLINE_CHARS);

    const res = redactAndTruncate(
      `https://api.example.com/v1?access_token=tok_secret&ok=1 ${'x'.repeat(200)}`,
      { maxChars: 80 },
    );
    expect(res.truncated).toBe(true);
    expect(res.text).toContain('access_token=[REDACTED]&ok=1');
    expect(res.text).not.toContain('tok_secret');
  });
});

describe('fitActivityPayload', () => {
  it('fits a 20 KB payload with NUL control bytes and URL query secrets under 16,000 JSON chars (Review Focus #2)', () => {
    const detail =
      `https://api.example.com/v1?access_token=tok_secret&ok=1\n` +
      '\u0000'.repeat(20_000) +
      `\ntrailing=https://api.example.com/v2?secret=tok_secret`;
    const payload = {
      summary: 'Tool output with control bytes',
      detail,
    };

    const result = fitActivityPayload(payload);
    const serialized = JSON.stringify(result);

    expect(serialized.length).toBeLessThanOrEqual(MAX_ACTIVITY_PAYLOAD_JSON_CHARS);
    expect(result['truncated']).toBe(true);
    expect(typeof result['originalChars']).toBe('number');
    expect(serialized).not.toContain('tok_secret');
    expect(result['detail']).toContain('https://api.example.com/v1?access_token=[REDACTED]&ok=1');
  });

  it('falls back to deleting detail and shrinking summary when summary alone exceeds 16,000 chars', () => {
    const payload = {
      summary: `prefix https://api.example.com/v1?api_key=sum_secret&page=2 ${'\u0001'.repeat(5_000)}`,
      detail: 'd'.repeat(2_000),
    };

    const result = fitActivityPayload(payload);
    const serialized = JSON.stringify(result);

    expect(serialized.length).toBeLessThanOrEqual(MAX_ACTIVITY_PAYLOAD_JSON_CHARS);
    expect(result['truncated']).toBe(true);
    expect('detail' in result).toBe(false);
    expect(typeof result['summary']).toBe('string');
    expect(result['summary']).toContain('api_key=[REDACTED]&page=2');
    expect(serialized).not.toContain('sum_secret');
  });

  it('deep-redacts nested strings and strips disallowed SDK fields even when under the size limit', () => {
    const payload = {
      summary: 'Loaded tool',
      nested: {
        url: 'https://api.example.com/v1?token=nested_tok&ok=1',
        list: ['Authorization: Bearer list-secret', 42, true, null],
        encryptedContent: 'opaque-encrypted-blob',
        reasoningOpaque: 'opaque-reasoning-blob',
        headers: { Authorization: 'Bearer should-be-dropped' },
        oauthToken: 'oauth-secret',
        accessToken: 'acc-secret',
        refreshToken: 'ref-secret',
        clientSecret: 'cli-secret',
        oauth: { scope: 'repo' },
      },
      authorization: 'Bearer top-level-dropped',
    };

    const result = fitActivityPayload(payload);
    const serialized = JSON.stringify(result);

    expect(result['truncated']).toBeUndefined();
    expect(serialized).not.toContain('nested_tok');
    expect(serialized).not.toContain('list-secret');
    expect(serialized).not.toContain('opaque-encrypted-blob');
    expect(serialized).not.toContain('opaque-reasoning-blob');
    expect(serialized).not.toContain('should-be-dropped');
    expect(serialized).not.toContain('oauth-secret');
    expect(serialized).not.toContain('acc-secret');
    expect(serialized).not.toContain('ref-secret');
    expect(serialized).not.toContain('cli-secret');
    expect(serialized).not.toContain('top-level-dropped');
    expect(result['nested']).toEqual({
      url: 'https://api.example.com/v1?token=[REDACTED]&ok=1',
      list: ['Authorization: Bearer [REDACTED]', 42, true, null],
    });
  });

  it('safely handles circular references, shared references, deep nesting, and non-plain values', () => {
    const circularObj: Record<string, unknown> = {
      name: 'root',
      url: 'https://example.test?secret=circ_secret&ok=1',
    };
    circularObj['self'] = circularObj;

    const circularArr: unknown[] = ['https://example.test?password=arr_secret'];
    circularArr.push(circularArr);

    const shared = { note: 'https://example.test?key=shared_secret&page=2' };

    let deep: Record<string, unknown> = { leaf: 'bottom' };
    for (let i = 0; i < 16; i += 1) {
      deep = { child: deep };
    }

    const payload: Record<string, unknown> = {
      circularObj,
      circularArr,
      sharedA: shared,
      sharedB: shared,
      deep,
      big: BigInt('9007199254740993'),
      date: new Date('2026-12-13T12:00:00.000Z'),
      badDate: new Date('invalid'),
      regex: /token=abc/i,
      err: new Error('Failed for https://api.example.com?access_token=err_secret&ok=1'),
      parsedUrl: new URL('https://api.example.com/v1?signature=url_sig&ok=1'),
      bytes: Buffer.from('secret-bytes'),
      mapVal: new Map<unknown, unknown>([
        ['endpoint', 'https://api.example.com?auth=map_auth&ok=1'],
        ['headers', 'dropped'],
      ]),
      setVal: new Set(['https://api.example.com?credential=set_cred&ok=1']),
      nonFinite: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      undef: undefined,
      fn: () => 'ignored',
      sym: Symbol('ignored'),
      arrWithSkipped: [undefined, () => null, Symbol('s'), 'ok'],
    };

    const result = fitActivityPayload(payload);
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain('circ_secret');
    expect(serialized).not.toContain('arr_secret');
    expect(serialized).not.toContain('shared_secret');
    expect(serialized).not.toContain('err_secret');
    expect(serialized).not.toContain('url_sig');
    expect(serialized).not.toContain('map_auth');
    expect(serialized).not.toContain('set_cred');
    expect((result['circularObj'] as Record<string, unknown>)['self']).toBe('[Circular]');
    expect((result['circularArr'] as unknown[])[1]).toBe('[Circular]');
    expect(result['sharedA']).toEqual({ note: 'https://example.test?key=[REDACTED]&page=2' });
    expect(result['sharedB']).toEqual({ note: 'https://example.test?key=[REDACTED]&page=2' });
    expect(serialized).toContain('[MaxDepth]');
    expect(result['big']).toBe('9007199254740993');
    expect(result['date']).toBe('2026-12-13T12:00:00.000Z');
    expect(result['badDate']).toBeNull();
    expect(result['regex']).toBe('/token=abc/i');
    expect(result['err']).toEqual({
      name: 'Error',
      message: 'Failed for https://api.example.com?access_token=[REDACTED]&ok=1',
    });
    expect(result['parsedUrl']).toBe('https://api.example.com/v1?signature=[REDACTED]&ok=1');
    expect(result['bytes']).toBe('[binary 12B]');
    expect(result['mapVal']).toEqual({ endpoint: 'https://api.example.com?auth=[REDACTED]&ok=1' });
    expect(result['setVal']).toEqual(['https://api.example.com?credential=[REDACTED]&ok=1']);
    expect(result['nonFinite']).toBeNull();
    expect(result['inf']).toBeNull();
    expect('undef' in result).toBe(false);
    expect('fn' in result).toBe(false);
    expect('sym' in result).toBe(false);
    expect(result['arrWithSkipped']).toEqual([null, null, null, 'ok']);
  });

  it('bounds oversized payloads lacking detail/summary and respects custom maxJsonChars and knownSecrets', () => {
    const customSecret = 'runtime-ephemeral-secret-12345';
    const payload = {
      argumentsSummary: `arg ${customSecret} ${'z'.repeat(2_000)}`,
      extraList: Array.from({ length: 100 }, (_, i) => `item-${i}-${'y'.repeat(50)}`),
      originalChars: 9999,
    };

    const result = fitActivityPayload(payload, 512, [customSecret]);
    const serialized = JSON.stringify(result);

    expect(serialized.length).toBeLessThanOrEqual(512);
    expect(result['truncated']).toBe(true);
    expect(result['originalChars']).toBe(9999);
    expect(serialized).not.toContain(customSecret);

    // Preserves short summary when dropping oversized auxiliary fields makes payload fit
    const withShortSummary = fitActivityPayload(
      {
        summary: 'Important short summary',
        hugeList: Array.from({ length: 100 }, () => 'x'.repeat(20)),
      },
      200,
    );
    expect(JSON.stringify(withShortSummary).length).toBeLessThanOrEqual(200);
    expect(withShortSummary['summary']).toBe('Important short summary');
    expect(withShortSummary['truncated']).toBe(true);

    // Extreme tiny limit fallback when metadata + summary suffix still exceeds limit
    const tiny = fitActivityPayload(
      {
        summary: 'a'.repeat(500),
        detail: 'b'.repeat(500),
        originalChars: 123456789012345,
      },
      64,
    );
    expect(JSON.stringify(tiny).length).toBeLessThanOrEqual(64);
    expect(tiny).toEqual({ truncated: true });
  });

  it('strips snake_case and kebab-case disallowed keys, blocks prototype pollution keys, and redacts secret-bearing object and Map keys', () => {
    const knownSecret = 'ephemeral-key-secret-987654';
    const rawWithProto = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe":"ok","access_token":"tok1","refresh_token":"tok2","client_secret":"tok3","oauth_token":"tok4","encrypted_content":"enc1","reasoning_opaque":"opq1","access-token":"tok5","client-secret":"tok6","proto":"keep-legit-proto"}',
    ) as Record<string, unknown>;
    rawWithProto[`https://api.example.com?api_key=key_leak_123&ok=1`] = 'url-key-val';
    rawWithProto[`hdr_${knownSecret}`] = 'known-secret-key-val';
    rawWithProto['ghp_1234567890abcdefghijklmnop'] = 'ghp-key-val';
    rawWithProto['mapVal'] = new Map<unknown, unknown>([
      ['access_token', 'map-tok1'],
      ['encrypted_content', 'map-enc1'],
      ['__proto__', { polluted: true }],
      ['constructor', 'bad'],
      ['prototype', 'bad'],
      [`https://api.example.com?token=map_key_tok&ok=1`, 'map-url-val'],
      [`key_${knownSecret}`, 'map-secret-val'],
    ]);

    const result = fitActivityPayload(rawWithProto, MAX_ACTIVITY_PAYLOAD_JSON_CHARS, [knownSecret]);
    const serialized = JSON.stringify(result);

    // Disallowed snake_case and kebab-case keys stripped
    for (const forbidden of ['tok1', 'tok2', 'tok3', 'tok4', 'enc1', 'opq1', 'tok5', 'tok6', 'map-tok1', 'map-enc1']) {
      expect(serialized).not.toContain(forbidden);
    }

    // Prototype pollution keys skipped and prototype never mutated
    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, 'prototype')).toBe(false);
    expect((result as { polluted?: unknown }).polluted).toBeUndefined();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    // Legitimate 'proto' field is preserved
    expect(result['proto']).toBe('keep-legit-proto');
    expect(result['safe']).toBe('ok');

    // Secret-bearing object and Map keys redacted
    expect(serialized).not.toContain('key_leak_123');
    expect(serialized).not.toContain(knownSecret);
    expect(serialized).not.toContain('ghp_1234567890');
    expect(serialized).not.toContain('map_key_tok');
    expect(result['https://api.example.com?api_key=[REDACTED]&ok=1']).toBe('url-key-val');
    expect(result['hdr_[REDACTED]']).toBe('known-secret-key-val');
    expect(result['[REDACTED]']).toBe('ghp-key-val');
    expect(result['mapVal']).toEqual({
      'https://api.example.com?token=[REDACTED]&ok=1': 'map-url-val',
      'key_[REDACTED]': 'map-secret-val',
    });
  });

  it('redacts structured credential fields and JSON-encoded argument strings while preserving token metrics', () => {
    const result = fitActivityPayload({
      password: 'hunter2-password',
      apiKey: 'ak_live_987654',
      secret: 'top-secret-value',
      dbPassword: 'pg-password-value',
      signing_key: 'sign-key-value',
      token: 'opaque-session-token',
      inputTokens: 1200,
      outputTokens: 350,
      tokenLimit: 128000,
      argumentsSummary: JSON.stringify({
        path: 'src/index.ts',
        password: 'json-str-password',
        apiKey: 'json-str-apikey',
        nested: { private_key: 'nested-priv-key', ok: true },
        access_token: 'stripped-json-access-token',
      }),
      truncatedJson: '{"password":"trunc-pw-123","apiKey":"trunc-key-456","rest":',
      credentialMap: new Map<string, unknown>([
        ['password', 'map-pw'],
        ['safe', 'keep'],
      ]),
    });

    const serialized = JSON.stringify(result);
    for (const secret of [
      'hunter2-password',
      'ak_live_987654',
      'top-secret-value',
      'pg-password-value',
      'sign-key-value',
      'opaque-session-token',
      'json-str-password',
      'json-str-apikey',
      'nested-priv-key',
      'stripped-json-access-token',
      'trunc-pw-123',
      'trunc-key-456',
      'map-pw',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(result['password']).toBe('[REDACTED]');
    expect(result['apiKey']).toBe('[REDACTED]');
    expect(result['dbPassword']).toBe('[REDACTED]');
    expect(result['inputTokens']).toBe(1200);
    expect(result['outputTokens']).toBe(350);
    expect(result['tokenLimit']).toBe(128000);
    expect(JSON.parse(result['argumentsSummary'] as string)).toEqual({
      path: 'src/index.ts',
      password: '[REDACTED]',
      apiKey: '[REDACTED]',
      nested: { private_key: '[REDACTED]', ok: true },
    });
    expect(result['credentialMap']).toEqual({ password: '[REDACTED]', safe: 'keep' });
  });

  it('redacts bare token in mixed log/JSON output, shell env/header/URL-userinfo credentials, and oversized JSON strings before truncation', () => {
    // 1. Mixed log + JSON output with bare "token" and compound "dbPassword"
    const mixed = redactSecrets('Response received: {"token":"opaque-value-1","dbPassword":"pg-secret-2","ok":true}');
    expect(mixed).not.toContain('opaque-value-1');
    expect(mixed).not.toContain('pg-secret-2');
    expect(mixed).toContain('"token":"[REDACTED]"');
    expect(mixed).toContain('"dbPassword":"[REDACTED]"');
    expect(mixed).toContain('"ok":true');

    // 2. Shell env vars, x-api-key header, and URL userinfo passwords
    const shell = [
      'API_KEY=opaque-env-val',
      'export DB_PASSWORD="my secret pass"',
      "TOKEN='single-quoted-tok'",
      'x-api-key: hdr-secret-999',
      'https://alice:s3cr3tPass@git.example.com/org/repo.git',
      'tool=shell cmd=npm test path=src/index.ts',
    ].join('\n');
    const redactedShell = redactSecrets(shell);
    for (const leaked of ['opaque-env-val', 'my secret pass', 'single-quoted-tok', 'hdr-secret-999', 's3cr3tPass']) {
      expect(redactedShell).not.toContain(leaked);
    }
    expect(redactedShell).toContain('API_KEY=[REDACTED]');
    expect(redactedShell).toContain('export DB_PASSWORD="[REDACTED]"');
    expect(redactedShell).toContain("TOKEN='[REDACTED]'");
    expect(redactedShell).toContain('x-api-key: [REDACTED]');
    expect(redactedShell).toContain('https://alice:[REDACTED]@git.example.com/org/repo.git');
    expect(redactedShell).toContain('tool=shell cmd=npm test path=src/index.ts');
    // Idempotent on second pass
    expect(redactSecrets(redactedShell)).toBe(redactedShell);

    // 3. >4,000-char JSON-encoded argument string sanitized structurally BEFORE truncation
    const hugeJson = JSON.stringify({
      token: 'early-token-secret',
      dbPassword: 'early-db-password',
      access_token: 'stripped-early-access',
      blob: 'x'.repeat(5_000),
      tailSecret: 'late-tail-secret',
    });
    const bounded = redactAndTruncate(hugeJson, { maxChars: 4_000 });
    expect(bounded.truncated).toBe(true);
    expect(bounded.text.length).toBeLessThanOrEqual(4_000);
    expect(bounded.text).not.toContain('early-token-secret');
    expect(bounded.text).not.toContain('early-db-password');
    expect(bounded.text).not.toContain('stripped-early-access');
    expect(bounded.text).not.toContain('late-tail-secret');
    expect(bounded.text).toContain('"token":"[REDACTED]"');
    expect(bounded.text).toContain('"dbPassword":"[REDACTED]"');

    // 4. refresh_token / client_secret URL query params, compound *Token fields, and linear-time 40KB hex/base64 scanning
    const oauthUrl = 'https://oauth.example.com/token?refresh_token=ref_tok_123&client_secret=cli_sec_456&scope=repo';
    const redactedOauthUrl = redactSecrets(oauthUrl);
    expect(redactedOauthUrl).not.toContain('ref_tok_123');
    expect(redactedOauthUrl).not.toContain('cli_sec_456');
    expect(redactedOauthUrl).toContain('refresh_token=[REDACTED]');
    expect(redactedOauthUrl).toContain('client_secret=[REDACTED]');
    expect(redactedOauthUrl).toContain('scope=repo');

    const compoundPayload = fitActivityPayload({
      githubToken: 'gh-opaque-1',
      personal_access_token: 'pat-opaque-2',
      nestedJson: JSON.stringify({ copilotToken: 'cop-opaque-3', inputTokens: 900 }),
      mixedLog: 'Auth {"githubToken":"gh-inline-4","personal_access_token":"pat-inline-5"}',
      inputTokens: 1200,
      outputTokens: 300,
    });
    const compoundSerialized = JSON.stringify(compoundPayload);
    for (const secret of ['gh-opaque-1', 'pat-opaque-2', 'cop-opaque-3', 'gh-inline-4', 'pat-inline-5']) {
      expect(compoundSerialized).not.toContain(secret);
    }
    expect(compoundPayload['githubToken']).toBe('[REDACTED]');
    expect(compoundPayload['personal_access_token']).toBe('[REDACTED]');
    expect(compoundPayload['inputTokens']).toBe(1200);
    expect(compoundPayload['outputTokens']).toBe(300);

    // 40,000-character hex/base64 run without "://" must complete in linear time (well under 100ms)
    const longHex = 'a1b2c3d4'.repeat(5_000);
    const startMs = performance.now();
    expect(redactSecrets(longHex)).toBe(longHex);
    expect(performance.now() - startMs).toBeLessThan(250);
  });
});
