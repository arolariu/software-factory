import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type { Route } from './routes.js';

/** Connected repository item returned by `GET /api/connections`. */
export type Connection = ConnectionsDto['items'][number];

export function sameConnectionBinding(first: Connection, second: Connection): boolean {
  return first.id === second.id && first.repoId === second.repoId && first.generation === second.generation;
}

/** Extracts the requested repository ID from `?repo=`. */
export function requestedScope(url: URL): string | undefined {
  return url.searchParams.get('repo') || undefined;
}

/**
 * Resolves the effective repository `repoId` (`null` for all repositories) and flags unknown `?repo=` links.
 */
export function resolveScope({ requested, stored, connections }: {
  requested: string | undefined; stored: string | null; connections: readonly Connection[] | null;
}): { repoId: string | null; unknown: boolean } {
  if (connections === null) return { repoId: requested ?? stored, unknown: false };
  const listed = (repoId: string | null) => connections.some((connection) => connection.repoId === repoId);
  if (requested !== undefined) return listed(requested) ? { repoId: requested, unknown: false } : { repoId: null, unknown: true };
  return { repoId: listed(stored) ? stored : null, unknown: false };
}

/**
 * Computes the canonical URL reflecting `repoId` on scoped routes (or stripping `?repo=` elsewhere), returning `null` if unchanged.
 */
export function canonicalUrl(url: URL, route: Route, repoId: string | null): URL | null {
  const wanted = route.scoped ? repoId : null;
  const present = url.searchParams.getAll('repo');
  if (wanted === null ? present.length === 0 : present.length === 1 && present[0] === wanted) return null;
  const canonical = new URL(url);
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
