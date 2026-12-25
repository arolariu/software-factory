---
version: 1
slug: "src-web-slices-skills-skillspage-svelte"
primary_target: "src/web/slices/skills/SkillsPage.svelte"
related_targets: ["src/web/slices/skills/SkillDetail.svelte","src/web/slices/skills/SkillEditor.svelte","src/web/slices/skills/infographic.ts","src/web/slices/skills/inspection.ts","src/web/slices/skills/components/SkillFileBrowser.svelte","src/web/slices/skills/components/SkillInfographicPanel.svelte","src/web/slices/skills/components/SkillVersionDiff.svelte"]
---

# Skills

Mode: operate. [Skills](../../src/web/slices/skills/SkillsPage.svelte) at
`/settings/skills` lets the owner inspect built-in playbooks and version custom
skill bundles. Neither runtime loads owner skill bundles.

## Direction contract

**THESIS:** Let the owner follow a link from a playbook to the actual
companion file and edit it without losing the main document. A one-file
skill should be just as easy to read.

**OWN-WORLD:** Follow the [portal](portal.md). Retain the Annotated playbook
list items: name, version, short description, a built-in mark, the last update
and any hidden-character flag. Keep paths, hashes and source in monospace.

**STORY:** Write, generate or import a skill. Follow local links from
`SKILL.md` into `references/`, `docs/` or `scripts/`. Edit each text
file independently, inspect the proposed changes and save one bundle version.

**FIRST VIEWPORT:** Keep uploads, creation and filters above the skill list.
A selected skill opens on its Playbook, with version controls in the header.
Bundle files has a resizable explorer with tree/list switching and the file
editor. Skip the tree for a single file.

## Surface specifics

- Load the list from `GET /api/settings/skills` on mount. Fetch details and
  version files on demand.
- Preserve CSRF protection, version conflict comparison, generation cancel and
  undo, folder filtering, hidden-character warnings and delete focus restoration.
- Keep Playbook, Bundle files, References, History & Diffs, Raw SKILL.md,
  Inspection and Edit distinct. Share per-path drafts and selection across
  Bundle files and Edit. Keep quick tabs, wrap, type size, focus view and
  per-file revert. Never execute a script. Built-ins remain read-only;
  preserve binary files without turning them into text.
  A historical version is read-only even with a draft open. Offer
  **Return to draft** instead of saving a different set of files.
- Open Inspection on demand. Identify the exact version or draft being
  checked. Give each check real progress, results and error states; respect
  reduced motion and invalidate stale results after edits. The [local checks](../../src/web/slices/skills/inspection.ts)
  run only on opening Inspection or explicitly running it again.
- Check the [actual limits](../../src/server/slices/skills/format.ts),
  encoding, paths, frontmatter, hidden characters and local references.
  Show missing targets, depth, fan-out and cycles. Complexity is advisory,
  not a new store limit.
- Use [shared text sizes](../../src/web/portal.css), inline SVGs and accessible
  labels. See the browser tests for [catalog and creation](../../src/web/slices/skills/SkillsCatalogAndCreate.test.ts)
  and [versions and bundles](../../src/web/slices/skills/SkillsVersionsAndBundle.test.ts).
