---
version: 1
slug: "src-web-settings-skillspage-svelte"
primary_target: "src/web/settings/SkillsPage.svelte"
related_targets: ["src/web/settings/SkillDetail.svelte","src/web/settings/SkillEditor.svelte","src/web/settings/skills-infographic.ts"]
---

# Software Factory Skills page

Mode: operate. Covers `/settings/skills` (alias `/skills`), implemented in `src/web/settings/SkillsPage.svelte`, `src/web/settings/SkillDetail.svelte`, `src/web/settings/SkillEditor.svelte`, and `src/web/settings/skills-infographic.ts`. One instance owner inspects built-in playbooks, authors or AI-generates custom skills, uploads `SKILL.md` files or multi-file folders, compares immutable versions, and audits hidden Unicode flags before pinning skills into BYOC default loadouts.

## Direction contract

**THESIS:** A playful, detailed Playbook Manual with die-cut notched binder tabs, an exploded 4-stage bundle blueprint, and top stepped Acetate Layer sub-tabs that turn versioned `SKILL.md` bundles into annotated engineering plates. It refuses a sparse 3-row settings list and avoids bottom version-chronicle ribbon bars.

**OWN-WORLD:** Production Proof, light and flat: `#f7f8fd` cool canvas, `#eef0fb` lilac chrome and inactive die-cut tabs, `#ffffff` ruled manual plates bordered in `#413a9d` action indigo, `#e9e7fb` violet callout notes, `#e3f1e7` / `#1d6738` QC pass stamps, `#e8eefa` / `#234a8c` built-in markers, and `#fff0d7` / `#81410e` amber strictly reserved for hidden-character human inspection alerts. Segoe UI on the type-floor scale (`--text-label` through `--text-figure`) with tabular numerals; Consolas strictly for skill slugs, YAML keys, file paths, versions, SHAs, and Markdown code.

**STORY:** The owner immediately grasps how a skill bundle is structured and injected into BYOC microVMs via the Exploded Anatomy blueprint, flips between built-in and custom playbooks via notched binder tabs, switches Acetate Layer sub-tabs (`Annotated Plate`, `History & Diffs`, `Mounted Files`, `Raw SKILL.md`), reads parsed directives and the rubber-stamped Security & QC Ticket, and uploads, generates with AI, edits, diffs, duplicates, archives, or deletes skills in place.

**FIRST VIEWPORT:** At 1080 × 720 and 1440 × 900, the 208px rail (`Skills` active under `Factory`) and 44px lilac top bar remain unchanged. Below the compact `Skills` header with `Upload SKILL.md`, `Upload folder…`, and `New skill` at top right sits the full-width 4-stage Exploded Anatomy blueprint strip, directly above the two-column Playbook Manual: notched binder tabs with punch holes and origin/archived filters on the left fused into the stepped Acetate Layer Spec Plate on the right.

**FORM:** Acetate Layer Sub-Tabs & QC Stamp (Variation B of Exploded SKILL.md Anatomy Manual, Round 1 option 2 / dealt index 3, owner-selected in Round 2); `seed:290b0c00873b5690`. Code-led Operate build matching `.impeccable/mocks/decision/manual-var-b-acetate-layers.html`. Signature interaction: selecting any notched binder tab fuses it into the active Spec Plate while top stepped Acetate Layer sub-tabs switch between the annotated callout plate, revision history & line diffs, bundle file breakdown, and raw `SKILL.md` without losing context.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Keep all network reads strictly on-demand: only `GET /api/settings/skills` on mount, and detail/version reads when a skill is selected.
- Every CSS font declaration must stay on the `portal.css` `--text-*` scale (`type-floor.test.ts` enforced).
- Preserve all existing accessible labels, CSRF writes, optimistic-concurrency conflict comparison, AI generation cancel/undo, folder clutter filtering, hidden-character amber warnings, and delete confirmation focus restoration.
- All icons are inline authored SVGs matching the portal stroke language; no Unicode emoji glyphs.
