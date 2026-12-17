<script lang="ts">
  import type {
    SkillFile,
    SkillRow,
    SkillVersionFiles,
  } from '../../../../shared/slices/skills/schemas.js';
  import PaneDivider from '../../../shell/layout/PaneDivider.svelte';
  import FileTree from '../../../shell/ui/FileTree.svelte';
  import { tabKeys } from '../../../shell/ui/keys.js';
  import { DEFAULT_SKILL_TREE_WIDTH_PX } from '../constants.js';
  import {
    bundleLinks,
    formatBytes,
    skillBudgetLimits,
    type BundleSummary,
  } from '../infographic.js';
  import { asLf, skillMdText } from '../SkillEditor.svelte';

  type DisplayStateProps = {
    treeWidth?: number;
    flat?: boolean;
    wrap?: boolean;
    larger?: boolean;
    focused?: boolean;
  };

  type Props = DisplayStateProps & (
    | {
        mode?: 'files';
        uid: string;
        skill: SkillRow;
        version: SkillVersionFiles;
        workingFiles: SkillFile[];
        working: BundleSummary;
        originals: SkillFile[];
        inspectedFile: string;
        openFiles: string[];
        busy: boolean;
        onOpenFile: (path: string) => void;
        onUpdateFile: (file: SkillFile) => void;
      }
    | {
        mode: 'references';
        uid: string;
        version: SkillVersionFiles;
        workingFiles: SkillFile[];
        onOpenFile: (path: string) => void;
      }
    | {
        mode: 'raw';
        uid: string;
        version: SkillVersionFiles;
        workingFiles: SkillFile[];
        skillMdBytes: number;
        rawSkillMd: string;
        onOpenFile: (path: string) => void;
      }
  );

  let {
    treeWidth = $bindable(DEFAULT_SKILL_TREE_WIDTH_PX),
    flat = $bindable(false),
    wrap = $bindable(true),
    larger = $bindable(false),
    focused = $bindable(false),
    ...props
  }: Props = $props();

  let explorerWidth = $state(0);

  const selectedFileObj = $derived(
    props.mode === undefined || props.mode === 'files'
      ? props.workingFiles.find((entry) => entry.path === props.inspectedFile) ?? props.workingFiles[0]
      : undefined,
  );
  const originalFile = $derived(props.version.files.find((file) => file.path === selectedFileObj?.path));
  const references = $derived(
    props.workingFiles.flatMap((file) => bundleLinks(file).map((targetPath) => ({ from: file.path, path: targetPath }))),
  );
</script>

<svelte:window onkeydown={(event) => { if (event.key === 'Escape') focused = false; }} />

{#if props.mode === 'references'}
  <div class="layer-panel" role="tabpanel" id={`${props.uid}-panel-references`} aria-labelledby={`${props.uid}-tab-references`}>
    <h3>Local references</h3>
    {#each references as ref}
      <div class="section-line">
        <code>{ref.from}</code>
        {#if props.workingFiles.some((file) => file.path === ref.path)}
          <button type="button" class="quiet-action" onclick={() => props.onOpenFile(ref.path)}>{ref.path}</button>
        {:else}<span class="muted">Not found: {ref.path}</span>{/if}
      </div>
    {:else}<p>No local Markdown links in this bundle.</p>{/each}
  </div>
{:else if props.mode === 'raw'}
  <div class="layer-panel" role="tabpanel" id={`${props.uid}-panel-raw`} aria-labelledby={`${props.uid}-tab-raw`}>
    <div class="section-line">
      <h3>{`Raw SKILL.md · v${props.version.version}`}</h3>
      <span class="muted" data-numeric>{`${formatBytes(props.skillMdBytes)} of 256 KiB limit`}</span>
    </div>
    <pre class="code-frame">{props.rawSkillMd}</pre>
  </div>
{:else}
  {@const { uid, skill, version, workingFiles, working, originals, openFiles, busy, onOpenFile, onUpdateFile } = props}
<div class="layer-panel" class:focused role="tabpanel" id={`${uid}-panel-files`} aria-labelledby={`${uid}-tab-files`}>
  <div class="files-overview">
    <div class="section-line">
      <h3>{`Bundle contents (${working.fileCount} / ${skillBudgetLimits.files} files · ${formatBytes(working.totalBytes)})`}</h3>
      <div class="file-tools" role="group" aria-label="Bundle display">
        {#if working.fileCount > 1 && !focused}
          <button type="button" aria-pressed={!flat} onclick={() => { flat = false; }}>Tree</button>
          <button type="button" aria-pressed={flat} onclick={() => { flat = true; }}>List</button>
        {/if}
        {#if selectedFileObj && 'text' in selectedFileObj}
          <button type="button" aria-pressed={wrap} onclick={() => { wrap = !wrap; }}>Wrap lines</button>
          <button type="button" aria-pressed={larger} onclick={() => { larger = !larger; }}>Larger text</button>
        {/if}
        <button type="button" aria-pressed={focused} onclick={() => { focused = !focused; }}>
          {focused ? 'Exit focus' : 'Focus file'}
        </button>
      </div>
    </div>
    <div class="mix-bar" aria-hidden="true">
      <span class="mix-text" style:width={`${working.textPct}%`}></span>
      <span class="mix-bin" style:width={`${working.binaryPct}%`}></span>
    </div>
  </div>

  <div
    class="files-inspector"
    bind:clientWidth={explorerWidth}
    style:grid-template-columns={!focused && working.fileCount > 1 && explorerWidth >= 440 ? `${treeWidth}px 8px minmax(0, 1fr)` : undefined}
  >
    {#if working.fileCount > 1 && !focused}
      <FileTree paths={workingFiles.map((f) => f.path)} selected={selectedFileObj?.path ?? null} {flat} onSelect={onOpenFile} />
      {#if explorerWidth >= 440}
        <PaneDivider storageKey="skills.tree"
          axis="x"
          label="Bundle tree width"
          min={148}
          max={explorerWidth - 248}
          initial={DEFAULT_SKILL_TREE_WIDTH_PX}
          value={treeWidth}
          onResize={(n) => { treeWidth = n; }}
        />
      {/if}
    {/if}
    {#if selectedFileObj}
      {@const file = selectedFileObj}
      <div class="file-preview" class:wrap class:larger>
        {#if openFiles.length > 1}
          <div class="proof-tabs file-tabs" role="tablist" aria-label="Open bundle files" use:tabKeys={(index) => onOpenFile(openFiles[index]!)}>
            {#each openFiles as path (path)}
              <button
                type="button"
                role="tab"
                aria-label={path}
                title={path}
                aria-selected={file.path === path}
                tabindex={file.path === path ? 0 : -1}
                onclick={() => onOpenFile(path)}
              >
                {path}
              </button>
            {/each}
          </div>
        {/if}
        <div class="section-line">
          <h4 class="preview-title">{selectedFileObj.path}</h4>
          <span class="chip">{'text' in selectedFileObj ? 'UTF-8 text' : 'Binary base64'}</span>
        </div>
        <span class="muted">{formatBytes(working.entries.find((entry) => entry.path === file.path)!.bytes)}</span>
        {#if 'text' in file && skill.origin === 'owner' && version.version === skill.latestVersion}
          {#key file.path}
            <textarea
              class="code-frame"
              rows="17"
              wrap={wrap ? 'soft' : 'off'}
              spellcheck="false"
              aria-label={`Edit ${file.path}`}
              value={asLf(file.text)}
              disabled={busy}
              oninput={(event) =>
                onUpdateFile({
                  path: file.path,
                  text: skillMdText(originals, file.path, event.currentTarget.value),
                })}
            ></textarea>
          {/key}
          {#if originalFile && 'text' in originalFile}
            <button
              type="button"
              class="quiet-action"
              disabled={busy || file.text === originalFile.text}
              onclick={() => onUpdateFile(originalFile!)}
            >
              Revert file
            </button>
          {/if}
        {:else if 'text' in file}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard-scrollable source) -->
          <pre class="code-frame" role="region" aria-label={file.path} tabindex="0">{file.text}</pre>
        {:else}
          <p class="muted">Binary companion asset mounted read-only inside the BYOC runner container.</p>
        {/if}
      </div>
    {/if}
  </div>
</div>
{/if}

<style>
  h3 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  h4 { margin: var(--space-4) 0 var(--space-2); font: var(--text-body)/1.4 var(--mono); font-weight: 650; }
  .layer-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); padding: var(--space-5); }
  .section-line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .files-overview { display: grid; gap: var(--space-2); }
  .file-tools { display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .file-tools button { font-size: var(--text-label); padding: 2px var(--space-2); min-block-size: var(--target); }
  .file-tools [aria-pressed='true'] { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
  .file-tabs { flex-wrap: nowrap; overflow-x: auto; }
  .file-tabs button { flex: none; font: var(--text-label)/1.4 var(--mono); white-space: nowrap; max-inline-size: none; }
  .mix-bar { display: flex; block-size: 10px; border: 1px solid var(--line); border-radius: 99px; background: var(--quiet); overflow: hidden; }
  .mix-text { background: var(--action); }
  .mix-bin { background: var(--blue-mark); }
  .files-inspector { display: grid; grid-template-columns: minmax(0, 1fr); row-gap: var(--space-3); align-items: start; }
  .files-inspector :global(nav) { max-block-size: 44vh; overflow: auto; }
  .file-preview textarea { resize: vertical; inline-size: 100%; font-size: var(--text-body); }
  .file-preview { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); min-inline-size: 0; }
  .file-preview:not(.wrap) .code-frame { white-space: pre; overflow-wrap: normal; }
  .file-preview.larger .code-frame { font-size: var(--text-roomy); }
  .focused .code-frame { min-block-size: 54dvh; }
  .preview-title { margin: 0; }
  .code-frame {
    margin: 0;
    padding: var(--space-4);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    font: var(--text-label)/1.55 var(--mono);
    overflow-x: auto;
    white-space: pre-wrap;
  }

  @media (max-width: 820px) {
    .files-inspector { grid-template-columns: 1fr; }
  }
  @media (max-width: 560px) {
    .layer-panel { padding-inline: var(--space-4); }
  }
</style>
