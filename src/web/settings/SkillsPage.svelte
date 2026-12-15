<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type { SkillDetail as Detail, SkillFile, SkillPage, SkillRow, SkillSaved } from '../../shared/api/capability-schemas.js';
  import { type PortalReadError, problemCode, problemFields } from '../portal-read.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import { pageTitles } from '../shell/routes.js';
  import { trackAction } from '../telemetry/actions.js';
  import {
    fieldMessage, hiddenCharactersLabel, pickSkillFiles, readSelection, readStore, selectionProblem, sendStore, toSkillFiles,
    type PickedFile,
  } from './capability-client.js';
  import SkillDetail from './SkillDetail.svelte';
  import SkillEditor from './SkillEditor.svelte';
  import { summarizeStore } from './skills-infographic.js';

  interface Conflict { skill: SkillRow; files: SkillFile[]; note: string }
  type OriginFilter = 'all' | 'builtin' | 'owner';

  const template = '---\nname: \ndescription: \n---\n\n';
  const problems: Record<string, string> = {
    AUTH_REQUIRED: 'Signed out. Use Settings to sign in.',
    ACCESS_DENIED: 'Only the instance owner can manage skills.',
    INVALID_SKILL: 'The skill wasn\'t saved. Fix these problems, then try again.',
    SKILL_CHANGED: 'That skill changed while you were uploading. Upload again to add your version.',
  };
  const crewRoles = [
    {
      skillName: 'factory-planner',
      role: 'Planner',
      summary: 'Splits the parent issue into 1–6 scoped pieces with acceptance checks and dependencies.',
      tools: 'get_run_context · submit_plan',
    },
    {
      skillName: 'factory-implementer',
      role: 'Implementer',
      summary: 'Builds one approved piece in a single PR, makes checks pass, and addresses review findings.',
      tools: 'get_run_context · report_progress',
    },
    {
      skillName: 'factory-reviewer',
      role: 'Reviewer',
      summary: 'Verifies each PR against scope and checks, submitting structured findings without editing code.',
      tools: 'get_run_context · submit_review',
    },
  ] as const;

  const lifetime = new AbortController();
  let archived = $state(false);
  let originFilter = $state<OriginFilter>('all');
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

  const store = $derived(summarizeStore(skills));
  const visibleSkills = $derived(
    originFilter === 'all' ? skills : skills.filter((entry) => entry.origin === originFilter),
  );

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

  async function load(cursor?: string, traceContext?: Context) {
    const query = new URLSearchParams({ archived: String(archived) });
    if (cursor) query.set('cursor', cursor);
    const result = await readStore<SkillPage>(`/api/settings/skills?${query}`, lifetime.signal, traceContext);
    skills = cursor ? [...skills, ...result.items] : result.items;
    nextCursor = result.nextCursor;
    loaded = true;
  }

  onMount(() => {
    void perform(() => load());
    return () => lifetime.abort();
  });

  async function finish({ detail, version, created }: SkillSaved, traceContext?: Context) {
    creating = false;
    status = created ? `Saved ${detail.skill.name} v${version}.`
      : `Nothing changed: ${detail.skill.name} v${version} already has these files.`;
    await load(undefined, traceContext);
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
      saved = (await trackAction('ui.action.capability.skill_create', {
        'ui.component': 'SkillsPage', 'capability.kind': 'skill', 'capability.action': 'create',
      }, () => sendStore<SkillSaved>('/api/settings/skills', 'POST', { files, ...noted(note) }, lifetime.signal)))!;
    } catch (error) {
      if (problemCode(error) !== 'SKILL_NAME_TAKEN') throw error;
      return offerVersion((error as PortalReadError).existingId, files, note);
    }
    await finish(saved);
  }

  function addVersion({ skill, files, note }: Conflict) {
    conflict = undefined;
    void perform(() => trackAction('ui.action.capability.skill_edit', {
      'ui.component': 'SkillsPage', 'capability.kind': 'skill', 'capability.action': 'edit', 'skill.id': skill.id,
    }, async (ctx) => {
      sent = files;
      const body = { baseVersion: skill.latestVersion, files, ...noted(note) };
      await finish((await sendStore<SkillSaved>(`/api/settings/skills/${encodeURIComponent(skill.id)}/versions`, 'POST', body,
        lifetime.signal, ctx))!, ctx);
    }));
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
    selected = undefined;
    void perform(() => upload([{ path: 'SKILL.md', file: file! }]));
  }

  function uploadFolder(input: HTMLInputElement) {
    const picked = pickSkillFiles(input.files!);
    input.value = '';
    selected = undefined;
    void perform(() => upload(picked));
  }

  function selectSkill(id: string) {
    creating = false;
    selected = id;
  }

  function startNewSkill() {
    selected = undefined;
    creating = true;
  }

  function back() {
    selected = undefined;
    void perform(() => load());
  }
</script>

<div class="skills-page">
  <PageHeader title={pageTitles.skills} context="Versioned playbooks mounted read-only at /loadout/skills on BYOC runs. Every save adds a version, and built-in skills are read-only.">
    {#snippet actions()}
      {#if !creating}
        <label class="control-link upload">Upload SKILL.md<input type="file" accept=".md" disabled={busy}
          onchange={(event) => uploadSkillMd(event.currentTarget)} /></label>
        <label class="control-link upload">Upload folder…<input type="file" webkitdirectory multiple disabled={busy}
          onchange={(event) => uploadFolder(event.currentTarget)} /></label>
        <button class="primary" type="button" disabled={busy} onclick={startNewSkill}>New skill</button>
      {/if}
    {/snippet}
  </PageHeader>

  <section class="sheet blueprint" aria-label="Exploded anatomy of a Software Factory skill bundle">
    <header class="bp-top">
      <div class="bp-title">
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h11v9h-11zM5.5 3.5v9M8.5 6.5h2.5M8.5 9.5h2.5" /></svg>
        <span>Exploded anatomy of a Software Factory skill bundle</span>
      </div>
      <div class="bp-vitals" data-numeric>
        <span class="bp-stat">{`${store.total} ${archived ? 'archived' : 'active'}`}</span>
        <span class="bp-stat">{`${store.builtIn} built-in`}</span>
        <span class="bp-stat">{`${store.owner} custom`}</span>
        {#if store.flagged > 0}
          <span class="bp-flag">{`${store.flagged} hidden-char ${store.flagged === 1 ? 'alert' : 'alerts'}`}</span>
        {/if}
      </div>
    </header>
    <ol class="bp-grid">
      <li class="bp-stage">
        <div class="stage-head">
          <span class="stage-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="14" height="14" rx="2" /><path d="M6.5 7.5h7M6.5 10.5h4.5M6.5 13.5h3" /></svg>
          </span>
          <h3><span class="stage-num" data-numeric>01</span> Frontmatter</h3>
        </div>
        <p>YAML identity stamp: slug, description, compatibility, metadata, and advisory <code>allowed-tools</code>.</p>
      </li>
      <li class="bp-stage">
        <div class="stage-head">
          <span class="stage-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h12M4 10h12M4 14h7" /><circle cx="15" cy="14" r="2.2" /></svg>
          </span>
          <h3><span class="stage-num" data-numeric>02</span> Playbook body</h3>
        </div>
        <p>Markdown instructions with ordered steps, output format rules, and explicit <strong>Never</strong> guardrails.</p>
      </li>
      <li class="bp-stage">
        <div class="stage-head">
          <span class="stage-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6h5l1.6 1.8h8.4v7.7a1.5 1.5 0 01-1.5 1.5H4a1.5 1.5 0 01-1.5-1.5z" /><path d="M7.5 12.2l1.8 1.8 3.6-3.6" /></svg>
          </span>
          <h3><span class="stage-num" data-numeric>03</span> Assets &amp; Unicode QC</h3>
        </div>
        <p>Up to 100 files / 5 MiB (<code>SKILL.md</code> ≤ 256 KiB). Every UTF-8 file is scanned for hidden characters.</p>
      </li>
      <li class="bp-stage">
        <div class="stage-head">
          <span class="stage-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="15" height="11" rx="2" /><path d="M6.5 10h7M10 7.2v5.6" /></svg>
          </span>
          <h3><span class="stage-num" data-numeric>04</span> BYOC loadout mount</h3>
        </div>
        <p>Every save records a SHA-256 version mounted read-only at <code>/loadout/skills</code> inside runner containers — never committed to repositories.</p>
      </li>
    </ol>
  </section>

  {#if !selected}
    {#if status}<p class="sheet notice" role="status">{status}</p>{/if}
    {#if alert}
      <div class="sheet notice" role="alert">
        <p>{alert}</p>
        {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
      </div>
    {/if}
    {#if conflict}
      {@const current = conflict}
      <div class="sheet notice conflict" role="status">
        <p>{`A skill named ${current.skill.name} already exists.`}</p>
        <div class="controls">
          <button class="primary" type="button" disabled={busy} onclick={() => addVersion(current)}>{`Add as version ${current.skill.latestVersion + 1}`}</button>
          <button type="button" onclick={() => (conflict = undefined)}>Cancel</button>
        </div>
      </div>
    {/if}
  {/if}

  <div class="manual">
    <aside class="binder" aria-label="Skill manual index">
      <div class="binder-controls">
        <div class="origin-pills" role="group" aria-label="Filter skills by origin">
          <button type="button" class="pill-filter" class:active={originFilter === 'all'} aria-pressed={originFilter === 'all'}
            onclick={() => (originFilter = 'all')}>{`All (${store.total})`}</button>
          <button type="button" class="pill-filter" class:active={originFilter === 'builtin'} aria-pressed={originFilter === 'builtin'}
            onclick={() => (originFilter = 'builtin')}>{`Built-in (${store.builtIn})`}</button>
          <button type="button" class="pill-filter" class:active={originFilter === 'owner'} aria-pressed={originFilter === 'owner'}
            onclick={() => (originFilter = 'owner')}>{`Custom (${store.owner})`}</button>
        </div>
        <label class="toggle"><input type="checkbox" checked={archived} disabled={busy} onchange={(event) => {
          archived = event.currentTarget.checked;
          selected = undefined;
          creating = false;
          void perform(() => load());
        }} /> Archived</label>
      </div>

      <ul class="skill-list">
        {#each visibleSkills as skill (skill.id)}
          <li class="notch-tab" class:active={selected === skill.id} class:flagged={skill.hiddenCharacters > 0}>
            <span class="punch" aria-hidden="true"></span>
            <div class="tab-content">
              <div class="row-head">
                <button type="button" class="skill-name" onclick={() => selectSkill(skill.id)}>{skill.name}</button>
                {#if skill.origin === 'builtin'}<span class="chip origin-builtin">built-in</span>{/if}
                <span class="chip">{`v${skill.latestVersion}`}</span>
                {#if skill.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(skill.hiddenCharacters)}</span>{/if}
              </div>
              <p class="tab-desc">{skill.description}</p>
              <span class="muted updated">Updated <time datetime={skill.updatedAt}>{new Date(skill.updatedAt).toLocaleString()}</time></span>
            </div>
          </li>
        {:else}
          {#if loaded}
            <li class="empty-tab muted">
              {#if skills.length > 0 && originFilter !== 'all'}
                No skills match this filter.
              {:else}
                {archived ? 'No archived skills.' : 'No skills yet.'}
              {/if}
            </li>
          {/if}
        {/each}
      </ul>

      {#if nextCursor}
        {@const cursor = nextCursor}
        <div class="more-wrap">
          <button type="button" disabled={busy} onclick={() => void perform(() => load(cursor))}>Show more skills</button>
        </div>
      {/if}
    </aside>

    <div class="plate-workspace">
      {#if selected}
        {#key selected}
          <SkillDetail id={selected} onback={back} onopen={(id) => (selected = id)} />
        {/key}
      {:else if creating}
        <div class="draft-shell">
          <div class="draft-tabs" aria-hidden="true">
            <span class="draft-tab">New skill draft</span>
          </div>
          <section class="sheet draft-plate roomy">
            <div class="draft-head">
              <h3>New skill</h3>
              <span class="muted">Describe a skill for Copilot to draft, or author SKILL.md directly.</span>
            </div>
            <div class="draft-body">
              <SkillEditor files={[{ path: 'SKILL.md', text: template }]} saving={busy} allowGeneration
                onsave={(files, note) => void perform(() => create(files, note))} oncancel={() => (creating = false)} />
            </div>
          </section>
        </div>
      {:else}
        <div class="guide-shell">
          <div class="draft-tabs" aria-hidden="true">
            <span class="draft-tab">Playbook field guide</span>
          </div>
          <section class="sheet guide-plate" aria-label="Skills field guide">
            <div class="guide-head">
              <div>
                <h3>Select any binder tab to open its annotated plate</h3>
                <p class="muted">Inspect validated YAML frontmatter, parsed playbook callouts, companion file budgets, and version diffs in place.</p>
              </div>
              <button type="button" class="primary" disabled={busy} onclick={startNewSkill}>Draft a custom skill</button>
            </div>

            <div class="guide-body">
              <div class="guide-main">
                <div class="crew-block">
                  <h3>Built-in Crew Playbooks</h3>
                  <div class="crew-grid">
                    {#each crewRoles as entry (entry.skillName)}
                      {@const match = skills.find((item) => item.name === entry.skillName)}
                      <div class="crew-item">
                        <div class="crew-top">
                          <strong>{entry.role}</strong>
                          <span class="mono-val">{entry.skillName}</span>
                        </div>
                        <p>{entry.summary}</p>
                        <div class="crew-foot">
                          <span class="mono-val muted">{entry.tools}</span>
                          {#if match}
                            <button type="button" class="quiet-action open-link" onclick={() => selectSkill(match.id)}>Inspect plate</button>
                          {/if}
                        </div>
                      </div>
                    {/each}
                  </div>
                </div>

                <div class="intake-block">
                  <h3>Three ways to add a custom playbook</h3>
                  <div class="intake-grid">
                    <div class="intake-item">
                      <strong>Write or draft with Copilot AI</strong>
                      <p>Open New skill to describe a rule in plain language, review the validated proposal, and undo anytime before saving.</p>
                    </div>
                    <div class="intake-item">
                      <strong>Upload a single SKILL.md</strong>
                      <p>Any <code>.md</code> file becomes <code>SKILL.md</code> (up to 256 KiB). Matching an existing custom name offers to add the next version.</p>
                    </div>
                    <div class="intake-item">
                      <strong>Upload a multi-file folder</strong>
                      <p>Bundle checklists, scripts, and templates (up to 100 files / 5 MiB). <code>.git</code> and OS clutter are dropped before reading.</p>
                    </div>
                  </div>
                </div>
              </div>

              <aside class="guide-side" aria-label="Store quality control and BYOC boundary">
                <div class="qc-ticket" class:flagged={store.flagged > 0}>
                  <div class="qc-banner">
                    <h3>Store QC status</h3>
                    <span class="qc-stamp">{store.flagged > 0 ? 'INSPECT' : 'PASSED'}</span>
                  </div>
                  <div class="qc-body">
                    <p class="qc-copy">
                      {#if store.flagged > 0}
                        {`${store.flagged} ${store.flagged === 1 ? 'skill carries' : 'skills carry'} hidden Unicode characters. Open flagged tabs before pinning.`}
                      {:else}
                        All loaded skills pass hidden-character inspection. Every new version is hashed and scanned on save.
                      {/if}
                    </p>
                    <dl class="limits-dl">
                      <dt>SKILL.md max</dt><dd class="mono-val" data-numeric>256 KiB</dd>
                      <dt>Bundle max</dt><dd class="mono-val" data-numeric>100 files · 5 MiB</dd>
                      <dt>History</dt><dd>Immutable per save</dd>
                    </dl>
                  </div>
                </div>

                <div class="byoc-box">
                  <h3>Runtime delivery boundary</h3>
                  <div class="byoc-lanes">
                    <div class="lane lane-on">
                      <strong>BYOC Runner</strong>
                      <span>Mounts pinned skill folders read-only at <code>/loadout/skills</code> inside each runner container.</span>
                    </div>
                    <div class="lane lane-off">
                      <strong>GitHub &amp; Factory runtimes</strong>
                      <span>Neither runtime loads your saved skills into issue runs; no skill files are committed to target repos.</span>
                    </div>
                  </div>
                </div>
              </aside>
            </div>
          </section>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .skills-page { display: grid; gap: var(--space-4); min-inline-size: 0; }
  .controls { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .upload { position: relative; cursor: pointer; }
  .upload:focus-within { outline: 2px solid var(--link); outline-offset: 3px; }
  .upload input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; pointer-events: none; }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .conflict { display: grid; gap: var(--space-2); }

  /* Exploded 4-Stage Bundle Blueprint */
  .blueprint { overflow: hidden; }
  .bp-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
    padding: var(--space-2) var(--space-4);
    background: var(--action);
    color: var(--surface);
  }
  .bp-title {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-label);
    font-weight: 700;
    letter-spacing: .04em;
    text-transform: uppercase;
  }
  .bp-title svg { inline-size: 15px; block-size: 15px; flex: none; }
  .bp-vitals { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-family: var(--mono); font-size: var(--text-label); }
  .bp-stat { padding: 1px 7px; border-radius: var(--radius); background: color-mix(in srgb, var(--surface) 16%, transparent); }
  .bp-flag { padding: 1px 7px; border-radius: var(--radius); background: var(--amber-fill); color: var(--amber-ink); font-weight: 700; }
  .bp-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    margin: 0;
    padding: 0;
    list-style: none;
    background: radial-gradient(color-mix(in srgb, var(--action) 14%, transparent) 1px, transparent 1px) 0 0 / 16px 16px var(--surface);
  }
  .bp-stage {
    display: grid;
    align-content: start;
    gap: var(--space-2);
    padding: var(--space-4);
    border-inline-end: 1px dashed var(--line);
  }
  .bp-stage:last-child { border-inline-end: 0; }
  .stage-head { display: flex; align-items: center; gap: var(--space-2); }
  .stage-icon {
    display: grid;
    place-items: center;
    inline-size: 28px;
    block-size: 28px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--chrome);
    color: var(--action);
    flex: none;
  }
  .stage-icon svg { inline-size: 16px; block-size: 16px; }
  .bp-stage h3 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.25; }
  .stage-num { font-family: var(--mono); font-size: var(--text-label); color: var(--action); margin-inline-end: 3px; }
  .bp-stage p { margin: 0; color: var(--muted); font-size: var(--text-label); line-height: 1.4; }
  .bp-stage code { font-family: var(--mono); color: var(--ink); }

  /* Two-Column Die-Cut Playbook Manual */
  .manual { display: grid; grid-template-columns: minmax(276px, 324px) minmax(0, 1fr); align-items: start; min-inline-size: 0; }
  .binder { display: grid; gap: var(--space-2); padding-block-start: var(--space-2); z-index: 2; min-inline-size: 0; }
  .binder-controls {
    display: grid;
    gap: var(--space-2);
    padding-inline-end: var(--space-3);
    margin-block-end: var(--space-1);
  }
  .origin-pills { display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .pill-filter {
    min-height: var(--target);
    padding: 2px var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 650;
  }
  .pill-filter.active { border-color: var(--action); background: var(--action); color: var(--surface); }
  .toggle { display: inline-flex; align-items: center; gap: var(--space-2); font-size: var(--text-label); font-weight: 650; color: var(--ink); }
  .toggle input { min-height: auto; }
  .skill-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .notch-tab {
    position: relative;
    display: grid;
    grid-template-columns: 14px minmax(0, 1fr);
    align-items: start;
    gap: var(--space-2);
    margin-inline-start: var(--space-3);
    padding: var(--space-3) var(--space-4) var(--space-3) var(--space-3);
    border: 1px solid var(--line);
    border-inline-end: 0;
    border-radius: var(--radius) 0 0 var(--radius);
    background: var(--chrome);
    transition: background-color var(--motion), margin-inline-start var(--motion);
  }
  .notch-tab:hover { background: var(--selection); }
  .notch-tab.flagged:not(.active) { border-color: color-mix(in srgb, var(--amber-mark) 55%, var(--line)); }
  .notch-tab.active {
    z-index: 3;
    margin-inline-start: 0;
    margin-inline-end: -2px;
    border: 1.5px solid var(--action);
    border-inline-end: 3px solid var(--surface);
    background: var(--surface);
  }
  .punch {
    margin-block-start: 5px;
    inline-size: 9px;
    block-size: 9px;
    border: 1.5px solid var(--stroke);
    border-radius: 99px;
    background: var(--canvas);
  }
  .notch-tab.active .punch { border-color: var(--action); background: var(--selection); }
  .tab-content { display: grid; gap: 3px; min-inline-size: 0; }
  .row-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); }
  .skill-name {
    position: static;
    padding: 0;
    min-height: auto;
    border: 0;
    background: none;
    color: var(--ink);
    font: var(--text-body)/1.35 var(--mono);
    font-weight: 700;
    text-align: start;
    overflow-wrap: anywhere;
  }
  .skill-name::after {
    content: '';
    position: absolute;
    inset: 0;
  }
  .notch-tab:hover .skill-name,
  .notch-tab.active .skill-name { color: var(--action-hover); }
  .skill-name:hover { background: none; }
  .origin-builtin { background: var(--blue-fill); border-color: color-mix(in srgb, var(--blue-mark) 35%, var(--line)); color: var(--blue-ink); }
  .tab-desc {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    margin: 0;
    color: var(--muted);
    font-size: var(--text-label);
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .updated { font-size: var(--text-label); }
  .flag { border-color: var(--question); color: var(--question); background: var(--question-surface); }
  .empty-tab {
    margin-inline-end: var(--space-3);
    padding: var(--space-4);
    border: 1px dashed var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-body);
  }
  .more-wrap { padding-inline-end: var(--space-3); }

  /* Right Plate Workspace (Field Guide & New Skill Draft) */
  .plate-workspace { min-inline-size: 0; }
  .draft-shell, .guide-shell { display: grid; grid-template-rows: auto 1fr; min-inline-size: 0; }
  .draft-tabs { display: flex; padding-inline-start: var(--space-3); }
  .draft-tab {
    position: relative;
    z-index: 2;
    margin-block-end: -1.5px;
    padding: var(--space-2) var(--space-4) calc(var(--space-2) + 2px);
    border: 1.5px solid var(--action);
    border-block-end: 2px solid var(--surface);
    border-radius: var(--radius) var(--radius) 0 0;
    background: var(--surface);
    color: var(--action-hover);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .draft-plate, .guide-plate {
    position: relative;
    z-index: 1;
    border: 1.5px solid var(--action);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .draft-head, .guide-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3) var(--space-4);
    padding: var(--space-4) var(--space-5);
    background: var(--quiet);
    border-block-end: 1px solid var(--line);
  }
  .draft-head h3, .guide-head h3 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .guide-head p { margin: var(--space-1) 0 0; font-size: var(--text-body); }
  .draft-body { padding: var(--space-5); }
  .guide-body { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(240px, .75fr); min-inline-size: 0; }
  .guide-main { display: grid; align-content: start; gap: var(--space-5); padding: var(--space-5); border-inline-end: 1px solid var(--line); min-inline-size: 0; }
  .guide-side { display: grid; align-content: start; gap: var(--space-4); padding: var(--space-4); background: var(--canvas); min-inline-size: 0; }
  .crew-block, .intake-block { display: grid; gap: var(--space-2); }
  .crew-block h3, .intake-block h3 { margin: 0; font-size: var(--text-section); }
  .crew-grid, .intake-grid { display: grid; border-block-start: 1px solid var(--line); }
  .crew-item, .intake-item {
    display: grid;
    gap: var(--space-1);
    padding: var(--space-3) 0;
    border-block-end: 1px solid var(--line);
  }
  .crew-item:last-child, .intake-item:last-child { border-block-end: 0; padding-block-end: 0; }
  .crew-top { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-2); }
  .crew-item p, .intake-item p { margin: 0; color: var(--muted); font-size: var(--text-label); line-height: 1.45; }
  .intake-item code { font-family: var(--mono); color: var(--ink); }
  .crew-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); margin-block-start: var(--space-1); font-size: var(--text-label); }
  .open-link { min-height: var(--target); padding: 0 var(--space-2); font-size: var(--text-label); }
  .mono-val { font-family: var(--mono); font-size: var(--text-label); }

  /* Field Guide QC Ticket & BYOC Boundary */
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
  .qc-banner h3 { margin: 0; font-size: var(--text-section); }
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
  .qc-copy { margin: 0; font-size: var(--text-label); line-height: 1.45; color: var(--ink); }
  .limits-dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-1) var(--space-3); margin: 0; font-size: var(--text-label); }
  .limits-dl dt { color: var(--muted); font-weight: 600; }
  .limits-dl dd { margin: 0; color: var(--ink); font-weight: 600; }
  .byoc-box { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
  .byoc-box h3 { margin: 0; font-size: var(--text-section); }
  .byoc-lanes { display: grid; gap: var(--space-2); }
  .lane { display: grid; gap: 2px; padding: var(--space-3); border-radius: var(--radius); font-size: var(--text-label); }
  .lane-on { border: 1px solid color-mix(in srgb, var(--action) 40%, var(--line)); background: var(--selection); color: var(--action-hover); }
  .lane-off { border: 1px dashed var(--stroke); background: var(--quiet); color: var(--muted); }

  @media (max-width: 1200px) {
    .bp-stage { padding: var(--space-3); }
    .manual { grid-template-columns: minmax(224px, 248px) minmax(0, 1fr); }
  }
  @media (max-width: 1120px) {
    .guide-body { grid-template-columns: 1fr; }
    .guide-main { border-inline-end: 0; border-block-end: 1px solid var(--line); }
  }
  @media (max-width: 860px) {
    .bp-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .bp-stage { border-block-end: 1px dashed var(--line); }
    .bp-stage:nth-child(2n) { border-inline-end: 0; }
    .bp-stage:nth-last-child(-n + 2) { border-block-end: 0; }
    .manual { grid-template-columns: 1fr; gap: var(--space-4); }
    .binder-controls, .more-wrap { padding-inline-end: 0; }
    .notch-tab, .notch-tab.active {
      margin-inline: 0;
      border-inline-end: 1.5px solid var(--line);
      border-radius: var(--radius);
    }
    .notch-tab.active { border-color: var(--action); }
    .empty-tab { margin-inline-end: 0; }
  }
  @media (max-width: 560px) {
    .bp-grid { grid-template-columns: 1fr; }
    .bp-stage { border-inline-end: 0; border-block-end: 1px dashed var(--line); }
    .bp-stage:last-child { border-block-end: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .notch-tab { transition: none; }
    .qc-stamp { transform: none; }
  }
</style>

