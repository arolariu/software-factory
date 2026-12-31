import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { isApiPath, isPageNavigation, isPortalPath } from './navigation.js';

function fakeRequest(
  method: string,
  url: string,
  headers: Record<string, string | undefined> = { accept: 'text/html' },
): FastifyRequest {
  return { method, url, headers } as unknown as FastifyRequest;
}

describe('HTTP navigation classification', () => {
  it('handles malformed percent-encoding, portal settings paths, CRLF injection, and API prefixes safely', () => {
    expect(isPageNavigation(fakeRequest('GET', '/%E0%A4%A'))).toBe(false);
    expect(isPortalPath('/settings/agents')).toBe(true);
    expect(isPortalPath('/settings/skills')).toBe(true);
    expect(isPortalPath('/settings/plugins')).toBe(true);
    expect(isPortalPath('/plugins')).toBe(true);
    expect(isPortalPath('/repositories')).toBe(true);
    expect(isPortalPath('/settings/repository')).toBe(true);
    expect(isPortalPath('/repositories/other')).toBe(false);
    for (const retired of ['/connections', '/connections/org.repo/runs', '/active-sessions', '/statistics']) {
      expect(isPortalPath(retired)).toBe(false);
    }
    expect(isPortalPath('/overview\r\nSet-Cookie: bad=1')).toBe(false);
    expect(isPortalPath('/unknown-route')).toBe(false);

    expect(isApiPath('/')).toBe(false);
    expect(isApiPath('/api/%E0%A4%A')).toBe(true);
    expect(isApiPath('/auth/%E0%A4%A')).toBe(true);
    expect(isApiPath('/api/runs')).toBe(true);
    expect(isApiPath('https://factory.example/auth/github/callback')).toBe(true);
    expect(isApiPath('/overview/%E0%A4%A')).toBe(false);
  });

  it('distinguishes HTML page navigations from API, asset, CORS, non-GET/HEAD, and q=0 requests', () => {
    expect(isPageNavigation(fakeRequest('GET', '/overview?tab=1', {
      accept: 'application/xhtml+xml, text/html;q=0.9',
      'sec-fetch-mode': 'navigate',
    }))).toBe(true);
    expect(isPageNavigation(fakeRequest('HEAD', 'https://factory.example/runs/run.1'))).toBe(true);
    expect(isPageNavigation(fakeRequest('GET', '/issues/brainstorming/board.1'))).toBe(true);
    expect(isPageNavigation(fakeRequest('GET', '/issues/brainstorming/board.1/missing.js'))).toBe(false);
    expect(isPortalPath('/brainstorming')).toBe(false);

    expect(isPageNavigation(fakeRequest('POST', '/overview'))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/overview', { accept: 'text/html', 'sec-fetch-mode': 'cors' }))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/overview', { accept: 'application/json' }))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/overview', { accept: 'text/html; q=0' }))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/overview', {}))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/api/me'))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/auth/github/callback'))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/healthz'))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/assets/index.js'))).toBe(false);
    expect(isPageNavigation(fakeRequest('GET', '/robots.txt'))).toBe(false);
  });
});
