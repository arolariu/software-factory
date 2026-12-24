import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { contentSecurityPolicy, setSecurityHeaders } from './security-headers.js';

it('reaches an event stream, which bypasses the headers that Fastify sends', async () => {
  const app = Fastify();
  app.addHook('onRequest', async (_request, reply) => setSecurityHeaders(reply));
  app.get('/stream', (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: 1\n\n');
  });
  try {
    expect((await app.inject('/stream')).headers).toMatchObject({
      'content-type': 'text/event-stream',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-opener-policy': 'same-origin',
    });
  } finally {
    await app.close();
  }
});

it('allows only the inline scripts that are in the page, by their fingerprint', () => {
  // From: printf %s "alert('Hello, world.');" | openssl dgst -sha256 -binary | openssl base64
  const script = "alert('Hello, world.');";
  const fingerprint = "'sha256-qznLcsROx4GACP2dm0UCKCzCG+HiZ1guq6ZZDob/Tng='";
  expect(contentSecurityPolicy(`<script>${script}</script><script type="module" src="/app.js"></script>`)).toBe(
    `default-src 'none'; script-src 'self' ${fingerprint}; style-src 'self' 'unsafe-inline'; `
    + "img-src 'self' data: blob: https://avatars.githubusercontent.com; font-src 'self'; connect-src 'self'; "
    + "manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  expect(contentSecurityPolicy('<main></main>')).toContain("script-src 'self';");

  // A browser reads Windows line endings as \n before it checks the fingerprint.
  const lines = (end: string) => contentSecurityPolicy(`<script nonce="">${end}run();${end}</script>`);
  expect(lines('\r\n')).toBe(lines('\n'));
  expect(lines('\n')).toContain('sha256-');
});
