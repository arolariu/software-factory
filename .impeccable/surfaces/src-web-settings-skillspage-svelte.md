---
version: 1
slug: "src-web-settings-skillspage-svelte"
primary_target: "src/web/settings/SkillsPage.svelte"
related_targets: ["src/web/settings/SkillDetail.svelte","src/web/settings/SkillEditor.svelte","src/web/settings/skills-infographic.ts","src/web/settings/skill-inspection.ts"]
---

# Skills

Mode: operate. [Skills](../../src/web/settings/SkillsPage.svelte) at
`/settings/skills` lets the owner inspect built-in playbooks and version custom
skill bundles. Settings previews them in role loadouts, and BYOC runs pin and
mount them read-only under `/loadout/plugin`; GitHub-managed and factory-managed
runs never mount owner skill bundles.

## Direction contract

**THESIS:** Let the owner follow a link from a playbook to the actual
companion file and edit it without losing the main document. A one-file
skill should be just as easy to read.

**OWN-WORLD:** Follow the [portal](portal.md). Retain the Annotated playbook
list items: name, version, short description, origin, role and any inspection
decision. Keep paths, hashes and source in monospace. No four-card banner.

**STORY:** Write, generate or import a skill. Follow local links from
`SKILL.md` into `references/`, `docs/` or `scripts/`. Edit each text
file independently, inspect the proposed changes and save one bundle version.

**FIRST VIEWPORT:** Keep uploads, creation and filters above the skill list.
The selected version opens in a resizable explorer with tree/list switching,
the file editor and version controls. Skip the tree for a single file.

**FORM:** Bundle explorer with Editor workbench, first editing refinement,
`seed:a09406a6f4ac7f88`. Selected target: `bundle-studio.html`. This replaces
the earlier four-part diagram (`seed:290b0c00873b5690`).

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Load the list from `GET /api/settings/skills` on mount. Fetch details and
  version files on demand.
- Preserve CSRF protection, version conflict comparison, generation cancel and
  undo, folder filtering, hidden-character warnings and delete focus restoration.
- Keep Playbook, Bundle files, References, History & diffs, Raw SKILL.md,
  Inspection and Edit distinct. Share per-path drafts and selection across
  Bundle files and Edit. Keep quick tabs, wrap, type size, focus view and
  per-file revert. Never execute a script. Built-ins remain read-only;
  preserve binary files without turning them into text.
  A historical version is read-only even with a draft open. Offer
  **Return to draft** instead of saving a different set of files.
- Open Inspection on demand. Identify the exact version or draft being
  checked. Give each check real progress, results and error states; respect
  reduced motion and invalidate stale results after edits. The [local checks](../../src/web/settings/skill-inspection.ts)
  run only on opening Inspection or explicitly running it again.
- Check the [actual limits](../../src/server/capabilities/skill-format.ts),
  encoding, paths, frontmatter, hidden characters and local references.
  Show missing targets, depth, fan-out and cycles. Complexity is advisory,
  not a new store limit. Keep saved-role usage distinct from runtime delivery.
- Use [shared text sizes](../../src/web/portal.css), inline SVGs and accessible
  labels. See the [browser tests](../../src/web/settings/SkillsPage.test.ts).
