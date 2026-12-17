import type { FastifyRequest } from 'fastify';
import { API_PREFIX_SEGMENTS, PORTAL_PATH_PATTERN, PORTAL_RESERVED_SEGMENTS } from './constants.js';

/** Returns `true` when `path` is a single-line URL path matching a known portal SPA route. */
export function isPortalPath(path: string): boolean {
  return !/[\r\n]/.test(path) && PORTAL_PATH_PATTERN.test(path);
}

function acceptsHtml(accept: string | undefined): boolean {
  return accept !== undefined && accept.toLowerCase().split(',').some((entry) => {
    const mediaType = entry.slice(0, entry.search(/;|$/)).trim();
    const parameters = entry.split(';').slice(1);
    const quality = parameters.find((parameter) => /^\s*q\s*=/.test(parameter));
    return mediaType === 'text/html' && (quality === undefined || Number(quality.split('=')[1]) > 0);
  });
}

function pathSegments(target: string): string[] {
  const path = target.startsWith('/') ? target.slice(0, target.search(/\?|$/)) : new URL(target).pathname;
  return decodeURIComponent(path).split('/').filter(Boolean);
}

/**
 * Determines whether an incoming `GET`/`HEAD` request is a browser HTML navigation eligible
 * for the SPA `index.html` fallback rather than an API, health, or static-asset lookup.
 */
export function isPageNavigation(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const mode = request.headers['sec-fetch-mode'];
  if (mode && mode !== 'navigate') return false;
  if (!acceptsHtml(request.headers.accept)) return false;
  let segments: string[];
  try {
    segments = pathSegments(request.url);
  } catch {
    return false;
  }
  const firstSegment = (segments[0] ?? '').toLowerCase();
  return (
    !(PORTAL_RESERVED_SEGMENTS as readonly string[]).includes(firstSegment) &&
    (!segments.some((segment) => segment.includes('.')) || isPortalPath(`/${segments.join('/')}`))
  );
}

/** Returns `true` when `target` addresses `/api/*` or `/auth/*`, even if percent-encoding is malformed. */
export function isApiPath(target: string): boolean {
  try {
    return (API_PREFIX_SEGMENTS as readonly string[]).includes((pathSegments(target)[0] ?? '').toLowerCase());
  } catch {
    return /^\/(?:api|auth)(?:\/|$)/i.test(target);
  }
}
