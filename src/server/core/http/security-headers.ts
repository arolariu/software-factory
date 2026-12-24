import { createHash } from 'node:crypto';
import type { FastifyReply } from 'fastify';

/** Sets what every reply needs. On the raw reply, because event streams bypass the headers that Fastify sends. */
export function setSecurityHeaders({ raw }: FastifyReply): void {
  raw.setHeader('X-Content-Type-Options', 'nosniff');
  // With this, forms, beacons and `mode: 'same-origin'` send `Origin: null`, and the server refuses that. The portal uses none.
  raw.setHeader('Referrer-Policy', 'no-referrer');
  raw.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
}

/** What the portal's page may load, and who may embed it. Its inline scripts are allowed by the fingerprint they have in `html`. */
export function contentSecurityPolicy(html: string): string {
  // The browser reads every line ending as \n before it checks a fingerprint.
  const inline = html.replaceAll('\r\n', '\n').matchAll(/<script(?![^>]*\ssrc=)[^>]*>(.*?)<\/script>/gs);
  const fingerprints = Array.from(inline, ([, script]) => ` 'sha256-${createHash('sha256').update(script!).digest('base64')}'`);
  return [
    "default-src 'none'",
    `script-src 'self'${fingerprints.join('')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://avatars.githubusercontent.com",
    "font-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}
