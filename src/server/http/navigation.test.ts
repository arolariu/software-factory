import type { FastifyRequest } from 'fastify';
import { expect, it } from 'vitest';
import { isApiPath, isPageNavigation, isPortalPath } from './navigation.js';

it('handles malformed percent-encoding, portal settings paths, and root paths safely', () => {
  const malformed = {
    method: 'GET',
    url: '/%E0%A4%A',
    headers: { accept: 'text/html' },
  } as unknown as FastifyRequest;
  expect(isPageNavigation(malformed)).toBe(false);
  expect(isPortalPath('/settings/agents')).toBe(true);
  expect(isPortalPath('/settings/skills')).toBe(true);
  expect(isPortalPath('/settings/runners')).toBe(true);

  expect(isApiPath('/')).toBe(false);
  expect(isApiPath('/api/%E0%A4%A')).toBe(true);
  expect(isApiPath('/auth/%E0%A4%A')).toBe(true);
  expect(isApiPath('/overview/%E0%A4%A')).toBe(false);
  expect(isPortalPath('/settings/plugins')).toBe(true);
  expect(isPortalPath('/plugins')).toBe(true);
});
