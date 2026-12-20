<script lang="ts">
  import { tick } from 'svelte';
  import { lineDiff, type DiffLine } from '../../../shared/core/line-diff.js';
  import type {
    PluginDetail, PluginFile, PluginPartKind, PluginVersionFiles,
  } from '../../../shared/slices/plugins/schemas.js';
  import PaneDivider from '../../shell/layout/PaneDivider.svelte';
  import FileTree from '../../shell/ui/FileTree.svelte';
  import { studioSave, tabKeys } from '../../shell/ui/keys.js';
  import OpenFileTabs from '../../shell/ui/OpenFileTabs.svelte';
  import { safeMarkdown } from '../../shell/ui/markdown.js';
  import { estimateFileBytes, formatByteCount, starterFileStub } from './api.js';

  export type IdeTab = 'edit' | 'preview' | 'diff' | 'mcp' | 'loadout';
  export type BlueprintFilter = 'agent' | 'skill' | 'mcp' | 'doc' | null;
  export type PluginRevision = Pick<PluginVersionFiles, 'version' | 'treeHash'>;

  let {
    detail,
    selectedPath = $bindable(),
    versionNote = $bindable(),
    shown,
    previous = null,
    draftFiles,
    dirty,
    staleBase,
    readonly,
    busy,
    blueprintFilter,
    activeTab,
    onSelectTab,
    onUpdateDraft,
    onSave,
    onDiscard,
    onSaveSecret,
    onDeleteSecret,
    onConfirmSecret,
    onListTools,
    onAcceptListing,
  }: {
    detail: PluginDetail;
    selectedPath: string;
    versionNote: string;
    shown: PluginVersionFiles;
    previous?: PluginVersionFiles | null;
    draftFiles: PluginFile[];
    dirty: boolean;
    staleBase: PluginRevision | null;
    readonly: boolean;
    busy: boolean;
    blueprintFilter: BlueprintFilter;
    activeTab: IdeTab;
    onSelectTab: (tab: IdeTab) => void;
    onUpdateDraft: (files: PluginFile[]) => void;
    onSave: (note: string) => Promise<boolean>;
    onDiscard: () => void;
    onSaveSecret: (serverId: string, name: string, value: string) => void;
    onDeleteSecret: (serverId: string, name: string) => Promise<void>;
    onConfirmSecret: (serverId: string, name: string) => void;
    onListTools: (serverId: string) => void;
    onAcceptListing: (serverId: string, listingId: string) => void;
  } = $props();

  const uid = $props.id();
  let width = $state(0);
  let treeWidth = $state(198);
  const tabs: IdeTab[] = ['edit', 'preview', 'diff', 'mcp', 'loadout'];
  let addingFile = $state(false);
  let newFilePath = $state('');
  let addFileError = $state('');
  let removed = $state.raw<{ file: PluginFile; index: number; base: PluginRevision; pluginId: string }>();
  let removalNotice = $state('');
  let secretInputs = $state<Record<string, string>>({});
  let mcpHeading = $state<HTMLHeadingElement>();
  let gutterEl = $state<HTMLDivElement>();

  function classifyPath(path: string, mode?: '100644' | '100755'): PluginPartKind {
    if (path === 'mcp.json') return 'mcp_server';
    if (path === 'plugin.json') return 'manifest';
    if (path.startsWith('com.github.copilot/agents/')) return 'agent';
    if (path.startsWith('skills/')) return 'skill';
    if (path.startsWith('com.github.copilot/rules/')) return 'instructions';
    if (
      path.startsWith('com.github.copilot/hooks/') ||
      path.startsWith('com.github.copilot/commands/') ||
      path === 'com.github.copilot/lsp.json'
    ) {
      return 'unsupported';
    }
    if (path.startsWith('scripts/') || mode === '100755') return 'script';
    return 'doc';
  }

  function fileText(file: PluginFile | undefined): string | null {
    if (!file) return null;
    return 'text' in file ? file.text : null;
  }

  const activeFiles = $derived<PluginFile[]>(
    readonly
      ? shown.files.map((f) => (f.text !== undefined
        ? { path: f.path, text: f.text, mode: f.mode }
        : { path: f.path, base64: f.base64 ?? '', mode: f.mode }))
      : draftFiles,
  );

  const sortedFiles = $derived([...activeFiles].sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path)));
  let opened = $state<string[]>([]);
  let closedAll = $state(false);
  const paths = $derived(new Map(activeFiles.map((file) => [file.path, file])));
  const savedPaths = $derived(new Map(shown.files.map((file) => [file.path, file])));
  const openFiles = $derived(opened.filter((path) => paths.has(path)).map((path) => {
    const before = savedPaths.get(path);
    return { id: path, path, label: path.split('/').at(-1)!,
      dirty: !readonly && (!before || (before.text ?? null) !== fileText(paths.get(path))) };
  }));

  $effect(() => {
    if (sortedFiles.length === 0) {
      selectedPath = '';
    } else if (!paths.has(selectedPath) && !closedAll) {
      const preferred = sortedFiles.find((f) => f.path.startsWith('com.github.copilot/agents/')) ?? sortedFiles[0]!;
      selectedPath = preferred.path;
    }
    if (selectedPath && !opened.includes(selectedPath)) {
      closedAll = false;
      opened.push(selectedPath);
    }
  });

  function openFile(path: string) {
    selectedPath = path;
    if (activeTab === 'mcp' || activeTab === 'loadout') onSelectTab('edit');
  }

  const selectedFile = $derived(sortedFiles.find((f) => f.path === selectedPath));
  const selectedText = $derived(fileText(selectedFile));

  const unsetSecrets = $derived.by(() => {
    const out: { serverId: string; serverName: string; name: string }[] = [];
    for (const s of detail.mcpServers) {
      for (const sec of s.secrets) {
        if (sec.referenced && sec.state !== 'set') {
          out.push({ serverId: s.server.id, serverName: s.server.name, name: sec.name });
        }
      }
    }
    return out;
  });

  const treeGroups = $derived.by(() => {
    const bucket = (filter: (kind: PluginPartKind) => boolean) =>
      sortedFiles.filter((f) => filter(classifyPath(f.path, f.mode)));
    const all = [
      { key: 'agent' as const, label: 'AGENTS', items: bucket((k) => k === 'agent') },
      { key: 'skill' as const, label: 'SKILLS', items: bucket((k) => k === 'skill') },
      { key: 'mcp' as const, label: 'MCP CONFIG', items: bucket((k) => k === 'mcp_server') },
      { key: 'doc' as const, label: 'DOCS & SCRIPTS', items: bucket((k) => k === 'doc' || k === 'instructions' || k === 'script') },
      { key: 'unsupported' as const, label: 'NOT USED YET', items: bucket((k) => k === 'unsupported') },
      { key: 'manifest' as const, label: 'MANIFEST', items: bucket((k) => k === 'manifest') },
    ];
    return all.filter((g) => g.items.length > 0 && (!blueprintFilter || blueprintFilter === g.key));
  });

  const lineNumbers = $derived.by(() => {
    const count = Math.max((selectedText ?? '').split('\n').length, 16);
    return Array.from({ length: count }, (_, i) => i + 1).join('\n');
  });

  const deliveryHint = $derived.by(() => {
    if (!selectedFile) return '';
    const preview = detail.loadoutPreview;
    const match = preview.deliveredFiles.find((d) => d.sourcePath === selectedFile.path);
    const excluded = preview.excludedFiles.find((e) => e.sourcePath === selectedFile.path);
    return match
      ? `Delivered on BYOC v${preview.version}: ${match.deliveredPath}`
      : excluded
        ? `Excluded from BYOC v${preview.version}: ${excluded.reason}`
        : `v${preview.version}: Not materialized in /loadout/plugin`;
  });

  interface FileChange { path: string; kind: 'Added' | 'Removed' | 'Modified'; lines: DiffLine[] | null | 'binary' }

  const diffSummary = $derived.by<{ beforeLabel: string; afterLabel: string; changes: FileChange[] } | null>(() => {
    const draft = (dirty || !!staleBase) && !readonly;
    const baseSource = draft ? shown : previous;
    if (!baseSource) return null;
    const beforeMap = new Map(baseSource.files.map((f) => [f.path, f]));
    const afterMap = new Map(sortedFiles.map((f) => [f.path, f]));
    const allPaths = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
    const changes: FileChange[] = [];
    for (const path of allPaths) {
      const before = beforeMap.get(path);
      const after = afterMap.get(path);
      const beforeText = before?.text;
      const afterText = after && 'text' in after ? after.text : undefined;
      if (before !== undefined && after !== undefined && before.mode === after.mode &&
        beforeText === afterText && before.base64 === ('base64' in after ? after.base64 : undefined)) {
        continue;
      }
      const kind: FileChange['kind'] = before === undefined ? 'Added' : after === undefined ? 'Removed' : 'Modified';
      if ((before !== undefined && beforeText === undefined) || (after !== undefined && afterText === undefined)) {
        changes.push({ path, kind, lines: 'binary' });
      } else {
        changes.push({ path, kind, lines: lineDiff(beforeText ?? '', afterText ?? '') });
      }
    }
    return {
      beforeLabel: `v${baseSource.version}`,
      afterLabel: draft ? 'Unsaved draft' : `v${shown.version}`,
      changes,
    };
  });

  const loadoutTreeText = $derived.by(() => {
    const lp = detail.loadoutPreview;
    const lines = [
      '/loadout/  (read-only BYOC mount, SHA-256 verified)',
      ...lp.deliveredFiles.map((f) => `  ${f.deliveredPath.replace(/^\/loadout\//, '')}`),
      '',
      '# Excluded from BYOC session container:',
      ...(lp.excludedFiles.length > 0
        ? lp.excludedFiles.map((e) => `#   ${e.sourcePath} — ${e.reason}`)
        : ['#   (none)']),
    ];
    return lines.join('\n');
  });

  const loadoutManifestJson = $derived(JSON.stringify({
    manifestVersion: detail.loadoutPreview.manifestVersion,
    plugin: detail.loadoutPreview.plugin,
    version: detail.loadoutPreview.version,
    treeHash: `sha256:${detail.loadoutPreview.treeHash}`,
    targets: detail.loadoutPreview.targets,
    deliveredFiles: detail.loadoutPreview.deliveredFiles.length,
    gatewayTools: detail.loadoutPreview.gatewayTools,
  }, null, 2));

  function updateSelectedText(nextText: string) {
    if (readonly || !selectedFile) return;
    const updated = draftFiles.map((f) => (f.path === selectedFile.path ? { path: f.path, text: nextText, ...(f.mode ? { mode: f.mode } : {}) } : f));
    onUpdateDraft(updated);
  }

  function applyTemplate(kind: 'agent' | 'skill' | 'doc' | 'script') {
    const paths = {
      agent: 'com.github.copilot/agents/new-specialist.md',
      skill: 'skills/new-skill/SKILL.md',
      doc: 'docs/reference-guide.md',
      script: 'scripts/helper.sh',
    };
    newFilePath = paths[kind];
    addFileError = '';
  }

  function confirmAddFile() {
    const cleaned = newFilePath.trim().replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('..') || cleaned.includes('\\')) {
      addFileError = 'Enter a safe relative path without ".." or backslashes.';
      return;
    }
    if (draftFiles.some((f) => f.path.toLowerCase() === cleaned.toLowerCase())) {
      addFileError = `File "${cleaned}" already exists.`;
      return;
    }
    const mode: '100644' | '100755' = cleaned.endsWith('.sh') ? '100755' : '100644';
    const next: PluginFile[] = [...draftFiles, { path: cleaned, text: starterFileStub(cleaned), mode }];
    onUpdateDraft(next);
    selectedPath = cleaned;
    addingFile = false;
    newFilePath = '';
    addFileError = '';
    onSelectTab('edit');
  }

  const removalProblem = $derived.by(() => {
    if (!removed) return '';
    if (readonly || removed.pluginId !== detail.plugin.id || removed.base !== shown) {
      return 'The package changed. File removal can no longer be undone.';
    }
    const path = removed.file.path.toLowerCase();
    return draftFiles.some((file) => file.path.toLowerCase() === path)
      ? `${removed.file.path} is already in use. Undo would overwrite that file.` : '';
  });

  $effect(() => {
    if (removalProblem) {
      removalNotice = removalProblem;
      removed = undefined;
    }
  });

  function removeSelectedFile() {
    if (readonly || busy || !selectedFile || draftFiles.length <= 1 || selectedFile.path === 'plugin.json') return;
    const index = draftFiles.findIndex((file) => file.path === selectedFile.path);
    removed = { file: { ...selectedFile }, index, base: shown, pluginId: detail.plugin.id };
    removalNotice = `Removed ${selectedFile.path} from this draft.`;
    onUpdateDraft(draftFiles.toSpliced(index, 1));
  }

  function undoRemoval() {
    if (!removed || busy || removalProblem) return;
    const { file, index } = removed;
    removed = undefined;
    onUpdateDraft(draftFiles.toSpliced(index, 0, file));
    selectedPath = file.path;
    onSelectTab('edit');
    removalNotice = `Restored ${file.path}.`;
  }

  function discard() {
    removed = undefined;
    removalNotice = '';
    onDiscard();
  }

  async function handleSave() {
    if (await onSave(versionNote.trim())) {
      removed = undefined;
      removalNotice = '';
      versionNote = '';
    }
  }

  function secretKey(serverId: string, name: string) {
    return `${serverId}:${name}`;
  }

  async function clearSecret(serverId: string, name: string, trigger: HTMLButtonElement) {
    await onDeleteSecret(serverId, name);
    await tick();
    if (activeTab === 'mcp' && document.activeElement === document.body) {
      (trigger.isConnected ? trigger : mcpHeading)?.focus();
    }
  }

  function submitSecret(serverId: string, name: string) {
    const key = secretKey(serverId, name);
    const val = (secretInputs[key] ?? '').trim();
    if (!val) return;
    onSaveSecret(serverId, name, val);
    secretInputs = { ...secretInputs, [key]: '' };
  }
</script>

<div class="ide" bind:clientWidth={width} style:grid-template-columns={width >= 510 ? `${treeWidth}px 8px minmax(0, 1fr)` : 'minmax(0, 1fr)'}>
  <div class="tree-pane">
    <div class="tree-head">
      <span>{blueprintFilter ? `Filtered: ${blueprintFilter}` : `Package files (${sortedFiles.length})`}</span>
      <button type="button" class="compact-btn" disabled={readonly || busy} onclick={() => { addingFile = !addingFile; addFileError = ''; }}>
        + File
      </button>
    </div>

    {#if addingFile && !readonly}
      <div class="add-file-bar">
        <div class="add-file-row">
          <button type="button" class="compact-btn" onclick={() => applyTemplate('agent')}>+ Agent</button>
          <button type="button" class="compact-btn" onclick={() => applyTemplate('skill')}>+ Skill</button>
          <button type="button" class="compact-btn" onclick={() => applyTemplate('doc')}>+ Doc</button>
          <button type="button" class="compact-btn" onclick={() => applyTemplate('script')}>+ Script</button>
        </div>
        <input type="text" bind:value={newFilePath} placeholder="e.g. docs/runbook.md" aria-label="New file path" spellcheck="false" />
        {#if addFileError}<p class="inline-err" role="alert">{addFileError}</p>{/if}
        <div class="add-file-row">
          <button type="button" class="compact-btn primary" onclick={confirmAddFile}>Add file</button>
          <button type="button" class="compact-btn" onclick={() => { addingFile = false; addFileError = ''; }}>Cancel</button>
        </div>
      </div>
    {/if}

    <div class="tree-scroll" role="region" aria-label="Package files">
      {#each treeGroups as group (group.key)}
        <div class="tree-cat"><span>{group.label}</span><span data-numeric>{group.items.length}</span></div>
        <FileTree paths={group.items.map((file) => file.path)} selected={selectedPath} onSelect={openFile} />
      {:else}
        <p class="tree-empty muted">No files in this category.</p>
      {/each}
    </div>
  </div>

  {#if width >= 510}
    <PaneDivider storageKey="plugins.tree" label="Package tree width" axis="x" value={treeWidth} initial={198} min={150}
      max={Math.min(440, width - 318)} onResize={(n) => { treeWidth = n; }} />
  {/if}
  <div class="editor-pane" use:studioSave>
    <OpenFileTabs files={openFiles} selected={selectedPath} onSelect={openFile} onClose={(remaining, next) => {
      opened = remaining;
      closedAll = !next;
      selectedPath = next ?? '';
    }} />
    <div class="ed-toolbar">
      <span class="ed-filepath" title={selectedPath}>{selectedPath || '(no file selected)'}</span>
      {#if selectedFile}<span class="muted" data-numeric>{formatByteCount(estimateFileBytes(selectedFile))}</span>{/if}
      {#if (dirty || versionNote) && !readonly}<span class="chip dirty">Unsaved draft</span>{/if}
      {#if readonly}<span class="chip">Read-only</span>{/if}
      <div class="ed-tabs" role="tablist" aria-label="Plugin inspector view" use:tabKeys={(index) => onSelectTab(tabs[index]!)}>
        {#each tabs as tab}
          <button type="button" class="tab-btn" role="tab" aria-selected={activeTab === tab}
            tabindex={activeTab === tab ? 0 : -1} onclick={() => onSelectTab(tab)}>
            {tab === 'mcp' ? 'MCP' : tab[0]!.toUpperCase() + tab.slice(1)}
            {#if tab === 'mcp'}
              {#if unsetSecrets.length}
                <span class="chip amber-chip" data-numeric>{`! ${unsetSecrets.length}`}</span>
              {:else}<span class="muted" data-numeric>{`(${detail.mcpServers.length})`}</span>{/if}
            {/if}
          </button>
        {/each}
      </div>
    </div>

    {#if staleBase}
      <div class="amber-banner" role="status">
        <span title={`sha256:${staleBase.treeHash}`}>{`Draft · base v${staleBase.version} · sha256:${staleBase.treeHash.slice(0, 12)}`}</span>
        <span>{`The saved tree changed. Review which files your draft would replace in v${shown.version}.`}</span>
      </div>
    {/if}

    {#if unsetSecrets.length > 0 && activeTab !== 'mcp'}
      {@const first = unsetSecrets[0]!}
      <div class="amber-banner" role="status">
        <span>{`! ${first.serverName} MCP server needs secret ${first.name} before its tools can join a loadout.`}</span>
        <button type="button" class="compact-btn" onclick={() => onSelectTab('mcp')}>Configure secret →</button>
      </div>
    {/if}

    <div class="ed-body">
      {#if !selectedFile && (activeTab === 'edit' || activeTab === 'preview')}
        <p class="subview muted">Select a package file to open it.</p>
      {:else if activeTab === 'edit'}
        {#if selectedText !== null}
          <div class="code-editor-wrap">
            <div class="gutter" aria-hidden="true" bind:this={gutterEl}>{lineNumbers}</div>
            <textarea
              class="code-input"
              aria-label={`Edit ${selectedPath}`}
              spellcheck="false"
              readonly={readonly || busy}
              value={selectedText}
              onscroll={(event) => { if (gutterEl) gutterEl.scrollTop = event.currentTarget.scrollTop; }}
              oninput={(event) => updateSelectedText(event.currentTarget.value)}
            ></textarea>
          </div>
        {:else if selectedFile}
          <div class="subview">
            <h3>Binary file</h3>
            <p class="muted">{`${selectedFile.path} (${formatByteCount(estimateFileBytes(selectedFile))}) is stored as base64 and cannot be edited as text.`}</p>
          </div>
        {/if}
      {:else if activeTab === 'preview'}
        <div class="subview">
          {#if selectedText !== null && selectedPath.endsWith('.md')}
            <div class="md-preview">{@html safeMarkdown(selectedText.replace(/^---[\s\S]*?---\r?\n*/m, ''))}</div>
          {:else if selectedText !== null}
            <h3>{selectedPath}</h3>
            <pre class="code-preview">{selectedText}</pre>
          {:else}
            <p class="muted">Binary file preview is not available.</p>
          {/if}
        </div>
      {:else if activeTab === 'diff'}
        <div class="subview wide">
          {#if !diffSummary}
            <h3>Version diff</h3>
            <p class="muted">Only one version exists so far. Edit any file to inspect a live diff before saving.</p>
          {:else}
            <h3>{`Changes: ${diffSummary.beforeLabel} → ${diffSummary.afterLabel} (${diffSummary.changes.length} ${diffSummary.changes.length === 1 ? 'file' : 'files'})`}</h3>
            {#if diffSummary.changes.length === 0}
              <p class="muted">No file differences.</p>
            {:else}
              {#each diffSummary.changes as change (change.path)}
                <div class="diff-block">
                  <div class="diff-head"><span>{change.path}</span><span class="chip">{change.kind}</span></div>
                  {#if change.lines === 'binary'}
                    <p class="muted diff-note">Binary file changed.</p>
                  {:else if change.lines === null}
                    <p class="muted diff-note">File too large to diff inline.</p>
                  {:else}
                    <div class="diff-lines">
                      {#each change.lines as line, idx (idx)}
                        {#if line.kind === 'added'}
                          <ins>{`+ ${line.text}`}</ins>
                        {:else if line.kind === 'removed'}
                          <del>{`- ${line.text}`}</del>
                        {:else}
                          <span>{`  ${line.text}`}</span>
                        {/if}
                      {/each}
                    </div>
                  {/if}
                </div>
              {/each}
            {/if}
          {/if}
        </div>
      {:else if activeTab === 'mcp'}
        <div class="subview wide">
          <div>
            <h3 tabindex="-1" bind:this={mcpHeading}>Plugin-owned MCP servers</h3>
            <p class="muted">Remote HTTPS servers run through the Software Factory MCP gateway on BYOC runs with write-only vault secrets. Local stdio servers return SANDBOX_UNAVAILABLE pending OS-sandbox proof.</p>
          </div>
          {#if detail.mcpServers.length === 0}
            <p class="muted">This plugin has no MCP servers declared in <code>mcp.json</code>.</p>
          {:else}
            {#each detail.mcpServers as mcp (mcp.server.id)}
              {@const needsSec = mcp.secrets.some((s) => s.referenced && s.state !== 'set')}
              <div class="mcp-panel" class:needs-secret={needsSec}>
                <div class="mcp-head">
                  <strong class="mono" id={`${uid}-${mcp.server.id}`}>{mcp.server.name}</strong>
                  <span class="chip">{mcp.server.transport}</span>
                  <span class="mono muted">{mcp.server.target}</span>
                  {#if needsSec}
                    <span class="chip amber-chip">! Secret required</span>
                  {:else if mcp.server.transport === 'local'}
                    <span class="chip amber-chip">Sandbox pending</span>
                  {:else}
                    <span class="chip green-chip">Gateway ready</span>
                  {/if}
                  {#if mcp.server.transport === 'http'}
                    <button type="button" class="compact-btn mcp-action" disabled={busy || needsSec} onclick={() => onListTools(mcp.server.id)}>
                      List tools
                    </button>
                  {/if}
                </div>
                <div class="mcp-body">
                  {#if mcp.pendingListing}
                    <div class="pending-listing">
                      <span>{`Pending tool listing (${mcp.pendingListing.tools.length} tools) awaits acceptance.`}</span>
                      <button type="button" class="compact-btn primary" disabled={busy}
                        onclick={() => onAcceptListing(mcp.server.id, mcp.pendingListing!.id)}>Accept listing</button>
                    </div>
                  {/if}
                  <div>
                    <span class="muted label-sm">{`Tools (${mcp.server.tools.count} · ${mcp.server.tools.source}):`}</span>
                    <div class="tool-chips">
                      {#if mcp.acceptedListing}
                        {#each mcp.acceptedListing.tools as tool (tool.name)}
                          <span class="chip mono">{`${mcp.server.name}__${tool.name}`}</span>
                        {/each}
                      {:else if mcp.versions[0]?.declaredTools.length}
                        {#each mcp.versions[0].declaredTools as tool (tool.name)}
                          <span class="chip mono">{`${mcp.server.name}__${tool.name}`}</span>
                        {/each}
                      {:else}
                        <span class="muted">None listed yet</span>
                      {/if}
                    </div>
                  </div>
                  {#if mcp.secrets.length > 0}
                    <div class="secrets-list">
                      {#each mcp.secrets as sec (sec.name)}
                        {@const key = secretKey(mcp.server.id, sec.name)}
                        <div class="secret-row">
                          <span class="mono secret-name" id={`${uid}-${key}`}>{sec.name}</span>
                          {#if sec.state === 'set'}
                            <span class="chip green-chip">Stored in vault</span>
                            <button type="button" class="compact-btn danger-action" disabled={busy}
                              aria-describedby={`${uid}-${key} ${uid}-${mcp.server.id}`}
                              onclick={(event) => clearSecret(mcp.server.id, sec.name, event.currentTarget)}>Clear</button>
                          {:else if sec.state === 'unconfirmed'}
                            <span class="chip amber-chip">! Confirm for new target</span>
                            <button type="button" class="compact-btn primary" disabled={busy} onclick={() => onConfirmSecret(mcp.server.id, sec.name)}>Confirm</button>
                          {:else}
                            <input
                              type="password"
                              aria-label={`Secret value for ${sec.name}`}
                              placeholder="Enter write-only vault secret…"
                              disabled={busy}
                              value={secretInputs[key] ?? ''}
                              oninput={(event) => { secretInputs = { ...secretInputs, [key]: event.currentTarget.value }; }}
                            />
                            <button type="button" class="compact-btn primary" disabled={busy || !(secretInputs[key] ?? '').trim()}
                              onclick={() => submitSecret(mcp.server.id, sec.name)}>Store in vault</button>
                          {/if}
                        </div>
                      {/each}
                    </div>
                  {/if}
                </div>
              </div>
            {/each}
          {/if}
        </div>
      {:else if activeTab === 'loadout'}
        <div class="subview wide">
          <div>
            <h3>BYOC container loadout delivery</h3>
            <p class="muted">{`When a BYOC run pins ${detail.plugin.name} v${detail.loadoutPreview.version}, Software Factory materializes skills/, agents/, and rules/ read-only under /loadout/plugin (stripping hooks and LSP configs) and serves remote HTTPS MCP tools through the factory gateway.`}</p>
          </div>
          <div class="loadout-grid">
            <div class="loadout-box">
              <div class="loadout-box-hd"><span>Mounted /loadout tree</span><span class="chip blue-chip">Read-only</span></div>
              <pre class="code-preview">{loadoutTreeText}</pre>
            </div>
            <div class="loadout-box">
              <div class="loadout-box-hd"><span>Pinned Loadout Manifest</span><span class="chip mono">{detail.loadoutPreview.treeHash.slice(0, 12)}</span></div>
              <pre class="code-preview">{loadoutManifestJson}</pre>
            </div>
          </div>
        </div>
      {/if}
    </div>

    {#if removalNotice && !readonly}
      <div class="ed-footer recovery" role="status">
        <span>{removalNotice}</span>
        {#if removed}
          <button type="button" disabled={busy} onclick={undoRemoval}>Undo removal</button>
        {:else}
          <button type="button" class="quiet-action" onclick={() => removalNotice = ''}>Dismiss</button>
        {/if}
      </div>
    {/if}
    {#if activeTab === 'edit'}
      <div class="ed-footer">
        <span class="norm-path" title={deliveryHint}>{deliveryHint}</span>
        <input
          type="text"
          bind:value={versionNote}
          placeholder={`Change note for v${detail.plugin.latestVersion + 1} (optional)…`}
          aria-label="Version change note"
          disabled={readonly || busy}
        />
        <button type="button" class="compact-btn danger-action" disabled={!selectedFile || readonly || busy || draftFiles.length <= 1 || selectedPath === 'plugin.json'}
          onclick={removeSelectedFile}>Remove file</button>
        <button type="button" class="compact-btn" disabled={readonly || busy || (!dirty && !versionNote)} onclick={discard}>Discard</button>
        {#if staleBase}
          <button type="button" class="compact-btn primary" disabled={busy} onclick={() => onSelectTab('diff')}>
            {`Review against v${shown.version}`}
          </button>
        {:else}
          <button type="button" class="compact-btn primary" data-save disabled={readonly || busy || !dirty} onclick={handleSave}>
            {`Save as v${detail.plugin.latestVersion + 1}`}
          </button>
        {/if}
      </div>
    {:else if activeTab === 'diff' && staleBase}
      <div class="ed-footer">
        <button type="button" class="compact-btn primary" disabled={busy || !dirty} onclick={handleSave}>
          {`Save on top of v${shown.version}`}
        </button>
        <button type="button" class="compact-btn" disabled={busy} onclick={() => onSelectTab('edit')}>Keep editing</button>
        <button type="button" class="compact-btn" disabled={busy} onclick={discard}>Discard draft</button>
      </div>
    {/if}
  </div>
</div>

<style>
  .ide {
    flex: 1;
    min-block-size: 24rem;
    display: grid;
    grid-template-columns: 232px minmax(0, 1fr);
    overflow: hidden;
  }
  .tree-pane {
    border-inline-end: 1px solid var(--line);
    background: var(--canvas);
    display: flex;
    flex-direction: column;
    min-block-size: 0;
  }
  .tree-head {
    padding: 6px 10px;
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: var(--text-label);
    font-weight: 650;
    color: var(--muted);
  }
  .add-file-bar {
    padding: 8px;
    border-block-end: 1px solid var(--line);
    background: var(--surface);
    display: grid;
    gap: 6px;
  }
  .add-file-row { display: flex; flex-wrap: wrap; gap: 4px; }
  .inline-err { margin: 0; font-size: var(--text-label); color: var(--danger); }
  .tree-scroll { flex: 1; overflow-y: auto; padding: 6px 8px 10px; }
  .tree-cat {
    margin: 10px 4px 3px;
    font-size: var(--text-label);
    font-weight: 700;
    color: var(--muted);
    display: flex;
    justify-content: space-between;
  }
  .tree-cat:first-child { margin-block-start: 2px; }
  .tree-empty { margin: 12px 6px; font-size: var(--text-label); }

  .editor-pane { display: flex; flex-direction: column; min-inline-size: 0; min-block-size: 0; }
  .ed-toolbar {
    padding: 6px 10px;
    background: var(--quiet);
    border-block-end: 1px solid var(--line);
    display: flex;
    align-items: center;
    gap: 6px;
    min-inline-size: 0;
  }
  .ed-filepath {
    font: var(--text-label)/1.4 var(--mono);
    font-weight: 650;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-inline-size: 0;
  }
  .ed-tabs { margin-inline-start: auto; display: flex; flex-wrap: wrap; gap: 3px; }
  .tab-btn {
    min-block-size: 24px;
    padding: 0 8px;
    border-color: transparent;
    background: transparent;
    color: var(--muted);
    font-size: var(--text-label);
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .tab-btn:hover { background: var(--surface); color: var(--ink); }
  .tab-btn[aria-selected='true'] { background: var(--selection); border-color: var(--line); color: var(--action-hover); }

  .amber-banner {
    padding: 6px 12px;
    background: var(--quiet);
    border-block-end: 1px solid var(--line);
    color: var(--ink);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: var(--text-label);
    font-weight: 650;
  }
  .amber-banner button { margin-inline-start: auto; flex: none; }

  .ed-body { flex: 1; min-block-size: 0; overflow: auto; background: var(--surface); }
  .code-editor-wrap { display: grid; grid-template-columns: 40px minmax(0, 1fr); min-block-size: 22rem; block-size: 100%; }
  .gutter {
    padding: 10px 8px;
    background: var(--canvas);
    border-inline-end: 1px solid var(--line);
    color: var(--muted);
    font: var(--text-label)/1.65 var(--mono);
    text-align: end;
    white-space: pre;
    user-select: none;
    overflow: hidden;
    font-variant-numeric: tabular-nums;
  }
  .code-input {
    inline-size: 100%;
    block-size: 100%;
    min-block-size: 22rem;
    border: 0;
    border-radius: 0;
    padding: 10px 12px;
    font: var(--text-label)/1.65 var(--mono);
    resize: none;
    white-space: pre;
    overflow: auto;
  }
  .subview { padding: 14px 16px; display: grid; gap: 12px; align-content: start; max-inline-size: 74ch; }
  .subview.wide { max-inline-size: none; }
  .subview h3 { margin: 0 0 4px; font-size: var(--text-section); }
  .subview p { margin: 0; }
  .md-preview { padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius); }
  .code-preview { margin: 0; padding: 10px 12px; font: var(--text-label)/1.55 var(--mono); overflow-x: auto; white-space: pre; }
  .diff-block { border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
  .diff-head { padding: 6px 10px; background: var(--quiet); border-block-end: 1px solid var(--line); font: var(--text-label)/1.4 var(--mono); font-weight: 650; display: flex; justify-content: space-between; }
  .diff-note { padding: 8px 10px; }
  .diff-lines { font: var(--text-label)/1.55 var(--mono); overflow-x: auto; }
  .diff-lines > * { display: block; padding-inline: 10px; white-space: pre; min-block-size: 1.55em; }
  .diff-lines ins { background: var(--selection); color: var(--action-hover); text-decoration: none; }
  .diff-lines del { background: var(--danger-surface); color: var(--danger); text-decoration: none; }

  .mcp-panel { border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
  .mcp-panel.needs-secret { border-color: var(--amber-mark); }
  .mcp-head { padding: 8px 12px; background: var(--quiet); border-block-end: 1px solid var(--line); display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .mcp-action { margin-inline-start: auto; }
  .mcp-body { padding: 12px; display: grid; gap: 10px; }
  .pending-listing { padding: 8px 10px; border-radius: var(--radius); background: var(--amber-fill); color: var(--amber-ink); display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--text-label); font-weight: 650; }
  .label-sm { font-size: var(--text-label); font-weight: 600; }
  .tool-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-block-start: 4px; }
  .secrets-list { display: grid; gap: 8px; }
  .secret-row { display: grid; grid-template-columns: 160px minmax(0, 1fr) auto; gap: 8px; align-items: center; padding-block-start: 8px; border-block-start: 1px solid var(--line); }
  .secret-name { font-weight: 650; font-size: var(--text-label); }
  .mono { font-family: var(--mono); }

  .loadout-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .loadout-box { border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
  .loadout-box-hd { padding: 7px 10px; background: var(--quiet); border-block-end: 1px solid var(--line); font-size: var(--text-label); font-weight: 700; display: flex; justify-content: space-between; align-items: center; }

  .recovery { overflow-wrap: anywhere; }
  .ed-footer {
    padding: 7px 10px;
    background: var(--quiet);
    border-block-start: 1px solid var(--line);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .norm-path { font: var(--text-label)/1.4 var(--mono); color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-inline-size: 240px; }
  .ed-footer input { flex: 1; min-inline-size: 130px; min-block-size: 26px; padding: 2px 8px; font-size: var(--text-label); }

  .compact-btn { min-block-size: 24px; padding: 0 8px; font-size: var(--text-label); }
  .amber-chip { background: var(--surface); border-color: var(--stroke); color: var(--ink); }
  .green-chip { background: var(--green-fill); border-color: var(--green-mark); color: var(--green-ink); }
  .blue-chip { background: var(--blue-fill); border-color: var(--blue-mark); color: var(--blue-ink); }

  @media (max-width: 1180px) {
    .ide { grid-template-columns: 184px minmax(0, 1fr); }
    .norm-path { display: none; }
    .loadout-grid { grid-template-columns: 1fr; }
  }
  @media (max-width: 767.98px) {
    .ide { grid-template-columns: 1fr; }
    .tree-pane { border-inline-end: 0; border-block-end: 1px solid var(--line); max-block-size: 14rem; }
  }
</style>
