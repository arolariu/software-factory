import type { ApiDto } from '../../shared/api/schemas.js';
import type { Route } from './routes.js';

export const scopeStorageKey = 'factory.scope';
export type Connection = ApiDto<'connections'>['items'][number];

// The repository a link asks for: a nonempty ?repo=, or ?repository= on Active Sessions.
export function requestedScope(url: URL, route: Route): string | undefined {
  return url.searchParams.get('repo') || (route.page === 'active-sessions' ? url.searchParams.get('repository') : null) || undefined;
}

// The scope a page shows: a repository ID, or null for all repositories. `unknown` says a link asked for a repository that isn't
// one of the person's connections.
export function resolveScope({ route, requested, stored, connections }: {
  route: Route; requested: string | undefined; stored: string | null; connections: readonly Connection[] | null;
}): { repoId: string | null; unknown: boolean } {
  const wanted = requested ?? stored;
  if (connections === null) return { repoId: wanted, unknown: false };
  const listed = (repoId: string | null) => connections.some((connection) => connection.repoId === repoId);
  const path = connections.find((connection) => connection.id === route.connectionId);
  if (path && wanted !== null) return { repoId: path.repoId, unknown: false };
  if (requested !== undefined) return listed(requested) ? { repoId: requested, unknown: false } : { repoId: null, unknown: true };
  return { repoId: listed(stored) ? stored : null, unknown: false };
}

// The address that shows the scope: ?repo= on a page the scope narrows, and no ?repo= anywhere else. Null when it's the address given.
export function canonicalUrl(url: URL, route: Route, repoId: string | null): URL | null {
  const wanted = route.scoped ? repoId : null;
  const present = url.searchParams.getAll('repo');
  const legacy = route.page === 'active-sessions' && url.searchParams.has('repository');
  if (!legacy && (wanted === null ? present.length === 0 : present.length === 1 && present[0] === wanted)) return null;
  const canonical = new URL(url);
  if (legacy) canonical.searchParams.delete('repository');
  if (wanted === null) canonical.searchParams.delete('repo');
  else canonical.searchParams.set('repo', wanted);
  return canonical;
}

// A repository's short name: owner/name on GitHub, project/name on Azure DevOps, otherwise the connection's name.
export function repositoryLabel({ name, repositoryUrl }: Pick<Connection, 'name' | 'repositoryUrl'>): string {
  try {
    const path = new URL(repositoryUrl).pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (path.length === 2) return path.join('/');
    if (path.length === 4 && path[2] === '_git') return `${path[1]}/${path[3]}`;
  } catch {
    // An address that doesn't parse or decode keeps the name.
  }
  return name;
}
