<script module lang="ts">
  class PluginDraft {
    readonly base: PluginRevision;
    readonly files: PluginFile[];
    readonly note: string;
    readonly path: string;
    constructor(base: PluginRevision, files: PluginFile[], note: string, path: string) {
      this.base = base;
      this.files = files;
      this.note = note;
      this.path = path;
    }
  }
</script>

<script lang="ts">
  import { context, type Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type {
    PluginDetail, PluginFile, PluginPage, PluginRow, PluginSaved, PluginVersionFiles, PluginZipPreview,
  } from '../../../shared/slices/plugins/schemas.js';
  import { skillNamePattern } from '../../../shared/slices/skills/skill-name.js';
  import { confirmSecretRemoval, REVIEW_SERVER, secretRemovalGuard } from '../mcp-servers/secret-removal.js';
  import { workModeLabel } from '../runs/labels.js';
  import { useShell } from '../../shell/context.js';
  import { problemCode, problemFields } from '../../shell/http/client.js';
  import { bindRegister, type RegisterRead } from '../../shell/http/register-read.svelte.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import PaneDivider from '../../shell/layout/PaneDivider.svelte';
  import { pageTitles } from '../../shell/routing/routes.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { fileDrop } from '../../shell/ui/file-drop.js';
  import { MAX_PLUGIN_ARCHIVE_BYTES } from '../../../shared/slices/plugins/constants.js';
  import {
    acceptPluginServerListing, addPluginVersion, archivePlugin, bytesToBase64, confirmPluginServerSecret,
    createPlugin, deletePlugin, deletePluginServerSecret, exportPluginUrl, formatByteCount, getPluginDetail,
    getPluginVersion, importPluginZip, listPluginServerTools, pluginFieldMessage, pluginProblemMessage,
    restorePlugin, setPluginServerSecret, starterPluginFiles,
  } from './api.js';
  import PluginIde, { type BlueprintFilter, type IdeTab, type PluginRevision } from './PluginIde.svelte';

  type FilterMode = 'all' | 'needs-secret' | 'archived';
  type IntakeMode = 'upload' | 'new' | null;

  const validName = new RegExp(skillNamePattern);
  const previewTargetLabels = { byoc: 'BYOC', 'factory-managed': workModeLabel.factory_managed };
  const { read }: { read: RegisterRead<PluginPage> } = $props();
  const uid = $props.id();
  const shell = useShell();
  const drafts = shell.drafts;
  const draftKey = (id: string) => JSON.stringify(['plugin', id]);
  let width = $state(0);
  let listWidth = $state(244);

  let plugins = $state<PluginRow[]>([]);
  let nextCursor = $state<string | null>(null);
  let filterMode = $state<FilterMode>('all');
  let search = $state('');
  let registerCollapsed = $state(false);
  let intakeMode = $state<IntakeMode>(null);

  let selectedId = $state<string | null>(null);
  let detail = $state<PluginDetail | null>(null);
  let shownVersion = $state<PluginVersionFiles | null>(null);
  let previousVersion = $state<PluginVersionFiles | null>(null);
  let inspectedVersionNumber = $state<number | null>(null);
  let draftBase = $state.raw<PluginRevision | null>(null);
  let draftFiles = $state<PluginFile[]>([]);
  let versionNote = $state('');
  let selectedPath = $state('');
  let dirty = $state(false);
  let blueprintFilter = $state<BlueprintFilter>(null);
  let activeTab = $state<IdeTab>('edit');
  let confirmingDelete = $state(false);
  let deleteButton = $state<HTMLButtonElement>();

  // New plugin scaffolder state
  let newName = $state('');
  let newDescription = $state('');
  let scafAgent = $state(true);
  let scafSkill = $state(true);
  let scafMcp = $state(true);
  let scafDoc = $state(true);

  // Upload .zip intake state
  let uploadName = $state('');
  let uploadTargetId = $state('');
  let uploadZipBase64 = $state('');
  let uploadPreview = $state<PluginZipPreview | null>(null);

  const lifetime = bindRegister('plugins', () => read, () => filterMode === 'archived', applyList, failed);
  const loaded = $derived(lifetime.loaded);
  let acting = $state(false);
  const busy = $derived(acting || lifetime.pending);
  let statusNotice = $state('');
  let alertNotice = $state('');
  let fieldErrors = $state<string[]>([]);
  let loadTicket = 0;
  let preserveSelection = false;
  let reviewingSecret = false;

  function failed(error: unknown) {
    alertNotice = pluginProblemMessage(problemCode(error));
    fieldErrors = problemFields(error).map(pluginFieldMessage);
  }

  async function perform(action: () => Promise<void>): Promise<boolean> {
    acting = true;
    statusNotice = '';
    alertNotice = '';
    fieldErrors = [];
    try {
      await action();
      return true;
    } catch (error) {
      failed(error);
      return false;
    } finally {
      acting = false;
    }
  }

  function versionFilesToDraft(vf: PluginVersionFiles): PluginFile[] {
    return vf.files.map((f) => (
      f.text !== undefined
        ? { path: f.path, text: f.text, mode: f.mode }
        : { path: f.path, base64: f.base64 ?? '', mode: f.mode }
    ));
  }

  async function loadPlugin(id: string, versionNumber?: number, traceContext?: Context) {
    const parentCtx = traceContext ?? context.active();
    const ticket = ++loadTicket;
    const det = await getPluginDetail(id, lifetime.signal, parentCtx);
    const targetVersion = versionNumber ?? det.plugin.latestVersion;
    const vf = await getPluginVersion(id, targetVersion, lifetime.signal, parentCtx);
    const prev = targetVersion > 1
      ? await getPluginVersion(id, targetVersion - 1, lifetime.signal, parentCtx)
      : null;
    if (ticket !== loadTicket || lifetime.signal.aborted) return;
    const priorPath = detail?.plugin.id === id ? selectedPath : '';
    selectedId = id;
    detail = det;
    shownVersion = vf;
    previousVersion = prev;
    inspectedVersionNumber = targetVersion === det.plugin.latestVersion ? null : targetVersion;
    // Read-only inspections never consume or update the editable tree's slot.
    const saved = isReadOnly ? undefined : drafts.read(draftKey(id), (value): value is PluginDraft => value instanceof PluginDraft);
    draftBase = saved?.base ?? { version: det.plugin.latestVersion, treeHash: det.plugin.treeHash };
    const currentFiles = versionFilesToDraft(vf);
    draftFiles = saved?.files ?? currentFiles;
    dirty = !!saved && JSON.stringify(saved.files) !== JSON.stringify(currentFiles);
    selectedPath = saved?.path ?? priorPath;
    versionNote = saved?.note ?? '';
    if (staleBase) activeTab = 'diff';
    confirmingDelete = false;
  }

  async function loadList(cursor?: string, preserveSelectionDraft = false, traceContext?: Context) {
    preserveSelection = preserveSelectionDraft;
    await lifetime.load(cursor, traceContext);
  }

  async function applyList(page: PluginPage, append: boolean, traceContext?: Context) {
    plugins = append ? [...plugins, ...page.items] : page.items;
    nextCursor = page.nextCursor;
    if (!append && !preserveSelection) {
      const currentVisible = plugins.find((p) => p.id === selectedId);
      const nextTarget = currentVisible ?? plugins[0];
      if (nextTarget) {
        await loadPlugin(nextTarget.id, undefined, traceContext);
      } else {
        selectedId = null;
        detail = null;
        shownVersion = null;
        previousVersion = null;
        draftFiles = [];
        dirty = false;
      }
    }
  }

  onMount(() => shell.guardLeave?.(() => !!intakeMode && !!(newName || newDescription || uploadZipBase64)));

  const visiblePlugins = $derived.by(() => {
    const q = search.trim().toLowerCase();
    return plugins.filter((p) => {
      if (filterMode === 'needs-secret' && !p.needsSecret) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q) || p.treeHash.includes(q);
    });
  });

  const needsSecretCount = $derived(plugins.filter((p) => !p.archived && p.needsSecret).length);
  const isHistorical = $derived(
    detail !== null && inspectedVersionNumber !== null && inspectedVersionNumber !== detail.plugin.latestVersion,
  );
  const isReadOnly = $derived(Boolean(detail?.plugin.archived) || isHistorical);
  const staleBase = $derived(!isReadOnly && detail && draftBase &&
    (draftBase.version !== detail.plugin.latestVersion || draftBase.treeHash !== detail.plugin.treeHash) ? draftBase : null);

  $effect(() => {
    if (!detail || !draftBase || isReadOnly) return;
    const key = draftKey(detail.plugin.id);
    if (dirty || versionNote || staleBase) {
      drafts.put(key, new PluginDraft(draftBase, $state.snapshot(draftFiles), versionNote, selectedPath), 'Plugins');
    } else drafts.drop(key);
  });

  function switchFilter(next: FilterMode) {
    const refetch = (filterMode === 'archived') !== (next === 'archived');
    if (busy && !(refetch && lifetime.paging)) return;
    filterMode = next;
    if (refetch) {
      loadTicket++;
      plugins = [];
      nextCursor = null;
      selectedId = null;
      detail = null;
      shownVersion = null;
      previousVersion = null;
      void perform(() => loadList());
    } else {
      const match = visiblePlugins[0];
      if (match && match.id !== selectedId) void perform(() => loadPlugin(match.id));
    }
  }

  function handleUpdateDraft(nextFiles: PluginFile[]) {
    draftFiles = nextFiles;
    if (!shownVersion) return;
    dirty = JSON.stringify(nextFiles) !== JSON.stringify(versionFilesToDraft(shownVersion));
  }

  function handleSaveVersion(note: string): Promise<boolean> {
    if (!detail || isReadOnly || !dirty || (staleBase && activeTab !== 'diff')) return Promise.resolve(false);
    const current = detail;
    return perform(() => trackAction('ui.action.capability.plugin_edit', {
      'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'edit', 'plugin.id': current.plugin.id,
    }, async (ctx) => {
      let saved: PluginSaved;
      try {
        saved = await addPluginVersion(
          current.plugin.id,
          { baseVersion: current.plugin.latestVersion, files: draftFiles, ...(note ? { note } : {}) },
          lifetime.signal,
          ctx,
        );
      } catch (error) {
        if (problemCode(error) === 'PLUGIN_CHANGED' && !lifetime.signal.aborted && detail === current) {
          await loadPlugin(current.plugin.id, undefined, ctx);
        }
        throw error;
      }
      if (lifetime.signal.aborted) return;
      drafts.drop(draftKey(current.plugin.id));
      activeTab = 'edit';
      await loadList(undefined, true, ctx);
      await loadPlugin(saved.detail.plugin.id, undefined, ctx);
      statusNotice = saved.created
        ? `Saved ${saved.detail.plugin.name} v${saved.version}.`
        : `Nothing changed: ${saved.detail.plugin.name} v${saved.version} already has these files.`;
    }));
  }

  function handleDiscard() {
    if (!shownVersion || !detail || isReadOnly) return;
    draftBase = { version: detail.plugin.latestVersion, treeHash: detail.plugin.treeHash };
    draftFiles = versionFilesToDraft(shownVersion);
    versionNote = '';
    dirty = false;
    activeTab = 'edit';
    alertNotice = '';
    statusNotice = 'Discarded unsaved draft changes.';
  }

  function handleArchiveToggle() {
    if (!detail) return;
    const current = detail.plugin;
    const action = current.archived ? 'restore' : 'archive';
    void perform(() => trackAction(`ui.action.capability.plugin_${action}`, {
      'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': action, 'plugin.id': current.id,
    }, async (ctx) => {
      const updated = current.archived
        ? await restorePlugin(current.id, lifetime.signal, ctx)
        : await archivePlugin(current.id, lifetime.signal, ctx);
      statusNotice = updated.plugin.archived ? `Archived ${updated.plugin.name}.` : `Restored ${updated.plugin.name}.`;
      await loadList(undefined, false, ctx);
    }));
  }

  function handleDeleteConfirm() {
    if (!detail) return;
    const target = detail.plugin;
    confirmingDelete = false;
    void perform(() => trackAction('ui.action.capability.plugin_delete', {
      'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'delete', 'plugin.id': target.id,
    }, async (ctx) => {
      await deletePlugin(target.id, lifetime.signal, ctx);
      drafts.drop(draftKey(target.id));
      selectedId = null;
      statusNotice = `Deleted ${target.name}.`;
      await loadList(undefined, false, ctx);
    }));
  }

  function handleCreateNew(event: SubmitEvent) {
    event.preventDefault();
    const cleaned = newName.trim().toLowerCase();
    if (!cleaned || cleaned.length > 64 || !validName.test(cleaned)) {
      alertNotice = pluginFieldMessage({ field: 'name', code: 'NAME_INVALID' });
      return;
    }
    const files = starterPluginFiles(cleaned, newDescription, {
      agent: scafAgent, skill: scafSkill, mcp: scafMcp, doc: scafDoc,
    });
    void perform(() => trackAction('ui.action.capability.plugin_create', {
      'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'create',
    }, async (ctx) => {
      const saved = await createPlugin({
        name: cleaned,
        ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
        files,
        note: 'Created in Software Factory',
      }, lifetime.signal, ctx);
      intakeMode = null;
      filterMode = 'all';
      selectedId = saved.detail.plugin.id;
      await loadList(undefined, true, ctx);
      await loadPlugin(saved.detail.plugin.id, undefined, ctx);
      statusNotice = `Created ${saved.detail.plugin.name} v1.`;
    }));
  }

  async function previewZip(zipBase64: string, name: string, pluginId: string) {
    const result = await importPluginZip({
      zipBase64,
      dryRun: true,
      ...(pluginId ? { pluginId } : name.trim() ? { name: name.trim() } : {}),
    }, lifetime.signal);
    if ('isUpdate' in result) uploadPreview = result;
  }

  function onPickZip(file: File) {
    uploadPreview = null;
    uploadZipBase64 = '';
    if (file.size > MAX_PLUGIN_ARCHIVE_BYTES) {
      alertNotice = 'Choose a .zip archive no larger than 10 MiB.';
      return;
    }
    const inferred = file.name.replace(/\.zip$/i, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!uploadName && !uploadTargetId) uploadName = inferred;
    void perform(async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      uploadZipBase64 = bytesToBase64(bytes);
      await previewZip(uploadZipBase64, uploadName, uploadTargetId);
    });
  }

  function confirmZipInstall() {
    if (!uploadZipBase64 || !uploadPreview) return;
    const matchedConflict = uploadPreview.conflict && (!uploadName.trim() || uploadName.trim() === uploadPreview.name);
    const targetId = uploadTargetId || (matchedConflict ? uploadPreview.targetPluginId ?? '' : '');
    void perform(() => trackAction('ui.action.capability.plugin_import', {
      'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'import',
      ...(targetId ? { 'plugin.id': targetId } : {}),
    }, async (ctx) => {
      const result = await importPluginZip({
        zipBase64: uploadZipBase64,
        dryRun: false,
        ...(targetId ? { pluginId: targetId } : uploadName.trim() ? { name: uploadName.trim() } : {}),
      }, lifetime.signal, ctx) as PluginSaved;
      intakeMode = null;
      uploadZipBase64 = '';
      uploadPreview = null;
      uploadName = '';
      uploadTargetId = '';
      filterMode = 'all';
      selectedId = result.detail.plugin.id;
      await loadList(undefined, true, ctx);
      await loadPlugin(result.detail.plugin.id, undefined, ctx);
      statusNotice = result.created
        ? `Installed ${result.detail.plugin.name} v${result.version} from archive.`
        : `Nothing changed: ${result.detail.plugin.name} v${result.version} already matches this archive.`;
    }));
  }

  function reloadCurrentAfterMcp(message: string, traceContext?: Context) {
    return async () => {
      if (!detail) return;
      const id = detail.plugin.id;
      await loadList(undefined, true, traceContext);
      await loadPlugin(id, inspectedVersionNumber ?? undefined, traceContext);
      statusNotice = message;
    };
  }

  async function clearSecret(serverId: string, name: string) {
    if (busy || reviewingSecret || !selectedId) return;
    const pluginId = selectedId, ticket = loadTicket;
    const current = () => activeTab === 'mcp' && !intakeMode && selectedId === pluginId
      && detail?.plugin.id === pluginId && ticket === loadTicket
      ? detail.mcpServers.find((item) => item.server.id === serverId) : undefined;
    const valid = secretRemovalGuard(shell, current, name, lifetime.signal)?.valid;
    reviewingSecret = true;
    const decision = await confirmSecretRemoval(shell, current, name, lifetime.signal);
    reviewingSecret = false;
    if (lifetime.signal.aborted || decision === 'cancel') return;
    if (decision === 'changed' || busy || !valid?.()) { alertNotice = REVIEW_SERVER; return; }
    await perform(() => trackAction('ui.action.capability.mcp_delete_secret', {
      'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'delete_secret', 'mcp.id': serverId,
    }, async (ctx) => {
      const removed = await deletePluginServerSecret(serverId, name, lifetime.signal, valid, ctx);
      if (lifetime.signal.aborted) return;
      if (!removed) { alertNotice = REVIEW_SERVER; return; }
      if (selectedId !== pluginId || ticket !== loadTicket) return;
      await reloadCurrentAfterMcp(`Cleared secret ${name}.`, ctx)();
    }));
  }

  function toggleBlueprint(kind: Exclude<BlueprintFilter, null>) {
    blueprintFilter = blueprintFilter === kind ? null : kind;
    if (kind === 'mcp' && blueprintFilter === 'mcp') activeTab = 'mcp';
    else if (activeTab === 'mcp' || activeTab === 'loadout') activeTab = 'edit';
  }
</script>

<PageHeader title={pageTitles.plugins} context="Package agents, skills, rules, MCP servers, docs, and scripts into immutable SHA-256 versions materialized read-only at /loadout/plugin on BYOC runs.">
  {#snippet actions()}
    {#if intakeMode === null}
      <button type="button" onclick={() => (registerCollapsed = !registerCollapsed)}>
        {registerCollapsed ? 'Show list' : 'Hide list'}
      </button>
      <button type="button" disabled={busy} onclick={() => { intakeMode = 'upload'; uploadPreview = null; uploadZipBase64 = ''; uploadName = ''; uploadTargetId = ''; }}>
        Upload .zip…
      </button>
      <button type="button" class="primary" disabled={busy} onclick={() => { intakeMode = 'new'; newName = ''; newDescription = ''; }}>
        + New plugin
      </button>
    {/if}
  {/snippet}
</PageHeader>

{#if statusNotice}
  <p class="notice page-notice" role="status">{statusNotice}</p>
{/if}
{#if alertNotice}
  <div class="notice page-notice" role="alert">
    <p>{alertNotice}</p>
    {#if fieldErrors.length}<ul>{#each fieldErrors as msg, i (i)}<li>{msg}</li>{/each}</ul>{/if}
  </div>
{/if}

{#if intakeMode === 'upload'}
  <section class="sheet intake" aria-label="Upload plugin archive">
    <div class="intake-head">
      <button type="button" class="quiet-action" onclick={() => (intakeMode = null)}>← Back to plugins</button>
      <h2>Upload plugin archive (.zip)</h2>
    </div>
    <div class="intake-body">
      <p class="muted">Upload an Agent Plugins 1.0 or legacy <code>plugin.json</code> archive. Literal MCP secrets are stripped to <code>{'${NAME}'}</code> references and stored write-only in the factory vault.</p>
      <div class="intake-grid">
        <label class="field">
          <span>Plugin name (for new install)</span>
          <input type="text" bind:value={uploadName} oninput={() => (uploadPreview = null)} placeholder="e.g. acme-release-kit" disabled={busy || Boolean(uploadTargetId)} spellcheck="false" />
        </label>
        <label class="field">
          <span>Or update existing plugin</span>
          <select bind:value={uploadTargetId} onchange={() => (uploadPreview = null)} disabled={busy}>
            <option value="">Install as new plugin</option>
            {#each plugins.filter((p) => !p.archived) as p (p.id)}
              <option value={p.id}>{`${p.name} (v${p.latestVersion})`}</option>
            {/each}
          </select>
        </label>
      </div>
      <div class="dropzone" {@attach fileDrop({ extension: '.zip', disabled: busy, onFile: onPickZip,
        onReject: (message) => { alertNotice = message; uploadPreview = null; uploadZipBase64 = ''; } })}>
        <span class="muted">Drop an archive here or</span>
        <label class="control-link upload-btn">
          Choose .zip file…
          <input type="file" accept=".zip,application/zip" disabled={busy} onchange={({ currentTarget }) => {
            const file = currentTarget.files?.[0];
            currentTarget.value = '';
            if (file) onPickZip(file);
          }} />
        </label>
        {#if uploadZipBase64}
          <button type="button" disabled={busy} onclick={() => void perform(() => previewZip(uploadZipBase64, uploadName, uploadTargetId))}>Re-preview</button>
        {/if}
        <span class="muted mono-hint">Limits: 10 MiB archive · 25 MiB unpacked · 500 files · symlinks &amp; path traversal refused</span>
      </div>

      {#if uploadPreview}
        {@const prev = uploadPreview}
        <div class="preview-box">
          <div class="preview-meta">
            <strong class="mono">{prev.name}</strong>
            <span class="chip">{`→ v${prev.nextVersion}`}</span>
            <span class="chip mono">{`sha256:${prev.treeHash.slice(0, 12)}`}</span>
            {#if prev.strippedSecrets.length > 0}
              <span class="chip amber-chip">{`! ${prev.strippedSecrets.length} literal secret${prev.strippedSecrets.length === 1 ? '' : 's'} moved to vault`}</span>
            {/if}
            {#if prev.conflict}
              <span class="chip amber-chip">! Existing plugin — will add as next version</span>
            {/if}
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th scope="col">Normalized path</th><th scope="col">Part kind</th><th scope="col">Size</th></tr></thead>
              <tbody>
                {#each prev.files as file (file.path)}
                  <tr><td class="mono">{file.path}</td><td><span class="chip">{file.partKind}</span></td><td data-numeric>{formatByteCount(file.bytes)}</td></tr>
                {/each}
              </tbody>
            </table>
          </div>
          <div class="intake-actions">
            <button type="button" class="primary" disabled={busy} onclick={confirmZipInstall}>
              {prev.isUpdate || prev.conflict ? `Install ${prev.name} v${prev.nextVersion}` : `Install ${prev.name} v1`}
            </button>
            <button type="button" disabled={busy} onclick={() => (intakeMode = null)}>Cancel</button>
          </div>
        </div>
      {/if}
    </div>
  </section>
{:else if intakeMode === 'new'}
  <section class="sheet intake" aria-label="Create new plugin">
    <div class="intake-head">
      <button type="button" class="quiet-action" onclick={() => (intakeMode = null)}>← Back to plugins</button>
      <h2>New plugin from scratch</h2>
    </div>
    <form class="intake-body" onsubmit={handleCreateNew}>
      <p class="muted">Scaffold an Agent Plugins 1.0 package directly in Software Factory and open it in the embedded IDE.</p>
      <label class="field">
        <span>Plugin name (lowercase kebab-case)</span>
        <input type="text" bind:value={newName} required maxlength="64" placeholder="e.g. api-contract-kit" autocomplete="off" spellcheck="false" disabled={busy} />
      </label>
      <label class="field">
        <span>Description</span>
        <input type="text" bind:value={newDescription} maxlength="500" placeholder="What this plugin provides to Copilot SDK sessions" disabled={busy} />
      </label>
      <fieldset class="starter-fieldset">
        <legend>Starter package parts</legend>
        <div class="check-grid">
          <label class="check-opt"><input type="checkbox" bind:checked={scafAgent} disabled={busy} /><span><strong>Custom agent</strong><small>com.github.copilot/agents/specialist.md</small></span></label>
          <label class="check-opt"><input type="checkbox" bind:checked={scafSkill} disabled={busy} /><span><strong>Agent skill</strong><small>skills/starter-check/SKILL.md</small></span></label>
          <label class="check-opt"><input type="checkbox" bind:checked={scafMcp} disabled={busy} /><span><strong>MCP server config</strong><small>mcp.json with {'${API_TOKEN}'}</small></span></label>
          <label class="check-opt"><input type="checkbox" bind:checked={scafDoc} disabled={busy} /><span><strong>Reference rule &amp; script</strong><small>rules/guidelines.md &amp; scripts/verify.sh</small></span></label>
        </div>
      </fieldset>
      <div class="intake-actions">
        <button type="submit" class="primary" disabled={busy}>Create &amp; open in IDE</button>
        <button type="button" disabled={busy} onclick={() => (intakeMode = null)}>Cancel</button>
      </div>
    </form>
  </section>
{:else}
  <div class="workspace" bind:clientWidth={width} class:collapsed={registerCollapsed}
    style:grid-template-columns={!registerCollapsed && width >= 760 ? `${listWidth}px 8px minmax(0, 1fr)` : 'minmax(0, 1fr)'}>
    {#if !registerCollapsed}
      <section class="sheet register" aria-label="Installed plugins">
        <div class="register-head">
          <input type="search" bind:value={search} placeholder="Filter plugins by name or hash…" aria-label="Filter plugins" />
          <div class="filter-tabs" role="group" aria-label="Plugin status filter">
            <button type="button" class="filter-btn" aria-pressed={filterMode === 'all'} onclick={() => switchFilter('all')}>All</button>
            <button type="button" class="filter-btn" aria-pressed={filterMode === 'needs-secret'} onclick={() => switchFilter('needs-secret')}>
              {`Needs secret${needsSecretCount > 0 ? ` ${needsSecretCount}` : ''}`}
            </button>
            <button type="button" class="filter-btn" aria-pressed={filterMode === 'archived'} onclick={() => switchFilter('archived')}>Archived</button>
          </div>
        </div>
        <ul class="reg-list">
          {#each visiblePlugins as item (item.id)}
            <li>
              <button
                type="button"
                class="reg-row"
                class:selected={item.id === selectedId}
                disabled={busy}
                onclick={() => void perform(() => loadPlugin(item.id))}
              >
                <div class="reg-top">
                  <span class="reg-name">{item.name}</span>
                  <span class="chip" data-numeric>{`v${item.latestVersion}`}</span>
                  {#if item.archived}
                    <span class="chip">Archived</span>
                  {:else if item.needsSecret}
                    <span class="chip amber-chip" data-numeric>{`! ${item.secrets.total - item.secrets.ready} secret`}</span>
                  {:else}
                    <span class="chip green-chip">Ready</span>
                  {/if}
                </div>
                <div class="reg-parts" data-numeric>
                  <span>{`${item.parts.agents} ${item.parts.agents === 1 ? 'agent' : 'agents'}`}</span>
                  <span>{`${item.parts.skills} ${item.parts.skills === 1 ? 'skill' : 'skills'}`}</span>
                  <span>{`${item.parts.mcpServers} MCP`}</span>
                  <span>{`${item.parts.docs + item.parts.scripts} docs`}</span>
                </div>
                <div class="reg-prov mono">{`sha256:${item.treeHash.slice(0, 8)} · ${item.sourceKind}`}</div>
              </button>
            </li>
          {:else}
            {#if loaded && !nextCursor}
              <li class="state-panel">
                <p class="state-heading">{filterMode === 'archived' ? 'No archived plugins.' : 'No plugins match.'}</p>
                <p class="muted">Upload a .zip archive or click <strong>+ New plugin</strong> to author your first package.</p>
              </li>
            {/if}
          {/each}
        </ul>
        {#if nextCursor}
          {@const cursor = nextCursor}
          <div class="more-wrap">
            <span class="muted" data-numeric>{visiblePlugins.length} {visiblePlugins.length === 1 ? 'match' : 'matches'} in loaded items</span>
            <button type="button" disabled={busy} onclick={() => void perform(() => loadList(cursor))}>Show more plugins</button>
          </div>
        {/if}
      </section>
      {#if width >= 760}
        <PaneDivider storageKey="plugins.list" label="Plugin register width" axis="x" min={198} max={Math.min(420, width - 548)}
          initial={244} value={listWidth} onResize={(n) => { listWidth = n; }} />
      {/if}
    {/if}

    <section class="sheet detail-sheet" aria-label="Plugin inspector">
      {#if detail && shownVersion}
        {@const plugin = detail.plugin}
        {@const currentVer = shownVersion}
        <div class="plugin-head">
          <h2 class="plugin-title">{plugin.name}</h2>
          <select
            aria-label="Inspect plugin version"
            disabled={busy}
            value={String(currentVer.version)}
            onchange={(event) => void perform(() => loadPlugin(plugin.id, Number(event.currentTarget.value)))}
          >
            {#each detail.versions as v (v.version)}
              <option value={String(v.version)}>{`v${v.version}${v.version === plugin.latestVersion ? ' (current)' : ''}`}</option>
            {/each}
          </select>
          <span class="plugin-hash mono" title={`sha256:${currentVer.treeHash}`}>{`sha256:${currentVer.treeHash.slice(0, 12)}`}</span>
          {#if plugin.archived}
            <span class="chip">Archived</span>
          {:else if plugin.needsSecret}
            <span class="chip amber-chip">{`! ${plugin.secrets.total - plugin.secrets.ready} MCP secret needed`}</span>
          {:else}
            <span class="chip green-chip">Ready</span>
          {/if}
          <div class="plugin-actions">
            <a class="control-link compact-link" href={exportPluginUrl(plugin.id, currentVer.version)} download>Export .zip</a>
            <button type="button" class="compact-btn" disabled={busy} onclick={handleArchiveToggle}>
              {plugin.archived ? 'Restore' : 'Archive'}
            </button>
            <button
              type="button"
              class="compact-btn danger-action"
              disabled={busy || detail.references.defaultLoadouts > 0}
              title={detail.references.defaultLoadouts > 0 ? 'Remove owned MCP server from default loadouts first' : undefined}
              aria-expanded={confirmingDelete}
              bind:this={deleteButton}
              onclick={() => (confirmingDelete = !confirmingDelete)}
            >Delete</button>
          </div>
        </div>

        {#if confirmingDelete}
          <div class="confirm-bar" role="group" aria-labelledby={`${uid}-del`}>
            <span id={`${uid}-del`}>{`Delete ${plugin.name} and all ${detail.versions.length} versions permanently? This cannot be undone.`}</span>
            <div class="confirm-btns">
              <button type="button" class="compact-btn danger-solid" disabled={busy} onclick={handleDeleteConfirm}>Delete permanently</button>
              <button type="button" class="compact-btn" onclick={() => { confirmingDelete = false; deleteButton?.focus(); }}>Cancel</button>
            </div>
          </div>
        {/if}

        <div class="blueprint-strip" role="region" aria-label="Package blueprint anatomy">
          <button type="button" class="bp-seg" class:active={blueprintFilter === 'agent'} onclick={() => toggleBlueprint('agent')}>
            <span class="bp-label">Agents</span>
            <span class="bp-count" data-numeric>{plugin.parts.agents} <span class="chip blue-chip">Delivered</span></span>
          </button>
          <button type="button" class="bp-seg" class:active={blueprintFilter === 'skill'} onclick={() => toggleBlueprint('skill')}>
            <span class="bp-label">Skills</span>
            <span class="bp-count" data-numeric>{plugin.parts.skills} <span class="chip blue-chip">Delivered</span></span>
          </button>
          <button type="button" class="bp-seg" class:active={blueprintFilter === 'mcp'} onclick={() => toggleBlueprint('mcp')}>
            <span class="bp-label">MCP Servers</span>
            <span class="bp-count" data-numeric>
              {plugin.parts.mcpServers}
              {#if plugin.needsSecret}
                <span class="chip amber-chip">! Secret</span>
              {:else if plugin.parts.mcpServers > 0}
                <span class="chip green-chip">Gateway</span>
              {:else}
                <span class="chip">None</span>
              {/if}
            </span>
          </button>
          <button type="button" class="bp-seg" class:active={blueprintFilter === 'doc'} onclick={() => toggleBlueprint('doc')}>
            <span class="bp-label">Docs &amp; Scripts</span>
            <span class="bp-count" data-numeric>{plugin.parts.docs + plugin.parts.scripts} <span class="chip">Files</span></span>
          </button>
          <div class="bp-runtime">
            <div class="bp-runtime-head">
              <span class="bp-label">BYOC delivery</span>
              <button type="button" class="quiet-action inspect-btn" onclick={() => (activeTab = 'loadout')}>Inspect →</button>
            </div>
            <div class="bp-targets">
              {#each detail.loadoutPreview.targets as target}
                <span class="chip blue-chip">{previewTargetLabels[target]}</span>
              {/each}
            </div>
          </div>
        </div>

        {#key plugin.id}
        <PluginIde
          {detail}
          bind:versionNote
          bind:selectedPath
          shown={currentVer}
          previous={previousVersion}
          {draftFiles}
          {dirty}
          {staleBase}
          readonly={isReadOnly}
          {busy}
          {blueprintFilter}
          {activeTab}
          onSelectTab={(tab) => (activeTab = tab)}
          onUpdateDraft={handleUpdateDraft}
          onSave={handleSaveVersion}
          onDiscard={handleDiscard}
          onSaveSecret={(serverId, name, value) => void perform(() => trackAction('ui.action.capability.mcp_save_secret', {
            'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'save_secret', 'mcp.id': serverId,
          }, async (ctx) => {
            await setPluginServerSecret(serverId, name, value, lifetime.signal, ctx);
            await reloadCurrentAfterMcp(`Stored secret ${name} in the factory vault.`, ctx)();
          }))}
          onDeleteSecret={clearSecret}
          onConfirmSecret={(serverId, name) => void perform(() => trackAction('ui.action.capability.mcp_confirm_secret', {
            'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'confirm_secret', 'mcp.id': serverId,
          }, async (ctx) => {
            await confirmPluginServerSecret(serverId, name, lifetime.signal, ctx);
            await reloadCurrentAfterMcp(`Confirmed secret ${name} for the current server target.`, ctx)();
          }))}
          onListTools={(serverId) => void perform(() => trackAction('ui.action.capability.mcp_list_tools', {
            'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'list_tools', 'mcp.id': serverId,
          }, async (ctx) => {
            await listPluginServerTools(serverId, lifetime.signal, ctx);
            await reloadCurrentAfterMcp('Listed tools from the MCP server. Review and accept the listing below.', ctx)();
          }))}
          onAcceptListing={(serverId, listingId) => void perform(() => trackAction('ui.action.capability.mcp_accept_listing', {
            'ui.component': 'PluginsPage', 'capability.kind': 'plugin', 'capability.action': 'accept_listing', 'mcp.id': serverId,
          }, async (ctx) => {
            await acceptPluginServerListing(serverId, listingId, lifetime.signal, ctx);
            await reloadCurrentAfterMcp('Accepted tool listing.', ctx)();
          }))}
        />
        {/key}
      {:else if loaded}
        <div class="state-panel">
          <p class="state-heading">No plugin selected.</p>
          <p class="muted">Create a plugin from scratch or upload a .zip package to inspect its agents, skills, MCP servers, docs, and scripts.</p>
          <div class="intake-actions">
            <button type="button" class="primary" onclick={() => (intakeMode = 'new')}>+ New plugin</button>
            <button type="button" onclick={() => (intakeMode = 'upload')}>Upload .zip…</button>
          </div>
        </div>
      {/if}
    </section>
  </div>
{/if}

<style>
  .page-notice { margin-block-end: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); }
  .page-notice p { margin: 0; }
  .page-notice ul { margin: .35rem 0 0; padding-inline-start: 1.2rem; }

  .workspace {
    display: grid;
    row-gap: var(--space-3);
    align-items: stretch;
    min-block-size: calc(100dvh - 130px);
  }
  .workspace.collapsed { grid-template-columns: minmax(0, 1fr); }

  .register, .detail-sheet { display: flex; flex-direction: column; min-inline-size: 0; overflow-wrap: anywhere; }
  .detail-sheet { container-type: inline-size; }
  .register { max-block-size: 82vh; }
  .register-head { padding: 8px 10px; background: var(--quiet); border-block-end: 1px solid var(--line); display: grid; gap: 6px; }
  .register-head input { inline-size: 100%; font-size: var(--text-label); }
  .filter-tabs { display: flex; flex-wrap: wrap; gap: 4px; }
  .filter-btn { min-block-size: 24px; padding: 0 8px; border-color: transparent; background: transparent; color: var(--muted); font-size: var(--text-label); }
  .filter-btn[aria-pressed='true'] { background: var(--selection); border-color: var(--line); color: var(--action-hover); }
  .reg-list { margin: 0; padding: 0; list-style: none; flex: 1; overflow-y: auto; }
  .reg-list li { border-block-end: 1px solid var(--line); }
  .reg-row {
    inline-size: 100%;
    border: 0;
    border-radius: 0;
    background: var(--surface);
    padding: 9px 10px;
    display: grid;
    gap: 4px;
    text-align: start;
    font-weight: 400;
  }
  .reg-row:hover { background: var(--quiet); }
  .reg-row.selected { background: var(--selection); }
  .reg-top { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
  .reg-name { font: var(--text-body)/1.3 var(--mono); font-weight: 700; }
  .reg-parts { display: flex; flex-wrap: wrap; gap: 8px; font-size: var(--text-label); color: var(--muted); }
  .reg-prov { font-size: var(--text-label); color: var(--muted); }
  .more-wrap { padding: 8px 10px; border-block-start: 1px solid var(--line); }

  .plugin-head {
    padding: 8px 12px;
    background: var(--quiet);
    border-block-end: 1px solid var(--line);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .plugin-title { margin: 0; font: var(--text-section)/1.3 var(--mono); font-weight: 700; }
  .plugin-hash { font-size: var(--text-label); color: var(--muted); }
  .plugin-actions { margin-inline-start: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .compact-btn, .compact-link { min-block-size: 24px; padding: 0 8px; font-size: var(--text-label); }
  .danger-solid { background: var(--danger); border-color: var(--danger); color: var(--surface); }
  .danger-solid:hover:not(:disabled) { background: var(--red-ink); }

  .confirm-bar {
    padding: 8px 12px;
    background: var(--danger-surface);
    border-block-end: 1px solid var(--line);
    color: var(--danger);
    font-weight: 600;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
  }
  .confirm-btns { margin-inline-start: auto; display: flex; gap: 6px; }

  .blueprint-strip {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr)) 190px;
    border-block-end: 1px solid var(--line);
  }
  .bp-seg {
    border: 0;
    border-inline-end: 1px solid var(--line);
    border-radius: 0;
    padding: 8px 10px;
    background: var(--surface);
    display: grid;
    gap: 3px;
    justify-items: start;
    align-content: start;
    text-align: start;
    font-weight: 400;
  }
  .bp-seg:hover { background: var(--quiet); }
  .bp-seg.active { background: var(--selection); box-shadow: inset 0 -2px 0 var(--action); }
  .bp-label { font-size: var(--text-label); font-weight: 650; color: var(--muted); }
  .bp-count { font-size: var(--text-section); font-weight: 700; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .bp-runtime { padding: 8px 10px; background: var(--canvas); display: grid; gap: 4px; align-content: start; }
  .bp-runtime-head { display: flex; align-items: center; justify-content: space-between; gap: 4px; }
  .inspect-btn { min-block-size: 20px; padding: 0 4px; font-size: var(--text-label); }
  .bp-targets { display: flex; flex-wrap: wrap; gap: 4px; }

  .intake { max-inline-size: 56rem; }
  .intake-head { padding: 10px 14px; background: var(--quiet); border-block-end: 1px solid var(--line); display: flex; align-items: center; gap: 10px; }
  .intake-head h2 { margin: 0; font-size: var(--text-section); }
  .intake-body { padding: 16px; display: grid; gap: 14px; }
  .intake-body > p { margin: 0; max-inline-size: 72ch; }
  .intake-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  .field { display: grid; gap: 4px; font-weight: 600; color: var(--muted); }
  .field input, .field select { color: var(--ink); font-weight: 400; }
  .starter-fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: 8px; }
  .starter-fieldset legend { font-weight: 650; color: var(--muted); margin-block-end: 4px; }
  .check-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px; }
  .check-opt { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--radius); cursor: pointer; }
  .check-opt input { min-block-size: auto; margin-block-start: 2px; }
  .check-opt strong, .check-opt small { display: block; }
  .check-opt small { color: var(--muted); font-family: var(--mono); font-size: var(--text-label); }
  .dropzone { padding: 14px; border: 1px dashed var(--stroke); border-radius: var(--radius); background: var(--canvas); display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .upload-btn { position: relative; cursor: pointer; }
  .upload-btn input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; pointer-events: none; }
  .mono-hint { font-size: var(--text-label); font-family: var(--mono); }
  .preview-box { display: grid; gap: 10px; }
  .preview-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); }
  table { inline-size: 100%; border-collapse: collapse; }
  th, td { padding: 6px 10px; border-block-start: 1px solid var(--line); text-align: start; font-size: var(--text-label); }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); }
  .intake-actions { display: flex; flex-wrap: wrap; gap: 8px; }

  .mono { font-family: var(--mono); }
  .amber-chip { background: var(--surface); border-color: var(--stroke); color: var(--ink); }
  .green-chip { background: var(--green-fill); border-color: var(--green-mark); color: var(--green-ink); }
  .blue-chip { background: var(--blue-fill); border-color: var(--blue-mark); color: var(--blue-ink); }

  @container (max-width: 880px) {
    .blueprint-strip { grid-template-columns: repeat(4, minmax(0, 1fr)) 156px; }
    .plugin-hash { display: none; }
  }
  @container (max-width: 680px) {
    .blueprint-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .bp-runtime { grid-column: 1 / -1; border-block-start: 1px solid var(--line); }
  }
</style>
