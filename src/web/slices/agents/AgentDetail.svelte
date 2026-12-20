<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import { lineDiff, type DiffLine } from '../../../shared/core/line-diff.js';
  import { agentNameRegex, type AgentPhase } from '../../../shared/slices/agents/format.js';
  import type { AgentDetail, AgentSaved, AgentVersionContent } from '../../../shared/slices/agents/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { PortalReadError, problemCode, problemFields, readStore, sendStore } from '../../shell/http/client.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { hiddenCharactersLabel } from '../../shell/ui/units.js';
  import AgentEditor, { AgentBuffer } from './AgentEditor.svelte';
  import AgentSource from './AgentSource.svelte';
  import { downloadTextFile, fieldMessage } from './api.js';
  import { AGENT_PHASE_CHIP_LABELS, AGENTS_API_PATH } from './constants.js';

  const {
    id,
    startEditing = false,
    onback,
    onopen,
    onchanged,
    ondirty,
  }: {
    id: string;
    startEditing?: boolean;
    onback: () => void;
    onopen: (id: string) => void;
    onchanged?: () => void;
    ondirty?: (dirty: boolean) => void;
  } = $props();

  interface Conflict {
    latest: AgentVersionContent;
    agentMd: string;
    note: string;
  }

  const phaseBadge: Record<AgentPhase, string> = AGENT_PHASE_CHIP_LABELS;

  const problems: Record<string, string> = {
    INVALID_AGENT: 'The agent definition was not saved. Fix these problems, then try again.',
    AGENT_NAME_TAKEN: 'An agent with this name already exists. Choose another name.',
    BUILT_IN_READ_ONLY: 'Factory-managed default agents are read-only and cannot be changed or removed.',
  };

  const lifetime = new AbortController();
  const drafts = useShell().drafts;
  const draftKey = $derived(JSON.stringify(['agent', id]));
  const uid = $props.id();
  const path = $derived(`${AGENTS_API_PATH}/${encodeURIComponent(id)}`);
  let detail = $state<AgentDetail>();
  let shown = $state<AgentVersionContent>();
  let comparison = $state<{ before: AgentVersionContent; after: AgentVersionContent }>();
  type AgentDraft = { baseVersion: number; buffer: AgentBuffer };
  let editing = $state<{ baseVersion: number; buffer?: AgentBuffer }>();
  let dirty = false;
  let conflict = $state<Conflict>();
  let confirmingDelete = $state(false);
  let deleteButton = $state<HTMLButtonElement>();
  let copyName = $state('');
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);

  async function perform(action: () => Promise<void>) {
    busy = true;
    status = '';
    alert = '';
    fields = [];
    try {
      await action();
    } catch (error) {
      alert = problems[problemCode(error) ?? ''] ?? 'That action could not be completed. Check your session or try again.';
      fields = problemFields(error).map((field) => fieldMessage(field));
    } finally {
      busy = false;
    }
  }

  async function show(version: number, traceContext?: Context) {
    shown = await readStore<AgentVersionContent>(`${path}/versions/${version}`, lifetime.signal, traceContext);
    comparison = undefined;
  }

  function compareDraft(latest: AgentVersionContent, agentMd: string, note: string) {
    conflict = { latest, agentMd, note };
    fields = [];
    alert = `A newer revision (v${latest.version}) was committed.`;
  }

  async function load(applyStartEditing = false) {
    detail = await readStore<AgentDetail>(path, lifetime.signal);
    await show(detail.agent.latestVersion);
    if (!lifetime.signal.aborted && applyStartEditing && detail.agent.origin === 'owner' && shown) {
      const pending = drafts.read(draftKey, (value): value is AgentDraft =>
        !!value && typeof value === 'object' && 'baseVersion' in value && typeof value.baseVersion === 'number' &&
        'buffer' in value && value.buffer instanceof AgentBuffer);
      if (pending) {
        editing = pending;
        if (pending.baseVersion !== shown.version) compareDraft(shown, pending.buffer.agentMd, pending.buffer.fields.note);
      } else if (startEditing) editing = { baseVersion: shown.version };
    }
  }

  onMount(() => {
    void perform(() => load(true));
    const stop = drafts.watch('Agents', () => !!editing && dirty);
    return () => { stop(); lifetime.abort(); };
  });

  function diffLines(before: string, after: string): DiffLine[] | null {
    return lineDiff(before, after);
  }

  function compare(after: AgentVersionContent) {
    void perform(async () => {
      const before = await readStore<AgentVersionContent>(`${path}/versions/${after.version - 1}`, lifetime.signal);
      comparison = { before, after };
    });
  }

  function edit(latest: number) {
    confirmingDelete = false;
    conflict = undefined;
    void perform(async () => {
      await show(latest);
      editing = { baseVersion: latest };
    });
  }

  function save(baseVersion: number, agentMd: string, note: string) {
    conflict = undefined;
    void perform(() => trackAction('ui.action.capability.agent_edit', {
      'ui.component': 'AgentDetail', 'capability.kind': 'agent', 'capability.action': 'edit', 'agent.id': id,
    }, async (ctx) => {
      let saved: AgentSaved;
      try {
        saved = (await sendStore<AgentSaved>(`${path}/versions`, 'POST', {
          baseVersion,
          agentMd,
          ...(note ? { note } : {}),
        }, lifetime.signal, ctx))!;
      } catch (error) {
        if (problemCode(error) !== 'AGENT_CHANGED') throw error;
        const fresh = await readStore<AgentDetail>(path, lifetime.signal, ctx);
        const latest = await readStore<AgentVersionContent>(`${path}/versions/${fresh.agent.latestVersion}`, lifetime.signal, ctx);
        if (lifetime.signal.aborted) return;
        detail = fresh;
        shown = latest;
        compareDraft(latest, agentMd, note);
        return;
      }
      if (lifetime.signal.aborted) return;
      drafts.drop(draftKey);
      ondirty?.(false);
      editing = undefined;
      detail = saved.detail;
      await show(saved.version, ctx);
      status = saved.created
        ? `Committed ${saved.detail.agent.name} v${saved.version} to ${saved.detail.agent.gitBranch}.`
        : `Nothing changed: ${saved.detail.agent.name} v${saved.version} already matches this definition.`;
      onchanged?.();
    }));
  }

  function cancelEdit() {
    drafts.drop(draftKey);
    ondirty?.(false);
    editing = undefined;
    conflict = undefined;
    void perform(load);
  }

  function remove() {
    confirmingDelete = false;
    void perform(() => trackAction('ui.action.capability.agent_delete', {
      'ui.component': 'AgentDetail', 'capability.kind': 'agent', 'capability.action': 'delete', 'agent.id': id,
    }, async () => {
      await sendStore(path, 'DELETE', undefined, lifetime.signal);
      onchanged?.();
      onback();
    }));
  }

  function cancelDelete() {
    confirmingDelete = false;
    deleteButton?.focus();
  }

  function duplicate(event: SubmitEvent) {
    event.preventDefault();
    const nextName = copyName.trim();
    void perform(() => trackAction('ui.action.capability.agent_duplicate', {
      'ui.component': 'AgentDetail', 'capability.kind': 'agent', 'capability.action': 'duplicate', 'agent.id': id,
    }, async () => {
      const nameInvalid = fieldMessage({ field: 'name', code: 'NAME_INVALID' });
      if (nextName.length > 64 || !agentNameRegex.test(nextName)) {
        alert = nameInvalid;
        return;
      }
      let saved: AgentSaved;
      try {
        saved = (await sendStore<AgentSaved>(`${path}/duplicate`, 'POST', { name: nextName }, lifetime.signal))!;
      } catch (error) {
        if (!(error instanceof PortalReadError) || error.status !== 400) throw error;
        alert = nameInvalid;
        return;
      }
      onchanged?.();
      onopen(saved.detail.agent.id);
    }));
  }
</script>

{#snippet renderDiff(before: string, after: string)}
  {@const lines = diffLines(before, after)}
  {#if lines === null}
    <p class="muted">Too large to compare.</p>
  {:else}
    <div class="diff">
      {#each lines as line, index (index)}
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
{/snippet}

<section class="sheet agent-detail roomy" aria-labelledby="agent-heading">
  <div class="detail-head">
    <button type="button" class="quiet-action" onclick={onback}>← Back to agents</button>
    <div class="title-row">
      <div class="title">
        <h2 class="sheet-title" id="agent-heading">{detail?.agent.name ?? 'Agent'}</h2>
        {#if detail}
          <span class="chip phase">{phaseBadge[detail.agent.phase]}</span>
          <span class="chip" class:custom={detail.agent.origin === 'owner'}>
            {detail.agent.origin === 'builtin' ? 'factory-managed' : 'custom'}
          </span>
          <span class="chip mono">{detail.agent.gitBranch}</span>
          <span class="mono">{detail.agent.gitPath} · v{detail.agent.latestVersion} {detail.agent.gitCommitSha?.slice(0, 7) ?? ''}</span>
        {/if}
      </div>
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
    {@const agent = detail.agent}
    {@const version = shown}
    {#if editing}
      {@const base = editing.baseVersion}
      <div class="group">
        <h3>{`Edit ${agent.name}`}</h3>
        {#if base !== version.version}<span class="chip">{`Draft · base v${base}`}</span>{/if}
        {#if conflict}
          {@const draft = conflict}
          <div class="conflict">
            <p>{`Changes from v${draft.latest.version} to your draft:`}</p>
            {@render renderDiff(draft.latest.agentMd, draft.agentMd)}
            <div class="controls">
              <button class="primary" type="button" disabled={busy}
                onclick={() => save(draft.latest.version, draft.agentMd, draft.note)}>
                {`Save on top of v${draft.latest.version}`}
              </button>
              <button type="button" disabled={busy} onclick={() => (conflict = undefined)}>Keep editing</button>
              <button type="button" disabled={busy} onclick={cancelEdit}>Discard draft</button>
            </div>
          </div>
        {:else}
          <AgentEditor
            agentMd={version.agentMd}
            buffer={editing.buffer}
            ondirty={(next) => {
              dirty = next;
              if (!dirty) drafts.drop(draftKey);
              ondirty?.(next);
            }}
            onleave={(buffer) => {
              if (!editing) return;
              editing.buffer = buffer;
              drafts.put(draftKey, { baseVersion: base, buffer }, dirty ? 'Agents' : undefined);
            }}
            saving={busy}
            lockName
            submitLabel={base === version.version ? `Save & commit v${base + 1}` : `Review against v${version.version}`}
            onsave={(agentMd, note) => base === version.version ? save(base, agentMd, note) : compareDraft(version, agentMd, note)}
            oncancel={cancelEdit}
          />
        {/if}
      </div>
    {:else}
      {@const versions = detail.versions}
      <div class="group toolbar">
        <div class="version-picker">
          <label for={`${uid}-version`}>Version</label>
          <select id={`${uid}-version`} disabled={busy} onchange={(event) => {
            const picked = versions[event.currentTarget.selectedIndex]!.version;
            void perform(() => show(picked));
          }}>
            {#each versions as entry (entry.version)}
              <option selected={entry.version === version.version}>
                {entry.gitCommitSha ? `v${entry.version} (${entry.gitCommitSha.slice(0, 7)})` : `v${entry.version}`}
              </option>
            {/each}
          </select>
        </div>

        {#if agent.origin === 'owner'}
          <button class="primary" type="button" disabled={busy} onclick={() => edit(agent.latestVersion)}>Edit</button>
          <button type="button" disabled={busy} onclick={() => downloadTextFile(`${agent.name}.agent.md`, version.agentMd)}>
            Export .agent.md
          </button>
          <button class="danger-action" type="button" disabled={busy} aria-expanded={confirmingDelete} bind:this={deleteButton}
            onclick={() => (confirmingDelete = !confirmingDelete)}>Delete</button>
          {#if confirmingDelete}
            <div class="confirm" role="group" aria-labelledby={`${uid}-delete`}>
              <p id={`${uid}-delete`}>
                {`Delete ${agent.name}? Removes ${agent.gitPath} from ${agent.gitBranch} in a new commit.`}
              </p>
              <button class="danger-solid" type="button" disabled={busy} onclick={remove}>Delete permanently</button>
              <button type="button" onclick={cancelDelete}>Cancel</button>
            </div>
          {/if}
        {:else}
          <button type="button" disabled={busy} onclick={() => downloadTextFile(`${agent.name}.agent.md`, version.agentMd)}>
            Export .agent.md
          </button>
          <p class="lock-note">
            Factory-managed phase defaults are read-only and cannot be removed. Duplicate one below to customize it.
          </p>
        {/if}

        <form class="dup-form" onsubmit={duplicate}>
          <label>
            Duplicate as custom agent
            <input bind:value={copyName} required maxlength="64" autocomplete="off" spellcheck="false" placeholder={`${agent.name}-custom`} />
          </label>
          <button type="submit" class:primary={agent.origin === 'builtin'} disabled={busy}>Duplicate</button>
        </form>
      </div>

      <details class="group">
        <summary>Definition &amp; Loadout</summary>
        <dl class="facts">
          <dt>Description</dt><dd>{version.frontmatter.description}</dd>
          <dt>Run phase</dt><dd><span class="chip phase">{phaseBadge[version.frontmatter.phase]}</span></dd>
          {#if agent.sourceAgent}
            <dt>Duplicated from</dt><dd><span class="chip mono">{agent.sourceAgent}</span></dd>
          {/if}
          <dt>Model policy</dt>
          <dd>
            {#if version.frontmatter.model}
              <span class="chip mono">{version.frontmatter.model}</span>
            {:else}
              <span>Factory-configured{version.frontmatter.phase === 'review' ? ' (cross-family where configured)' : ''}</span>
              <a href="/settings">Settings → Copilot models</a>
            {/if}
          </dd>
          <dt>Skills</dt>
          <dd>
            {#if version.frontmatter.skills.length > 0}
              {#each version.frontmatter.skills as skill (skill)}<span class="chip mono">{skill}</span>{/each}
            {:else}
              <span class="muted">None specified (uses phase default loadout)</span>
            {/if}
          </dd>
          <dt>Tools</dt>
          <dd>
            {#if version.frontmatter.tools.length > 0}
              {#each version.frontmatter.tools as tool (tool)}<span class="chip mono">{tool}</span>{/each}
            {:else}
              <span class="muted">None specified (uses phase default tools)</span>
            {/if}
          </dd>
          <dt>Git branch &amp; file</dt>
          <dd>
            <span class="chip mono">{version.gitBranch}</span>
            <span class="chip mono">{version.gitPath}</span>
            {#if version.gitCommitSha}<span class="chip mono" data-numeric>{version.gitCommitSha.slice(0, 7)}</span>{/if}
          </dd>
        </dl>
      </details>

      <div class="group">
        <div class="section-head">
          <h3>{`Git Revision History (${agent.gitBranch})`}</h3>
          {#if version.version > 1}
            <button type="button" disabled={busy} onclick={() => compare(version)}>
              {`Compare v${version.version - 1} → v${version.version}`}
            </button>
          {/if}
        </div>
        <ol class="history">
          {#each versions as entry (entry.version)}
            <li>
              <strong data-numeric>{`v${entry.version}`}</strong>
              {#if entry.gitCommitSha}<span class="sha" data-numeric>{entry.gitCommitSha.slice(0, 7)}</span>{/if}
              <span>{entry.note ?? (entry.author === 'release' ? `Factory release ${entry.sourceRelease ?? ''}`.trim() : 'Updated agent definition')}</span>
              {#if entry.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(entry.hiddenCharacters)}</span>{/if}
              <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
            </li>
          {/each}
        </ol>
      </div>

      {#if comparison}
        <div class="group">
          <h3>{`Changes from v${comparison.before.version} to v${comparison.after.version}`}</h3>
          {@render renderDiff(comparison.before.agentMd, comparison.after.agentMd)}
        </div>
      {/if}

      <AgentSource {version} />
    {/if}
  {/if}
</section>

<style>
  .agent-detail { min-inline-size: 0; overflow-wrap: anywhere; }
  summary { color: var(--action); font-weight: 650; cursor: pointer; }
  .detail-head { display: grid; justify-items: start; gap: var(--space-1); padding: .8rem 1.25rem 1rem; background: var(--quiet); border-radius: var(--radius) var(--radius) 0 0; }
  .detail-head .quiet-action { padding-inline: 0; }
  .title { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  .title h2 { margin: 0; font: var(--text-title)/1.3 var(--mono); font-weight: 700; }
  .group { padding: .9rem 1.25rem; border-top: 1px solid var(--line); }
  h3 { margin: 0 0 .5rem; font-size: var(--text-section); }
  .toolbar { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-3); }
  .lock-note { flex-basis: 100%; margin: 0; color: var(--muted); }
  .version-picker, .dup-form label { display: grid; gap: var(--space-1); color: var(--muted); font-weight: 600; font-size: var(--text-body); }
  .dup-form { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-3); margin-inline-start: auto; }
  .confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3);
    flex-basis: 100%;
    padding: .65rem .85rem;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    background: var(--danger-surface);
  }
  .confirm p { margin: 0; flex-basis: 100%; color: var(--danger); font-weight: 600; }
  .danger-solid { border-color: var(--danger); background: var(--danger); color: var(--surface); }
  .danger-solid:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 85%, var(--ink)); border-color: color-mix(in srgb, var(--danger) 85%, var(--ink)); }
  .facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .4rem 1.2rem; margin: 0; }
  .facts dt { color: var(--muted); font-weight: 600; }
  .facts dd { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); margin-block-end: var(--space-3); }
  .section-head h3 { margin: 0; }
  .history { margin: 0; padding: 0; list-style: none; }
  .history li { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .7rem; padding-block: .4rem; border-top: 1px solid var(--line); }
  .history li:first-child { border-top: 0; }
  .sha { font-family: var(--mono); color: var(--link); font-size: var(--text-label); }
  .history time { margin-inline-start: auto; color: var(--muted); font-size: var(--text-label); }
  .diff { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); font: var(--text-label)/1.55 var(--mono); }
  .diff > * { display: block; min-block-size: 1.5em; padding-inline: .65rem; white-space: pre-wrap; }
  .diff ins { background: var(--selection); text-decoration: none; }
  .diff del { background: var(--danger-surface); color: var(--danger); text-decoration: none; }
  .chip.phase { background: var(--blue-fill); color: var(--blue-ink); border-color: color-mix(in srgb, var(--blue-mark) 30%, var(--line)); }
  .chip.custom { background: var(--green-fill); color: var(--green-ink); border-color: color-mix(in srgb, var(--green-mark) 30%, var(--line)); }
  .chip.mono { font-family: var(--mono); }
  .flag { border-color: var(--stroke); color: var(--slate-ink); background: var(--slate-fill); }
  .conflict { display: grid; gap: var(--space-3); }
  .conflict p { margin: 0; }
  .controls { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  @media (max-width: 640px) {
    .facts { grid-template-columns: 1fr; }
    .detail-head, .group { padding-inline: .85rem; }
  }
</style>
