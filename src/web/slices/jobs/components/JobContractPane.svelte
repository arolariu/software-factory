<script lang="ts">
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import {
    JOB_EFFORTS_LIST,
    JOB_POLICIES_LIST,
    JOB_RUNTIMES_LIST,
  } from '../constants.js';
  import {
    availableTimezones,
    describeCron,
    formatShortDate,
    healthMetaText,
    nextScheduledRuns,
    outputPolicyHints,
    outputPolicyLabels,
    repoBranchLabel,
    repoBranchTone,
    runNowTitle,
    runtimeLabels,
    schedulePresets,
    starterTemplates,
    toggleLoadoutItem,
    type JobContract,
    type JobRepositoryStatus,
    type JobTemplate,
    type NewJobFormState,
    type ScheduledJob,
  } from '../model.js';

  let {
    mode,
    uid,
    busy,
    split = false,
    catalogsLoaded = false,
    modelCatalog = [],
    skillCatalog = [],
    mcpCatalog = [],
    readyRepos = [],
    initializableRepos = [],
    job = null,
    selectedJobRepo = null,
    contract = null,
    contractDirty = false,
    savedChanges = [],
    selectedTemplate = undefined,
    templateConnectionId = $bindable(''),
    newJob = $bindable(),
    selectedJobBranchReady = false,
    selectedJobRunning = false,
    nextUpcomingRun = undefined,
    confirmingDelete = $bindable(false),
    onKeepContract,
    onRevertContract,
    onSaveContract,
    onCloneTemplate,
    onInitializeBranch,
    onSubmitNewJob,
    onCancelNewJob,
    onMarkNewJobEdited,
    onRunNow,
    onTogglePause,
    onConfirmDelete,
    onOpenTemplates,
    onOpenBlankJob,
  }: {
    mode: 'edit' | 'template' | 'create' | 'header' | 'empty';
    uid: string;
    busy: boolean;
    split?: boolean;
    catalogsLoaded?: boolean;
    modelCatalog?: readonly string[];
    skillCatalog?: readonly string[];
    mcpCatalog?: readonly string[];
    readyRepos?: readonly JobRepositoryStatus[];
    initializableRepos?: readonly JobRepositoryStatus[];
    job?: ScheduledJob | null;
    selectedJobRepo?: JobRepositoryStatus | null;
    contract?: JobContract | null;
    contractDirty?: boolean;
    savedChanges?: ReadonlyArray<readonly [string, string, string]>;
    selectedTemplate?: JobTemplate;
    templateConnectionId?: string;
    newJob?: NewJobFormState;
    selectedJobBranchReady?: boolean;
    selectedJobRunning?: boolean;
    nextUpcomingRun?: string | undefined;
    confirmingDelete?: boolean;
    onKeepContract?: () => void;
    onRevertContract?: () => void;
    onSaveContract?: () => void;
    onCloneTemplate?: (template: JobTemplate, target?: { connectionId: string; targetBranch: string }) => void;
    onInitializeBranch?: (repo: JobRepositoryStatus) => void;
    onSubmitNewJob?: (event: SubmitEvent) => void;
    onCancelNewJob?: () => void;
    onMarkNewJobEdited?: () => void;
    onRunNow?: () => void;
    onTogglePause?: () => void;
    onConfirmDelete?: () => void;
    onOpenTemplates?: () => void;
    onOpenBlankJob?: () => void;
  } = $props();

  const cronState = $derived(contract ? describeCron(contract.cron) : { valid: false, text: '' });
  const upcomingRuns = $derived(
    contract && cronState.valid ? nextScheduledRuns(contract.cron, contract.timezone) : [],
  );
  const newCronState = $derived(newJob ? describeCron(newJob.cron) : { valid: false, text: '' });
  const newUpcomingRuns = $derived(
    newJob && newCronState.valid ? nextScheduledRuns(newJob.cron, newJob.timezone) : [],
  );

  const timezoneOptions = $derived.by(() => {
    const set = new Set(availableTimezones);
    if (contract?.timezone) set.add(contract.timezone);
    return [...set];
  });
  const modelOptions = $derived.by(() => {
    const set = new Set(modelCatalog);
    if (contract?.model) set.add(contract.model);
    return [...set];
  });
  const skillOptions = $derived.by(() => {
    const set = new Set(skillCatalog);
    if (contract) {
      for (const s of contract.skills) set.add(s);
    }
    return [...set];
  });
  const mcpOptions = $derived.by(() => {
    const set = new Set(mcpCatalog);
    if (contract) {
      for (const m of contract.mcpServers) set.add(m);
    }
    return [...set];
  });
</script>

{#if mode === 'header' && job}
  {@const latestVersion = job.versions.at(-1)?.version ?? 0}
  <div class="inspector-head">
    <div class="title-block">
      <div class="title-line">
        <h2>{job.name}</h2>
        <span class="chip mono">{`v${latestVersion}`}</span>
        <StatusChip status={{ family: job.status === 'active' ? 'ready' : 'waiting', label: job.status === 'active' ? 'Active' : 'Paused' }} />
      </div>
      <p class="muted">{job.description}</p>
    </div>
    <div class="head-actions">
      <button type="button" disabled={busy || selectedJobRunning || !selectedJobBranchReady}
        title={runNowTitle(selectedJobRunning, selectedJobBranchReady)} onclick={onRunNow}>Run now</button>
      <button type="button" disabled={busy} onclick={onTogglePause}>{job.status === 'active' ? 'Pause' : 'Resume'}</button>
      {#if confirmingDelete}
        <button type="button" class="confirm-delete" disabled={busy} onclick={onConfirmDelete}>Confirm delete</button>
        <button type="button" onclick={() => { confirmingDelete = false; }}>Cancel</button>
      {:else}
        <button type="button" class="danger-action" disabled={busy} onclick={() => { confirmingDelete = true; }}>Delete</button>
      {/if}
    </div>
  </div>
  <div class="health-header">
    <span class="health-meta" data-numeric>{healthMetaText(job, nextUpcomingRun)}</span>
    {#if job.lastScheduleProblem}
      <p class="schedule-problem" role="status">
        {`Last scheduled slot skipped (${job.lastScheduleProblem.code} · ${formatShortDate(job.lastScheduleProblem.at)})`}
      </p>
    {/if}
  </div>
{:else if mode === 'empty'}
  <div class="state-panel inspector-empty">
    <p class="state-heading">Select a scheduled job or start from a template</p>
    <p class="muted">Choose a job from the register to inspect its recent runs, edit its schedule and model contract, or switch to Starter Templates to create a new recurring Copilot session.</p>
    <div class="empty-actions">
      <button type="button" class="primary" onclick={onOpenTemplates}>Open Starter Templates</button>
      <button type="button" onclick={onOpenBlankJob}>New blank job</button>
    </div>
  </div>
{:else if mode === 'template' && selectedTemplate}
  <div class="inspector-head">
    <div>
      <h2>{selectedTemplate.name}</h2>
      <p class="muted">{selectedTemplate.description}</p>
    </div>
    <div class="head-actions">
      {#if readyRepos.length > 0}
        <label class="sr-only" for={`${uid}-tpl-repo`}>Template target repository</label>
        <select id={`${uid}-tpl-repo`} bind:value={templateConnectionId}>
          {#each readyRepos as repo (repo.connectionId)}
            <option value={repo.connectionId}>{repo.name}</option>
          {/each}
        </select>
      {/if}
      <button
        type="button"
        class="primary"
        disabled={!templateConnectionId || busy}
        onclick={() => onCloneTemplate?.(selectedTemplate)}
      >
        Use this template
      </button>
    </div>
  </div>

  {#if readyRepos.length === 0}
    <div class="branch-guidance">
      <p>
        <strong>A connected GitHub repository with a ready artifact branch is required.</strong>
        {#if initializableRepos.length > 0}
          Initialize an artifact branch to store this job's YAML and run history.
        {:else}
          Connect a GitHub repository in <a href="/setup">Settings</a> first.
        {/if}
      </p>
      {#if initializableRepos.length > 0}
        <button type="button" class="primary" disabled={busy} onclick={() => onInitializeBranch?.(initializableRepos[0]!)}>
          Initialize artifact branch
        </button>
      {/if}
    </div>
  {/if}

  <div class="template-meta-strip">
    <div class="meta-cell">
      <span class="meta-label">Schedule</span>
      <strong>{`${describeCron(selectedTemplate.cron).text} (${selectedTemplate.timezone})`}</strong>
      <span class="mono">{selectedTemplate.cron}</span>
    </div>
    <div class="meta-cell">
      <span class="meta-label">Model &amp; effort</span>
      <strong>{modelCatalog[0] ?? 'Selected on job'}</strong>
      <span class="muted">{`Reasoning: ${selectedTemplate.reasoningEffort}`}</span>
    </div>
    <div class="meta-cell">
      <span class="meta-label">Runtime &amp; loadout</span>
      <strong>{runtimeLabels[selectedTemplate.runtime]}</strong>
      <span class="muted">
        {selectedTemplate.runtime === 'byoc' ? 'You can save this job, but BYOC jobs cannot run yet.' : 'No factory skills or MCP tools'}
      </span>
    </div>
    <div class="meta-cell">
      <span class="meta-label">Output policy</span>
      <strong>{outputPolicyLabels[selectedTemplate.outputPolicy]}</strong>
      <span class="muted">{outputPolicyHints[selectedTemplate.outputPolicy]}</span>
    </div>
  </div>

  <div class="template-preview roomy">
    <div class="section-bar">
      <h3>Included instructions (Markdown)</h3>
      <span class="mono muted">Clones as v1 · fully editable after creation</span>
    </div>
    <pre class="code-preview">{selectedTemplate.instructions}</pre>
    <div class="template-cta">
      <span class="muted">Cloning writes job.yaml and versions/v1.yaml to the selected repository's artifact branch.</span>
      <button
        type="button"
        class="primary"
        disabled={!templateConnectionId || busy}
        onclick={() => onCloneTemplate?.(selectedTemplate)}
      >
        Create job from template
      </button>
    </div>
  </div>
{:else if mode === 'create' && newJob}
  <form class="create-form" onsubmit={onSubmitNewJob} oninput={() => onMarkNewJobEdited?.()}>
    <div class="inspector-head">
      <div>
        <h2>New scheduled job</h2>
        <p class="muted">Define when Copilot runs, which repository and runtime execute it, and what instructions it follows.</p>
      </div>
      <div class="head-actions">
        <button type="button" onclick={onCancelNewJob}>Cancel</button>
        <button type="submit" class="primary" disabled={!newJob.connectionId || busy}>Create job</button>
      </div>
    </div>

    {#if readyRepos.length === 0}
      <div class="branch-guidance">
        <p>
          <strong>No repository has a ready artifact branch yet.</strong>
          {#if initializableRepos.length > 0}
            Initialize the artifact branch for <span class="mono">{initializableRepos[0]!.name}</span> to persist scheduled jobs.
          {:else}
            Connect a GitHub repository in <a href="/setup">Settings</a> to create scheduled jobs.
          {/if}
        </p>
        {#if initializableRepos.length > 0}
          <button type="button" class="primary" disabled={busy} onclick={() => onInitializeBranch?.(initializableRepos[0]!)}>
            Initialize artifact branch
          </button>
        {/if}
      </div>
    {/if}

    {#if newJob.error}
      <p class="notice" role="alert">{newJob.error}</p>
    {/if}

    <div class="create-body">
      <div class="create-col">
        <div class="field">
          <label for={`${uid}-new-name`}>Job name</label>
          <input id={`${uid}-new-name`} type="text" placeholder="nightly-security-sweep" bind:value={newJob.name} required />
        </div>
        <div class="field">
          <label for={`${uid}-new-desc`}>Short description</label>
          <input id={`${uid}-new-desc`} type="text" placeholder="What this recurring Copilot session checks or produces" bind:value={newJob.description} />
        </div>
        <div class="field">
          <label for={`${uid}-new-cron`}>Schedule (5-field cron) &amp; timezone</label>
          <div class="field-pair">
            <input id={`${uid}-new-cron`} class="mono-input" type="text" bind:value={newJob.cron} />
            <select aria-label="New job timezone" bind:value={newJob.timezone}>
              {#each availableTimezones as tz (tz)}<option>{tz}</option>{/each}
            </select>
          </div>
          <div class="preset-row">
            {#each schedulePresets.slice(0, 4) as preset (preset.cron)}
              <button type="button" class="preset-btn" onclick={() => { newJob.cron = preset.cron; }}>{preset.label}</button>
            {/each}
          </div>
          <p class="field-hint" class:error={!newCronState.valid}>
            {`${newCronState.text}${newUpcomingRuns.length > 0 ? ` · Next: ${newUpcomingRuns.join(', ')}` : ''}`}
          </p>
        </div>
        <div class="field">
          <label for={`${uid}-new-model`}>Model &amp; reasoning effort</label>
          <div class="field-pair">
            <select id={`${uid}-new-model`} bind:value={newJob.model} disabled={modelCatalog.length === 0}>
              {#if modelCatalog.length === 0}
                <option value="">{catalogsLoaded ? 'No Copilot models loaded' : 'Loading models…'}</option>
              {:else}
                {#each modelCatalog as model (model)}<option>{model}</option>{/each}
              {/if}
            </select>
            <select aria-label="New job reasoning effort" bind:value={newJob.effort}>
              {#each JOB_EFFORTS_LIST as effort (effort)}<option>{effort}</option>{/each}
            </select>
          </div>
          {#if catalogsLoaded && modelCatalog.length === 0}
            <p class="field-hint">Link a Copilot account in <a href="/settings/copilot">Settings</a> to choose a model.</p>
          {/if}
        </div>
        <div class="field">
          <span class="field-label">Runtime</span>
          <div class="segmented" role="group" aria-label="New job runtime">
            {#each JOB_RUNTIMES_LIST as rt (rt)}
              <button type="button" class:on={newJob.runtime === rt} onclick={() => { newJob.runtime = rt; onMarkNewJobEdited?.(); }}>{runtimeLabels[rt]}</button>
            {/each}
          </div>
        </div>
        <div class="field">
          <label for={`${uid}-new-repo`}>Target repository &amp; branch</label>
          <div class="field-pair">
            <select id={`${uid}-new-repo`} bind:value={newJob.connectionId} disabled={readyRepos.length === 0}>
              {#if readyRepos.length === 0}
                <option value="">No ready GitHub repositories</option>
              {:else}
                {#each readyRepos as repo (repo.connectionId)}
                  <option value={repo.connectionId}>{repo.name}</option>
                {/each}
              {/if}
            </select>
            <input aria-label="New job target branch" class="mono-input" type="text" bind:value={newJob.branch} />
          </div>
        </div>
        <div class="field">
          <span class="field-label">Output policy</span>
          <div class="segmented" role="group" aria-label="New job output policy">
            {#each JOB_POLICIES_LIST as pol (pol)}
              <button type="button" class:on={newJob.policy === pol} onclick={() => { newJob.policy = pol; onMarkNewJobEdited?.(); }}>{outputPolicyLabels[pol]}</button>
            {/each}
          </div>
          <p class="field-hint">{outputPolicyHints[newJob.policy]}</p>
        </div>
      </div>

      <div class="create-col editor-col">
        <div class="field grow">
          <label for={`${uid}-new-inst`}>Session instructions (Markdown · saved as v1)</label>
          <textarea id={`${uid}-new-inst`} class="instructions-area" bind:value={newJob.instructions}></textarea>
        </div>
        {#if readyRepos.length > 0}
          <div class="quick-fill">
            <span class="muted">Or start from a recipe:</span>
            {#each starterTemplates.slice(0, 3) as tpl (tpl.id)}
              <button
                type="button"
                class="preset-btn"
                disabled={busy}
                onclick={() => onCloneTemplate?.(tpl, { connectionId: newJob.connectionId, targetBranch: newJob.branch.trim() || 'main' })}
              >
                {tpl.name}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  </form>
{:else if job && contract}
  <div class="contract-panel" class:split aria-label="Execution contract">
    {#if savedChanges.length}
      <div class="notice field" role="alert">
        <strong>The saved contract changed.</strong>
        {#each savedChanges as [label, before, after]}
          <span>{label}: {before || 'None'} → {after || 'None'}</span>
        {/each}
        <span>Revert to the saved contract or keep your draft and review it before saving.</span>
        <button type="button" disabled={busy} onclick={onKeepContract}>Keep my contract</button>
      </div>
    {/if}
    <div class="field">
      <div class="field-top">
        <label for={`${uid}-cron`}>Schedule &amp; timezone</label>
        <span class="muted">{cronState.valid ? cronState.text : 'Invalid cron'}</span>
      </div>
      <div class="field-pair">
        <input id={`${uid}-cron`} class="mono-input" type="text" bind:value={contract.cron} />
        <select aria-label="Timezone" bind:value={contract.timezone}>
          {#each timezoneOptions as tz (tz)}<option>{tz}</option>{/each}
        </select>
      </div>
      <div class="preset-row">
        {#each schedulePresets.slice(0, 4) as preset (preset.cron)}
          <button
            type="button"
            class="preset-btn"
            class:active={contract.cron.trim() === preset.cron}
            onclick={() => { contract.cron = preset.cron; }}
          >
            {preset.label}
          </button>
        {/each}
      </div>
      {#if upcomingRuns.length > 0}
        <div class="next-runs" data-numeric>
          <span class="muted">Next:</span>
          {#each upcomingRuns as fire, idx (idx)}
            <span class="chip mono">{fire}</span>
          {/each}
        </div>
      {:else}
        <p class="field-hint error">{cronState.text}</p>
      {/if}
    </div>

    <div class="field">
      <div class="field-top">
        <label for={`${uid}-model`}>Model &amp; reasoning effort</label>
        <span class="muted">Copilot model</span>
      </div>
      <select id={`${uid}-model`} bind:value={contract.model} disabled={modelOptions.length === 0}>
        {#if modelOptions.length === 0}
          <option value="">{catalogsLoaded ? 'No Copilot models loaded' : 'Loading models…'}</option>
        {:else}
          {#if !contract.model}<option value="">Select a model…</option>{/if}
          {#each modelOptions as model (model)}<option>{model}</option>{/each}
        {/if}
      </select>
      {#if catalogsLoaded && modelOptions.length === 0}
        <p class="field-hint">Link a Copilot account in <a href="/settings/copilot">Settings</a> to load models.</p>
      {/if}
      <div class="segmented" role="group" aria-label="Reasoning effort">
        {#each JOB_EFFORTS_LIST as effort (effort)}
          <button
            type="button"
            class:on={contract.reasoningEffort === effort}
            onclick={() => { contract.reasoningEffort = effort; }}
          >
            {effort.charAt(0).toUpperCase() + effort.slice(1)}
          </button>
        {/each}
      </div>
    </div>

    <div class="field">
      <div class="field-top">
        <span class="field-label">Runtime &amp; BYOC loadout</span>
        <span class="muted">{contract.runtime === 'byoc' ? 'BYOC jobs cannot run yet' : 'No factory skills or MCP tools'}</span>
      </div>
      <div class="segmented" role="group" aria-label="Execution runtime">
        {#each JOB_RUNTIMES_LIST as rt (rt)}
          <button
            type="button"
            class:on={contract.runtime === rt}
            onclick={() => { contract.runtime = rt; }}
          >
            {rt === 'byoc' ? 'BYOC' : rt === 'factory_managed' ? 'Factory' : 'GitHub'}
          </button>
        {/each}
      </div>
      {#if contract.runtime === 'byoc'}
        <div class="loadout-group">
          <span class="muted sub-label">Skills</span>
          {#if skillOptions.length > 0}
            <div class="chip-grid">
              {#each skillOptions as skill (skill)}
                {@const attached = contract.skills.includes(skill)}
                <button
                  type="button"
                  class="toggle-chip mono"
                  class:on={attached}
                  aria-pressed={attached}
                  onclick={() => toggleLoadoutItem(contract, 'skills', skill)}
                >
                  {skill}
                </button>
              {/each}
            </div>
          {:else}
            <p class="field-hint">No skills in this factory yet. Add skills in <a href="/settings/skills">Skills</a>.</p>
          {/if}
        </div>
        <div class="loadout-group">
          <span class="muted sub-label">MCP servers</span>
          {#if mcpOptions.length > 0}
            <div class="chip-grid">
              {#each mcpOptions as server (server)}
                {@const attached = contract.mcpServers.includes(server)}
                <button
                  type="button"
                  class="toggle-chip mono"
                  class:on={attached}
                  aria-pressed={attached}
                  onclick={() => toggleLoadoutItem(contract, 'mcpServers', server)}
                >
                  {server}
                </button>
              {/each}
            </div>
          {:else}
            <p class="field-hint">No MCP servers configured yet. Add servers in <a href="/settings/mcp-servers">MCP servers</a>.</p>
          {/if}
        </div>
      {:else}
        <p class="field-hint">Only BYOC definitions can store a loadout. The scheduler does not execute BYOC jobs.</p>
      {/if}
    </div>

    <div class="field">
      <div class="field-top">
        <label for={`${uid}-branch`}>Target repository &amp; output policy</label>
      </div>
      <div class="repo-readonly-row">
        <span class="readonly-repo mono" data-testid="readonly-target-repo">{job.targetRepo}</span>
        {#if selectedJobRepo}
          <StatusChip
            status={{
              family: repoBranchTone(selectedJobRepo),
              label: repoBranchLabel(selectedJobRepo),
            }}
          />
        {/if}
      </div>
      <input id={`${uid}-branch`} aria-label="Target branch" class="mono-input" type="text" bind:value={contract.targetBranch} />
      <div class="segmented" role="group" aria-label="Output policy">
        {#each JOB_POLICIES_LIST as pol (pol)}
          <button
            type="button"
            class:on={contract.outputPolicy === pol}
            onclick={() => { contract.outputPolicy = pol; }}
          >
            {outputPolicyLabels[pol]}
          </button>
        {/each}
      </div>
      <p class="field-hint">{outputPolicyHints[contract.outputPolicy]}</p>
    </div>

    <div class="contract-foot">
      <span class="muted">{contractDirty ? 'Unsaved contract changes' : 'Contract synced'}</span>
      <div class="foot-actions">
        {#if contractDirty}
          <button type="button" disabled={busy} onclick={onRevertContract}>Revert</button>
        {/if}
        <button
          type="button"
          class="primary"
          disabled={!contractDirty || savedChanges.length > 0 || !cronState.valid || busy}
          onclick={onSaveContract}
        >
          Save contract
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .contract-panel {
    padding: var(--space-3) var(--space-4);
    border-inline-end: 1px solid var(--line);
    background: var(--canvas);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .contract-panel.split { overflow: auto; min-inline-size: 0; }
  .inspector-head {
    padding: var(--space-4) var(--space-5);
    border-block-end: 1px solid var(--line);
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .inspector-head h2 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .inspector-head p { margin: var(--space-1) 0 0; }
  .title-block { flex: 1; min-inline-size: 200px; }
  .title-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .head-actions, .foot-actions, .empty-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .confirm-delete { border-color: var(--danger); background: var(--danger); color: var(--surface); }
  .confirm-delete:hover:not(:disabled) { background: var(--danger); filter: brightness(0.92); }
  .health-header { padding: var(--space-3) var(--space-5); border-block-end: 1px solid var(--line); background: var(--quiet); display: flex; flex-direction: column; gap: var(--space-3); }
  .health-meta { color: var(--muted); font-size: var(--text-label); }
  .schedule-problem { margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius); border: 1px solid color-mix(in srgb, var(--amber-mark) 45%, transparent); background: var(--amber-fill); color: var(--amber-ink); font-size: var(--text-label); }
  .inspector-empty { padding: var(--space-5); }
  .branch-guidance {
    padding: var(--space-3) var(--space-5);
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .branch-guidance p { margin: 0; font-size: var(--text-label); }
  .repo-readonly-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
  }
  .readonly-repo { font-size: var(--text-label); font-weight: 600; color: var(--ink); }
  .field { display: flex; flex-direction: column; gap: var(--space-1); }
  .field.grow { flex: 1; }
  .field-top {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: var(--space-2);
  }
  .field label, .field-label {
    font-size: var(--text-label);
    font-weight: 700;
    color: var(--ink);
  }
  .field-pair { display: grid; grid-template-columns: minmax(0, 1fr) 128px; gap: var(--space-2); }
  .mono, .mono-input { font-family: var(--mono); }
  .preset-row { display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .preset-btn {
    min-height: var(--target);
    padding: 0 var(--space-3);
    font-size: var(--text-label);
    font-weight: 600;
    color: var(--muted);
    border-color: var(--line);
  }
  .preset-btn.active { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
  .next-runs {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--text-label);
  }
  .field-hint { margin: 0; font-size: var(--text-label); color: var(--muted); }
  .field-hint.error { color: var(--danger); font-weight: 600; }
  .segmented {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    overflow: hidden;
    background: var(--surface);
  }
  .segmented button {
    border: 0;
    border-radius: 0;
    border-inline-end: 1px solid var(--line);
    background: transparent;
    color: var(--muted);
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-label);
  }
  .segmented button:last-child { border-inline-end: 0; }
  .segmented button.on { background: var(--selection); color: var(--action-hover); }
  .loadout-group { display: flex; flex-direction: column; gap: var(--space-1); }
  .sub-label { font-size: var(--text-label); font-weight: 600; }
  .chip-grid { display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .toggle-chip {
    min-height: var(--target);
    padding: 0 var(--space-3);
    font-size: var(--text-label);
    border-color: var(--line);
    color: var(--muted);
    background: var(--surface);
  }
  .toggle-chip.on {
    background: var(--selection);
    border-color: var(--action);
    color: var(--action-hover);
  }
  .contract-foot {
    margin-block-start: auto;
    padding-block-start: var(--space-3);
    border-block-start: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .template-meta-strip {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
  }
  .meta-cell {
    padding: var(--space-3) var(--space-4);
    border-inline-end: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: var(--text-label);
  }
  .meta-cell:last-child { border-inline-end: 0; }
  .meta-label { color: var(--muted); font-weight: 600; }
  .template-preview {
    padding: var(--space-4) var(--space-5);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .section-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: var(--space-2);
  }
  .section-bar h3 { margin: 0; font-size: var(--text-section); }
  .code-preview {
    margin: 0;
    padding: var(--space-4);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font: var(--text-body)/1.5 var(--mono);
  }
  .template-cta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .create-form { display: flex; flex-direction: column; flex: 1; }
  .create-body {
    padding: var(--space-4) var(--space-5);
    display: grid;
    grid-template-columns: minmax(280px, 380px) minmax(0, 1fr);
    gap: var(--space-5);
    flex: 1;
  }
  .create-col { display: flex; flex-direction: column; gap: var(--space-3); }
  .instructions-area {
    flex: 1;
    min-block-size: 126px;
    inline-size: 100%;
    resize: vertical;
    font: var(--text-body)/1.5 var(--mono);
  }
  .quick-fill { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-label); }
  .sr-only {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  @media (max-width: 1260px) {
    .field-pair { grid-template-columns: minmax(0, 1fr) 96px; }
  }
  @media (max-width: 960px) {
    .create-body { grid-template-columns: minmax(0, 1fr); }
    .contract-panel { border-inline-end: 0; border-block-end: 1px solid var(--line); }
    .template-meta-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
