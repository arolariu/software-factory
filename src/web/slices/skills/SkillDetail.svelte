<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type { SkillDetail, SkillFile, SkillSaved, SkillVersionFiles } from '../../../shared/slices/skills/schemas.js';
  import { skillNamePattern } from '../../../shared/slices/skills/skill-name.js';
  import { useShell } from '../../shell/context.js';
  import { PortalReadError, problemCode, problemFields, readStore, sendStore } from '../../shell/http/client.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { tabKeys } from '../../shell/ui/keys.js';
  import { fieldMessage } from './api.js';
  import SkillFileBrowser from './components/SkillFileBrowser.svelte';
  import SkillInfographicPanel from './components/SkillInfographicPanel.svelte';
  import SkillVersionDiff from './components/SkillVersionDiff.svelte';
  import { DEFAULT_SKILL_TREE_WIDTH_PX, SKILL_DETAIL_LAYERS, SKILLS_API_PATH } from './constants.js';
  import { analyzeSkillMarkdown, summarizeBundle, type SkillDraft } from './infographic.js';
  import SkillEditor, { hasSkillEdits } from './SkillEditor.svelte';

  const { id, onback, onopen }: { id: string; onback: () => void; onopen: (id: string) => void } = $props();

  type Layer = keyof typeof SKILL_DETAIL_LAYERS;
  type Draft = SkillDraft & { readonly baseline: readonly SkillFile[]; originals: SkillFile[] };

  const problems: Record<string, string> = {
    INVALID_SKILL: "The skill wasn't saved. Fix these problems, then try again.",
    SKILL_NAME_TAKEN: 'A skill with this name already exists. Choose another name.',
  };
  const drafts = useShell().drafts;
  const draftKey = $derived(JSON.stringify(['skill', id]));
  const skillName = new RegExp(skillNamePattern);
  const lifetime = new AbortController();
  const uid = $props.id();
  const path = $derived(`${SKILLS_API_PATH}/${encodeURIComponent(id)}`);
  let detail = $state<SkillDetail>();
  let shown = $state<SkillVersionFiles>();
  let repairVersion = $state<number>();
  const latestNeedsRepair = $derived(repairVersion !== undefined && repairVersion === detail?.skill.latestVersion);
  let comparison = $state<{ before: SkillVersionFiles; after: SkillVersionFiles }>();
  let editing = $state<Draft>();
  let conflict = $state(false);
  let activeLayer = $state<Layer>('plate');
  const layerOrder = $derived((Object.keys(SKILL_DETAIL_LAYERS) as Layer[]).filter((key) => key !== 'edit' || detail?.skill.origin === 'owner'));
  let inspectedFile = $state<string>('SKILL.md');
  let opened = $state(['SKILL.md']);
  let treeWidth = $state(DEFAULT_SKILL_TREE_WIDTH_PX);
  let flat = $state(false);
  let wrap = $state(true);
  let larger = $state(false);
  let focused = $state(false);
  let confirmingDelete = $state(false);
  let deleteButton = $state<HTMLButtonElement>();
  let copyName = $state('');
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);
  let sent: readonly SkillFile[] = [];

  const shownSummary = $derived(detail?.versions.find((entry) => entry.version === shown?.version));
  const bundle = $derived(shown ? summarizeBundle(shown.files, shownSummary?.files) : undefined);
  const anatomy = $derived(shown ? analyzeSkillMarkdown(shown.body, Math.max(0, shown.files.length - 1)) : undefined);
  const rawSkillMd = $derived.by(() => {
    const file = shown?.files.find((entry) => entry.path === 'SKILL.md');
    return file && 'text' in file ? file.text : '';
  });
  const activeDraft = $derived(detail?.skill.latestVersion === shown?.version ? editing : undefined);
  const workingFiles = $derived(activeDraft?.files ?? shown?.files ?? []);
  const working = $derived(summarizeBundle(workingFiles));
  const openFiles = $derived(opened.filter((filePath) => workingFiles.some((file) => file.path === filePath)));

  function openFile(filePath: string) {
    if (!opened.includes(filePath)) opened.push(filePath);
    inspectedFile = filePath;
    if (activeDraft) activeDraft.selectedPath = filePath;
    activeLayer = 'files';
  }

  function updateFile(file: SkillFile) {
    if (!shown || detail?.skill.origin !== 'owner' || shown.version !== detail.skill.latestVersion) return;
    editing = {
      baseVersion: editing?.baseVersion ?? shown.version,
      baseline: editing?.baseline ?? shown.files,
      originals: editing?.originals ?? shown.files,
      note: editing?.note ?? '',
      selectedPath: file.path,
      files: workingFiles.map((other) => (other.path === file.path ? file : other)),
    };
  }

  async function perform(action: () => Promise<void>) {
    busy = true;
    status = '';
    alert = '';
    fields = [];
    try {
      await action();
    } catch (error) {
      alert = problems[problemCode(error) ?? ''] ?? 'That action could not be completed. Check your session or try again.';
      fields = problemFields(error).map((field) => fieldMessage(field, sent));
    } finally {
      busy = false;
    }
  }

  function displayVersion(next: SkillVersionFiles) {
    if (next.version === detail?.skill.latestVersion) repairVersion = next.frontmatter === null ? next.version : undefined;
    if (shown?.version !== next.version) opened = ['SKILL.md'];
    shown = next;
    comparison = undefined;
    inspectedFile = activeDraft?.selectedPath ?? 'SKILL.md';
    if (!opened.includes(inspectedFile)) opened.push(inspectedFile);
  }

  async function show(version: number, traceContext?: Context) {
    const next = await readStore<SkillVersionFiles>(`${path}/versions/${version}`, lifetime.signal, traceContext);
    if (!lifetime.signal.aborted) displayVersion(next);
  }

  function compareDraft(latest: SkillVersionFiles) {
    activeLayer = 'edit';
    conflict = true;
    fields = [];
    alert = `A newer version (v${latest.version}) was saved.`;
  }

  async function load() {
    detail = await readStore<SkillDetail>(path, lifetime.signal);
    await show(detail.skill.latestVersion);
    if (!lifetime.signal.aborted && detail.skill.origin === 'owner' && shown) {
      editing = drafts.read(draftKey, (value): value is Draft =>
        !!value && typeof value === 'object' && 'files' in value && Array.isArray(value.files) &&
        'baseline' in value && Array.isArray(value.baseline) &&
        'originals' in value && Array.isArray(value.originals) &&
        'baseVersion' in value && typeof value.baseVersion === 'number' &&
        'note' in value && typeof value.note === 'string' && 'selectedPath' in value && typeof value.selectedPath === 'string');
      if (editing) {
        drafts.drop(draftKey);
        openFile(editing.selectedPath);
        if (editing.baseVersion !== shown.version) compareDraft(shown);
      }
    }
  }

  function hasEdits() {
    return !!editing && hasSkillEdits(editing.files, editing.baseline, editing.note);
  }

  onMount(() => {
    void perform(load);
    const stop = drafts.watch('Skills', hasEdits);
    return () => {
      stop();
      lifetime.abort();
      if (editing) drafts.put(draftKey, $state.snapshot(editing), hasEdits() ? 'Skills' : undefined);
    };
  });

  function compare(after: SkillVersionFiles) {
    void perform(async () => {
      comparison = { before: await readStore<SkillVersionFiles>(`${path}/versions/${after.version - 1}`, lifetime.signal), after };
    });
  }

  function compareVersionNumber(targetVersion: number) {
    void perform(async () => {
      const [before, after] = await Promise.all([
        readStore<SkillVersionFiles>(`${path}/versions/${targetVersion - 1}`, lifetime.signal),
        targetVersion === shown?.version ? Promise.resolve(shown) : readStore<SkillVersionFiles>(`${path}/versions/${targetVersion}`, lifetime.signal),
      ]);
      comparison = { before, after };
    });
  }

  function edit(latest: number) {
    if (busy) return;
    if (activeDraft) { activeLayer = 'edit'; return; }
    confirmingDelete = false;
    conflict = false;
    void perform(async () => {
      await show(latest);
      if (lifetime.signal.aborted || !shown) return;
      editing ??= { baseVersion: latest, baseline: shown.files, originals: shown.files, files: shown.files, selectedPath: inspectedFile, note: '' };
      activeLayer = 'edit';
    });
  }

  function save(files: SkillFile[], note: string) {
    if (!editing || !shown || detail?.skill.origin !== 'owner' || shown.version !== detail.skill.latestVersion) return;
    const baseVersion = shown.version;
    if (!conflict && editing.baseVersion !== baseVersion) {
      editing = { ...editing, files, note };
      compareDraft(shown);
      return;
    }
    conflict = false;
    void perform(() => trackAction('ui.action.capability.skill_edit', {
      'ui.component': 'SkillDetail', 'capability.kind': 'skill', 'capability.action': 'edit', 'skill.id': id,
    }, async (ctx) => {
      sent = files;
      let saved: SkillSaved;
      try {
        saved = (await sendStore<SkillSaved>(`${path}/versions`, 'POST', { baseVersion, files, ...(note ? { note } : {}) }, lifetime.signal, ctx))!;
      } catch (error) {
        if (problemCode(error) !== 'SKILL_CHANGED') throw error;
        const fresh = await readStore<SkillDetail>(path, lifetime.signal, ctx);
        const latest = await readStore<SkillVersionFiles>(`${path}/versions/${fresh.skill.latestVersion}`, lifetime.signal, ctx);
        if (lifetime.signal.aborted || !editing) return;
        detail = fresh;
        editing = { ...editing, files, note };
        displayVersion(latest);
        compareDraft(latest);
        return;
      }
      if (lifetime.signal.aborted) return;
      drafts.drop(draftKey);
      editing = undefined;
      activeLayer = 'plate';
      detail = saved.detail;
      await show(saved.version, ctx);
      status = saved.created ? `Saved ${saved.detail.skill.name} v${saved.version}.`
        : `Nothing changed: ${saved.detail.skill.name} v${saved.version} already has these files.`;
    }));
  }

  function cancelEdit() {
    drafts.drop(draftKey);
    editing = undefined;
    activeLayer = 'plate';
    conflict = false;
    void perform(load);
  }

  function setArchived(action: 'archive' | 'restore') {
    void perform(() => trackAction(`ui.action.capability.skill_${action}`, {
      'ui.component': 'SkillDetail', 'capability.kind': 'skill', 'capability.action': action, 'skill.id': id,
    }, async () => {
      const previous = detail?.skill.latestVersion;
      detail = (await sendStore<SkillDetail>(`${path}/${action}`, 'POST', undefined, lifetime.signal))!;
      if (detail.skill.latestVersion !== previous) {
        const latest = await readStore<SkillVersionFiles>(`${path}/versions/${detail.skill.latestVersion}`, lifetime.signal);
        repairVersion = latest.frontmatter === null ? latest.version : undefined;
      }
    }));
  }

  function remove() {
    confirmingDelete = false;
    void perform(() => trackAction('ui.action.capability.skill_delete', {
      'ui.component': 'SkillDetail', 'capability.kind': 'skill', 'capability.action': 'delete', 'skill.id': id,
    }, async () => {
      await sendStore(path, 'DELETE', undefined, lifetime.signal);
      onback();
    }));
  }

  function cancelDelete() {
    confirmingDelete = false;
    deleteButton!.focus();
  }

  function duplicate(event: SubmitEvent) {
    event.preventDefault();
    if (latestNeedsRepair) return;
    const name = copyName;
    void perform(() => trackAction('ui.action.capability.skill_duplicate', {
      'ui.component': 'SkillDetail', 'capability.kind': 'skill', 'capability.action': 'duplicate', 'skill.id': id,
    }, async () => {
      const nameInvalid = fieldMessage({ field: 'name', code: 'NAME_INVALID' });
      if (name.length > 64 || !skillName.test(name)) { alert = nameInvalid; return; }
      let saved: SkillSaved;
      try {
        saved = (await sendStore<SkillSaved>(`${path}/duplicate`, 'POST', { name }, lifetime.signal))!;
      } catch (error) {
        if (!(error instanceof PortalReadError) || error.status !== 400) throw error;
        alert = nameInvalid;
        return;
      }
      onopen(saved.detail.skill.id);
    }));
  }

  function chooseLayer(next: Layer) {
    focused = false;
    if (next === 'edit' && detail) edit(detail.skill.latestVersion);
    else activeLayer = next;
  }
</script>

<div class="plate-shell">
  {#if detail && shown && !conflict}
    <div class="layer-tabs" role="tablist" aria-label="Skill inspection layers" use:tabKeys={(index) => chooseLayer(layerOrder[index]!)}>
      {#each layerOrder as layer}
        <button type="button" role="tab" class="layer-tab" id={`${uid}-tab-${layer}`}
          aria-controls={activeLayer === layer ? `${uid}-panel-${layer}` : undefined}
          aria-selected={activeLayer === layer} tabindex={activeLayer === layer ? 0 : -1}
          onclick={() => chooseLayer(layer)}>
          {SKILL_DETAIL_LAYERS[layer]}
          {#if layer === 'files' || layer === 'history'}
            <span class="tab-count" data-numeric aria-hidden="true">{layer === 'files' ? workingFiles.length : detail.versions.length}</span>
          {/if}
        </button>
      {/each}
    </div>
  {:else if detail && editing}
    <div class="layer-tabs" aria-hidden="true">
      <span class="layer-tab static-active">{`Editing ${detail.skill.name} · base v${editing.baseVersion}`}</span>
    </div>
  {/if}

  <section class="sheet skill" aria-labelledby="skill-heading">
    <div class="skill-head">
      <div class="head-left">
        <div class="title">
          <button type="button" class="quiet-action back-btn" onclick={onback}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5L5.5 8L10 12.5" /></svg>
            <span>Back to skills</span>
          </button>
          <span class="head-sep" aria-hidden="true">/</span>
          <h2 class="sheet-title" id="skill-heading">{detail?.skill.name ?? 'Skill'}</h2>
          {#if activeDraft}<span class="chip">{`Draft · base v${activeDraft.baseVersion}`}</span>
          {:else if editing && shown}<span class="chip">{`Viewing v${shown.version} · read-only`}</span>{/if}
          {#if detail?.skill.origin === 'builtin'}<span class="chip origin-builtin">built-in</span>{/if}
          {#if detail?.skill.archived}<span class="chip">archived</span>{/if}
        </div>
      </div>
      {#if detail && shown && !editing}
        {@const versions = detail.versions}
        {@const version = shown}
        {@const skill = detail.skill}
        <div class="head-right">
          <label class="version">
            <span>Version</span>
            <select disabled={busy} onchange={(event) => { void perform(() => show(versions[event.currentTarget.selectedIndex]!.version)); }}>
              {#each versions as entry (entry.version)}
                <option selected={entry.version === version.version}>{`v${entry.version}`}</option>
              {/each}
            </select>
          </label>
          {#if skill.origin === 'owner'}
            <button class="primary" type="button" disabled={busy} onclick={() => edit(skill.latestVersion)}>Edit</button>
            {#if skill.archived}
              <button type="button" disabled={busy} onclick={() => setArchived('restore')}>Restore</button>
            {:else}
              <button type="button" disabled={busy} onclick={() => setArchived('archive')}>Archive</button>
            {/if}
            <button class="danger-action" type="button" disabled={busy} aria-expanded={confirmingDelete} bind:this={deleteButton}
              onclick={() => (confirmingDelete = !confirmingDelete)}>Delete</button>
          {/if}
        </div>
      {/if}
    </div>

    {#if status}<p class="notice" role="status">{status}</p>{/if}
    {#if alert}
      <div class="notice" role="alert">
        <p>{alert}</p>
        {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
      </div>
    {/if}

    {#if detail && shown && bundle && anatomy}
      {@const skill = detail.skill}
      {@const version = shown}
      {@const versions = detail.versions}
      {@const hiddenCount = shownSummary?.hiddenCharacters ?? skill.hiddenCharacters}

      {#if version.frontmatter === null || latestNeedsRepair}
        <p class="notice" role="alert">
          {#if version.frontmatter === null}
            v{version.version} needs repair. This version's YAML is invalid. You can still inspect the files.
          {:else}
            The latest version v{skill.latestVersion} needs repair. Duplicate uses the latest version.
          {/if}
          {#if latestNeedsRepair}
            {#if skill.origin === 'owner'}Edit the latest version and save a correction before duplicating it.
            {:else}This built-in skill is read-only. Update the factory to get a corrected version.{/if}
          {/if}
        </p>
      {/if}

      {#if editing && activeLayer === 'edit'}
        {@const draft = editing}
        <div class="group" role="tabpanel" id={`${uid}-panel-edit`} aria-label="Edit">
          <h3>{`Edit ${skill.name}`}</h3>
          {#if conflict}
            <div class="conflict">
              <p>{`Changes from v${version.version} to your draft:`}</p>
              <SkillVersionDiff before={version.files} after={draft.files} />
              <div class="controls">
                <button class="primary" type="button" disabled={busy} onclick={() => save(draft.files, draft.note)}>{`Save on top of v${version.version}`}</button>
                <button type="button" disabled={busy} onclick={() => (conflict = false)}>Keep editing</button>
                <button type="button" disabled={busy} onclick={cancelEdit}>Discard draft</button>
              </div>
            </div>
          {:else}
            <SkillEditor files={draft.files} baseline={draft.baseline} originals={draft.originals} note={draft.note} saving={busy}
              submitLabel={draft.baseVersion === version.version ? 'Save' : `Review against v${version.version}`}
              onsave={save} onbuffer={(files, note, originals) => { if (editing) editing = { ...editing, files, note, originals }; }}
              oncancel={cancelEdit} />
          {/if}
        </div>
      {:else}
        {#if !editing}
          <div class="group toolbar">
            {#if skill.origin === 'builtin'}
              <p class="toolbar-note">Built-in skills are read-only.{latestNeedsRepair ? '' : ' Duplicate one to change it.'}</p>
            {/if}
            <form class="duplicate-form" onsubmit={duplicate}>
              <label><span>Name for the copy</span><input bind:value={copyName} required maxlength="64" autocomplete="off" spellcheck="false" disabled={latestNeedsRepair} /></label>
              <button type="submit" disabled={busy || latestNeedsRepair}>Duplicate</button>
            </form>
            {#if skill.origin === 'owner' && confirmingDelete}
              <div class="confirm" role="group" aria-labelledby={`${uid}-delete`}>
                <p id={`${uid}-delete`}>{`Delete ${skill.name} and all its versions? This can't be undone.`}</p>
                <button class="danger-action confirm-delete" type="button" disabled={busy} onclick={remove}>Delete permanently</button>
                <button type="button" onclick={cancelDelete}>Cancel</button>
              </div>
            {/if}
          </div>
        {:else if activeDraft}
          {@const draft = activeDraft}
          <div class="group controls">
            <button type="button" class="primary" disabled={busy} onclick={() => save(draft.files, draft.note)}>
              {draft.baseVersion === version.version ? 'Save bundle' : `Review against v${version.version}`}
            </button>
            <button type="button" disabled={busy} onclick={cancelEdit}>Discard draft</button>
          </div>
        {:else}
          <div class="group controls">
            <button type="button" disabled={busy} onclick={() => void perform(() => show(skill.latestVersion))}>Return to draft</button>
            <span class="muted">{`Based on v${editing.baseVersion}`}</span>
          </div>
        {/if}

        {#if activeLayer === 'plate'}
          <SkillInfographicPanel {uid} {detail} {version} {shownSummary} {bundle} {anatomy} {hiddenCount} {comparison} {busy}
            onOpenFile={openFile} onCompareCurrent={() => compare(version)} onHideComparison={() => { comparison = undefined; }} />
        {:else if activeLayer === 'history'}
          <SkillVersionDiff mode="history" {uid} {version} {versions} {comparison} {busy}
            onCompareCurrent={() => compare(version)} onOpenVersion={(target) => void perform(() => show(target))} onCompareVersion={compareVersionNumber} />
        {:else if activeLayer === 'references'}
          <SkillFileBrowser mode="references" {uid} {version} {workingFiles} onOpenFile={openFile} />
        {:else if activeLayer === 'inspection'}
          <SkillInfographicPanel mode="inspection" {uid} versionNumber={version.version} isDraft={Boolean(activeDraft)} {workingFiles} />
        {:else if activeLayer === 'files'}
          <SkillFileBrowser {uid} {skill} {version} {workingFiles} {working} originals={activeDraft?.originals ?? version.files}
            {inspectedFile} {openFiles} bind:treeWidth bind:flat bind:wrap bind:larger bind:focused {busy}
            onOpenFile={openFile} onUpdateFile={updateFile} />
        {:else}
          <SkillFileBrowser mode="raw" {uid} {version} {workingFiles} skillMdBytes={bundle.skillMdBytes} {rawSkillMd} onOpenFile={openFile} />
        {/if}
      {/if}
    {/if}
  </section>
</div>

<style>
  .plate-shell { display: grid; grid-template-rows: auto 1fr; min-inline-size: 0; }
  .layer-tabs { display: flex; flex-wrap: nowrap; align-items: flex-end; gap: var(--space-1); padding-inline-start: var(--space-3); overflow-x: auto; scrollbar-width: none; }
  .layer-tab {
    flex: none; display: inline-flex; align-items: center; gap: var(--space-2); min-height: var(--control);
    padding: var(--space-2) var(--space-3); border: 1px solid var(--line); border-block-end: 0; border-radius: var(--radius) var(--radius) 0 0;
    background: var(--chrome); color: var(--muted); font-size: var(--text-label); font-weight: 650; white-space: nowrap;
    transition: background-color var(--motion), color var(--motion), border-color var(--motion);
  }
  .layer-tab:hover { background: var(--selection); color: var(--action-hover); }
  .layer-tab[aria-selected='true'], .layer-tab.static-active {
    position: relative; z-index: 2; margin-block-end: -1.5px; padding-block-end: calc(var(--space-2) + 2px);
    border: 1.5px solid var(--action); border-block-end: 2px solid var(--surface); background: var(--surface); color: var(--action-hover);
  }
  .tab-count { padding: 0 6px; border-radius: 99px; background: var(--selection); color: var(--action-hover); font-family: var(--mono); font-size: var(--text-label); font-weight: 700; }
  .skill { position: relative; z-index: 1; border: 1.5px solid var(--action); border-radius: var(--radius); overflow: hidden; overflow-wrap: anywhere; }
  .skill-head { position: relative; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-4); padding: var(--space-3) var(--space-5); background: var(--surface); }
  .skill-head::after { content: ''; position: absolute; inset-block-end: 0; inset-inline: var(--space-5); block-size: 1px; background: var(--line); }
  .head-left { display: flex; align-items: center; min-inline-size: 0; }
  .head-right { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .head-sep { color: var(--line); font-weight: 600; }
  .back-btn { padding-inline: 0; min-height: var(--target); font-size: var(--text-label); }
  .back-btn svg { inline-size: 14px; block-size: 14px; }
  .title { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .title h2 { margin: 0; font: var(--text-title)/1.25 var(--mono); font-weight: 700; color: var(--action-hover); }
  .origin-builtin { background: var(--blue-fill); border-color: color-mix(in srgb, var(--blue-mark) 35%, var(--line)); color: var(--blue-ink); }
  .version { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .version select { font-family: var(--mono); font-weight: 700; }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .group { padding: var(--space-3) var(--space-5); border-block-end: 1px solid var(--line); }
  .group:last-child { border-block-end: 0; }
  h3 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .toolbar { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); border-block-end: 0; background: var(--surface); }
  .toolbar::after { content: ''; position: absolute; inset-block-end: 0; inset-inline: var(--space-5); block-size: 1px; background: var(--line); }
  .toolbar-note { margin: 0; color: var(--muted); font-size: var(--text-label); }
  .duplicate-form { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-inline-start: auto; }
  .duplicate-form label { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .duplicate-form input { inline-size: 13rem; }
  .confirm { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); flex-basis: 100%; padding: var(--space-3) var(--space-4); border: 1px solid var(--danger); border-radius: var(--radius); background: var(--danger-surface); }
  .confirm p { margin: 0; color: var(--danger); font-weight: 650; }
  .confirm-delete { border-color: var(--danger); background: var(--danger); color: var(--surface); }
  .confirm-delete:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 88%, var(--ink)); }
  .conflict { display: grid; gap: var(--space-3); }
  .conflict p { margin: 0; }
  .controls { display: flex; flex-wrap: wrap; gap: var(--space-2); }

  @media (max-width: 560px) {
    .layer-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-1); padding-inline-start: 0; margin-block-end: var(--space-2); overflow: visible; }
    .layer-tab, .layer-tab[aria-selected='true'] { justify-content: space-between; margin-block-end: 0; padding-block-end: var(--space-2); border: 1px solid var(--line); border-radius: var(--radius); }
    .layer-tab[aria-selected='true'] { border: 1.5px solid var(--action); background: var(--selection); }
    .skill-head, .group { padding-inline: var(--space-4); }
    .skill-head::after, .toolbar::after { inset-inline: var(--space-4); }
    .duplicate-form { margin-inline-start: 0; }
    .duplicate-form label { flex-wrap: wrap; }
  }
  @media (prefers-reduced-motion: reduce) {
    .layer-tab { transition: none; }
  }
</style>
