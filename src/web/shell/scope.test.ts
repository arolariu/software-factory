import { expect, it } from 'vitest';
import { routeOf } from './routes.js';
import { canonicalUrl, repositoryLabel, requestedScope, resolveScope, type Connection } from './scope.js';

const connection = (id: string, repoId: string): Connection => ({
  id, repoId, name: repoId, provider: 'github', host: 'github.com', repositoryUrl: `https://github.com/contoso/${repoId}`,
  accountLabel: 'me', state: 'connected', access: 'checked',
});
const connections = [connection('a', 'ra'), connection('b:1', 'rb')];
const url = (path: string) => new URL(path, location.origin);
const at = (path: string) => routeOf(url(path));

it.each([
  ['/statistics?repo=rb', 'rb'],
  ['/active-sessions?repository=rb', 'rb'],
  ['/active-sessions?repo=ra&repository=rb', 'ra'],
  ['/statistics?repository=rb', undefined],
  ['/connections/a/issues?state=open&repo=b%3A1', 'b:1'],
  ['/statistics?repo=', undefined],
  ['/statistics', undefined],
] as const)('reads the scope that %s requests', (path, requested) => {
  expect(requestedScope(url(path), at(path))).toBe(requested);
});

it.each([
  ['keeps the requested repository until connections are known', '/statistics', 'nope', 'ra', null, 'nope', false],
  ['keeps the remembered repository until connections are known', '/statistics', undefined, 'gone', null, 'gone', false],
  ['follows an encoded workbench path while narrowed', '/connections/b%3A1/issues', undefined, 'ra', connections, 'rb', false],
  ['follows a workbench path over the repository its link requests', '/connections/b%3A1/issues', 'ra', null, connections, 'rb', false],
  ['follows a listed workbench path over an unknown ?repo=', '/connections/b%3A1/issues', 'nope', null, connections, 'rb', false],
  ['keeps All on a workbench path', '/connections/b%3A1/issues', undefined, null, connections, null, false],
  ["doesn't follow a workbench path to a connection that isn't listed", '/connections/gone/issues', undefined, 'ra', connections, 'ra', false],
  ['narrows to a listed ?repo= over the remembered repository', '/statistics', 'rb', 'ra', connections, 'rb', false],
  ['falls back to All for an unknown ?repo=', '/statistics', 'nope', 'ra', connections, null, true],
  ['keeps a remembered repository that is still connected', '/statistics', undefined, 'rb', connections, 'rb', false],
  ["drops a remembered repository that's no longer connected, without a notice", '/statistics', undefined, 'gone', connections, null, false],
  ['starts with All', '/statistics', undefined, null, connections, null, false],
] as const)('%s', (_, path, requested, stored, listed, repoId, unknown) => {
  expect(resolveScope({ route: at(path), requested, stored, connections: listed })).toEqual({ repoId, unknown });
});

it.each([
  ['adds', '/statistics', 'rb', '/statistics?repo=rb'],
  ['replaces', '/statistics?repo=x', 'rb', '/statistics?repo=rb'],
  ['removes', '/statistics?repo=x', null, '/statistics'],
  ['rewrites legacy repository on Active Sessions', '/active-sessions?repository=rb', 'rb', '/active-sessions?repo=rb'],
  ['removes legacy repository on Active Sessions under All', '/active-sessions?repository=rb', null, '/active-sessions'],
  ['removes on a page the scope does not narrow', '/connections/a/issues?state=open&repo=x', 'ra', '/connections/a/issues?state=open'],
  ['encodes', '/statistics?repo=x', 'github:9', '/statistics?repo=github%3A9'],
] as const)('%s repo in the canonical URL of %s', (_, path, repoId, expected) => {
  const canonical = canonicalUrl(url(path), at(path), repoId);
  expect(canonical && `${canonical.pathname}${canonical.search}`).toBe(expected);
});

it.each([
  ['/statistics?repo=x', 'x'],
  ['/statistics?repo=github%3A9', 'github:9'],
  ['/statistics', null],
  ['/connections/a/issues?state=open', 'ra'],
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
