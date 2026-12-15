<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type { SkillDetail, SkillFile, SkillSaved, SkillVersionFiles } from '../../shared/api/capability-schemas.js';
  import { skillNamePattern } from '../../shared/api/skill-name.js';
  import { safeMarkdown } from '../markdown.js';
  import { PortalReadError, problemCode, problemFields } from '../portal-read.js';
  import { trackAction } from '../telemetry/actions.js';
  import { fieldMessage, hiddenCharactersLabel, readStore, sendStore } from './capability-client.js';
  import { lineDiff, type DiffLine } from './line-diff.js';
  import SkillEditor from './SkillEditor.svelte';
  import {
    analyzeSkillMarkdown,
    formatBytes,
    shortHash,
    skillBudgetLimits,
    summarizeBundle,
  } from './skills-infographic.js';

  const { id, onback, onopen }: { id: string; onback: () => void; onopen: (id: string) => void } = $props();

  type AcetateLayer = 'plate' | 'history' | 'files' | 'raw';
  interface FileChange { path: string; lines: DiffLine[] | null | 'binary' | 'endings' }
  // A draft whose save found a newer version: the files and note it sent, and that latest version. While it's set the editor isn't
  // shown, so the comparison is exactly what saving on top sends. Keep editing mounts the editor again, which reads the draft afresh.
  interface Conflict { latest: SkillVersionFiles; files: SkillFile[]; note: string }

  const problems: Record<string, string> = {
    INVALID_SKILL: 'The skill wasn\'t saved. Fix these problems, then try again.',
    SKILL_IN_USE: 'Remove it from your default loadouts first.',
    SKILL_NAME_TAKEN: 'A skill with this name already exists. Choose another name.',
  };
  const meterBlocks = Array.from({ length: skillBudgetLimits.meterSegments }, (_, index) => index);
  const layerOrder: readonly AcetateLayer[] = ['plate', 'history', 'files', 'raw'];
  const skillName = new RegExp(skillNamePattern);
  const lifetime = new AbortController();
  const uid = $props.id();
  const path = $derived(`/api/settings/skills/${encodeURIComponent(id)}`);
  let detail = $state<SkillDetail>();
  let shown = $state<SkillVersionFiles>();
  let comparison = $state<{ before: SkillVersionFiles; after: SkillVersionFiles }>();
  let editing = $state<{ baseVersion: number; files: SkillFile[]; note: string }>();
  let conflict = $state<Conflict>();
  let activeLayer = $state<AcetateLayer>('plate');
  let inspectedFile = $state<string>('SKILL.md');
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
  const selectedFileObj = $derived(shown?.files.find((entry) => entry.path === inspectedFile) ?? shown?.files[0]);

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

  async function show(version: number, traceContext?: Context) {
    shown = await readStore<SkillVersionFiles>(`${path}/versions/${version}`, lifetime.signal, traceContext);
    comparison = undefined;
    inspectedFile = 'SKILL.md';
  }

  async function load() {
    detail = await readStore<SkillDetail>(path, lifetime.signal);
    await show(detail.skill.latestVersion);
  }

  onMount(() => {
    void perform(load);
    return () => lifetime.abort();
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
    confirmingDelete = false;
    conflict = undefined;
    void perform(async () => {
      const { files } = await readStore<SkillVersionFiles>(`${path}/versions/${latest}`, lifetime.signal);
      editing = { baseVersion: latest, files, note: '' };
    });
  }

  // A save based on an older version keeps its draft, now based on the latest version, and compares the two. The draft can then be
  // saved on top as it is, edited further or discarded.
  function save(baseVersion: number, files: SkillFile[], note: string) {
    conflict = undefined;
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
        const { skill } = await readStore<SkillDetail>(path, lifetime.signal, ctx);
        const latest = await readStore<SkillVersionFiles>(`${path}/versions/${skill.latestVersion}`, lifetime.signal, ctx);
        editing = { baseVersion: latest.version, files, note };
        conflict = { latest, files, note };
        alert = `A newer version (v${latest.version}) was saved.`;
        return;
      }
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
    editing = undefined;
    conflict = undefined;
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

  function handleLayerKeydown(event: KeyboardEvent, current: AcetateLayer) {
    const index = layerOrder.indexOf(current);
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % layerOrder.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + layerOrder.length) % layerOrder.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = layerOrder.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const next = layerOrder[nextIndex]!;
    activeLayer = next;
    const button = (event.currentTarget as HTMLElement)
      .closest('[role="tablist"]')
      ?.querySelector<HTMLButtonElement>(`#${uid}-tab-${next}`);
    button?.focus();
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

<div class="plate-shell">
  {#if detail && shown && !editing}
    <div class="layer-tabs" role="tablist" aria-label="Skill inspection layers">
      <button
        type="button"
        role="tab"
        id={`${uid}-tab-plate`}
        class="layer-tab"
        aria-selected={activeLayer === 'plate'}
        aria-controls={`${uid}-panel-plate`}
        tabindex={activeLayer === 'plate' ? 0 : -1}
        onclick={() => (activeLayer = 'plate')}
        onkeydown={(event) => handleLayerKeydown(event, 'plate')}
      >
        <span>Annotated Plate</span>
      </button>
      <button
        type="button"
        role="tab"
        id={`${uid}-tab-history`}
        class="layer-tab"
        aria-selected={activeLayer === 'history'}
        aria-controls={`${uid}-panel-history`}
        tabindex={activeLayer === 'history' ? 0 : -1}
        onclick={() => (activeLayer = 'history')}
        onkeydown={(event) => handleLayerKeydown(event, 'history')}
      >
        <span>History &amp; Diffs</span>
        <span class="tab-count" data-numeric>{detail.versions.length}</span>
      </button>
      <button
        type="button"
        role="tab"
        id={`${uid}-tab-files`}
        class="layer-tab"
        aria-selected={activeLayer === 'files'}
        aria-controls={`${uid}-panel-files`}
        tabindex={activeLayer === 'files' ? 0 : -1}
        onclick={() => (activeLayer = 'files')}
        onkeydown={(event) => handleLayerKeydown(event, 'files')}
      >
        <span>Mounted Files</span>
        <span class="tab-count" data-numeric>{shown.files.length}</span>
      </button>
      <button
        type="button"
        role="tab"
        id={`${uid}-tab-raw`}
        class="layer-tab"
        aria-selected={activeLayer === 'raw'}
        aria-controls={`${uid}-panel-raw`}
        tabindex={activeLayer === 'raw' ? 0 : -1}
        onclick={() => (activeLayer = 'raw')}
        onkeydown={(event) => handleLayerKeydown(event, 'raw')}
      >
        <span>Raw SKILL.md</span>
      </button>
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

      {#if editing}
        {@const base = editing.baseVersion}
        <div class="group">
          <h3>{`Edit ${skill.name}`}</h3>
          {#if conflict}
            {@const draft = conflict}
            <div class="conflict">
              <p>{`Changes from v${draft.latest.version} to your draft:`}</p>
              {@render changes(draft.latest.files, draft.files)}
              <div class="controls">
                <button class="primary" type="button" disabled={busy}
                  onclick={() => save(draft.latest.version, draft.files, draft.note)}>{`Save on top of v${draft.latest.version}`}</button>
                <button type="button" disabled={busy} onclick={() => (conflict = undefined)}>Keep editing</button>
                <button type="button" disabled={busy} onclick={cancelEdit}>Discard draft</button>
              </div>
            </div>
          {:else}
            <SkillEditor files={editing.files} note={editing.note} saving={busy} onsave={(files, note) => save(base, files, note)}
              oncancel={cancelEdit} />
          {/if}
        </div>
      {:else}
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
                  <div class="skill-body">{@html safeMarkdown(version.body)}</div>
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
        {:else if activeLayer === 'files'}
          <div class="layer-panel" role="tabpanel" id={`${uid}-panel-files`} aria-labelledby={`${uid}-tab-files`}>
            <div class="files-overview">
              <div class="section-line">
                <h3>{`Mounted bundle composition (${bundle.fileCount} / ${skillBudgetLimits.files} files · ${formatBytes(bundle.totalBytes)})`}</h3>
                <span class="muted" data-numeric>{`UTF-8 text ${bundle.textPct}% · Binary ${bundle.binaryPct}%`}</span>
              </div>
              <div class="mix-bar" aria-hidden="true">
                {#if bundle.textPct > 0}<span class="mix-text" style={`inline-size: ${bundle.textPct}%`}></span>{/if}
                {#if bundle.binaryPct > 0}<span class="mix-bin" style={`inline-size: ${bundle.binaryPct}%`}></span>{/if}
              </div>
            </div>
            <div class="files-inspector">
              <ul class="file-manifest">
                {#each bundle.entries as entry (entry.path)}
                  <li>
                    <button
                      type="button"
                      class="manifest-btn"
                      class:selected={selectedFileObj?.path === entry.path}
                      onclick={() => (inspectedFile = entry.path)}
                    >
                      <span class="mono-val manifest-path">{entry.path}</span>
                      <span class="chip">{entry.encoding === 'text' ? 'UTF-8' : 'base64'}</span>
                      <span class="manifest-size" data-numeric>{formatBytes(entry.bytes)}</span>
                      <span class="share-track" aria-hidden="true"><span style={`inline-size: ${entry.sharePct}%`}></span></span>
                    </button>
                  </li>
                {/each}
              </ul>
              {#if selectedFileObj}
                <div class="file-preview">
                  <div class="section-line">
                    <h4 class="preview-title">{selectedFileObj.path}</h4>
                    <span class="chip">{'text' in selectedFileObj ? 'UTF-8 text' : 'Binary base64'}</span>
                  </div>
                  {#if 'text' in selectedFileObj}
                    <pre class="code-frame">{selectedFileObj.text}</pre>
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
  .layer-panel { display: grid; gap: var(--space-4); padding: var(--space-5); }
  .expanded-history li { padding: var(--space-3) var(--space-4); border: 1px solid var(--line); border-radius: var(--radius); margin-block-end: var(--space-2); }
  .rev-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-inline-start: auto; }
  .comparison { display: grid; gap: var(--space-3); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }
  .diff { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); font: var(--text-label)/1.5 var(--mono); }
  .diff > * { display: block; min-block-size: 1.5em; padding-inline: .6rem; white-space: pre-wrap; }
  .diff ins { background: var(--selection); text-decoration: none; }
  .diff del { background: var(--danger-surface); color: var(--danger); text-decoration: none; }
  .files-overview { display: grid; gap: var(--space-2); }
  .mix-bar { display: flex; block-size: 10px; border: 1px solid var(--line); border-radius: 99px; background: var(--quiet); overflow: hidden; }
  .mix-text { background: var(--action); }
  .mix-bin { background: var(--blue-mark); }
  .files-inspector { display: grid; grid-template-columns: minmax(240px, .9fr) minmax(0, 1.3fr); gap: var(--space-4); align-items: start; }
  .file-manifest { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .manifest-btn {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: var(--space-1) var(--space-2);
    inline-size: 100%;
    padding: var(--space-2) var(--space-3);
    text-align: start;
    font-weight: 500;
  }
  .manifest-btn.selected { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .manifest-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-label); font-weight: 650; }
  .manifest-size { color: var(--muted); font-size: var(--text-label); }
  .share-track { grid-column: 1 / -1; block-size: 4px; border-radius: 99px; background: var(--quiet); overflow: hidden; }
  .share-track span { display: block; block-size: 100%; background: var(--action); }
  .file-preview { display: grid; gap: var(--space-2); min-inline-size: 0; }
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

