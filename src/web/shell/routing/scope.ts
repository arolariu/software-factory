import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import type { Route } from './routes.js';

export function sameConnectionBinding(first: ConnectionItemDto, second: ConnectionItemDto): boolean {
  return first.id === second.id && first.repoId === second.repoId && first.generation === second.generation;
}

/** The repository that a link asks for with `?repo=`. Null for all of them (`*`), and undefined if it doesn't say. */
export function requestedScope(url: URL): string | null | undefined {
  const repo = url.searchParams.get('repo');
  return repo === '*' ? null : repo || undefined;
}

/**
 * Resolves the effective repository `repoId` (`null` for all repositories) and flags unknown `?repo=` links.
 */
export function resolveScope({ requested, stored, connections }: {
  requested: string | null | undefined; stored: string | null; connections: readonly ConnectionItemDto[] | null;
}): { repoId: string | null; unknown: boolean } {
  if (requested === null) return { repoId: null, unknown: false };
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
