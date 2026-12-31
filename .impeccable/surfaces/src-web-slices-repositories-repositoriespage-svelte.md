---
version: 1
slug: "src-web-slices-repositories-repositoriespage-svelte"
primary_target: "src/web/slices/repositories/RepositoriesPage.svelte"
related_targets: ["src/web/slices/repositories/ArtifactBranch.svelte","src/web/slices/repo-connectors/LocalGitConnect.svelte","src/web/slices/repo-connectors/GitHubCache.svelte","src/web/slices/repository-information/RepositoryIndex.svelte"]
---

# Software Factory Repositories page

Mode: operate. [Repositories](../../src/web/slices/repositories/RepositoriesPage.svelte)
at `/repositories`. See the [portal](portal.md) for navigation and shortcuts.

## Direction contract

**THESIS:** One setup sheet for one connection. Picking a project here never
changes the work scope above it.

**OWN-WORLD:** Follow the light [portal](portal.md). A quiet identity strip
and violet selection anchor a white ruled sheet. Keep branch names in mono.
Use status words as well as color. No second navigation rail or grid of cards.

**STORY:** Choose a repository, verify access, then inspect its artifact
branch, local copy or index. Use the same approval flow as Settings. Return
to the triggering control after cancellation.

**FIRST VIEWPORT:** Keep Connect repository beside the title, the picker,
provider and status together, and the section tabs directly below. Wrap long
names and controls on narrow screens. Show the connection form when empty.

## Surface specifics

- Keep identity, GitHub App authorization and Copilot in [Settings](src-web-slices-settings-settingspage-svelte.md).
- Show Local copy only for GitHub.com with a known generation. Classic Git
  reconnects through a new inspection of a host selection.
- Information belongs to this connection. Display only its review and progress.
  Opening the sheet does not authorize a download or publish a branch.
