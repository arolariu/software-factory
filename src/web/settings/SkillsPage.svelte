<script lang="ts">
  import { onMount } from 'svelte';
  import type { SkillDetail as Detail, SkillFile, SkillPage, SkillRow, SkillSaved } from '../../shared/api/capability-schemas.js';
  import { type PortalReadError, problemCode, problemFields } from '../portal-read.js';
  import {
    fieldMessage, hiddenCharactersLabel, pickSkillFiles, readSelection, readStore, selectionProblem, sendStore, toSkillFiles,
    type PickedFile,
  } from './capability-client.js';
  import SkillDetail from './SkillDetail.svelte';
  import SkillEditor from './SkillEditor.svelte';

  interface Conflict { skill: SkillRow; files: SkillFile[]; note: string }

  const template = '---\nname: \ndescription: \n---\n\n';
  const problems: Record<string, string> = {
    AUTH_REQUIRED: 'Signed out. Use Setup and settings to sign in.',
    ACCESS_DENIED: 'Only the instance owner can manage skills.',
    INVALID_SKILL: 'The skill wasn\'t saved. Fix these problems, then try again.',
    SKILL_CHANGED: 'That skill changed while you were uploading. Upload again to add your version.',
  };
  const lifetime = new AbortController();
  let archived = $state(false);
  let skills = $state<SkillRow[]>([]);
  let loaded = $state(false);
  let nextCursor = $state<string | null>(null);
  let selected = $state<string>();
  let creating = $state(false);
  let conflict = $state<Conflict>();
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);
  // The files of the latest write: a field problem points into them by index.
  let sent: readonly SkillFile[] = [];
  const noted = (note: string) => note ? { note } : {};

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

  async function load(cursor?: string) {
    const query = new URLSearchParams({ archived: String(archived) });
    if (cursor) query.set('cursor', cursor);
    const result = await readStore<SkillPage>(`/api/settings/skills?${query}`, lifetime.signal);
    skills = cursor ? [...skills, ...result.items] : result.items;
    nextCursor = result.nextCursor;
    loaded = true;
  }

  onMount(() => {
    void perform(() => load());
    return () => lifetime.abort();
  });

  async function finish({ detail, version, created }: SkillSaved) {
    creating = false;
    status = created ? `Saved ${detail.skill.name} v${version}.`
      : `Nothing changed: ${detail.skill.name} v${version} already has these files.`;
    await load();
  }

  // A taken name can take the files as its next version, but only when the instance owner's own skill holds it. A built-in is
  // read-only, and a reserved built-in name that isn't seeded yet comes without the skill's ID.
  async function offerVersion(existingId: string | undefined, files: SkillFile[], note: string) {
    const holder = existingId === undefined
      ? undefined : await readStore<Detail>(`/api/settings/skills/${encodeURIComponent(existingId)}`, lifetime.signal);
    if (holder?.skill.origin === 'owner') conflict = { skill: holder.skill, files, note };
    else alert = 'A built-in skill has this name. Change the name in SKILL.md, then upload it again.';
  }

  async function create(files: SkillFile[], note: string) {
    sent = files;
    conflict = undefined;
    let saved: SkillSaved;
    try {
      saved = (await sendStore<SkillSaved>('/api/settings/skills', 'POST', { files, ...noted(note) }, lifetime.signal))!;
    } catch (error) {
      if (problemCode(error) !== 'SKILL_NAME_TAKEN') throw error;
      return offerVersion((error as PortalReadError).existingId, files, note);
    }
    await finish(saved);
  }

  function addVersion({ skill, files, note }: Conflict) {
    conflict = undefined;
    void perform(async () => {
      sent = files;
      const body = { baseVersion: skill.latestVersion, files, ...noted(note) };
      await finish((await sendStore<SkillSaved>(`/api/settings/skills/${encodeURIComponent(skill.id)}/versions`, 'POST', body,
        lifetime.signal))!);
    });
  }

  // A selection over the skill limits is refused as the server would refuse it, before any file is read.
  async function upload(picked: PickedFile[]) {
    const limit = selectionProblem(picked);
    if (limit !== undefined) {
      alert = problems['INVALID_SKILL']!;
      fields = [fieldMessage({ field: 'files', code: limit })];
      return;
    }
    await create(toSkillFiles(await readSelection(picked)), '');
  }

  // A single file is the skill's SKILL.md, whatever its name on disk.
  function uploadSkillMd(input: HTMLInputElement) {
    const [file] = input.files!;
    input.value = '';
    void perform(() => upload([{ path: 'SKILL.md', file: file! }]));
  }

  function uploadFolder(input: HTMLInputElement) {
    const picked = pickSkillFiles(input.files!);
    input.value = '';
    void perform(() => upload(picked));
  }

  function back() {
    selected = undefined;
    void perform(() => load());
  }
</script>

{#if selected}
  {#key selected}
    <SkillDetail id={selected} onback={back} onopen={(id) => (selected = id)} />
  {/key}
{:else}
  <section class="sheet skills" aria-labelledby="skills-heading">
    <div class="skills-head">
      <div>
        <h2 class="sheet-title" id="skills-heading">Skills</h2>
        <p class="muted">Instructions agents can load. Every save adds a version, and built-in skills are read-only.</p>
      </div>
      {#if !creating}
        <div class="controls">
          <label class="control-link upload">Upload SKILL.md<input type="file" accept=".md" disabled={busy}
            onchange={(event) => uploadSkillMd(event.currentTarget)} /></label>
          <label class="control-link upload">Upload folder…<input type="file" webkitdirectory multiple disabled={busy}
            onchange={(event) => uploadFolder(event.currentTarget)} /></label>
          <button class="primary" type="button" disabled={busy} onclick={() => (creating = true)}>New skill</button>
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
    {#if conflict}
      {@const current = conflict}
      <div class="notice conflict" role="status">
        <p>{`A skill named ${current.skill.name} already exists.`}</p>
        <div class="controls">
          <button class="primary" type="button" disabled={busy} onclick={() => addVersion(current)}>{`Add as version ${current.skill.latestVersion + 1}`}</button>
          <button type="button" onclick={() => (conflict = undefined)}>Cancel</button>
        </div>
      </div>
    {/if}
    {#if creating}
      <div class="group">
        <h3>New skill</h3>
        <SkillEditor files={[{ path: 'SKILL.md', text: template }]} saving={busy}
          onsave={(files, note) => void perform(() => create(files, note))} oncancel={() => (creating = false)} />
      </div>
    {:else}
      <div class="group">
        <label class="toggle"><input type="checkbox" checked={archived} disabled={busy} onchange={(event) => {
          archived = event.currentTarget.checked;
          void perform(() => load());
        }} /> Archived</label>
      </div>
      <ul class="skill-list">
        {#each skills as skill (skill.id)}
          <li>
            <div class="row-head">
              <button type="button" class="skill-name" onclick={() => (selected = skill.id)}>{skill.name}</button>
              {#if skill.origin === 'builtin'}<span class="chip">built-in</span>{/if}
              <span class="chip">{`v${skill.latestVersion}`}</span>
              {#if skill.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(skill.hiddenCharacters)}</span>{/if}
              <span class="muted updated">Updated <time datetime={skill.updatedAt}>{new Date(skill.updatedAt).toLocaleString()}</time></span>
            </div>
            <p>{skill.description}</p>
          </li>
        {:else}
          {#if loaded}<li class="muted">{archived ? 'No archived skills.' : 'No skills yet.'}</li>{/if}
        {/each}
      </ul>
      {#if nextCursor}
        {@const cursor = nextCursor}
        <div class="group">
          <button type="button" disabled={busy} onclick={() => void perform(() => load(cursor))}>Show more skills</button>
        </div>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .skills { max-inline-size: 60rem; overflow-wrap: anywhere; }
  .skills-head { display: flex; flex-wrap: wrap; align-items: start; justify-content: space-between; gap: .75rem 1rem; padding: 1rem 1.25rem; background: var(--quiet); border-radius: var(--radius) var(--radius) 0 0; }
  .skills-head p { margin: .25rem 0 0; max-inline-size: 60ch; }
  .controls { display: flex; flex-wrap: wrap; gap: .5rem; }
  .upload { position: relative; cursor: pointer; }
  .upload:focus-within { outline: 2px solid var(--link); outline-offset: 3px; }
  .upload input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; pointer-events: none; }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .conflict { display: grid; gap: .5rem; }
  .group { padding: .8rem 1.25rem; border-top: 1px solid var(--line); }
  h3 { margin: 0 0 .6rem; font-size: 1rem; }
  .toggle { display: inline-flex; align-items: center; gap: .4rem; font-weight: 600; }
  .toggle input { min-height: auto; }
  .skill-list { margin: 0; padding: 0; list-style: none; }
  .skill-list li { padding: .65rem 1.25rem; border-top: 1px solid var(--line); }
  .skill-list p { margin: .2rem 0 0; color: var(--muted); }
  .row-head { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .5rem; }
  .skill-name { padding: 0; min-height: auto; border: 0; background: none; color: var(--link); font: 650 1rem/1.4 var(--mono); text-decoration: underline; text-underline-offset: .18em; }
  .skill-name:hover { text-decoration-thickness: 2px; }
  .flag { border-color: var(--question); color: var(--question); background: var(--question-surface); }
  .updated { font-size: .86rem; }
  @media (max-width: 480px) { .skills-head, .group, .skill-list li { padding-inline: .85rem; } }
</style>
