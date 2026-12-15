---
version: 1
slug: "src-web-settings-skillspage-svelte"
primary_target: "src/web/settings/SkillsPage.svelte"
related_targets: ["src/web/settings/SkillDetail.svelte","src/web/settings/SkillEditor.svelte","src/web/settings/skills-infographic.ts"]
---

# Skills

Mode: operate. [Skills](../../src/web/settings/SkillsPage.svelte) at
`/settings/skills` lets the owner inspect built-in playbooks and version custom
skill bundles. Settings previews them in role loadouts, and BYOC runs pin and
mount them read-only under `/loadout/plugin`; GitHub-managed and factory-managed
runs never mount owner skill bundles.

## Direction contract

**THESIS:** Present the selected playbook as an annotated manual. Explain the
frontmatter, body, companion files and loadout preview above the list.

**OWN-WORLD:** Follow the [portal](portal.md). Use notched tabs for playbooks
and a visible amber warning when hidden characters need the owner's inspection.
Use monospace for slugs, keys, paths, versions, hashes and code.

**STORY:** The owner writes a skill, reviews a Copilot proposal or uploads a
file or folder. Selecting a version shows its contents and inspection results.
Keep `Annotated Plate`, `History & Diffs`, `Bundle Files` and `Raw SKILL.md`
in the [detail view](../../src/web/settings/SkillDetail.svelte).

**FIRST VIEWPORT:** Put `Upload SKILL.md`, `Upload folder…` and `New skill`
in the header. Below the four-part bundle diagram, place the filtered list
beside the guide or selected skill.

**FORM:** Layered tabs and inspection stamp; `seed:290b0c00873b5690`. Switching
views must not lose the selected skill.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Load the list from `GET /api/settings/skills` on mount. Fetch details and
  version files on demand.
- Preserve CSRF protection, version conflict comparison, generation cancel and
  undo, folder filtering, hidden-character warnings and delete focus restoration.
- Use [shared text sizes](../../src/web/portal.css), inline SVGs and accessible
  labels. See the [browser tests](../../src/web/settings/SkillsPage.test.ts).
