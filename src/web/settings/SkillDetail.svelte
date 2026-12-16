<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import { marked } from 'marked';
  import type { SkillDetail, SkillFile, SkillSaved, SkillVersionFiles } from '../../shared/api/capability-schemas.js';
  import { skillNamePattern } from '../../shared/api/skill-name.js';
  import { sanitizeHtml } from '../shell/ui/markdown.js';
  import { useShell } from '../shell/context.js';
  import FileTree from '../shell/ui/FileTree.svelte';
  import PaneDivider from '../shell/layout/PaneDivider.svelte';
  import { tabKeys } from '../shell/ui/keys.js';
  import type { InspectionResult } from './skill-inspection.js';
  import { PortalReadError, problemCode, problemFields } from '../shell/http/client.js';
  import { trackAction } from '../shell/telemetry/actions.js';
  import { fieldMessage, hiddenCharactersLabel, readStore, sendStore } from './capability-client.js';
  import { lineDiff, type DiffLine } from './line-diff.js';
  import SkillEditor, { asLf, skillMdText } from './SkillEditor.svelte';
  import {
    analyzeSkillMarkdown, bundleLinks, localPath, type SkillDraft,
    formatBytes,
    shortHash,
    skillBudgetLimits,
    summarizeBundle,
  } from './skills-infographic.js';

  const { id, onback, onopen }: { id: string; onback: () => void; onopen: (id: string) => void } = $props();

  const layers = { plate: 'Playbook', files: 'Bundle files', references: 'References', history: 'History & Diffs',
    raw: 'Raw SKILL.md', inspection: 'Inspection', edit: 'Edit' };
  type Layer = keyof typeof layers;
  interface FileChange { path: string; lines: DiffLine[] | null | 'binary' | 'endings' }
  type Draft = SkillDraft & { originals: SkillFile[] };

  const problems: Record<string, string> = {
    INVALID_SKILL: 'The skill wasn\'t saved. Fix these problems, then try again.',
    SKILL_IN_USE: 'Remove it from your default loadouts first.',
    SKILL_NAME_TAKEN: 'A skill with this name already exists. Choose another name.',
  };
  const meterBlocks = Array.from({ length: skillBudgetLimits.meterSegments }, (_, index) => index);
  const drafts = useShell().drafts;
  const draftKey = $derived(JSON.stringify(['skill', id]));
  const skillName = new RegExp(skillNamePattern);
  const lifetime = new AbortController();
  const uid = $props.id();
  const path = $derived(`/api/settings/skills/${encodeURIComponent(id)}`);
  let detail = $state<SkillDetail>();
  let shown = $state<SkillVersionFiles>();
  let comparison = $state<{ before: SkillVersionFiles; after: SkillVersionFiles }>();
  let editing = $state<Draft>();
  let conflict = $state(false);
  let activeLayer = $state<Layer>('plate');
  const layerOrder = $derived((Object.keys(layers) as Layer[]).filter((key) => key !== 'edit' || detail?.skill.origin === 'owner'));
  let treeWidth = $state(183);
  let explorerWidth = $state(0);
  let flat = $state(false);
  let inspection = $state<InspectionResult[]>([]);
  let inspectionState = $state<'running' | 'complete' | 'failed'>('running');
  let inspectionRevision = $state(0);
  let inspectedFile = $state<string>('SKILL.md');
  let opened = $state(['SKILL.md']);
  let focused = $state(false);
  let wrap = $state(true);
  let larger = $state(false);
  let confirmingDelete = $state(false);
  let deleteButton = $state<HTMLButtonElement>();
  let copyName = $state('');
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);
  // The files of the latest save: a field problem points into them by index.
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
  const openFiles = $derived(opened.filter((path) => workingFiles.some((file) => file.path === path)));
  const selectedFileObj = $derived(workingFiles.find((entry) => entry.path === inspectedFile) ?? workingFiles[0]);
  const originalFile = $derived(shown?.files.find((file) => file.path === selectedFileObj?.path));
  const references = $derived(workingFiles.flatMap((file) => bundleLinks(file).map((path) => ({ from: file.path, path }))));

  $effect(() => {
    if (activeLayer !== 'inspection' || !shown) return;
    void inspectionRevision;
    const files = $state.snapshot(workingFiles);
    const controller = new AbortController();
    const { signal } = controller;
    inspection = [];
    inspectionState = 'running';
    void import('./skill-inspection.js').then(async ({ inspectBundle }) => {
      if (signal.aborted) return;
      await inspectBundle(files, signal, (result) => {
        if (!signal.aborted) inspection.push(result);
      });
      if (!signal.aborted) inspectionState = 'complete';
    }).catch(() => { if (!signal.aborted) inspectionState = 'failed'; });
    return () => controller.abort();
  });

  function openFile(path: string) {
    if (!opened.includes(path)) opened.push(path);
    inspectedFile = path;
    if (activeDraft) activeDraft.selectedPath = path;
    activeLayer = 'files';
  }

  function playbook(node: HTMLElement, version: SkillVersionFiles) {
    const tokens = marked.lexer(version.body);
    const links: string[] = [];
    marked.walkTokens(tokens, (token) => {
      if (token.type !== 'link') return;
      const target = localPath('SKILL.md', token.href);
      if (target && version.files.some((file) => file.path === target)) {
        token.title = `bundle:${links.push(target) - 1}`;
      }
    });
    node.innerHTML = sanitizeHtml(marked.parser(tokens));
    for (const link of node.querySelectorAll<HTMLAnchorElement>('a[title^="bundle:"]:not([href])')) {
      const path = links[Number(link.title.slice(7))];
      if (!path) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quiet-action';
      button.title = path;
      button.textContent = link.textContent || path;
      button.onclick = () => openFile(path);
      link.replaceWith(button);
    }
  }

  function updateFile(file: SkillFile) {
    if (!shown || detail?.skill.origin !== 'owner' || shown.version !== detail.skill.latestVersion) return;
    editing = { baseVersion: editing?.baseVersion ?? shown.version, originals: editing?.originals ?? shown.files,
      note: editing?.note ?? '', selectedPath: file.path,
      files: workingFiles.map((other) => other.path === file.path ? file : other) };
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
        'originals' in value && Array.isArray(value.originals) &&
        'baseVersion' in value && typeof value.baseVersion === 'number' &&
        'note' in value && typeof value.note === 'string' && 'selectedPath' in value && typeof value.selectedPath === 'string');
      if (editing) {
        openFile(editing.selectedPath);
        if (editing.baseVersion !== shown.version) compareDraft(shown);
      }
    }
  }

  onMount(() => {
    void perform(load);
    return () => {
      lifetime.abort();
      if (editing) drafts.put(draftKey, $state.snapshot(editing));
    };
  });

  // Each path whose content differs, in path order. Text is compared line by line; a binary file only shows that it changed. When
  // both versions hold the file and every line matches, only its line endings changed.
  function fileChanges(before: SkillFile[], after: SkillFile[]): FileChange[] {
    const byPath = (files: SkillFile[]) => new Map(files.map((file) => [file.path, file]));
    const old = byPath(before);
    const next = byPath(after);
    return [...new Set([...old.keys(), ...next.keys()])].sort().flatMap((filePath): FileChange[] => {
      const sides = [old.get(filePath), next.get(filePath)];
      if (JSON.stringify(sides[0]) === JSON.stringify(sides[1])) return [];
      const texts = sides.map((file) => file === undefined ? '' : 'text' in file ? file.text : undefined);
      if (texts.includes(undefined)) return [{ path: filePath, lines: 'binary' }];
      const lines = lineDiff(texts[0]!, texts[1]!);
      const endings = !sides.includes(undefined) && lines?.every((line) => line.kind === 'same');
      return [{ path: filePath, lines: endings ? 'endings' : lines }];
    });
  }

  function compare(after: SkillVersionFiles) {
    void perform(async () => {
      comparison = { before: await readStore<SkillVersionFiles>(`${path}/versions/${after.version - 1}`, lifetime.signal), after };
    });
  }

  function compareVersionNumber(targetVersion: number) {
    void perform(async () => {
      const [before, after] = await Promise.all([
        readStore<SkillVersionFiles>(`${path}/versions/${targetVersion - 1}`, lifetime.signal),
        targetVersion === shown?.version
          ? Promise.resolve(shown)
          : readStore<SkillVersionFiles>(`${path}/versions/${targetVersion}`, lifetime.signal),
      ]);
      comparison = { before, after };
    });
  }

  // An edit starts from the latest version, whichever version is shown, and names it as the base of the save.
  function edit(latest: number) {
    if (busy) return;
    if (activeDraft) { activeLayer = 'edit'; return; }
    confirmingDelete = false;
    conflict = false;
    void perform(async () => {
      await show(latest);
      if (lifetime.signal.aborted || !shown) return;
      editing ??= { baseVersion: latest, originals: shown.files, files: shown.files, selectedPath: inspectedFile, note: '' };
      activeLayer = 'edit';
    });
  }

  // The reviewed save target can advance; the draft's original revision and line endings do not.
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
        saved = (await sendStore<SkillSaved>(`${path}/versions`, 'POST', { baseVersion, files, ...(note ? { note } : {}) },
          lifetime.signal, ctx))!;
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

  // Reloads, so that a version saved elsewhere meanwhile shows up and can be compared. Discarding a draft does the same.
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
      detail = (await sendStore<SkillDetail>(`${path}/${action}`, 'POST', undefined, lifetime.signal))!;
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

  // Delete stays in place while the confirmation shows, so focus returns to it.
  function cancelDelete() {
    confirmingDelete = false;
    deleteButton!.focus();
  }

  // The name goes into the copy's SKILL.md, so it's checked against the skill-name rule before it's sent. The server checks it too:
  // its 400 means the same.
  function duplicate(event: SubmitEvent) {
    event.preventDefault();
    const name = copyName;
    void perform(() => trackAction('ui.action.capability.skill_duplicate', {
      'ui.component': 'SkillDetail', 'capability.kind': 'skill', 'capability.action': 'duplicate', 'skill.id': id,
    }, async () => {
      const nameInvalid = fieldMessage({ field: 'name', code: 'NAME_INVALID' });
      if (name.length > 64 || !skillName.test(name)) {
        alert = nameInvalid;
        return;
      }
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

{#snippet changes(before: SkillFile[], after: SkillFile[])}
  {#each fileChanges(before, after) as change (change.path)}
    <div class="change">
      <h4>{change.path}</h4>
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
  {/each}
{/snippet}

<svelte:window onkeydown={(event) => { if (event.key === 'Escape') focused = false; }} />

<div class="plate-shell">
  {#if detail && shown && !conflict}
    <div class="layer-tabs" role="tablist" aria-label="Skill inspection layers" use:tabKeys={(index) => chooseLayer(layerOrder[index]!)}>
      {#each layerOrder as layer}
        <button type="button" role="tab" class="layer-tab" id={`${uid}-tab-${layer}`}
          aria-controls={activeLayer === layer ? `${uid}-panel-${layer}` : undefined}
          aria-selected={activeLayer === layer} tabindex={activeLayer === layer ? 0 : -1}
          onclick={() => chooseLayer(layer)}>
          {layers[layer]}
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
            <select disabled={busy} onchange={(event) => {
              const picked = versions[event.currentTarget.selectedIndex]!.version;
              void perform(() => show(picked));
            }}>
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
            {#if detail.references.defaultLoadouts === 0}
              <button class="danger-action" type="button" disabled={busy} aria-expanded={confirmingDelete} bind:this={deleteButton}
                onclick={() => (confirmingDelete = !confirmingDelete)}>Delete</button>
            {/if}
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

      {#if editing && activeLayer === 'edit'}
        {@const draft = editing}
        <div class="group" role="tabpanel" id={`${uid}-panel-edit`} aria-label="Edit">
          <h3>{`Edit ${skill.name}`}</h3>
          {#if conflict}
            <div class="conflict">
              <p>{`Changes from v${version.version} to your draft:`}</p>
              {@render changes(version.files, draft.files)}
              <div class="controls">
                <button class="primary" type="button" disabled={busy}
                  onclick={() => save(draft.files, draft.note)}>{`Save on top of v${version.version}`}</button>
                <button type="button" disabled={busy} onclick={() => (conflict = false)}>Keep editing</button>
                <button type="button" disabled={busy} onclick={cancelEdit}>Discard draft</button>
              </div>
            </div>
          {:else}
            <SkillEditor files={draft.files} originals={draft.originals} note={draft.note} saving={busy}
              submitLabel={draft.baseVersion === version.version ? 'Save' : `Review against v${version.version}`}
              onsave={save}
              onbuffer={(files, note, originals) => { if (editing) editing = { ...editing, files, note, originals }; }}
              oncancel={cancelEdit} />
          {/if}
        </div>
      {:else}
        {#if !editing}
        <div class="group toolbar">
          <div class="action-cluster">
            {#if skill.origin === 'owner'}
              {#if detail.references.defaultLoadouts > 0}
                <p class="toolbar-note">It's in a default loadout. Remove it there before deleting.</p>
              {:else}
                <p class="toolbar-note">Not referenced by a default loadout.</p>
              {/if}
            {:else}
              <p class="toolbar-note">Built-in skills are read-only. Duplicate one to change it.</p>
            {/if}
          </div>
          <form class="duplicate-form" onsubmit={duplicate}>
            <label><span>Name for the copy</span><input bind:value={copyName} required maxlength="64" autocomplete="off" spellcheck="false" /></label>
            <button type="submit" disabled={busy}>Duplicate</button>
          </form>
          {#if skill.origin === 'owner' && detail.references.defaultLoadouts === 0 && confirmingDelete}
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
          {@const base = editing.baseVersion}
          <div class="group controls">
            <button type="button" disabled={busy} onclick={() => void perform(() => show(skill.latestVersion))}>Return to draft</button>
            <span class="muted">{`Based on v${base}`}</span>
          </div>
        {/if}
        {#if activeLayer === 'plate'}
          <div class="plate-body" role="tabpanel" id={`${uid}-panel-plate`} aria-labelledby={`${uid}-tab-plate`}>
            <div class="doc-col">
              <div class="yaml-card">
                <div class="yaml-bar">
                  <h3>Frontmatter</h3>
                  <span class="yaml-badge" data-numeric>{`YAML · v${version.version}`}</span>
                </div>
                <dl class="frontmatter">
                  <dt>Name</dt><dd class="mono-val">{version.frontmatter.name}</dd>
                  <dt>Description</dt><dd>{version.frontmatter.description}</dd>
                  {#if version.frontmatter.license !== undefined}<dt>License</dt><dd>{version.frontmatter.license}</dd>{/if}
                  {#if version.frontmatter.compatibility !== undefined}<dt>Compatibility</dt><dd>{version.frontmatter.compatibility}</dd>{/if}
                  {#each Object.entries(version.frontmatter.metadata ?? {}) as [key, value] (key)}<dt>{`Metadata: ${key}`}</dt><dd>{value}</dd>{/each}
                  {#if version.frontmatter.allowedTools !== undefined}
                    <dt>Allowed tools</dt>
                    <dd class="mono-val">{version.frontmatter.allowedTools}<span class="muted advisory-note">Advisory: only a role's BYOC loadout grants tools.</span></dd>
                  {/if}
                </dl>
              </div>

              <div class="playbook-section">
                <div class="section-line">
                  <h3>SKILL.md</h3>
                  <span class="muted" data-numeric>{formatBytes(bundle.skillMdBytes)}</span>
                </div>
                <div class="callout-grid">
                  {#key version}<div class="skill-body" use:playbook={version}></div>{/key}
                  <aside class="callouts" aria-label="Playbook anatomy notes">
                    {#each anatomy.callouts as note (note.figure)}
                      <div class="callout-note">
                        <strong class="callout-head"><span class="callout-fig">{note.figure}</span>{` · ${note.title}`}</strong>
                        <p>{note.detail}</p>
                      </div>
                    {/each}
                  </aside>
                </div>
              </div>

              {#if comparison}
                <div class="comparison">
                  <div class="section-line">
                    <h3>{`Changes from v${comparison.before.version} to v${comparison.after.version}`}</h3>
                    <button type="button" class="quiet-action" onclick={() => (comparison = undefined)}>Hide diff</button>
                  </div>
                  {@render changes(comparison.before.files, comparison.after.files)}
                </div>
              {/if}
            </div>

            <aside class="side-col" aria-label="Bundle quality control and provenance">
              <div class="qc-ticket" class:flagged={hiddenCount > 0}>
                <div class="qc-banner">
                  <h3>Security &amp; QC</h3>
                  <span class="qc-stamp">{hiddenCount > 0 ? 'INSPECT' : 'PASSED'}</span>
                </div>
                <div class="qc-body">
                  <div class="qc-scan">
                    {#if hiddenCount > 0}
                      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2L14 13H2L8 2.2zM8 6.4v3M8 11.2h.01" /></svg>
                      <span>{`${hiddenCharactersLabel(hiddenCount)} found — inspect before pinning.`}</span>
                    {:else}
                      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 4.8" /></svg>
                      <span>0 hidden Unicode characters detected.</span>
                    {/if}
                  </div>
                  <div class="meter-block">
                    <div class="meter-label">
                      <span>File slots</span>
                      <strong class="mono-val" data-numeric>{`${bundle.fileCount} / ${skillBudgetLimits.files}`}</strong>
                    </div>
                    <div class="seg-bar" aria-hidden="true">
                      {#each meterBlocks as block (block)}
                        <span class:filled={block < bundle.fileSegments}></span>
                      {/each}
                    </div>
                  </div>
                  <div class="meter-block">
                    <div class="meter-label">
                      <span>Bundle weight</span>
                      <strong class="mono-val" data-numeric>{`${formatBytes(bundle.totalBytes)} / 5 MiB`}</strong>
                    </div>
                    <div class="seg-bar" aria-hidden="true">
                      {#each meterBlocks as block (block)}
                        <span class:filled={block < bundle.sizeSegments}></span>
                      {/each}
                    </div>
                  </div>
                  {#if shownSummary}
                    <div class="qc-hash mono-val" title={shownSummary.contentHash}>
                      {`sha256: ${shortHash(shownSummary.contentHash)}`}
                    </div>
                  {/if}
                </div>
              </div>

              <div class="spec-ledger">
                <section class="ledger-section">
                  <h3>BYOC Delivery Path</h3>
                  <div class="mini-pipe" aria-label="Skill version to loadout pin to BYOC container">
                    <span class="pipe-node">{`SQLite v${version.version}`}</span>
                    <svg class="pipe-arrow" aria-hidden="true" viewBox="0 0 12 12"><path d="M3 6h6M6.5 3.2L9.3 6L6.5 8.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
                    <span class="pipe-node">Loadout pin</span>
                    <svg class="pipe-arrow" aria-hidden="true" viewBox="0 0 12 12"><path d="M3 6h6M6.5 3.2L9.3 6L6.5 8.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
                    <span class="pipe-node pipe-container">Container</span>
                  </div>
                  <p class="rail-note">
                    {#if detail.references.defaultLoadouts > 0}
                      {`Pinned in ${detail.references.defaultLoadouts} default ${detail.references.defaultLoadouts === 1 ? 'loadout' : 'loadouts'}. Mounted read-only at /loadout/skills on BYOC runs; never committed to git.`}
                    {:else}
                      Not yet pinned in a default loadout. Assign it to a role in Settings to mount it on BYOC runs.
                    {/if}
                  </p>
                </section>

                <section class="ledger-section">
                  <div class="section-line">
                    <h3>Files</h3>
                    <span class="muted" data-numeric>{`${bundle.fileCount} ${bundle.fileCount === 1 ? 'file' : 'files'}`}</span>
                  </div>
                  <div class="files-columns">
                    <ul class="files">{#each bundle.entries as file (file.path)}<li>{file.path}</li>{/each}</ul>
                    <ul class="file-sizes" aria-hidden="true">{#each bundle.entries as file (file.path)}<li data-numeric>{formatBytes(file.bytes)}</li>{/each}</ul>
                  </div>
                </section>

                <section class="ledger-section">
                  <div class="history-head">
                    <h3>History</h3>
                    {#if version.version > 1}
                      <button type="button" disabled={busy} onclick={() => compare(version)}>{`Compare v${version.version - 1} → v${version.version}`}</button>
                    {/if}
                  </div>
                  <ol class="history">
                    {#each versions as entry (entry.version)}
                      <li class:current-rev={entry.version === version.version}>
                        <strong class="mono-val" data-numeric>{`v${entry.version}`}</strong>
                        <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
                        {#if entry.note}<span class="rev-note">{`“${entry.note}”`}</span>{/if}
                        {#if entry.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(entry.hiddenCharacters)}</span>{/if}
                      </li>
                    {/each}
                  </ol>
                </section>
              </div>
            </aside>
          </div>
        {:else if activeLayer === 'history'}
          <div class="layer-panel" role="tabpanel" id={`${uid}-panel-history`} aria-labelledby={`${uid}-tab-history`}>
            <div class="history-head">
              <h3>Revision ledger &amp; line-by-line diffs</h3>
              {#if version.version > 1}
                <button type="button" class="primary" disabled={busy} onclick={() => compare(version)}>{`Compare v${version.version - 1} → v${version.version}`}</button>
              {/if}
            </div>
            <ol class="history expanded-history">
              {#each versions as entry (entry.version)}
                <li class:current-rev={entry.version === version.version}>
                  <strong class="mono-val" data-numeric>{`v${entry.version}`}</strong>
                  <span class="chip">{entry.author === 'release' ? (entry.sourceRelease ? `release ${entry.sourceRelease}` : 'release') : 'owner'}</span>
                  <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
                  <span class="mono-val muted">{shortHash(entry.contentHash)}</span>
                  {#if entry.note}<span class="rev-note">{`“${entry.note}”`}</span>{/if}
                  {#if entry.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(entry.hiddenCharacters)}</span>{/if}
                  <div class="rev-actions">
                    {#if entry.version !== version.version}
                      <button type="button" disabled={busy} onclick={() => void perform(() => show(entry.version))}>{`Open v${entry.version}`}</button>
                    {/if}
                    {#if entry.version > 1}
                      <button type="button" disabled={busy} onclick={() => compareVersionNumber(entry.version)}>{`Diff v${entry.version - 1} → v${entry.version}`}</button>
                    {/if}
                  </div>
                </li>
              {/each}
            </ol>
            {#if comparison}
              <div class="comparison">
                <h3>{`Changes from v${comparison.before.version} to v${comparison.after.version}`}</h3>
                {@render changes(comparison.before.files, comparison.after.files)}
              </div>
            {:else if versions.length === 1}
              <p class="muted">Only v1 exists so far. Save an edit to create v2 and unlock version diffs.</p>
            {:else}
              <p class="muted">Select any revision's diff action above to compare text, binary, and line-ending changes.</p>
            {/if}
          </div>
        {:else if activeLayer === 'references'}
          <div class="layer-panel" role="tabpanel" id={`${uid}-panel-references`} aria-labelledby={`${uid}-tab-references`}>
            <h3>Local references</h3>
            {#each references as ref}
              <div class="section-line">
                <code>{ref.from}</code>
                {#if workingFiles.some((file) => file.path === ref.path)}
                  <button type="button" class="quiet-action" onclick={() => openFile(ref.path)}>{ref.path}</button>
                {:else}<span class="muted">Not found: {ref.path}</span>{/if}
              </div>
            {:else}<p>No local Markdown links in this bundle.</p>{/each}
          </div>
        {:else if activeLayer === 'inspection'}
          <div class="layer-panel" role="tabpanel" id={`${uid}-panel-inspection`} aria-labelledby={`${uid}-tab-inspection`}>
            <div class="section-line">
              <h3>{activeDraft ? 'Draft' : `Version ${version.version}`} inspection</h3>
              <button type="button" disabled={inspectionState === 'running'} onclick={() => { inspectionRevision++; }}>Inspect again</button>
            </div>
            <p class="muted">Local checks only. The server validates the bundle on save. Scripts never run here.</p>
            {#each ['Size', 'Frontmatter', 'Paths', 'Encoding', 'Unicode', 'References', 'Complexity'] as check}
              {@const result = inspection.find((item) => item.check === check)}
              <div class="check" class:pending={!result && inspectionState === 'running'}>
                <strong>{check}</strong>
                {#if result}
                  <span data-state={result.state}>{result.state}</span>
                  <span>{result.summary} {result.paths.join(', ')}</span>
                {:else}<span>{inspectionState === 'running' ? 'Checking…' : 'Not checked'}</span>{/if}
              </div>
            {/each}
            {#if inspectionState === 'failed'}<p role="alert">Inspection unavailable. Retry or check the bundle on save.</p>
            {:else if inspectionState === 'complete'}<p role="status">Inspection complete</p>{/if}
          </div>
        {:else if activeLayer === 'files'}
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
            <div class="files-inspector" bind:clientWidth={explorerWidth}
              style:grid-template-columns={!focused && working.fileCount > 1 && explorerWidth >= 440 ? `${treeWidth}px 8px minmax(0, 1fr)` : undefined}>
              {#if working.fileCount > 1 && !focused}
                <FileTree paths={workingFiles.map((f) => f.path)} selected={selectedFileObj?.path ?? null} {flat} onSelect={openFile} />
                {#if explorerWidth >= 440}
                  <PaneDivider axis="x" label="Bundle tree width" min={148} max={explorerWidth - 248} initial={183}
                    value={treeWidth} onResize={(n) => { treeWidth = n; }} />
                {/if}
              {/if}
              {#if selectedFileObj}
                {@const file = selectedFileObj}
                <div class="file-preview" class:wrap class:larger>
                  {#if openFiles.length > 1}
                    <div class="proof-tabs file-tabs" role="tablist" aria-label="Open bundle files" use:tabKeys={(index) => openFile(openFiles[index]!)}>
                      {#each openFiles as path (path)}
                        <button type="button" role="tab" aria-label={path} title={path} aria-selected={file.path === path}
                          tabindex={file.path === path ? 0 : -1} onclick={() => openFile(path)}>{path}</button>
                      {/each}
                    </div>
                  {/if}
                  <div class="section-line">
                    <h4 class="preview-title">{selectedFileObj.path}</h4>
                    <span class="chip">{'text' in selectedFileObj ? 'UTF-8 text' : 'Binary base64'}</span>
                  </div>
                  <span class="muted">{formatBytes(working.entries.find((entry) => entry.path === file.path)!.bytes)}</span>
                  {#if 'text' in file && skill.origin === 'owner' && shown.version === skill.latestVersion}
                    {#key file.path}
                      <textarea class="code-frame" rows="17" wrap={wrap ? 'soft' : 'off'} spellcheck="false" aria-label={`Edit ${file.path}`} value={asLf(file.text)}
                        disabled={busy} oninput={(event) => updateFile({
                          path: file.path, text: skillMdText(activeDraft?.originals ?? version.files, file.path, event.currentTarget.value),
                        })}></textarea>
                    {/key}
                    {#if originalFile && 'text' in originalFile}
                      <button type="button" class="quiet-action" disabled={busy || file.text === originalFile.text}
                        onclick={() => updateFile(originalFile!)}>Revert file</button>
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
        {:else}
          <div class="layer-panel" role="tabpanel" id={`${uid}-panel-raw`} aria-labelledby={`${uid}-tab-raw`}>
            <div class="section-line">
              <h3>{`Raw SKILL.md · v${version.version}`}</h3>
              <span class="muted" data-numeric>{`${formatBytes(bundle.skillMdBytes)} of 256 KiB limit`}</span>
            </div>
            <pre class="code-frame">{rawSkillMd}</pre>
          </div>
        {/if}
      {/if}
    {/if}
  </section>
</div>

<style>
  .plate-shell { display: grid; grid-template-rows: auto 1fr; min-inline-size: 0; }
  .layer-tabs {
    display: flex;
    flex-wrap: nowrap;
    align-items: flex-end;
    gap: var(--space-1);
    padding-inline-start: var(--space-3);
    overflow-x: auto;
    scrollbar-width: none;
  }
  .layer-tab {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--control);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--line);
    border-block-end: 0;
    border-radius: var(--radius) var(--radius) 0 0;
    background: var(--chrome);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 650;
    white-space: nowrap;
    transition: background-color var(--motion), color var(--motion), border-color var(--motion);
  }
  .layer-tab:hover { background: var(--selection); color: var(--action-hover); }
  .layer-tab[aria-selected='true'],
  .layer-tab.static-active {
    position: relative;
    z-index: 2;
    margin-block-end: -1.5px;
    padding-block-end: calc(var(--space-2) + 2px);
    border: 1.5px solid var(--action);
    border-block-end: 2px solid var(--surface);
    background: var(--surface);
    color: var(--action-hover);
  }
  .tab-count {
    padding: 0 6px;
    border-radius: 99px;
    background: var(--selection);
    color: var(--action-hover);
    font-family: var(--mono);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .skill {
    position: relative;
    z-index: 1;
    border: 1.5px solid var(--action);
    border-radius: var(--radius);
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .skill-head {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
    padding: var(--space-3) var(--space-5);
    background: var(--surface);
  }
  .skill-head::after {
    content: '';
    position: absolute;
    inset-block-end: 0;
    inset-inline: var(--space-5);
    block-size: 1px;
    background: var(--line);
  }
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
  h4 { margin: var(--space-4) 0 var(--space-2); font: var(--text-body)/1.4 var(--mono); font-weight: 650; }
  .toolbar {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-4);
    border-block-end: 0;
    background: var(--surface);
  }
  .toolbar::after {
    content: '';
    position: absolute;
    inset-block-end: 0;
    inset-inline: var(--space-5);
    block-size: 1px;
    background: var(--line);
  }
  .action-cluster { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .toolbar-note { margin: 0; color: var(--muted); font-size: var(--text-label); }
  .duplicate-form { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-inline-start: auto; }
  .duplicate-form label { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .duplicate-form input { inline-size: 13rem; }
  .confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    flex-basis: 100%;
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    background: var(--danger-surface);
  }
  .confirm p { margin: 0; color: var(--danger); font-weight: 650; }
  .confirm-delete { border-color: var(--danger); background: var(--danger); color: var(--surface); }
  .confirm-delete:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 88%, var(--ink)); }
  .conflict { display: grid; gap: var(--space-3); }
  .conflict p { margin: 0; }
  .controls { display: flex; flex-wrap: wrap; gap: var(--space-2); }

  /* Two-column Annotated Spec Plate */
  .plate-body { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(260px, .78fr); min-inline-size: 0; }
  .doc-col { display: grid; align-content: start; gap: var(--space-5); padding: var(--space-5); border-inline-end: 1px solid var(--line); min-inline-size: 0; }
  .side-col { display: grid; align-content: start; gap: var(--space-4); padding: var(--space-4); background: var(--canvas); min-inline-size: 0; }
  .yaml-card { border: 1px solid color-mix(in srgb, var(--action) 26%, var(--line)); border-radius: var(--radius); background: var(--canvas); overflow: hidden; }
  .yaml-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-4);
    background: var(--chrome);
    border-block-end: 1px solid var(--line);
  }
  .yaml-bar h3 { font-family: var(--mono); color: var(--action-hover); }
  .yaml-badge { font-family: var(--mono); font-size: var(--text-label); font-weight: 700; color: var(--action); }
  .frontmatter { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0; padding: var(--space-3) var(--space-4); }
  .frontmatter dt { color: var(--muted); font-family: var(--mono); font-size: var(--text-label); font-weight: 650; }
  .frontmatter dd { margin: 0; font-size: var(--text-body); }
  .mono-val { font-family: var(--mono); }
  .advisory-note { display: block; margin-block-start: 2px; font-family: var(--font-ui); font-size: var(--text-label); }
  .playbook-section { display: grid; gap: var(--space-3); min-inline-size: 0; }
  .section-line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .callout-grid { display: grid; grid-template-columns: minmax(0, 1fr) 196px; gap: var(--space-4); align-items: start; }
  .skill-body {
    min-inline-size: 0;
    padding: var(--space-4) var(--space-5);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-roomy);
    line-height: 1.55;
  }
  .skill-body :global(:first-child) { margin-block-start: 0; }
  .skill-body :global(:last-child) { margin-block-end: 0; }
  .skill-body :global(h1) {
    margin: 0 0 var(--space-3);
    padding-block-end: var(--space-2);
    border-block-end: 1px solid var(--line);
    font-size: var(--text-section);
    font-weight: 700;
    color: var(--action-hover);
  }
  .skill-body :global(h2) {
    margin: var(--space-4) 0 var(--space-2);
    font-size: var(--text-roomy);
    font-weight: 700;
    color: var(--ink);
  }
  .skill-body :global(h3) {
    margin: var(--space-3) 0 var(--space-1);
    font-size: var(--text-body);
    font-weight: 700;
    color: var(--ink);
  }
  .skill-body :global(code) {
    padding: 0 4px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    font-family: var(--mono);
    font-size: var(--text-label);
  }
  .callouts { display: grid; gap: var(--space-3); padding-block-start: var(--space-2); }
  .callout-note {
    position: relative;
    display: grid;
    gap: 2px;
    padding: var(--space-3);
    border: 1px solid color-mix(in srgb, var(--action) 42%, var(--line));
    border-radius: var(--radius);
    background: var(--selection);
  }
  .callout-note::before {
    content: '';
    position: absolute;
    inset-inline-start: -13px;
    inset-block-start: 16px;
    inline-size: 12px;
    block-size: 1.5px;
    background: var(--action);
  }
  .callout-head { font-size: var(--text-body); color: var(--ink); line-height: 1.3; }
  .callout-fig { font-family: var(--mono); font-size: var(--text-label); font-weight: 700; color: var(--action-hover); }
  .callout-note p { margin: 0; color: var(--muted); font-size: var(--text-label); line-height: 1.35; }

  /* Security & QC Rubber-Stamp Ticket */
  .qc-ticket { border: 1.5px solid var(--green-mark); border-radius: var(--radius); background: var(--surface); overflow: hidden; }
  .qc-ticket.flagged { border-color: var(--amber-mark); }
  .qc-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    background: var(--green-fill);
    color: var(--green-ink);
    border-block-end: 1px dashed color-mix(in srgb, var(--green-mark) 45%, transparent);
  }
  .qc-ticket.flagged .qc-banner {
    background: var(--amber-fill);
    color: var(--amber-ink);
    border-block-end-color: color-mix(in srgb, var(--amber-mark) 50%, transparent);
  }
  .qc-stamp {
    padding: 1px 7px;
    border: 2px solid currentColor;
    border-radius: var(--radius);
    font-family: var(--mono);
    font-size: var(--text-label);
    font-weight: 700;
    letter-spacing: .06em;
    transform: rotate(-2deg);
  }
  .qc-body { display: grid; gap: var(--space-3); padding: var(--space-4); }
  .qc-scan { display: flex; align-items: flex-start; gap: var(--space-2); font-size: var(--text-label); font-weight: 600; color: var(--green-ink); }
  .qc-ticket.flagged .qc-scan { color: var(--amber-ink); }
  .qc-scan svg { flex: none; inline-size: 16px; block-size: 16px; margin-block-start: 1px; }
  .meter-block { display: grid; gap: var(--space-1); }
  .meter-label { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); font-size: var(--text-label); color: var(--muted); }
  .meter-label strong { color: var(--ink); }
  .seg-bar { display: grid; grid-template-columns: repeat(12, 1fr); gap: 3px; }
  .seg-bar span { block-size: 8px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .seg-bar span.filled { border-color: var(--action); background: var(--action); }
  .qc-hash { padding: var(--space-1) var(--space-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); color: var(--muted); font-size: var(--text-label); }

  /* Shared Ruled Specification Sheet */
  .spec-ledger { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); overflow: hidden; }
  .ledger-section { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-start: 1px solid var(--line); }
  .ledger-section:first-child { border-block-start: 0; }
  .mini-pipe { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); font-family: var(--mono); font-size: var(--text-label); font-weight: 700; }
  .pipe-node { padding: 3px 7px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); color: var(--ink); }
  .pipe-node.pipe-container { border-color: var(--action); background: var(--action); color: var(--surface); }
  .pipe-arrow { inline-size: 12px; block-size: 12px; color: var(--action); }
  .rail-note { margin: 0; color: var(--muted); font-size: var(--text-label); line-height: 1.4; }
  .files-columns { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 var(--space-3); }
  .files, .file-sizes, .history { margin: 0; padding: 0; list-style: none; }
  .files li, .file-sizes li {
    padding-block: var(--space-1);
    border-block-start: 1px dotted var(--line);
    font-family: var(--mono);
    font-size: var(--text-label);
  }
  .files li:first-child, .file-sizes li:first-child { border-block-start: 0; }
  .file-sizes li { color: var(--muted); text-align: end; white-space: nowrap; }
  .history-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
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

  /* Full-width Acetate Layer Panels (History / Files / Raw) */
  .layer-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); padding: var(--space-5); }
  .expanded-history li { padding: var(--space-3) var(--space-4); border: 1px solid var(--line); border-radius: var(--radius); margin-block-end: var(--space-2); }
  .rev-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-inline-start: auto; }
  .comparison { display: grid; gap: var(--space-3); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }
  .diff { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); font: var(--text-label)/1.5 var(--mono); }
  .diff > * { display: block; min-block-size: 1.5em; padding-inline: .6rem; white-space: pre-wrap; }
  .diff ins { background: var(--selection); text-decoration: none; }
  .diff del { background: var(--danger-surface); color: var(--danger); text-decoration: none; }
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
  .check { display: grid; grid-template-columns: 105px 72px minmax(0, 1fr); gap: var(--space-2); padding: var(--space-3); border-top: 1px solid var(--line); }
  .check [data-state='clear'] { color: var(--green-ink); }
  .check [data-state='error'] { color: var(--red-ink); }
  .check [data-state='review'] { color: var(--amber-ink); }
  .pending span { color: var(--muted); }
  @media (prefers-reduced-motion: no-preference) {
    .pending span { animation: checking 900ms ease-in-out infinite alternate; }
    @keyframes checking { to { opacity: .65; } }
  }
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

  @media (max-width: 1120px) {
    .plate-body { grid-template-columns: 1fr; }
    .doc-col { border-inline-end: 0; border-block-end: 1px solid var(--line); }
  }
  @media (max-width: 820px) {
    .callout-grid, .files-inspector { grid-template-columns: 1fr; }
    .callout-note::before { display: none; }
  }
  @media (max-width: 560px) {
    .layer-tabs {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--space-1);
      padding-inline-start: 0;
      margin-block-end: var(--space-2);
      overflow: visible;
    }
    .layer-tab,
    .layer-tab[aria-selected='true'] {
      justify-content: space-between;
      margin-block-end: 0;
      padding-block-end: var(--space-2);
      border: 1px solid var(--line);
      border-radius: var(--radius);
    }
    .layer-tab[aria-selected='true'] { border: 1.5px solid var(--action); background: var(--selection); }
    .skill-head, .group, .doc-col, .side-col, .layer-panel { padding-inline: var(--space-4); }
    .skill-head::after, .toolbar::after { inset-inline: var(--space-4); }
    .duplicate-form { margin-inline-start: 0; }
    .duplicate-form label { flex-wrap: wrap; }
  }
  @media (prefers-reduced-motion: reduce) {
    .layer-tab { transition: none; }
    .qc-stamp { transform: none; }
  }
</style>

