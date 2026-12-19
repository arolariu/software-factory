<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { lineDiff } from '../../../shared/core/line-diff.js';
  import {
    AGENT_GIT_BRANCH,
    agentNameRegex,
    type AgentPhase,
  } from '../../../shared/slices/agents/format.js';
  import type {
    AgentDetail as AgentDetailDto,
    AgentPage,
    AgentRow,
    AgentSaved,
    AgentVersionContent,
  } from '../../../shared/slices/agents/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { type PortalReadError, problemCode, problemFields } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import PaneDivider from '../../shell/layout/PaneDivider.svelte';
  import { pageTitles } from '../../shell/routing/routes.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import OpenFileTabs from '../../shell/ui/OpenFileTabs.svelte';
  import AgentDetail from './AgentDetail.svelte';
  import AgentEditor from './AgentEditor.svelte';
  import AgentSource from './AgentSource.svelte';
  import {
    downloadTextFile,
    fieldMessage,
    hiddenCharactersLabel,
    readStore,
    sendStore,
  } from './api.js';
  import {
    AGENT_PHASE_CHIP_LABELS,
    AGENT_PHASE_FILTER_LABELS,
  } from './constants.js';

  interface UploadConflict {
    existing: AgentRow;
    existingContent: AgentVersionContent;
    uploadedMd: string;
    note: string;
    showDiff: boolean;
  }

  const phaseChipLabel: Record<AgentPhase, string> = AGENT_PHASE_CHIP_LABELS;
  const phaseFilterLabels = AGENT_PHASE_FILTER_LABELS;

  const problems: Record<string, string> = {
    AUTH_REQUIRED: 'Signed out. Use Settings to sign in.',
    ACCESS_DENIED: 'Only the instance owner can manage agent definitions.',
    INVALID_AGENT: 'The agent definition was not saved. Fix these problems, then try again.',
    AGENT_CHANGED: 'That agent changed while you were uploading. Try again to add your version.',
    BUILT_IN_READ_ONLY: 'Factory-managed defaults are read-only and cannot be removed or overwritten.',
  };

  const lifetime = new AbortController();
  const shell = useShell();
  let width = $state(0);
  let explorerWidth = $state(264);
  const split = $derived(width >= 680);
  let opened = $state<string[]>([]);
  const dirtyFiles = new SvelteSet<string>();
  const openFiles = $derived(opened.flatMap((id) => agents.filter((agent) => agent.id === id)));
  let showDefaults = $state(true);
  let showCustom = $state(true);
  const uid = $props.id();
  let agents = $state<AgentRow[]>([]);
  let loaded = $state(false);
  let nextCursor = $state<string | null>(null);
  let selectedId = $state<string | undefined>();
  let briefContent = $state<AgentVersionContent | null>(null);
  let briefLoading = $state(false);
  let briefRead: AbortController | undefined;
  let inspected = $state<{ id: string; edit: boolean } | undefined>();
  let creating = $state<{ focusAi: boolean } | undefined>();
  let conflict = $state<UploadConflict | undefined>();
  let phaseFilter = $state<'all' | AgentPhase>('all');
  let searchQuery = $state('');
  let quickDupName = $state('');
  let confirmingDelete = $state(false);
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);

  const defaults = $derived(agents.filter((agent) => agent.origin === 'builtin'));
  const customAgents = $derived(agents.filter((agent) => agent.origin === 'owner'));
  const filteredCustom = $derived.by(() => {
    const query = searchQuery.trim().toLowerCase();
    return customAgents.filter((agent) => {
      if (phaseFilter !== 'all' && agent.phase !== phaseFilter) return false;
      if (!query) return true;
      return agent.name.toLowerCase().includes(query) ||
        agent.description.toLowerCase().includes(query) ||
        agent.skills.some((skill) => skill.toLowerCase().includes(query));
    });
  });
  const selectedAgent = $derived(agents.find((agent) => agent.id === selectedId));
  const activeBranch = $derived(agents[0]?.gitBranch ?? AGENT_GIT_BRANCH);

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

  async function loadBrief(agent: AgentRow | undefined) {
    briefRead?.abort();
    briefContent = null;
    briefLoading = !!agent;
    if (!agent) return;
    briefRead = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, briefRead.signal]);
    try {
      const content = await readStore<AgentVersionContent>(
        `/api/settings/agents/${encodeURIComponent(agent.id)}/versions/${agent.latestVersion}`,
        signal,
      );
      if (!signal.aborted) briefContent = content;
    } catch {
      if (!signal.aborted) alert = 'Could not load this definition. Select the file again to retry.';
    } finally {
      if (!signal.aborted) briefLoading = false;
    }
  }

  async function load(cursor?: string, traceContext?: Context) {
    if (!cursor) loaded = false;
    const query = new URLSearchParams();
    if (cursor) query.set('cursor', cursor);
    const suffix = query.toString() ? `?${query}` : '';
    const result = await readStore<AgentPage>(`/api/settings/agents${suffix}`, lifetime.signal, traceContext);
    if (lifetime.signal.aborted) return;
    agents = cursor ? [...agents, ...result.items] : result.items;
    nextCursor = result.nextCursor;
    loaded = true;
    if (!selectedId || !agents.some((agent) => agent.id === selectedId)) {
      selectedId = agents[0]?.id;
    }
    const target = agents.find((agent) => agent.id === selectedId);
    if (target && !opened.includes(target.id)) opened.push(target.id);
    await loadBrief(target);
  }

  onMount(() => {
    void perform(() => load());
    const release = shell.guardLeave?.(() => !!creating || !!conflict);
    return () => { release?.(); lifetime.abort(); };
  });

  function selectAgent(agent: AgentRow) {
    if (!opened.includes(agent.id)) opened.push(agent.id);
    selectedId = agent.id;
    confirmingDelete = false;
    quickDupName = '';
    if (inspected) inspected = { id: agent.id, edit: false };
    else void loadBrief(agent);
  }

  async function finishSave({ detail, version, created }: AgentSaved, traceContext?: Context) {
    creating = undefined;
    conflict = undefined;
    selectedId = detail.agent.id;
    status = created
      ? `Committed ${detail.agent.name} v${version} to ${detail.agent.gitBranch}.`
      : `Nothing changed: ${detail.agent.name} v${version} already matches this definition.`;
    await load(undefined, traceContext);
  }

  async function offerUploadVersion(existingId: string | undefined, uploadedMd: string, note: string) {
    const holder = existingId === undefined
      ? undefined
      : await readStore<AgentDetailDto>(`/api/settings/agents/${encodeURIComponent(existingId)}`, lifetime.signal);
    if (holder?.agent.origin === 'owner') {
      const existingContent = await readStore<AgentVersionContent>(
        `/api/settings/agents/${encodeURIComponent(holder.agent.id)}/versions/${holder.agent.latestVersion}`,
        lifetime.signal,
      );
      conflict = { existing: holder.agent, existingContent, uploadedMd, note, showDiff: false };
    } else {
      alert = 'Reserved name: factory-managed defaults cannot be overwritten or removed. Rename `name:` in your .agent.md frontmatter and upload again.';
    }
  }

  async function create(agentMd: string, note: string) {
    conflict = undefined;
    let saved: AgentSaved;
    try {
      saved = (await trackAction('ui.action.capability.agent_create', {
        'ui.component': 'AgentsPage', 'capability.kind': 'agent', 'capability.action': 'create',
      }, () => sendStore<AgentSaved>('/api/settings/agents', 'POST', {
        agentMd,
        ...(note ? { note } : {}),
      }, lifetime.signal)))!;
    } catch (error) {
      if (problemCode(error) !== 'AGENT_NAME_TAKEN') throw error;
      await offerUploadVersion((error as PortalReadError).existingId, agentMd, note);
      return;
    }
    await finishSave(saved);
  }

  function commitUploadVersion(current: UploadConflict) {
    conflict = undefined;
    void perform(() => trackAction('ui.action.capability.agent_edit', {
      'ui.component': 'AgentsPage', 'capability.kind': 'agent', 'capability.action': 'edit', 'agent.id': current.existing.id,
    }, async (ctx) => {
      const saved = (await sendStore<AgentSaved>(
        `/api/settings/agents/${encodeURIComponent(current.existing.id)}/versions`,
        'POST',
        {
          baseVersion: current.existing.latestVersion,
          agentMd: current.uploadedMd,
          ...(current.note ? { note: current.note } : {}),
        },
        lifetime.signal,
        ctx,
      ))!;
      await finishSave(saved, ctx);
    }));
  }

  function uploadAgentMd(input: HTMLInputElement) {
    const [file] = input.files ?? [];
    input.value = '';
    if (!file) return;
    void perform(async () => {
      const text = await file.text();
      await create(text, `Uploaded ${file.name}`);
    });
  }

  function quickDuplicate(event: SubmitEvent, source: AgentRow) {
    event.preventDefault();
    const targetName = quickDupName.trim();
    void perform(() => trackAction('ui.action.capability.agent_duplicate', {
      'ui.component': 'AgentsPage', 'capability.kind': 'agent', 'capability.action': 'duplicate', 'agent.id': source.id,
    }, async (ctx) => {
      if (!targetName || targetName.length > 64 || !agentNameRegex.test(targetName)) {
        alert = fieldMessage({ field: 'name', code: 'NAME_INVALID' });
        return;
      }
      const saved = (await sendStore<AgentSaved>(
        `/api/settings/agents/${encodeURIComponent(source.id)}/duplicate`,
        'POST',
        { name: targetName },
        lifetime.signal,
        ctx,
      ))!;
      quickDupName = '';
      await finishSave(saved, ctx);
    }));
  }

  function deleteSelected(agent: AgentRow) {
    confirmingDelete = false;
    void perform(() => trackAction('ui.action.capability.agent_delete', {
      'ui.component': 'AgentsPage', 'capability.kind': 'agent', 'capability.action': 'delete', 'agent.id': agent.id,
    }, async (ctx) => {
      await sendStore(`/api/settings/agents/${encodeURIComponent(agent.id)}`, 'DELETE', undefined, lifetime.signal, ctx);
      status = `Deleted ${agent.name} from ${agent.gitBranch}.`;
      selectedId = undefined;
      await load(undefined, ctx);
    }));
  }

  function backFromDetail() {
    inspected = undefined;
    void perform(() => load());
  }

  function phaseCount(id: 'all' | AgentPhase): number {
    return id === 'all' ? customAgents.length : customAgents.filter((agent) => agent.phase === id).length;
  }

  const visiblePhaseTabs = $derived(
    phaseFilterLabels.filter((tab) => tab.id === 'all' || tab.id === phaseFilter || phaseCount(tab.id) > 0),
  );

</script>

<PageHeader
  title={pageTitles.agents}
  context={`Defaults and custom files on ${activeBranch}`}
>
  {#snippet actions()}
    {#if !inspected && !creating}
      <label class="control-link upload">
        Upload .agent.md
        <input type="file" accept=".md,.agent.md" disabled={busy} onchange={(event) => uploadAgentMd(event.currentTarget)} />
      </label>
      <button type="button" disabled={busy} onclick={() => (creating = { focusAi: true })}>
        Generate with AI
      </button>
      <button class="primary" type="button" disabled={busy} onclick={() => (creating = { focusAi: false })}>
        New agent
      </button>
    {/if}
  {/snippet}
</PageHeader>

{#if creating}
  <section class="sheet editor-sheet roomy" aria-labelledby="new-agent-heading">
    <div class="sheet-head">
      <h2 id="new-agent-heading">New custom agent</h2>
      <span class="chip mono">{activeBranch}</span>
    </div>
    {#if alert}
      <div class="notice group" role="alert">
        <p>{alert}</p>
        {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
      </div>
    {/if}
    <div class="group">
      <AgentEditor
        saving={busy}
        allowGeneration
        focusGeneration={creating.focusAi}
        submitLabel="Save & commit v1"
        onsave={(agentMd, note) => void perform(() => create(agentMd, note))}
        oncancel={() => (creating = undefined)}
      />
    </div>
  </section>
{:else}
  {#if status && !inspected}<p class="notice banner-msg" role="status">{status}</p>{/if}
  {#if alert && !inspected}
    <div class="notice banner-msg" role="alert">
      <p>{alert}</p>
      {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
    </div>
  {/if}
  {#if conflict}
    {@const current = conflict}
    {@const diff = current.showDiff ? lineDiff(current.existingContent.agentMd, current.uploadedMd) : null}
    <div class="decision-notice" role="status">
      <p>
        <strong>Decision needed:</strong>
        {` An agent named ${current.existing.name} already exists (v${current.existing.latestVersion} on ${current.existing.gitBranch}).`}
      </p>
      <p>Commit the uploaded .agent.md as the next revision or cancel to keep the current version unchanged.</p>
      {#if current.showDiff}
        {#if diff}
          <div class="diff">
            {#each diff as line, index (index)}
              {#if line.kind === 'added'}<ins>{`+ ${line.text}`}</ins>{:else if line.kind === 'removed'}<del>{`- ${line.text}`}</del>{:else}<span>{`  ${line.text}`}</span>{/if}
            {/each}
          </div>
        {:else}
          <p class="muted">Too large to compare.</p>
        {/if}
      {/if}
      <div class="controls">
        <button class="primary" type="button" disabled={busy} onclick={() => commitUploadVersion(current)}>
          {`Commit as v${current.existing.latestVersion + 1}`}
        </button>
        <button type="button" disabled={busy} onclick={() => {
          conflict = { ...current, showDiff: !current.showDiff };
        }}>{current.showDiff ? 'Hide diff' : 'Compare diff first'}</button>
        <button type="button" onclick={() => (conflict = undefined)}>Cancel</button>
      </div>
    </div>
  {/if}

  <div class="agents-layout" bind:clientWidth={width} style:grid-template-columns={split ? `${explorerWidth}px 8px minmax(0, 1fr)` : undefined}>
    <div class="sheets-stack">
      <section class="sheet" aria-labelledby={`${uid}-defaults`}>
        <div class="sheet-head">
          <h2 id={`${uid}-defaults`}><button class="folder" type="button" aria-expanded={showDefaults}
            onclick={() => { showDefaults = !showDefaults; }}>Factory-managed defaults</button></h2>
          <span class="muted head-meta">{defaults.length} read-only</span>
        </div>
        <ul class="agent-list" hidden={!showDefaults}>
          {#each defaults as agent (agent.id)}
            <li class:selected={selectedAgent?.id === agent.id}>
              <div class="row-head">
                <button type="button" class="agent-name" onclick={() => selectAgent(agent)}>{agent.name}</button>
                <span class="chip phase">{phaseChipLabel[agent.phase]}</span>
                {#if agent.phase === 'review'}
                  <span class="chip">Cross-family model</span>
                {/if}
              </div>
              <p class="row-desc">{agent.description}</p>
            </li>
          {:else}
            {#if loaded}<li class="muted empty-row">Factory defaults are unavailable.</li>{/if}
          {/each}
        </ul>
      </section>

      <section class="sheet" aria-labelledby={`${uid}-custom`}>
        <div class="sheet-head">
          <h2 id={`${uid}-custom`}><button class="folder" type="button" aria-expanded={showCustom}
            onclick={() => { showCustom = !showCustom; }}>Custom agents</button></h2>
          <span class="muted head-meta">
            {`${customAgents.length} ${customAgents.length === 1 ? 'definition' : 'definitions'}`}
          </span>
        </div>

        {#if showCustom}
        {#if customAgents.length > 0 || nextCursor}
          <div class="filter-bar">
            <div class="filter-tabs" role="group" aria-label="Filter custom agents by phase">
              {#each visiblePhaseTabs as tab (tab.id)}
                <button
                  type="button"
                  class="filter-tab"
                  aria-pressed={phaseFilter === tab.id}
                  onclick={() => (phaseFilter = tab.id)}
                >
                  {`${tab.label} (${phaseCount(tab.id)})`}
                </button>
              {/each}
            </div>
            <input
              type="search"
              class="filter-input"
              aria-label="Filter custom agents by name or skill"
              placeholder="Filter by name or skill…"
              bind:value={searchQuery}
            />
          </div>
          <ul class="agent-list">
            {#each filteredCustom as agent (agent.id)}
              <li class:selected={selectedAgent?.id === agent.id}>
                <div class="row-head">
                  <button type="button" class="agent-name" onclick={() => selectAgent(agent)}>{agent.name}</button>
                  <span class="chip custom">custom</span>
                  <span class="chip phase">{phaseChipLabel[agent.phase]}</span>
                  <span class="chip mono" data-numeric>{`v${agent.latestVersion}`}</span>
                  {#if agent.gitCommitSha}
                    <span class="chip mono" data-numeric>{agent.gitCommitSha.slice(0, 7)}</span>
                  {/if}
                  {#if agent.hiddenCharacters > 0}
                    <span class="chip flag">{hiddenCharactersLabel(agent.hiddenCharacters)}</span>
                  {/if}
                  <span class="muted row-meta">
                    <time datetime={agent.updatedAt}>{new Date(agent.updatedAt).toLocaleDateString()}</time>
                  </span>
                </div>
                <p class="row-desc">{agent.description}</p>
              </li>
            {:else}
              {#if loaded && !nextCursor}<li class="muted empty-row">No custom agents match this filter.</li>{/if}
            {/each}
          </ul>
        {:else if loaded}
          <div class="empty-state">
            <p class="empty-title">No custom agents yet</p>
            <p class="muted">
              Factory-managed runs use the four bundled defaults above. Duplicate any default, generate an agent with Copilot, or upload an .agent.md file to package into BYOC plugins without changing those defaults.
            </p>
            <div class="controls">
              <button class="primary" type="button" disabled={busy} onclick={() => (creating = { focusAi: false })}>
                New agent
              </button>
              <button type="button" disabled={busy} onclick={() => (creating = { focusAi: true })}>
                Generate with AI
              </button>
            </div>
          </div>
        {/if}

        {#if nextCursor}
          {@const cursor = nextCursor}
          <div class="group">
            <span class="muted" data-numeric>{filteredCustom.length} {filteredCustom.length === 1 ? 'match' : 'matches'} in loaded items</span>
            <button type="button" disabled={busy} onclick={() => void perform(() => load(cursor))}>Show more agents</button>
          </div>
        {/if}
        {/if}
      </section>
    </div>

    {#if split}
      <PaneDivider storageKey="agents.explorer" axis="x" label="Agent explorer width" initial={264} min={206} max={Math.min(460, width - 420)}
        value={explorerWidth} onResize={(n) => { explorerWidth = n; }} />
    {/if}
    <div class="files">
    <OpenFileTabs selected={selectedId} files={openFiles.map((agent) => ({
      id: agent.id, label: `${agent.name}.agent.md`, path: agent.gitPath, dirty: dirtyFiles.has(agent.id),
    }))}
      onSelect={(id) => selectAgent(openFiles.find((agent) => agent.id === id)!)}
      onClose={(remaining, next) => {
        opened = remaining;
        if (!next) { selectedId = undefined; inspected = undefined; void loadBrief(undefined); }
        else if (next !== selectedId) selectAgent(agents.find((agent) => agent.id === next)!);
      }} />
    {#if inspected}
      {@const currentId = inspected.id}
      {#key `${inspected.id}:${inspected.edit}`}
        <AgentDetail id={inspected.id} startEditing={inspected.edit} onback={backFromDetail}
          ondirty={(dirty) => { if (dirty) dirtyFiles.add(currentId); else dirtyFiles.delete(currentId); }}
          onopen={(id) => { selectedId = id; if (!opened.includes(id)) opened.push(id); inspected = { id, edit: false }; }}
          onchanged={() => void load()} />
      {/key}
    {:else}
    <aside class="sheet brief" aria-label="Selected agent brief">
      {#if selectedAgent}
        <div class="brief-head">
          <div class="row-head">
            <h2 class="brief-title">{selectedAgent.name}</h2>
            <span class="chip phase">{phaseChipLabel[selectedAgent.phase]}</span>
            <span class="chip" class:custom={selectedAgent.origin === 'owner'}>
              {selectedAgent.origin === 'builtin' ? 'factory-managed' : 'custom'}
            </span>
            <span class="chip mono" data-numeric>{`v${selectedAgent.latestVersion}`}</span>
            <span class="mono brief-file">{selectedAgent.gitPath} · {selectedAgent.gitCommitSha?.slice(0, 7) ?? 'No commit'}</span>
          </div>
          <p class="muted brief-sub">
            {#if selectedAgent.origin === 'builtin'}
              Default Copilot SDK session agent for the {phaseChipLabel[selectedAgent.phase].replace(/^\d+\s+/, '')} phase
            {:else if selectedAgent.sourceAgent}
              Duplicated from <code>{selectedAgent.sourceAgent}</code>
            {:else}
              Owner-authored custom agent on <code>{selectedAgent.gitBranch}</code>
            {/if}
          </p>
        </div>

        {#if briefLoading}
          <p class="muted brief-body">Loading definition…</p>
        {:else if briefContent}
          <AgentSource version={briefContent} />
        {:else}
          <p class="muted brief-body">Open full inspector to read this agent definition.</p>
        {/if}
        <div class="brief-body">
          {#if selectedAgent.origin === 'builtin'}
            <p class="lock-box">
              Factory-managed defaults are read-only and cannot be removed. Duplicate this agent to customize it for your use cases.
            </p>
          {/if}

          <dl class="brief-dl">
            <dt>Run phase</dt>
            <dd><strong>{phaseChipLabel[selectedAgent.phase]}</strong></dd>

            <dt>Model</dt>
            <dd class="model-dd">
              {#if selectedAgent.model}
                <span class="chip mono">{selectedAgent.model}</span>
              {:else}
                <span>Factory-configured{selectedAgent.phase === 'review' ? ' (cross-family)' : ''}</span>
                <a href="/settings#agentic">Agentic Runs settings</a>
              {/if}
            </dd>

            <dt>Skills</dt>
            <dd>
              {#if selectedAgent.skills.length > 0}
                {#each selectedAgent.skills as skill (skill)}<span class="chip mono">{skill}</span>{/each}
              {:else}
                <span class="muted">Phase default loadout</span>
              {/if}
            </dd>

            <dt>Tools</dt>
            <dd>
              {#if selectedAgent.tools.length > 0}
                {#each selectedAgent.tools as tool (tool)}<span class="chip mono">{tool}</span>{/each}
              {:else}
                <span class="muted">Phase default tools</span>
              {/if}
            </dd>

          </dl>

          {#if selectedAgent.origin === 'builtin'}
            <form class="quick-dup" onsubmit={(event) => quickDuplicate(event, selectedAgent)}>
              <label for={`${uid}-quick-dup`}>Duplicate to custom agent</label>
              <div class="quick-dup-row">
                <input
                  id={`${uid}-quick-dup`}
                  class="mono"
                  bind:value={quickDupName}
                  maxlength="64"
                  required
                  autocomplete="off"
                  spellcheck="false"
                  placeholder={`${selectedAgent.name}-custom`}
                />
                <button class="primary" type="submit" disabled={busy}>Duplicate</button>
              </div>
            </form>
          {/if}

          {#if confirmingDelete && selectedAgent.origin === 'owner'}
            <div class="confirm" role="group" aria-labelledby={`${uid}-brief-del`}>
              <p id={`${uid}-brief-del`}>
                {`Delete ${selectedAgent.name}? Removes ${selectedAgent.gitPath} from ${selectedAgent.gitBranch}.`}
              </p>
              <div class="controls">
                <button class="danger-solid" type="button" disabled={busy} onclick={() => deleteSelected(selectedAgent)}>
                  Delete permanently
                </button>
                <button type="button" onclick={() => (confirmingDelete = false)}>Cancel</button>
              </div>
            </div>
          {/if}
        </div>

        <div class="brief-foot">
          {#if selectedAgent.origin === 'owner'}
            <button class="primary" type="button" disabled={busy} onclick={() => (inspected = { id: selectedAgent.id, edit: true })}>
              Edit
            </button>
            <button type="button" disabled={busy} onclick={() => (inspected = { id: selectedAgent.id, edit: false })}>
              Inspect &amp; diff
            </button>
            {#if briefContent}
              {@const content = briefContent}
              <button type="button" disabled={busy} onclick={() => downloadTextFile(`${selectedAgent.name}.agent.md`, content.agentMd)}>
                Export .agent.md
              </button>
            {/if}
            <button class="danger-action" type="button" disabled={busy} aria-expanded={confirmingDelete}
              onclick={() => (confirmingDelete = !confirmingDelete)}>
              Delete
            </button>
          {:else}
            <button type="button" disabled={busy} onclick={() => (inspected = { id: selectedAgent.id, edit: false })}>
              Inspect full
            </button>
            {#if briefContent}
              {@const content = briefContent}
              <button type="button" disabled={busy} onclick={() => downloadTextFile(`${selectedAgent.name}.agent.md`, content.agentMd)}>
                Export .agent.md
              </button>
            {/if}
          {/if}
        </div>
      {:else}
        <div class="brief-body">
          <p class="muted">{loaded ? 'Select an agent to inspect its definition and git provenance.' : 'Loading agents…'}</p>
        </div>
      {/if}
    </aside>
    {/if}
    </div>
  </div>
{/if}

<style>
  .upload { position: relative; cursor: pointer; }
  .upload:focus-within { outline: 2px solid var(--link); outline-offset: 2px; }
  .upload input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; pointer-events: none; }

  .banner-msg { margin-block-end: var(--space-4); }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }

  .decision-notice {
    display: grid;
    gap: var(--space-3);
    margin-block-end: var(--space-4);
    padding: var(--space-4) var(--space-5);
    border: 1px solid var(--amber-mark);
    border-radius: var(--radius);
    background: var(--amber-fill);
    color: var(--amber-ink);
  }
  .decision-notice p { margin: 0; }
  .diff {
    overflow-x: auto;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    font: var(--text-label)/1.5 var(--mono);
  }
  .diff > * { display: block; min-block-size: 1.4em; padding-inline: .6rem; white-space: pre-wrap; }
  .diff ins { background: var(--selection); text-decoration: none; }
  .diff del { background: var(--danger-surface); color: var(--danger); text-decoration: none; }

  .editor-sheet { max-inline-size: 62rem; }
  .agents-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    row-gap: var(--space-3);
    overflow-wrap: anywhere;
    align-items: start;
  }
  .sheets-stack, .files { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-inline-size: 0; }
  .sheets-stack { max-block-size: 76vh; overflow: auto; }
  .folder { display: inline-flex; align-items: center; gap: var(--space-3); padding: 0; border: 0; background: none; font-weight: 700; }
  .folder::before { content: ''; inline-size: 6px; block-size: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
  .folder[aria-expanded='true']::before { transform: rotate(45deg); }
  .folder[aria-expanded='true'] { color: var(--action); }
  .sheet-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-3);
    padding: var(--space-2) var(--space-3);
    background: var(--quiet);
    border-block-end: 1px solid var(--line);
  }
  .sheet-head h2 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .head-meta { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-label); }

  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-5);
    border-block-end: 1px solid var(--line);
  }
  .filter-tabs { display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .filter-tab {
    min-height: var(--target);
    padding: 2px var(--space-3);
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--muted);
    font-size: var(--text-label);
  }
  .filter-tab[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .filter-input { inline-size: min(230px, 100%); min-height: var(--target); padding: 2px var(--space-3); font-size: var(--text-label); }

  .agent-list { margin: 0; padding: 0; list-style: none; }
  .agent-list li {
    padding: 5px var(--space-3);
    border-block-end: 1px solid var(--line);
    transition: background-color var(--motion);
  }
  .agent-list li:last-child { border-block-end: 0; }
  .agent-list li:hover { background: var(--quiet); }
  .agent-list li.selected { background: var(--selection); }
  .row-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); }
  .agent-name {
    padding: 0;
    min-height: auto;
    border: 0;
    background: none;
    color: var(--link);
    font: var(--text-roomy)/1.4 var(--mono);
    font-weight: 700;
    text-decoration: underline;
    text-underline-offset: .18em;
  }
  .agent-list li.selected .agent-name { color: var(--action-hover); }
  .agent-name:hover { text-decoration-thickness: 2px; }
  .row-meta { margin-inline-start: auto; font: var(--text-label)/1.4 var(--mono); }
  .row-desc { margin: var(--space-1) 0 0; color: var(--muted); font-size: var(--text-label); }
  .empty-row { padding: var(--space-4) var(--space-5); }

  .empty-state {
    display: grid;
    justify-items: start;
    gap: var(--space-3);
    padding: var(--space-5);
  }
  .empty-title { margin: 0; font-weight: 700; font-size: var(--text-roomy); }
  .empty-state p { margin: 0; max-inline-size: 56ch; }

  .brief { display: flex; flex-direction: column; min-inline-size: 0; }
  .brief-head { order: -2; }
  .brief-foot { order: -1; }
  .brief-head {
    display: grid;
    gap: var(--space-1);
    padding: var(--space-4) var(--space-5);
    background: var(--quiet);
    border-block-end: 1px solid var(--line);
  }
  .brief-title { margin: 0; font: var(--text-section)/1.3 var(--mono); font-weight: 700; color: var(--ink); }
  .brief-sub { margin: 0; font-size: var(--text-label); }
  .brief-body { display: grid; gap: var(--space-4); padding: var(--space-4) var(--space-5); }
  .lock-box {
    margin: 0;
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--muted);
    font-size: var(--text-label);
  }
  .brief-dl { display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: var(--space-2) var(--space-3); margin: 0; font-size: var(--text-label); }
  .brief-dl dt { color: var(--muted); font-weight: 600; }
  .brief-dl dd { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); overflow-wrap: anywhere; }
  .brief-dl dd.model-dd { flex-direction: column; align-items: flex-start; gap: 2px; }
  .brief-file { font: var(--text-label)/1.4 var(--mono); color: var(--muted); margin-inline-start: auto; }
  .quick-dup { display: grid; gap: var(--space-1); padding-block-start: var(--space-2); border-block-start: 1px solid var(--line); }
  .quick-dup label { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .quick-dup-row { display: flex; gap: var(--space-2); }
  .quick-dup-row input { flex: 1; min-inline-size: 0; }
  .brief-foot {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-5);
    background: var(--quiet);
    border-block-start: 1px solid var(--line);
  }
  .confirm {
    display: grid;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    background: var(--danger-surface);
  }
  .confirm p { margin: 0; color: var(--danger); font-weight: 600; font-size: var(--text-label); }
  .danger-solid { border-color: var(--danger); background: var(--danger); color: var(--surface); }
  .danger-solid:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 85%, var(--ink)); border-color: color-mix(in srgb, var(--danger) 85%, var(--ink)); }
  .group { padding: var(--space-4) var(--space-5); border-top: 1px solid var(--line); }
  .controls { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .mono { font-family: var(--mono); }
  .chip.phase { background: var(--blue-fill); color: var(--blue-ink); border-color: color-mix(in srgb, var(--blue-mark) 30%, var(--line)); }
  .chip.custom { background: var(--green-fill); color: var(--green-ink); border-color: color-mix(in srgb, var(--green-mark) 30%, var(--line)); }
  .chip.mono { font-family: var(--mono); }
  .flag { border-color: var(--stroke); color: var(--slate-ink); background: var(--slate-fill); }

  @media (max-width: 920px) {
    .sheets-stack { max-block-size: 38vh; }
  }
  @media (max-width: 640px) {
    .filter-input { inline-size: 100%; }
    .row-meta { margin-inline-start: 0; }
  }
  @media (max-width: 480px) {
    .sheet-head, .filter-bar, .agent-list li, .brief-head, .brief-body, .brief-foot { padding-inline: .85rem; }
  }
</style>
