<script lang="ts">
  import { onMount } from 'svelte';
  import type { SkillDetail, SkillFile, SkillSaved, SkillVersionFiles } from '../../shared/api/capability-schemas.js';
  import { skillNamePattern } from '../../shared/api/skill-name.js';
  import { safeMarkdown } from '../markdown.js';
  import { PortalReadError, problemCode, problemFields } from '../portal-read.js';
  import { fieldMessage, hiddenCharactersLabel, readStore, sendStore } from './capability-client.js';
  import { lineDiff, type DiffLine } from './line-diff.js';
  import SkillEditor from './SkillEditor.svelte';

  const { id, onback, onopen }: { id: string; onback: () => void; onopen: (id: string) => void } = $props();

  interface FileChange { path: string; lines: DiffLine[] | null | 'binary' | 'endings' }
  // A draft whose save found a newer version: the files and note it sent, and that latest version. While it's set the editor isn't
  // shown, so the comparison is exactly what saving on top sends. Keep editing mounts the editor again, which reads the draft afresh.
  interface Conflict { latest: SkillVersionFiles; files: SkillFile[]; note: string }

  const problems: Record<string, string> = {
    INVALID_SKILL: 'The skill wasn\'t saved. Fix these problems, then try again.',
    SKILL_IN_USE: 'Remove it from your default loadouts first.',
    SKILL_NAME_TAKEN: 'A skill with this name already exists. Choose another name.',
  };
  const skillName = new RegExp(skillNamePattern);
  const lifetime = new AbortController();
  const uid = $props.id();
  const path = $derived(`/api/settings/skills/${encodeURIComponent(id)}`);
  let detail = $state<SkillDetail>();
  let shown = $state<SkillVersionFiles>();
  let comparison = $state<{ before: SkillVersionFiles; after: SkillVersionFiles }>();
  let editing = $state<{ baseVersion: number; files: SkillFile[]; note: string }>();
  let conflict = $state<Conflict>();
  let confirmingDelete = $state(false);
  let deleteButton = $state<HTMLButtonElement>();
  let copyName = $state('');
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);
  // The files of the latest save: a field problem points into them by index.
  let sent: readonly SkillFile[] = [];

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

  async function show(version: number) {
    shown = await readStore<SkillVersionFiles>(`${path}/versions/${version}`, lifetime.signal);
    comparison = undefined;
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
    void perform(async () => {
      sent = files;
      let saved: SkillSaved;
      try {
        saved = (await sendStore<SkillSaved>(`${path}/versions`, 'POST', { baseVersion, files, ...(note ? { note } : {}) },
          lifetime.signal))!;
      } catch (error) {
        if (problemCode(error) !== 'SKILL_CHANGED') throw error;
        const { skill } = await readStore<SkillDetail>(path, lifetime.signal);
        const latest = await readStore<SkillVersionFiles>(`${path}/versions/${skill.latestVersion}`, lifetime.signal);
        editing = { baseVersion: latest.version, files, note };
        conflict = { latest, files, note };
        alert = `A newer version (v${latest.version}) was saved.`;
        return;
      }
      editing = undefined;
      detail = saved.detail;
      await show(saved.version);
      status = saved.created ? `Saved ${saved.detail.skill.name} v${saved.version}.`
        : `Nothing changed: ${saved.detail.skill.name} v${saved.version} already has these files.`;
    });
  }

  // Reloads, so that a version saved elsewhere meanwhile shows up and can be compared. Discarding a draft does the same.
  function cancelEdit() {
    editing = undefined;
    conflict = undefined;
    void perform(load);
  }

  function setArchived(action: 'archive' | 'restore') {
    void perform(async () => {
      detail = (await sendStore<SkillDetail>(`${path}/${action}`, 'POST', undefined, lifetime.signal))!;
    });
  }

  function remove() {
    confirmingDelete = false;
    void perform(async () => {
      await sendStore(path, 'DELETE', undefined, lifetime.signal);
      onback();
    });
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
    void perform(async () => {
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
    });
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

<section class="sheet skill" aria-labelledby="skill-heading">
  <div class="skill-head">
    <button type="button" class="quiet-action" onclick={onback}>Back to skills</button>
    <div class="title">
      <h2 class="sheet-title" id="skill-heading">{detail?.skill.name ?? 'Skill'}</h2>
      {#if detail?.skill.origin === 'builtin'}<span class="chip">built-in</span>{/if}
      {#if detail?.skill.archived}<span class="chip">archived</span>{/if}
    </div>
  </div>
  {#if status}<p class="notice" role="status">{status}</p>{/if}
  {#if alert}
    <div class="notice" role="alert">
      <p>{alert}</p>
      {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
    </div>
  {/if}
  {#if detail && shown}
    {@const skill = detail.skill}
    {@const version = shown}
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
      {@const versions = detail.versions}
      <div class="group toolbar">
        <label class="version">Version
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
          {#if detail.references.defaultLoadouts > 0}
            <p>It's in a default loadout. Remove it there before deleting.</p>
          {:else}
            <button class="danger-action" type="button" disabled={busy} aria-expanded={confirmingDelete} bind:this={deleteButton}
              onclick={() => (confirmingDelete = !confirmingDelete)}>Delete</button>
            {#if confirmingDelete}
              <div class="confirm" role="group" aria-labelledby={`${uid}-delete`}>
                <p id={`${uid}-delete`}>{`Delete ${skill.name} and all its versions? This can't be undone.`}</p>
                <button class="danger-action" type="button" disabled={busy} onclick={remove}>Delete permanently</button>
                <button type="button" onclick={cancelDelete}>Cancel</button>
              </div>
            {/if}
          {/if}
        {:else}
          <p>Built-in skills are read-only. Duplicate one to change it.</p>
        {/if}
        <form onsubmit={duplicate}>
          <label>Name for the copy <input bind:value={copyName} required maxlength="64" autocomplete="off" spellcheck="false" /></label>
          <button type="submit" disabled={busy}>Duplicate</button>
        </form>
      </div>
      <div class="group">
        <h3>Files</h3>
        <ul class="files">{#each version.files as file (file.path)}<li>{file.path}</li>{/each}</ul>
      </div>
      <div class="group">
        <div class="history-head">
          <h3>History</h3>
          {#if version.version > 1}
            <button type="button" disabled={busy} onclick={() => compare(version)}>{`Compare v${version.version - 1} → v${version.version}`}</button>
          {/if}
        </div>
        <ol class="history">
          {#each versions as entry (entry.version)}
            <li>
              <strong>{`v${entry.version}`}</strong>
              <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
              {#if entry.note}<span>{`“${entry.note}”`}</span>{/if}
              {#if entry.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(entry.hiddenCharacters)}</span>{/if}
            </li>
          {/each}
        </ol>
      </div>
      {#if comparison}
        <div class="group comparison">
          <h3>{`Changes from v${comparison.before.version} to v${comparison.after.version}`}</h3>
          {@render changes(comparison.before.files, comparison.after.files)}
        </div>
      {/if}
      <div class="group">
        <h3>Frontmatter</h3>
        <dl class="frontmatter">
          <dt>Name</dt><dd>{version.frontmatter.name}</dd>
          <dt>Description</dt><dd>{version.frontmatter.description}</dd>
          {#if version.frontmatter.license !== undefined}<dt>License</dt><dd>{version.frontmatter.license}</dd>{/if}
          {#if version.frontmatter.compatibility !== undefined}<dt>Compatibility</dt><dd>{version.frontmatter.compatibility}</dd>{/if}
          {#each Object.entries(version.frontmatter.metadata ?? {}) as [key, value] (key)}<dt>{`Metadata: ${key}`}</dt><dd>{value}</dd>{/each}
          {#if version.frontmatter.allowedTools !== undefined}
            <dt>Allowed tools</dt>
            <dd>{version.frontmatter.allowedTools}<span class="muted">Advisory: only a role's loadout grants tools.</span></dd>
          {/if}
        </dl>
        <h3>SKILL.md</h3>
        <div class="skill-body">{@html safeMarkdown(version.body)}</div>
      </div>
    {/if}
  {/if}
</section>

<style>
  .skill { max-inline-size: 60rem; overflow-wrap: anywhere; }
  .skill-head { display: grid; justify-items: start; gap: .35rem; padding: .8rem 1.25rem 1rem; background: var(--quiet); border-radius: var(--radius) var(--radius) 0 0; }
  .skill-head .quiet-action { padding-inline: 0; }
  .title { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .title h2 { margin: 0; font: var(--text-section)/1.4 var(--mono); font-weight: 700; }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .group { padding: .8rem 1.25rem; border-top: 1px solid var(--line); }
  h3 { margin: 0 0 .5rem; font-size: var(--text-section); }
  h4 { margin: .8rem 0 .3rem; font: var(--text-body)/1.4 var(--mono); font-weight: 650; }
  .toolbar { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; }
  .toolbar p { flex-basis: 100%; margin: 0; color: var(--muted); }
  .confirm { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; flex-basis: 100%; padding: .6rem .8rem; border: 1px solid var(--danger); border-radius: var(--radius); background: var(--danger-surface); }
  .confirm p { color: var(--danger); font-weight: 600; }
  .conflict { display: grid; gap: .4rem; margin-block-end: 1rem; }
  .conflict p { margin: 0; }
  .controls { display: flex; flex-wrap: wrap; gap: .5rem; margin-block-start: .4rem; }
  .version, form label { display: grid; gap: .25rem; color: var(--muted); font-weight: 600; }
  form { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; margin-inline-start: auto; }
  .files, .history { margin: 0; padding: 0; list-style: none; }
  .files li { font-family: var(--mono); padding-block: .2rem; }
  .history-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem; }
  .history li { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .6rem; padding-block: .35rem; border-top: 1px solid var(--line); }
  .history time { color: var(--muted); font-size: var(--text-label); }
  .flag { border-color: var(--question); color: var(--question); background: var(--question-surface); }
  .diff { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); font: var(--text-label)/1.5 var(--mono); }
  .diff > * { display: block; min-block-size: 1.5em; padding-inline: .6rem; white-space: pre-wrap; }
  .diff ins { background: var(--selection); }
  .diff del { background: var(--danger-surface); color: var(--danger); }
  .frontmatter { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .3rem 1rem; margin: 0 0 1rem; }
  .frontmatter dt { color: var(--muted); font-weight: 600; }
  .frontmatter dd { margin: 0; }
  .frontmatter dd span { display: block; font-size: var(--text-label); }
  .skill-body { padding: .65rem .9rem; border: 1px solid var(--line); border-radius: var(--radius); }
  @media (max-width: 480px) { .skill-head, .group { padding-inline: .85rem; } }
</style>
