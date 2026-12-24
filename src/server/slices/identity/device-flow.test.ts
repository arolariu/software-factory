import { expect, it, vi } from 'vitest';
import { createGitHubDeviceFlow } from './device-flow.js';

it('uses a pinned GitHub endpoint and never sends a client secret', async () => {
  const wire = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      device_code: 'private-fixture', user_code: 'CODE-ONE', verification_uri: 'https://github.com/login/device',
      expires_in: 900, interval: 5,
    }))
    .mockResolvedValueOnce(Response.json({ error: 'slow_down' }))
    .mockResolvedValueOnce(Response.json({
      access_token: 'ghu_fixture', token_type: 'bearer', expires_in: 3600, refresh_token: 'refresh-fixture',
    }));
  const flow = createGitHubDeviceFlow(wire, () => 1_000);
  expect(await flow.start('public-id')).toEqual({
    deviceCode: 'private-fixture', userCode: 'CODE-ONE', expiresAt: 901_000, intervalMs: 5_000,
  });
  expect(await flow.poll('public-id', 'private-fixture')).toEqual({ kind: 'slow_down' });
  expect(await flow.poll('public-id', 'private-fixture')).toEqual({
    kind: 'authorized', tokens: { accessToken: 'ghu_fixture', refreshToken: 'refresh-fixture', expiresAt: 3_601_000 },
  });
  for (const [url, options] of wire.mock.calls) {
    expect(String(url)).toMatch(/^https:\/\/github\.com\/login\//);
    expect(options?.redirect).toBe('error');
    expect((options?.body as URLSearchParams).has('client_secret')).toBe(false);
  }
});

it('pins tenant device, token and verification endpoints to the configured cloud host', async () => {
  const requests: { url: string; clientId: string | null; hasSecret: boolean }[] = [];
  const wire: typeof fetch = async (input, options) => {
    const body = options?.body as URLSearchParams;
    requests.push({
      url: String(input), clientId: body.get('client_id'), hasSecret: body.has('client_secret'),
    });
    expect(options?.redirect).toBe('error');
    return String(input).endsWith('/device/code')
      ? Response.json({
          device_code: 'private-fixture', user_code: 'ABCD-EFGH',
          verification_uri: 'https://tenant.ghe.com/login/device', expires_in: 900, interval: 5,
        })
      : Response.json({ access_token: 'ghu_tenant_fixture', token_type: 'bearer' });
  };
  const client = createGitHubDeviceFlow(wire, () => 1_000, 'tenant.ghe.com');
  const challenge = await client.start('corporate-app');
  expect(await client.poll('corporate-app', challenge.deviceCode)).toMatchObject({ kind: 'authorized' });
  expect(requests).toEqual([
    { url: 'https://tenant.ghe.com/login/device/code', clientId: 'corporate-app', hasSecret: false },
    { url: 'https://tenant.ghe.com/login/oauth/access_token', clientId: 'corporate-app', hasSecret: false },
  ]);
});

it('rejects unsafe tenant configuration before requesting a device code', () => {
  const wire = vi.fn<typeof fetch>();
  for (const host of ['github.example', 'nested.tenant.ghe.com', 'tenant.ghe.com:443', 'user@github.com']) {
    expect(() => createGitHubDeviceFlow(wire, Date.now, host)).toThrow('INVALID_REQUEST');
  }
  expect(wire).not.toHaveBeenCalled();
});

it('rejects verification-host substitution and polling intervals outside the flow lifetime', async () => {
  const wire = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      device_code: 'fixture', user_code: 'ABCD-EFGH',
      verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
    }))
    .mockResolvedValueOnce(Response.json({
      device_code: 'fixture', user_code: 'ABCD-EFGH',
      verification_uri: 'https://tenant.ghe.com/login/device', expires_in: 900, interval: 901,
    }));
  const client = createGitHubDeviceFlow(wire, Date.now, 'tenant.ghe.com');
  await expect(client.start('corporate-app')).rejects.toThrow('PROVIDER_ERROR');
  await expect(client.start('corporate-app')).rejects.toThrow('PROVIDER_ERROR');
});

  it.each([
    ['authorization_pending', 'pending'], ['expired_token', 'expired'], ['access_denied', 'denied'],
  ])('maps GitHub status %s without leaking an upstream payload', async (error, kind) => {
    const wire = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error, error_description: 'private' }));
    expect(await createGitHubDeviceFlow(wire).poll('public-id', 'device-code')).toEqual({ kind });
  });

  it('accepts non-expiring GitHub App device tokens without refresh_token or expires_in, and case-insensitive Bearer', async () => {
    const wire = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      access_token: 'ghu_non_expiring', token_type: 'Bearer', scope: '',
    }));
    expect(await createGitHubDeviceFlow(wire, () => 1_000).poll('public-id', 'device-code')).toEqual({
      kind: 'authorized', tokens: { accessToken: 'ghu_non_expiring', refreshToken: null, expiresAt: null },
    });
  });

  it('rejects network failure, rate limiting, non-JSON and unauthorized token shapes', async () => {
    const wire = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('private upstream message'))
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('invalid JSON'))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({
        access_token: 'other', token_type: 'bearer', expires_in: 3600, refresh_token: 'refresh-fixture',
      }))
      .mockResolvedValueOnce(Response.json({
        access_token: 'ghu_bad_expiry', token_type: 'bearer', expires_in: 0,
      }))
      .mockResolvedValueOnce(Response.json({
        access_token: 'ghu_bad_refresh', token_type: 'bearer', refresh_token: '',
      }))
      .mockResolvedValueOnce(Response.json({
        device_code: 'fixture', user_code: 'CODE-ONE', verification_uri: 'https://other.example/', expires_in: 900, interval: 5,
      }));
    const client = createGitHubDeviceFlow(wire);
    for (const code of ['PROVIDER_ERROR', 'RATE_LIMITED', 'PROVIDER_ERROR', 'PROVIDER_ERROR', 'PROVIDER_ERROR', 'PROVIDER_ERROR', 'PROVIDER_ERROR', 'PROVIDER_ERROR']) {
      await expect(client.poll('public-id', 'device-code')).rejects.toThrow(code);
    }
    await expect(client.start('public-id')).rejects.toThrow('PROVIDER_ERROR');
  });
