<script lang="ts">
  import { DEFAULT_DIFF_MAX_CHARS } from '../../../../shared/core/constants.js';
  import { lineDiff, type DiffLine } from '../../../../shared/core/line-diff.js';
  import type {
    SkillFile,
    SkillVersionFiles,
    SkillVersionSummary,
  } from '../../../../shared/slices/skills/schemas.js';
  import { hiddenCharactersLabel } from '../../../shell/ui/units.js';
  import { shortHash } from '../infographic.js';

  interface FileChange {
    path: string;
    kind: 'Added' | 'Removed' | 'Modified';
    lines: DiffLine[] | null | 'binary' | 'endings';
  }

  type Props =
    | {
        mode?: 'changes';
        before: SkillFile[];
        after: SkillFile[];
      }
    | {
        mode: 'history';
        uid: string;
        version: SkillVersionFiles;
        versions: SkillVersionSummary[];
        comparison?: { before: SkillVersionFiles; after: SkillVersionFiles } | undefined;
        busy: boolean;
        onCompareCurrent: () => void;
        onOpenVersion: (version: number) => void;
        onCompareVersion: (version: number) => void;
      };

  const props: Props = $props();

  function fileChanges(before: SkillFile[], after: SkillFile[]): FileChange[] {
    const byPath = (files: SkillFile[]) => new Map(files.map((file) => [file.path, file]));
    const old = byPath(before);
    const next = byPath(after);
    return [...new Set([...old.keys(), ...next.keys()])].sort().flatMap((filePath): FileChange[] => {
      const left = old.get(filePath), right = next.get(filePath);
      const kind = !left ? 'Added' : !right ? 'Removed' : 'Modified';
      if ((left && 'base64' in left) || (right && 'base64' in right)) {
        if (left && right && 'base64' in left && 'base64' in right && left.base64 === right.base64) return [];
        return [{ path: filePath, kind, lines: 'binary' }];
      }
      if (left?.text === right?.text) return [];
      const a = left?.text ?? '', b = right?.text ?? '';
      const lines = Math.max(a.length, b.length) > DEFAULT_DIFF_MAX_CHARS ? null : lineDiff(a, b);
      const endings = left && right && lines?.every((line) => line.kind === 'same');
      return [{ path: filePath, kind, lines: endings ? 'endings' : lines }];
    });
  }
</script>

{#snippet renderChanges(before: SkillFile[], after: SkillFile[])}
  {#each fileChanges(before, after) as change (change.path)}
    <div class="change">
      <h4>{change.path}</h4>
      <span class="chip">{change.kind}</span>
      {#if change.lines === 'binary'}
        <p class="muted">Binary file changed.</p>
      {:else if change.lines === 'endings'}
        <p class="muted">Line endings changed.</p>
      {:else if change.lines === null}
        <p class="muted">Too large to compare</p>
      {:else}
        <div class="diff">
          {#each change.lines as line, index (index)}
            {#if line.kind === 'added'}<ins>{line.text}</ins>{:else if line.kind === 'removed'}<del>{line.text}</del>{:else}<span>{line.text}</span>{/if}
          {/each}
        </div>
      {/if}
    </div>
  {:else}
    <p class="muted">No file changes.</p>
  {/each}
{/snippet}

{#if props.mode === 'history'}
  <div class="layer-panel" role="tabpanel" id={`${props.uid}-panel-history`} aria-labelledby={`${props.uid}-tab-history`}>
    <div class="history-head">
      <h3>Revision ledger &amp; line-by-line diffs</h3>
      {#if props.version.version > 1}
        <button type="button" class="primary" disabled={props.busy} onclick={props.onCompareCurrent}>
          {`Compare v${props.version.version - 1} → v${props.version.version}`}
        </button>
      {/if}
    </div>
    <ol class="history expanded-history">
      {#each props.versions as entry (entry.version)}
        <li class:current-rev={entry.version === props.version.version}>
          <strong class="mono-val" data-numeric>{`v${entry.version}`}</strong>
          <span class="chip">
            {entry.author === 'release' ? (entry.sourceRelease ? `release ${entry.sourceRelease}` : 'release') : 'owner'}
          </span>
          <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
          <span class="mono-val muted">{shortHash(entry.contentHash)}</span>
          {#if entry.note}<span class="rev-note">{`“${entry.note}”`}</span>{/if}
          {#if entry.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(entry.hiddenCharacters)}</span>{/if}
          <div class="rev-actions">
            {#if entry.version !== props.version.version}
              <button type="button" disabled={props.busy} onclick={() => props.onOpenVersion(entry.version)}>
                {`Open v${entry.version}`}
              </button>
            {/if}
            {#if entry.version > 1}
              <button type="button" disabled={props.busy} onclick={() => props.onCompareVersion(entry.version)}>
                {`Diff v${entry.version - 1} → v${entry.version}`}
              </button>
            {/if}
          </div>
        </li>
      {/each}
    </ol>
    {#if props.comparison}
      <div class="comparison">
        <h3>{`Changes from v${props.comparison.before.version} to v${props.comparison.after.version}`}</h3>
        {@render renderChanges(props.comparison.before.files, props.comparison.after.files)}
      </div>
    {:else if props.versions.length === 1}
      <p class="muted">Only v1 exists so far. Save an edit to create v2 and unlock version diffs.</p>
    {:else}
      <p class="muted">Select any revision's diff action above to compare text, binary, and line-ending changes.</p>
    {/if}
  </div>
{:else}
  {@render renderChanges(props.before, props.after)}
{/if}

<style>
  h3 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  h4 { margin: var(--space-4) 0 var(--space-2); font: var(--text-body)/1.4 var(--mono); font-weight: 650; }
  .mono-val { font-family: var(--mono); }
  .layer-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); padding: var(--space-5); }
  .history-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .history { margin: 0; padding: 0; list-style: none; }
  .history li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1) var(--space-2);
    padding: var(--space-2) var(--space-2);
    border-block-start: 1px solid var(--line);
    font-size: var(--text-label);
  }
  .history li.current-rev { background: var(--selection); border-radius: var(--radius); }
  .history time { color: var(--muted); font-size: var(--text-label); }
  .rev-note { color: var(--ink); }
  .flag { border-color: var(--question); color: var(--question); background: var(--question-surface); }
  .expanded-history li { padding: var(--space-3) var(--space-4); border: 1px solid var(--line); border-radius: var(--radius); margin-block-end: var(--space-2); }
  .rev-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-inline-start: auto; }
  .comparison { display: grid; gap: var(--space-3); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }
  .diff { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); font: var(--text-label)/1.5 var(--mono); }
  .diff > * { display: block; min-block-size: 1.5em; padding-inline: .6rem; white-space: pre-wrap; }
  .diff ins { background: var(--selection); text-decoration: none; }
  .diff del { background: var(--danger-surface); color: var(--danger); text-decoration: none; }

  @media (max-width: 560px) {
    .layer-panel { padding-inline: var(--space-4); }
  }
</style>
