import { expect, it } from 'vitest';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { routeOf } from './routes.js';
import { canonicalUrl, repositoryLabel, requestedScope, resolveScope } from './scope.js';

const connection = (id: string, repoId: string): ConnectionItemDto => ({
  id, repoId, name: repoId, provider: 'github', host: 'github.com', repositoryUrl: `https://github.com/contoso/${repoId}`,
  accountLabel: 'me', state: 'connected', access: 'checked',
});
const connections = [connection('a', 'ra'), connection('b:1', 'rb')];
const url = (path: string) => new URL(path, location.origin);
const at = (path: string) => routeOf(url(path));

it.each([
  ['/insights?repo=rb', 'rb'],
  ['/insights?repository=rb', undefined],
  ['/runs/run-1?repo=b%3A1', 'b:1'],
  ['/insights?repo=', undefined],
  ['/insights', undefined],
] as const)('reads the scope that %s requests', (path, requested) => {
  expect(requestedScope(url(path))).toBe(requested);
});

it.each([
  ['keeps the requested repository until connections are known', 'nope', 'ra', null, 'nope', false],
  ['keeps the remembered repository until connections are known', undefined, 'gone', null, 'gone', false],
  ['narrows to a listed ?repo= over the remembered repository', 'rb', 'ra', connections, 'rb', false],
  ['falls back to All for an unknown ?repo=', 'nope', 'ra', connections, null, true],
  ['keeps a remembered repository that is still connected', undefined, 'rb', connections, 'rb', false],
  ["drops a remembered repository that's no longer connected, without a notice", undefined, 'gone', connections, null, false],
  ['starts with All', undefined, null, connections, null, false],
] as const)('%s', (_, requested, stored, listed, repoId, unknown) => {
  expect(resolveScope({ requested, stored, connections: listed })).toEqual({ repoId, unknown });
});

it.each([
  ['adds', '/insights', 'rb', '/insights?repo=rb'],
  ['replaces', '/insights?repo=x', 'rb', '/insights?repo=rb'],
  ['removes', '/insights?repo=x', null, '/insights'],
  ['removes on a page the scope does not narrow', '/runs/run-1?state=open&repo=x', 'ra', '/runs/run-1?state=open'],
  ['encodes', '/insights?repo=x', 'github:9', '/insights?repo=github%3A9'],
] as const)('%s repo in the canonical URL of %s', (_, path, repoId, expected) => {
  const canonical = canonicalUrl(url(path), at(path), repoId);
  expect(canonical && `${canonical.pathname}${canonical.search}`).toBe(expected);
});

it.each([
  ['/insights?repo=x', 'x'],
  ['/insights?repo=github%3A9', 'github:9'],
  ['/insights', null],
  ['/runs/run-1?state=open', 'ra'],
  ['/settings', null],
] as const)('leaves the canonical URL %s alone', (path, repoId) => {
  expect(canonicalUrl(url(path), at(path), repoId)).toBeNull();
});

it.each([
  ['https://github.com/contoso/catalog-api', 'catalog-api', 'contoso/catalog-api'],
  ['https://ghe.contoso.example/platform/catalog-api', 'catalog-api', 'platform/catalog-api'],
  ['https://dev.azure.com/org/project/_git/web', 'web', 'project/web'],
  ['https://dev.azure.com/org/One%20Project/_git/Repo%20Name', 'Repo Name', 'One Project/Repo Name'],
  ['https://example.com/catalog-api', 'catalog-api', 'catalog-api'],
  ['https://dev.azure.com/org/proj%zz/_git/web', 'web', 'web'],
  ['not a URL', 'catalog-api', 'catalog-api'],
] as const)('labels %s', (repositoryUrl, name, label) => {
  expect(repositoryLabel({ name, repositoryUrl })).toBe(label);
});
