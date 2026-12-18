# Hand off line diffs, skill YAML, cache eviction, concurrency and job timing

**Date:** 2026-12-18

**Status:** Approved by the owner on 2026-12-18. This is a design, not a record of shipped behavior.

**Baseline:** [`origin/main` at `a126fd19`](https://github.com/arolariu/software-factory/tree/a126fd192b6cb1ea49ac8c7e938810fe7f9c619b/src)

## 1. Intent and decisions

The factory should not have to maintain a diff algorithm, a YAML dialect, eviction lists, promise queues or a calendar search. The goal is less handwritten code to understand and change, not simply fewer lines in a particular file. Keep small interfaces in the slices that already know what the data means. A library should replace a mechanism, not sit alongside a second implementation.

**The owner chose:**

- Adopt all five libraries, including the broader cache and concurrency scope below.
- Accept standard YAML spellings for existing skill text fields and flat metadata. Reject anchors, aliases and explicit tags. Keep previously saved incompatible files viewable, warn the owner and permit repair as a new version. Block new use until corrected.
- Reject adding an unrepaired skill or plugin to a role. Existing selections can remain or be removed while saving other changes; they still block a new BYOC run.
- Apply Croner's native timing rules to **existing and new jobs automatically** on upgrade. No per-job opt-in, pause or rewrite. Do not operate old and new schedulers together.

**The most important consequence:** `0 9 1 * 1` used to mean 09:00 on a first of the month that was also a Monday. It will mean 09:00 **every Monday and every first of the month**, once if both match. This can start more paid work, including in the first ten-minute catch-up window. The operator must see this in upgrade guidance before starting the new build.

**Engineering proposals** include the exact pins, the compatibility rules for stored numeric steps, the warning response, cache keys, admission scopes and measurement targets. They are part of this review, not separate owner decisions.

### Approaches

| Approach | Benefit | Trade-off and decision |
|---|---|---|
| Focused replacements | Replace diffs, skill parsing, job timing, documentation and PR caches, image slots and blob workers. | Lowest risk, but leaves two other eviction implementations and a request burst on large workbenches. Not selected. |
| **Broader adoption, one interface per responsibility** | Add activity-session eviction, verified-repository caching and a four-repository portal read budget. Use the libraries directly in the owning modules. | **Selected.** More behavior to verify. Hot cache entries can survive longer under capacity pressure and a large workbench may finish later. Keep these changes independently testable. |
| Preserve the old grammars and timing behind library wrappers | Avoid incompatible inputs and schedule changes. | Would leave substantial parsers, custom DST handling or two evaluators to maintain. Rejected in favor of standard YAML and a single automatic timing cutover. |

### Scope and invariants

Preserve the [same-origin portal](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [Fastify process](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md), [SQLite ownership](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md), [one owner](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), [runtime contract](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) and [slice rules](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md). The latter are implemented even though ADR 0032 is proposed.

No new service, feature flag, database migration, external write, runtime fallback or dependency injection framework. No typed HTTP client, Runs query redesign, CRC changes, new UI framework or general cache/queue platform. No changes to stored hashes, job document versions, merge authorization, owner receipts, effect reconciliation, or previously pinned run loadouts. The only planned wire additions are explicit skill repair and loadout problem states. Keep raw documents, credentials, provider payloads and parser exceptions out of logs, analytics and error messages.

## 2. Package and build impact

Use the approved feed and exact production pins. [Manifest](../../../package.json) and [lockfile](../../../package-lock.json) change together. The following excerpts are **proposed before/after diffs** against the baseline. Hunks omit unrelated code; helper names illustrate the interface, not a second implementation or an applied patch.

```diff
   "better-sqlite3": "13.2.0",
+  "croner": "11.1.0",
   "d3-array": "3.2.5",
@@
   "d3-shape": "3.2.1",
+  "diff": "9.0.0",
   "fastify": "5.12.8",
+  "lru-cache": "11.5.3",
   "marked": "18.2.1",
   "mermaid": "11.17.2",
+  "p-limit": "7.3.3",
   "sharp": "0.35.5",
   "typebox": "1.4.7",
   "yaml": "2.9.1"
```

| Package | Ownership transferred | Runtime footprint |
|---|---|---|
| [`diff` 9.0.0](https://github.com/kpdecker/jsdiff/tree/v9.0.0) | Edit script for arrays of lines | Shared, server and portal. BSD-3-Clause. |
| [`yaml` 2.9.1](https://eemeli.org/yaml/) | Skill scalar, mapping, quoting, escaping and block syntax | Already direct in both tiers. ISC. No upgrade or additional YAML package. |
| [`lru-cache` 11.5.3](https://github.com/isaacs/node-lru-cache/tree/v11.5.3) | Bounded recency and eviction | Server only. BlueOak-1.0.0. Promote the version already locked through `path-scurry`; never rely on hoisting. |
| [`p-limit` 7.3.3](https://github.com/sindresorhus/p-limit/tree/v7.3.3) | Concurrent work admission and slot release | Server and portal. MIT. Adds `yocto-queue` transitively; let npm resolve and lock it. |
| [`croner` 11.1.0](https://github.com/Hexagon/croner/tree/11.1.0) | Calendar evaluation and timezone transitions | Shared, server and Jobs. MIT. Use the stable release, not the development tag. |

This is **four new direct declarations**, not five installs. Only three of the five names are absent from the baseline lock. All have types. Use public ESM entry points. Keep Node `24.22.3`, npm `12.2.3`, both TypeScript pins, strict compiler options, the existing Vite split and both 95% coverage gates. No `@types` substitutes, CDN, postinstall step, broad import barrel or generated output.

During implementation use `npm install --save-exact --ignore-scripts --strict-peer-deps` with the four versioned names, then verify a clean `npm ci --ignore-scripts --strict-peer-deps`. Inspect the lock delta and production install, including approved-feed and license acceptance. No transitive upgrades unrelated to the four declarations. Verify the [offline container build](../../../Containerfile) and [desktop staging](../../../scripts/package-desktop-sidecar.sh). Update the [allowlist](../../../.containerignore) for every actual source and test file added, moved or removed.

## 3. `diff`: keep the line interface, delete the matrix

[Shared line comparison](../../../src/shared/core/line-diff.ts) fills a rectangular `Uint32Array` even for one changed line. At 2,000 lines on each side this is 4,004,001 cells, or 16,016,004 bytes, before the strings and output. Seven portal files use this interface, including [skill comparisons](../../../src/web/slices/skills/components/SkillVersionDiff.svelte). [Artifact drift review](../../../src/server/slices/artifacts/github/drift-inspector.ts) consumes the formatted version.

Use [`diffArrays`](https://github.com/kpdecker/jsdiff/blob/v9.0.0/src/diff/array.ts) on the **existing** normalized arrays. Do not use `diffLines` on the raw strings: trailing line breaks and empty lines have product semantics. Only the shared module knows the library's change-object shape.

```diff
+import { diffArrays } from 'diff';
@@ lineDiff(before, after, maxLines)
   const old = linesOf(before);
   const next = linesOf(after);
   if (old.length > maxLines || next.length > maxLines) return null;
-  const width = next.length + 1;
-  const common = new Uint32Array((old.length + 1) * width);
-  // Fill the entire LCS matrix and walk it to reconstruct individual lines.
-  return lines;
+  return diffArrays(old, next).flatMap(({ added, removed, value }) => {
+    const kind: DiffLine['kind'] = removed ? 'removed' : added ? 'added' : 'same';
+    return value.map((text) => ({ kind, text }));
+  });
```

- Retain `DiffLine[] | null`, `formatLineDiff`, current defaults (2,000 lines per side, 3 context lines, 65,536 characters), caller overrides, separator and truncation suffix. Normalize CRLF/LF, drop only the final split sentinel, and preserve real blank lines and whitespace. Same content formats as `''`; over-limit inputs return `null`, including identical oversized files.
- For a replacement, show removals before additions. For repeated lines the chosen equal-cost alignment may differ, but must be deterministic, minimal and reconstruct both normalized inputs. Do not keep an LCS fallback. Do not use a time-based timeout or map `undefined` to an empty diff. The existing line limit bounds input, not runtime; benchmark the [high-edit-distance case](https://github.com/kpdecker/jsdiff/blob/v9.0.0/src/diff/base.ts) separately.
- [JobInstructionStudio](../../../src/web/slices/jobs/components/JobInstructionStudio.svelte) currently turns `null` into `[]`. Preserve `null` and show "Too large to compare" using the existing diff presentation. Do not do the expensive comparison merely to label the tab; derive the version pair separately. Keep [partial upstream patches](../../../src/web/slices/runs/diff-lines.ts), binary detection and file-ending notices unchanged.

```diff
@@ Jobs instruction comparison, only when the Diff tab is shown
-      lines: lineDiff(baseVer.instructions, targetVer.instructions) ?? [],
+      lines: lineDiff(baseVer.instructions, targetVer.instructions),
@@ rendering
-        {#each diff.lines as line, idx (idx)}
+        {#if diff.lines === null}
+          <p class="muted">Too large to compare</p>
+        {:else}
+          {#each diff.lines as line, idx (idx)}
             <!-- existing line markup -->
-        {/each}
+          {/each}
+        {/if}
```

**Evidence required:** extend [line-diff tests](../../../src/shared/core/line-diff.test.ts) for empty/trailing lines, CRLF, repeated alignment, exact caps, a total rewrite and one middle edit. Dropping additions must recover the old lines; dropping removals must recover the new ones. Preserve exact simple hunks and drift truncation. Check the Jobs oversize state in Chromium. Report both near-identical and dissimilar timings; do not assume Myers is faster on all inputs.

## 4. `yaml`: one skill reader, explicit repair for saved files

The [server](../../../src/server/slices/skills/format.ts) parses indentation, escape sequences, block folding and metadata itself. The [editor](../../../src/web/slices/skills/frontmatter.ts) already uses YAML's failsafe schema for skills and core schema for agents. The [Jobs artifact reader](../../../src/shared/slices/jobs/yaml-schema.ts) has a different, typed, strict format. Do **not** merge these three formats.

### Parse once, keep original bytes

Put a browser-safe `readSkillFrontmatter` under `src/shared/slices/skills/frontmatter.ts`. It takes the original text and returns either validated fields, body and source locations, or structured field codes and line numbers. No `Buffer`, SQL, Svelte or server imports. Import the [wire type](../../../src/shared/slices/skills/schemas.ts) as a type. Reuse [name validation](../../../src/shared/slices/skills/skill-name.ts) and [limits](../../../src/shared/slices/skills/constants.ts). Keep the existing public server exports for callers. UI-only wording and line-number hints stay in the portal.

```diff
@@ server: remove group, readValue, blockScalar and readMetadata
-  const top = group(lines, 0);
-  const values = new Map<string, Value>();
-  for (const entry of top.entries) {
-    if (!recognizedKeys.has(entry.key)) continue;
-    // Interpret quotes, indentation and folding here.
-  }
+  // Inside the shared reader, after isolating the delimited header:
+  const lineCounter = new LineCounter();
+  const doc = parseDocument(header, {
+    schema: 'failsafe', version: '1.2', strict: true, uniqueKeys: true,
+    merge: false, resolveKnownTags: false, customTags: [],
+    prettyErrors: false, lineCounter,
+  });
+  // Check diagnostics and node kinds before projecting recognized fields.
@@ portal: keep the agent path separate
-  const lines = new LineCounter();
+  if (kind === 'skill') return skillDiagnostics(readSkillFrontmatter(text));
+  const lines = new LineCounter();
```

1. Keep the exact first-line delimiter `---`, optional leading BOM, `---` or `...` closing line, LF/CRLF and close-at-EOF behavior. Slice the original text at offsets; include the header's own final newline for block chomping. Body text after the closing delimiter is not YAML. Do not normalize bytes for hashing or storage.
2. Check the UTF-8 budget **before** parsing. Preserve 256 KiB for `SKILL.md`, 100 files, 5 MiB total, file path, encoding and canonical base64 checks. The server remains authoritative. Use [document nodes](https://eemeli.org/yaml/#content-nodes), not unchecked `toJS()`. Refuse errors, warnings, duplicate keys, explicit directives/tags, anchors, aliases and merges anywhere, including unknown fields. Do not expand references. A syntax error never appears verbatim in a response or log.
3. Require a single mapping with string keys. Recognized values use string semantics: `true` and `0123` stay text. Accept valid quoted escapes, wrapped text, `|`/`>` with standard indentation/chomping, and **both** inline and block flat metadata. Keep unknown ordinary fields and lists in the saved bytes but out of the projection. Reject nested or list metadata values, non-scalar keys and lists in text fields. Do not assign tool permissions from `allowed-tools`.
4. Keep the 1-64 lowercase slug, nonempty 1-1,024 description and 500-character compatibility cap. Omit bare empty optional `license`/`compatibility`; distinguish these from quoted empty strings. An empty `allowed-tools` entry without a scalar remains invalid. Keep `FRONTMATTER_MISSING`, `FRONTMATTER_UNSUPPORTED`, `NAME_INVALID`, `DESCRIPTION_INVALID`, `METADATA_INVALID`, `COMPATIBILITY_TOO_LONG` and `ALLOWED_TOOLS_INVALID` classifications, including aggregated file errors. Report duplicate metadata keys as `METADATA_INVALID`, duplicate top-level keys as unsupported. Supply safe line numbers to the UI. Refresh the [help text](../../../src/web/slices/skills/constants.ts) so it no longer implies inline metadata is forbidden.
5. Reject decoded invalid text even if escaped. Count hidden characters in original text once, excluding the leading BOM on the root file. Add only the extra hidden characters introduced by decoding recognized double-quoted values, including metadata values. Compare the decoded scalar with its original [`range`](https://github.com/eemeli/yaml/blob/v2.9.1/src/nodes/Node.ts), not the whole header. Unknown fields, comments and single-quoted backslashes must not inflate this count.
6. On duplication replace only the top-level name using the parsed source range. For a block entry keep the existing replacement of its name line, inline comment and scalar continuation; preserve surrounding comments, blank lines, BOM, newline style, nested `metadata.name` and body. For an inline root mapping replace only the value token. Never stringify the whole document. Keep name collision, optimistic version and content-hash checks.

### Read for display is not permission to execute

[Stored versions](../../../src/server/slices/skills/store.ts) are immutable bytes. The old parser could ignore malformed or anchored unknown fields. A stricter reader must not turn that history into a server error or silently mark it valid. Keep strict reads for pinning; add an owner-only inspection operation in Skills for the existing [version GET](../../../src/server/slices/skills/routes.ts). Share the file lookup and validation, not a boolean "relax validation" switch.

```diff
@@ shared/slices/skills/schemas.ts
-export const SkillVersionFiles = strictObject({
-  version,
-  files: Type.Array(SkillFile),
-  frontmatter: SkillFrontmatter,
-  body: Type.String(),
-});
+const versionContents = { version, files: Type.Array(SkillFile), body: Type.String() };
+export const SkillVersionFiles = Type.Union([
+  strictObject({ ...versionContents, frontmatter: SkillFrontmatter }),
+  strictObject({
+    ...versionContents,
+    frontmatter: Type.Null(),
+    frontmatterProblem: Type.Literal('SKILL_NEEDS_REPAIR'),
+  }),
+]);
@@ server/slices/skills/routes.ts
-        skills.readVersion(requester, request.params.id, Number(request.params.version)),
+        skills.inspectVersion(requester, request.params.id, Number(request.params.version)),
```

- Valid responses are unchanged. Return the repair variant **only** for an existing, authorized version whose files and header delimiters are intact and whose frontmatter alone fails validation. Return the actual files and body, never guessed fields. Check the stored hash against the original files before exposing a repair result. Missing data, corruption, denial and unexpected failures retain their normal failure paths. No new database columns or writes on read.
- In [SkillDetail](../../../src/web/slices/skills/SkillDetail.svelte) and [the inspection panel](../../../src/web/slices/skills/components/SkillInfographicPanel.svelte), guard the null branch before dereferencing. Show a persistent notice next to the existing file controls, not a new screen:

  ```text
  v3 needs repair. This version's YAML is invalid. You can still inspect the files.
  Edit the latest version and save a correction before using it in a new run.
  ```

  Keep Raw, Files, comparison and history usable. Only the latest owner version is editable; an older invalid version stays read-only and must not poison a valid latest version. The existing edit path copies the original files, preserves companion files and drafts, and saves with the current `baseVersion`. Resolve `SKILL_CHANGED` as today. A valid repair appends a version; the old version and its warning remain. Built-ins stay read-only. Never suggest an owner can overwrite a built-in.
- Keep create, duplicate, upload, generated proposals and [plugin skill imports](../../../src/server/slices/plugins/format.ts) strict. Refuse duplication of an invalid latest version **before** replacing its name. New BYOC use must fail closed even without a preceding GET. Through the existing Skills and Plugins ports, check selected versions' skill headers for [loadout previews](../../../src/server/slices/loadouts/default-store.ts); report `SKILL_NEEDS_REPAIR` or `PLUGIN_SKILL_NEEDS_REPAIR` with the affected name. Extend the [closed problem codes](../../../src/shared/slices/loadouts/constants.ts) and their [portal explanations](../../../src/web/slices/loadouts/constants.ts). Check only selected current versions, once per unique selection per preview, without loading every companion file in the catalog.
- Recheck the exact files before a [new pin](../../../src/server/slices/loadouts/run-store.ts), including embedded `skills/<name>/SKILL.md` in previously stored plugins. A preview is not authorization. Use existing `BYOC_LOADOUT_INVALID`/`CAPABILITY_UNAVAILABLE` paths, roll back the [atomic start](../../../src/server/slices/runs/commands/start.ts), and never silently drop a selected skill. Fix an embedded skill by saving a corrected plugin version. No retroactive changes to active runs, stored pins, digests or other runtimes.

### Defaults and delivery

Use the [existing role-by-role refusal checks](../../../src/server/slices/loadouts/default-store.ts). Check the requested defaults version first. Compare IDs against the **saved selection for that role**, not against the union of all roles. For standalone and plugin skills, the owning store can provide a batched, version-bound header check through its module port. Use the same check for preview and additions. No extra query per companion file.

| Owner action | Result |
|---|---|
| Add, re-add after a saved removal, or copy an unrepaired selection to another role | Refuse the entire update with `INVALID_LOADOUT` and an indexed `roles.<role>.skills[i]` or `roles.<role>.plugins[i]` field carrying the repair code. No partial save, version increment or success audit. |
| Keep an already selected item and change something unrelated | Save if otherwise valid. Show the blocking problem and keep that role not ready. |
| Deselect the item or save a corrected latest version | Re-evaluate readiness; remove only the resolved problem. Historical versions and previous runs retain their original bytes. |

The [BYOC adapter](../../../src/server/slices/loadouts/run-store.ts) currently replaces tool names across Markdown. For a standalone or embedded skill entry document, preserve the original BOM, YAML and delimiter bytes; adapt **only the Markdown body**. Otherwise rewriting a description containing `, submit_plan` can turn valid text into an empty value. Keep the dedicated built-in planner/reviewer substitutions, plugin exclusions and non-skill Markdown behavior. Validate the source before conversion and the actual delivered skill before hashing it. A failed conversion blocks the new pin, not an already pinned run. Hash exactly the delivered bytes; a future digest may differ from a historical one.

```diff
@@ run-store.ts, after the two built-in exceptions
-    const adapted = adaptMarkdownForByoc(bytes.toString('utf8'));
+    const source = bytes.toString('utf8');
+    const adapted = relPath === 'SKILL.md'
+      ? adaptSkillBody(source, adaptMarkdownForByoc)
+      : adaptMarkdownForByoc(source);
```

Apply the same body-only operation to embedded skill entry documents using the plugin's original path classification, not every Markdown file. Reuse the shared delimiter offsets rather than splitting again with a different regex. Test a header containing tool names, a body that needs rewriting, an invalid embedded header, unchanged pins, a retained blocker, an attempted cross-role addition and a successful repair.

**Evidence required:** retain the [server fixture matrix](../../../src/server/slices/skills/format.test.ts), moving intentionally accepted forms to positive cases rather than removing them. Verify literal versus folded content, multiline and quoted names, inline metadata, duplicate keys, unknown lists, malformed text, aliases/tags, hidden escapes, exact rename bytes and unchanged hashes. Run the same synthetic inputs through shared validation, the editor and [bundle inspection](../../../src/web/slices/skills/inspection.ts). Seed a formerly accepted version with an unused anchored field and prove owner-only inspection, blocked pin and duplicate, successful repair, conflict preservation, historical readability and unchanged prior pins. Exercise the corresponding plugin path.

## 5. `lru-cache`: six bounded stores, four owners

Replace local eviction loops, not every `Map`. Instantiate `LRUCache<K, V>` inside each existing factory. No process-wide shared cache, new persistence, background fetch or cached promises. An LRU promotes a hit; FIFO does not. This intentionally changes the capacity victim, not what callers are allowed to see.

| Owner and data | Maximum | Key, freshness and invalidation |
|---|---:|---|
| [Documentation excerpts](../../../src/server/slices/repositories/documentation/github-documentation.ts) | 32 | Keep connection, repository ID, host and requested ref. Verify repository and current commit before returning a matching revision. Return copies. Preserve connection/repository invalidation and epoch checks so a late fetch cannot repopulate invalidated results. |
| [PR file listings](../../../src/server/slices/runs/pull-reads.ts) | 64 | Run, PR number, base ref, base SHA and head SHA. Keep explicit invalidation per run. Cache listings, never file contents or patch previews. |
| PR plan/ADR excerpts | 64 | Run and plan SHA. Immutable entries survive a live refresh and expire by capacity, not by time. |
| Live PR summaries | 64 | Owner, run, connection generation and stored plan SHA. Only while age is **less than 15 seconds**. Preserve refresh, takeover, merge and snapshot-change invalidation. |
| [Verified repository metadata](../../../src/server/slices/artifacts/github/access-coordinator.ts) | 256 | Connection ID, generation, host and immutable repository ID. **15 minutes** from the last explicit cache write. Preserve [ready-state conditional verification](../../../src/server/slices/artifacts/github/branch-lifecycle.ts), including renewal after a successful unchanged ref check. |
| [Session activity tier state](../../../src/server/slices/runs/activity/ingest.ts) | 512 by default | Session row ID; retain `maxTrackedSessions` override. No TTL. This is already LRU: keep counters, the deterministic cap marker and per-run after-commit cleanup. |

```diff
@@ pull-reads.ts
-  const filesBySha = new Map<string, CachedFiles>();
-  const docsBySha = new Map<string, CachedDocs>();
-  const livePullCache = new Map<string, { at: number; value: RunPullDto }>();
+  const filesBySha = new LRUCache<string, CachedFiles>({ max: MAX_PULL_CACHE_ENTRIES });
+  const docsBySha = new LRUCache<string, CachedDocs>({ max: MAX_PULL_CACHE_ENTRIES });
+  const livePullCache = new LRUCache<string, { at: number; value: RunPullDto }>({
+    max: MAX_PULL_CACHE_ENTRIES,
+  });
@@ delete cacheSet; replace all three calls
-              cacheSet(filesBySha, filesKey, listing);
+              filesBySha.set(filesKey, listing);
@@ activity/ingest.ts
-  const sessionStates = new Map<string, SessionTierState>();
+  const sessionStates = new LRUCache<string, SessionTierState>({ max: maxTrackedSessions });
@@ getOrCreateSessionState
-    if (existing !== undefined) {
-      sessionStates.delete(sessionRowId);
-      sessionStates.set(sessionRowId, existing);
-      return existing;
-    }
+    if (existing !== undefined) return existing;
```

Use `max` for capacity. Keep the two explicit clock checks: the [pinned library's stale test](https://github.com/isaacs/node-lru-cache/blob/v11.5.3/src/index.ts) uses `age > ttl` and can cache clock readings; the factory's injected clock expires entries **at equality**. Do not extend freshness on `get`, or cache denials, credentials or authorization. Delete a stale value before trying a refresh, and never serve it on failure.

```diff
@@ access-coordinator.ts
-  const verifiedRepoCache = new Map<string, VerifiedRepoCacheEntry>();
+  const verifiedRepoCache = new LRUCache<string, VerifiedRepoCacheEntry>({
+    max: MAX_VERIFIED_REPO_CACHE_ENTRIES,
+  });
@@ cacheVerifiedRepo
-    if (!verifiedRepoCache.has(key) && verifiedRepoCache.size >= MAX_VERIFIED_REPO_CACHE_ENTRIES) {
-      const oldestKey = verifiedRepoCache.keys().next().value;
-      if (oldestKey !== undefined) verifiedRepoCache.delete(oldestKey);
-    }
     verifiedRepoCache.set(key, {
       ...repo,
       expiresAt: now() + REPO_VERIFY_CACHE_TTL_MS,
     });
```

Snapshot keys or entries before deleting multiple matching records during invalidation/finalization. Do not assume iteration while deleting behaves like `Map`. Keep the existing refetch on head change, missing ref, bypass, denied access, verification errors and writes. [Reviewed file reads](../../architecture/threat-model.md#boundaries) still check live access and revisions around the provider read. The [merge decision](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md) never uses a cache hit as authority. Do not convert command receipts, idempotency maps, locks, in-flight work, lease state, capabilities or telemetry series.

**Evidence required:** exercise `A, B, hit A, C` at capacity two, updates at capacity, invalidation of adjacent keys and unaffected neighbors. Verify real call counts just before, exactly at and after both TTLs with injected clocks, including a `304` renewal. Cover [documentation invalidation](../../../src/server/slices/repositories/documentation/github-documentation.test.ts), [PR freshness](../../../src/server/slices/runs/module.test.ts), [repository rechecks](../../../src/server/slices/artifacts/github/artifact-github.test.ts) and [activity eviction](../../../src/server/slices/runs/activity/ingest.test.ts). Reappearing sessions may restart in-memory counting as today, never duplicate a durable cap notice or publish before commit.

## 6. `p-limit`: bound work at the point it starts

Pass functions, not promises that have already started. These are **three independent budgets**. A slot is not a rate limit, retry policy, distributed lock or guarantee that work can be interrupted. The [pinned implementation](https://github.com/sindresorhus/p-limit/blob/v7.3.3/index.js) releases slots on both fulfillment and rejection; `map` submits the entire iterable to `Promise.all`.

### Image validation: two per server process

In [image validation](../../../src/server/slices/artifacts/attachments/image-validation.ts) replace `activeValidations`, `validationQueue` and the manual release path with one module-level limiter. Keep cheap length and declared MIME refusals outside. One slot covers container inspection, full Sharp decode and digest. Do not queue a second nested operation on the same limiter.

```diff
-let activeValidations = 0;
-const validationQueue: Array<() => void> = [];
-// withValidationSlot increments a counter and shifts the next waiter in finally.
+const withValidationSlot = pLimit(MAX_CONCURRENT_IMAGE_VALIDATIONS);
@@ validateAttachmentImage
   return withValidationSlot(async () => {
     const detected = await detectDecodedAttachmentMimeType(bytes);
```

### Metadata: four per hydration by default

Keep [hydration](../../../src/server/slices/artifacts/metadata-sync/hydrator.ts) schema checks before scheduling records. The empty-delta path remains immediate. Preserve the existing `maxBlobConcurrency` override, work-items-first sorted submission and one admission per changed record, not a global four-call throttle. Do not create a pending promise for every entry in a large tree. Submit bounded windows of four times the active width (16 by default); a slow final entry in a window can delay the next window, so measure skewed batches.

```diff
-    let cursor = 0;
@@ after processEntry
-    const workerCount = Math.min(Math.max(1, maxBlobConcurrency), changed.length);
-    await Promise.all(
-      Array.from({ length: workerCount }, async () => {
-        while (cursor < changed.length) {
-          const next = changed[cursor]!;
-          cursor += 1;
-          // process and record transient failures
-        }
-      }),
-    );
+    const width = Math.min(Math.max(1, maxBlobConcurrency), changed.length);
+    const limit = pLimit(width);
+    const windowSize = 4 * width;
+    for (let i = 0; i < changed.length; i += windowSize) {
+      await limit.map(changed.slice(i, i + windowSize), processAndRecordFailure);
+    }
```

`processAndRecordFailure` contains the existing per-entry `try` around `processEntry`, records the first observed transient failure and emits the existing sanitized warning. Attempts continue, including subsequent windows. Persist successful blob mappings before rethrowing that failure; do not mark the head hydrated on a transient failure or untrusted ownership change. Preserve malformed-record skips, drift handling and the retry on a later unchanged poll. Do not hold a transaction across I/O or swallow a rejected batch.

### Portal: four repositories per tab

Use one module-level limiter in [scope-sync](../../../src/web/slices/workbench/scope-sync.ts) for the Issues and Pull requests snapshot batches, including overlap during navigation. Add `MAX_CONCURRENT_SNAPSHOT_READS = 4` beside [the ten-page limit](../../../src/web/slices/workbench/constants.ts). A slot covers one connection's sequential cursor chain, not one slot per page. Route the existing sequential Load more and its one `SNAPSHOT_CHANGED` restart through the same admission point; do not parallelize that loop.

```diff
+const readSnapshot = pLimit(MAX_CONCURRENT_SNAPSHOT_READS);
@@ loadScopedSnapshots
   const parentCtx = context.active();
   const settled = await Promise.allSettled(
-    targets.map(async (connection) => ({
-      connection,
-      snapshot: await readPagesFrom<Item>(pathFor(connection), signal, null, parentCtx),
-    })),
+    targets.map(async (connection) => {
+      const path = pathFor(connection);
+      return readSnapshot(async () => {
+        signal.throwIfAborted();
+        const snapshot = await readPagesFrom<Item>(path, signal, null, parentCtx);
+        return { connection, snapshot };
+      });
+    }),
   );
+  signal.throwIfAborted();
```

Capture request inputs and trace context before queueing so an older load cannot read a newly selected filter. Keep the existing abort signal on every fetch. An aborted queued item must exit before doing I/O and an aborted batch must not publish partial results. Never clear a shared queue on one caller's abort. Retain target order, `AUTH_REQUIRED` propagation, separate unavailable/unsynced/syncing states, partial errors, stale markers, truncation, generation tickets and draft protection. Do not apply this limit to Sync writes, polling for operation receipts, run dispatch, Git writes or MCP calls.

**Evidence required:** use deferred promises, not sleeps, to check peak active work **2 / 4 / 4**, override 1, completion out of order, a rejected first item freeing a slot and a queued abort making zero requests. For hydration exercise more than 16 changes, partial success and a subsequent retry. For portal loads use 1, 4 and 30 repositories, two overlapping consumers, pagination, `401`, access loss and Load more. Measure last-row latency as well as peak requests; limiting fan-out may increase wall time.

## 7. Croner: one automatic scheduling cutover

The [current evaluator](../../../src/shared/slices/jobs/cron.ts) expands five integer sets and walks the calendar with `Intl`. The [scheduler](../../../src/server/slices/jobs/scheduler/scheduler.ts) needs UTC minutes; the portal needs a preview of those same instants. Use Croner as a **calculator only**. No callback, job name, `.schedule()`, per-job timer, separate daemon or library-owned record of executions.

### Input and compatibility

- Keep five whitespace-separated fields, minute precision, a 128-character contract and existing IANA validation. Reject one-off timestamps, nicknames, seconds and years before construction. Use `mode: '5-part'`, ordinary weekday numbering, `domAndDow: false` and `fixedTimeRule: 'single-value'`. Accept Croner's five-field syntax, including names, Sunday `7`, `L`, `W`, `#` and explicit `+` for AND. Show the owner that `0 9 1 * +MON` expresses the former intersection. Do not insert `+` automatically.
- Keep old numeric expressions readable, including immutable `contractSnapshot` values. [Croner's strict parser](https://github.com/Hexagon/croner/blob/11.1.0/src/pattern.ts) rejects bare numeric steps and steps wider than a field. Translate only these spellings in memory, for both new and stored input. For each numeric list member, `15/20` in minutes becomes `15-59/20`; clamp a positive oversized step to the field width (`*/90` becomes `*/60` in minutes). Keep the step syntax so it remains an interval. Check the original numeric bounds and ordering before translation; do not repair invalid ranges, zero steps or missing prefixes. Use bounds `0-59`, `0-23`, `1-31`, `1-12`, `0-6` for legacy numeric expansion. Leave native extensions to Croner. Do not persist the translated expression. No second calendar evaluator.
- Replace the set-valued `ParsedCron` interface with a boolean `isValidCron` for syntax checks. No production caller consumes the sets. Update [job CRUD](../../../src/server/slices/jobs/crud.ts), [job and version YAML validation](../../../src/shared/slices/jobs/yaml-schema.ts), [portal model](../../../src/web/slices/jobs/model.ts) and their tests together. Keep `validateTimezone`, `describeCron`, `nextScheduledRuns`, `dueSlotsInWindow` and `formatUtcSlotKey` behavior except for the stated deltas. Invalid input must still produce field-specific `INVALID_CRON`/`INVALID_TIMEZONE`, not a raw library message.

```diff
@@ shared/slices/jobs/cron.ts
-  const minutes = parseField(parts[0]!, 0, 59);
-  const hours = parseField(parts[1]!, 0, 23);
-  // Expand day, month, weekday and build five sets.
-  return { minutes, hours, doms, months, dows };
+  // Internal constructor after the five-field guard and numeric step translation.
+  return new Cron(pattern, {
+    timezone, mode: '5-part', domAndDow: false, fixedTimeRule: 'single-value',
+  });
@@ common occurrence calculation
-  for (let cursorMs = firstMs; cursorMs <= lastMs; cursorMs += MINUTE_MS) {
-    const parts = readLocalParts(formatter, cursorMs);
-    if (!matchesCron(parsed, parts)) continue;
-    // Suppress repeated wall-clock values.
-    slots.push(cursorMs);
-  }
+  for (const date of schedule.enumerate(new Date(firstMs - MINUTE_MS))) {
+    const ms = date.getTime();
+    if (ms > lastMs) break;
+    slots.push(ms);
+    if (slots.length === count) break;
+  }
```

### Occurrence semantics

Use one bounded chronological iterator. [`enumerate`](https://github.com/Hexagon/croner/blob/11.1.0/src/croner.ts) starts **after** its reference, hence the preceding minute. Reject invalid dates/counts up front. Check strict progress, finite timestamps and minute alignment; an engine failure is not a valid empty schedule. Do not use `match()` as a second filter: a shifted spring occurrence will not have the requested wall time.

| Case | Previous | Required after upgrade |
|---|---|---|
| `0 9 1 * 1`, UTC, December 2026 | Neither Tue 1 nor Mon 7 | Both dates at 09:00. A Monday the 1st counts once. |
| `30 2 * * *`, New York, 2026-03-08 | Nonexistent 02:30 skipped | Fixed time moves to 03:00 local (`07:00Z`). |
| `*/30 2 * * *`, same spring gap | Skipped | Still skipped; interval jobs do not catch up at 03:00. |
| `30 1 * * *`, New York, 2026-11-01 | First 01:30 only | Still `05:30Z` only, even with a window around `06:30Z`. |
| `*/30 1 * * *`, same fall transition | `05:00Z`, `05:30Z` | Also `06:00Z`, `06:30Z`. Four different UTC keys. |
| `15/20 7 * * *`, UTC | 07:15, 07:35, 07:55 | Same three instants through numeric translation. |

These are acceptance examples derived from the [pinned options](https://github.com/Hexagon/croner/blob/11.1.0/src/options.ts) and [DST rules](https://croner.56k.guru/usage/pattern/), not a claim that the new code has run.

- **Due window:** inclusive `ceil(start / minute)` through `floor(now / minute)`. Keep the existing ten-minute catch-up clamped to job creation, latest slot only, no older fallback if already claimed. No backfill outside that window. A missing occurrence is normal. Invalid persisted schedule data must skip that job with the existing sanitized schedule-problem mechanism and allow other jobs to continue. A malformed branch document remains an integrity error, not an excuse to skip validation.
- **Preview:** strictly after the supplied instant, at most three by default, exclusive upper bound 366 days after the first eligible minute. Compute instants in the job zone; changing display zone only reformats them. Use one derived set of instants in [JobsPage](../../../src/web/slices/jobs/JobsPage.svelte) for the selected draft, passed through [JobContractPane](../../../src/web/slices/jobs/components/JobContractPane.svelte) to [CronSchedulePresets](../../../src/web/slices/jobs/components/CronSchedulePresets.svelte). The new-job form has its own draft. Retain existing compact preset labels; distinguish valid-but-outside-window from invalid. When two preview labels repeat, include UTC offsets to disambiguate. Explain the day-field rule near the input, not in a new dialog.

```diff
@@ JobsPage: derive once; header gets the first formatted job-zone instant
-  const upcomingRuns = $derived(
-    draftContract && describeCron(draftContract.cron).valid
-      ? nextScheduledRuns(draftContract.cron, draftContract.timezone) : [],
-  );
+  const preview = $derived(draftContract
+    ? previewSchedule(draftContract.cron, draftContract.timezone, new Date())
+    : null);
@@ CronSchedulePresets: display changes are not calendar searches
-  const upcoming = $derived(schedule.valid ? nextScheduledRuns(cron, timezone, start, 3, clock) : []);
+  const upcoming = $derived(formatPreview(preview.instants, clock));
```

- **Dispatch:** keep [slot claims](../../../src/server/slices/jobs/scheduler/slot-claims.ts), `sched-YYYYMMDDTHHMMZ`, one active execution per job, availability checks, expected-head compare-and-swap, leases, recovery and manual `Run now` unchanged. Two installations may compute a slot; only the confirmed claimant dispatches. Never retry an uncertain write based on a new calendar result.
- **Rollout:** stop all older instances sharing a repository before starting any upgraded scheduler. This is an operator prerequisite, not a new distributed lock. Reload open portals. Existing active jobs use the new rules on the first eligible tick; paused and deleted jobs stay inactive. No old worker may resume against the same branch. An immutable version must continue to parse during cold sync even if a current job was edited later. Test every formerly supported numeric form before release; an incompatibility blocks the release, not an individual historical file being silently discarded.
- **Rollback:** stop upgraded instances first. Verify old readers can consume every stored job and immutable version before downgrading; a new native expression or newly accepted skill syntax may make that impossible. In that case use a forward fix. Do not rewrite immutable history, undo completed work or discard claims to force a downgrade.

## 8. Verification and success criteria

The starting point is 160,659 tracked, non-test, non-SQL physical lines under `src/` at the baseline, including comments and blank lines. Exclude `*.test.ts`, `*.test-helper.ts` and the test-only local Git `fixtures.ts`. Compare **all** added and removed handwritten lines, including shared helpers and repair UI; report tests, lockfile and docs separately. The starting files below include product policy, not a deletion forecast.

| Area | Baseline source | Required proof |
|---|---|---|
| Comparisons | 120 lines in the shared module | No matrix or second diff algorithm; compact output and exact limits remain. |
| Skills | 359 server format + 36 portal reader | One skill grammar; remove the manual scalar/folding machinery. Show the added cost of repair separately. |
| Caches | 404 documentation + 273 PR reads + 264 verification + 215 activity | Six bounded stores; no hand-managed eviction within them. TTL and access tests pass. |
| Concurrency | 682 image validation + 303 hydration + 411 snapshot reads | Remove the manual validation queue and worker cursor; observe real concurrency and settle failures. |
| Jobs | 265 in shared cron | No minute-by-minute search, hand-rolled DST lookback, five-set parser or second scheduler. |

**Performance review.** On Windows x64, Node 24.22.3, median of seven measured calls after two warmups, the existing one-middle-line replacement among 2,000 unique lines took **106.25 ms**. Asking for three UTC times from `2026-04-01T00:00:00Z` took **1.93 ms** for `0 9 * * 1-5`, **51.85 ms** for `0 9 1 * *`, and **313.55 ms** for `0 0 1 1 *` (one time within the horizon). These are local microbenchmarks, not portal latency or guaranteed savings.

Repeat baseline and candidate side by side with identical inputs, runtime and warmup. Target at least 2x faster for the small edit and annual preview. Also report identical, repeated and entirely different lines; sparse/impossible dates; 30-repository completion; and uniform versus slow-tail metadata batches. Inspect initial and lazy Vite chunks, gzip bytes and clean build time. No `lru-cache` in the browser or eager Croner load on an unrelated route. Investigate regressions, including high edit distance and large YAML. Do not use machine-specific wall-clock assertions in CI. Aim for a net reduction in handwritten source; if the combined change grows it, show the exact cost and seek review before expanding scope.

**Behavior checks.** Use colocated Vitest and Chromium tests rather than assertions about library internals. In addition to the evidence above:

- Run [shared cron](../../../src/shared/slices/jobs/cron.test.ts) and [job document](../../../src/shared/slices/jobs/yaml-schema.test.ts) fixtures for five-field validation, explicit AND, weekday aliases, numeric-step compatibility, New York transitions, Pacific/Chatham, minute boundaries, no occurrence and display-zone changes. Replace old contradictory expectations with the chosen examples.
- Exercise [scheduler](../../../src/server/slices/jobs/scheduler/scheduler.test.ts) creation-time clamping, first upgraded tick, already-claimed latest slot, two competing instances, failure isolation, recovery and no additional timers. Check [Jobs](../../../src/web/slices/jobs/JobsPage.test.ts) and [portal model](../../../src/web/slices/jobs/model.test.ts) against the same instants.
- Exercise [image validation](../../../src/server/slices/artifacts/attachments/image-validation.test.ts), [hydration](../../../src/server/slices/artifacts/metadata-sync/metadata-sync.test.ts), [Issues](../../../src/web/slices/issues/IssuesSyncAndLaunch.test.ts) and [Pull requests](../../../src/web/slices/pull-requests/PullRequestsQueue.test.ts). Include queued cancellation, partial results and stale-generation tests with deterministic barriers.
- Verify [skill schema](../../../src/shared/slices/skills/schemas.test.ts), [store](../../../src/server/slices/skills/store.test.ts), [routes](../../../src/server/slices/skills/routes.test.ts), [editor](../../../src/web/slices/skills/SkillsVersionsAndBundle.test.ts), [loadout preview](../../../src/server/slices/loadouts/default-store.test.ts) and [pinning](../../../src/server/slices/loadouts/run-store.test.ts) together. The two response branches must reject hybrid payloads.
- Run `npm run check`, `npm run coverage` (both suites, 95% each for lines, functions, statements and branches), `npm run build`, `npm run test:browser`, and `git diff --check`. The [architecture checks](../../../src/server/core/architecture-rules.test.ts) must still enforce slice dependencies, no barrels, the 1,000-line ceiling and exact container inclusion. No live provider or billable proof is needed for these changes.

**Documentation at implementation:** update [operations](../../operations.md) with cutover and rollback instructions, the [architecture overview](../../architecture/README.md), the [ADR register](../../adr/README.md) and affected [job claims](../../architecture/diagrams/s15-job-claims.md), [artifact sync](../../architecture/diagrams/s13-artifact-sync.md) and [loadout](../../architecture/diagrams/l5-plugin-install-to-session.md) diagrams. Record the durable timing and compatibility decision as a proposed amendment to [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md) under [ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md); do not rewrite accepted decisions. Respect the [plugin](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md), [untrusted input](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) and [pinning](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) proposals as applicable.

The builder may choose private helper names, safe narrowing patterns, benchmark harness and fixture placement. The chosen syntax, automatic cutover, six cache lifetimes, three concurrency budgets, repair controls, safety checks and evidence are not optional implementation details.
