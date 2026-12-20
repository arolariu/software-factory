import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { SCOPE_STORAGE_KEY } from '../constants.js';
import type { Route } from './routes.js';

/** Session-storage key storing the active repository `repoId` filter. */
export const scopeStorageKey = SCOPE_STORAGE_KEY;

/** Connected repository item returned by `GET /api/connections`. */
export type Connection = ConnectionsDto['items'][number];

export function sameConnectionBinding(first: Connection, second: Connection): boolean {
  return first.id === second.id && first.repoId === second.repoId && first.generation === second.generation;
}

/** Extracts the requested repository ID from `?repo=` (or legacy `?repository=` on Active Sessions). */
export function requestedScope(url: URL, route: Route): string | undefined {
  return url.searchParams.get('repo') || (route.page === 'active-sessions' ? url.searchParams.get('repository') : null) || undefined;
}

/**
 * Resolves the effective repository `repoId` (`null` for all repositories) and flags unknown `?repo=` links.
 */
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

/**
 * Computes the canonical URL reflecting `repoId` on scoped routes (or stripping `?repo=` elsewhere), returning `null` if unchanged.
 */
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

/** Formats a repository connection's concise `owner/repo` or `project/repo` label. */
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
