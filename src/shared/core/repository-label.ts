/**
 * Names a repository as the portal does: `owner/repo`, or `project/repo` in Azure DevOps. The name alone doesn't tell
 * two repositories with the same name apart, but Classic Git has nothing else.
 */
export function repositoryLabel({ name, repositoryUrl }: { name: string; repositoryUrl: string }): string {
  try {
    const path = new URL(repositoryUrl).pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (path.length === 2) return path.join('/');
    if (path.length === 4 && path[2] === '_git') return `${path[1]}/${path[3]}`;
  } catch {
    // An address that doesn't parse or decode keeps the name.
  }
  return name;
}
