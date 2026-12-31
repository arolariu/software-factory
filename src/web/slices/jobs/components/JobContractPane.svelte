<script lang="ts">
  import { tick } from 'svelte';
  import type { JobDto, JobRepositoryStatusDto } from '../../../../shared/slices/jobs/schemas.js';
  import type { JobContractDocument } from '../../../../shared/slices/jobs/yaml-schema.js';
  import { useShell } from '../../../shell/context.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import { studioSave } from '../../../shell/ui/keys.js';
  import { tooltip } from '../../../shell/ui/tooltip.svelte.js';
  import CronSchedulePresets from './CronSchedulePresets.svelte';
  import type { JobCreateAction, PendingJobCreate } from '../job-confirmations.js';
  import { jobGuidance, scheduleProblem } from '../contract-guidance.js';
  import {
    JOB_EFFORTS_LIST,
    JOB_POLICIES_LIST,
    JOB_RUNTIMES_LIST,
  } from '../constants.js';
  import {
    buildBlankJobCreateInput,
    buildTemplateCreateInput,
    createInitialNewJobForm,
    describeCron,
    formatShortDate,
    hasRunningExecution,
    healthMetaText,
    previewSchedule,
    isRepoReadyForJobs,
    jobKey,
    outputPolicyHints,
    outputPolicyLabels,
    repoBranchLabel,
    repoBranchTone,
    runNowTitle,
    runtimeLabels,
    starterTemplates,
    type FactoryCatalogs,
    type JobTemplate,
    type NewJobFormState,
  } from '../model.js';

  let {
    mode,
    uid,
    busy,
    split = false,
    modelCatalog = { state: 'loading', models: [] },
    readyRepos = [],
    initializableRepos = [],
    job = null,
    selectedJobRepo = null,
    contract = $bindable(null),
    contractDirty = false,
    savedChanges = [],
    selectedTemplate = undefined,
    templateConnectionId = $bindable(''),
    newJob = $bindable(),
    preview,
    confirmingDelete = $bindable(false),
    onKeepContract,
    onRevertContract,
    onSaveContract,
    submitting = false,
    pendingCreates = [],
    onViewSaved,
    jobs = [],
    onInitializeBranch,
    onCreateJob,
    onCancelNewJob,
    onMarkNewJobEdited,
    onRunNow,
    onTogglePause,
    onConfirmDelete,
    onOpenTemplates,
    onOpenBlankJob,
  }: {
    mode: 'edit' | 'template' | 'create' | 'header' | 'empty' | 'recovery';
    uid: string;
    busy: boolean;
    split?: boolean;
    modelCatalog?: FactoryCatalogs;
    readyRepos?: readonly JobRepositoryStatusDto[];
    initializableRepos?: readonly JobRepositoryStatusDto[];
    job?: JobDto | null;
    selectedJobRepo?: JobRepositoryStatusDto | null;
    contract?: JobContractDocument | null;
    contractDirty?: boolean;
    savedChanges?: ReadonlyArray<readonly [string, string, string]>;
    selectedTemplate?: JobTemplate;
    templateConnectionId?: string;
    newJob?: NewJobFormState;
    preview?: ReturnType<typeof previewSchedule>;
    confirmingDelete?: boolean;
    onKeepContract?: () => void;
    onRevertContract?: () => void;
    onSaveContract?: () => void;
    submitting?: boolean;
    pendingCreates?: PendingJobCreate[];
    onViewSaved?: (key: string) => void;
    jobs?: readonly JobDto[];
    onInitializeBranch?: (repo: JobRepositoryStatusDto) => void;
    onCreateJob?: (action: JobCreateAction) => void;
    onCancelNewJob?: () => void;
    onMarkNewJobEdited?: () => void;
    onRunNow?: () => Promise<void>;
    onTogglePause?: () => void;
    onConfirmDelete?: () => void;
    onOpenTemplates?: () => void;
    onOpenBlankJob?: () => void;
  } = $props();

  const shell = useShell();
  const targetId = $derived(mode === 'template' ? templateConnectionId : newJob?.connectionId);
  const held = $derived(pendingCreates.some(({ repo }) => repo.connectionId === targetId));
  const createBlocked = $derived(busy || !targetId || held || modelCatalog.state === 'loading');
  const existingNames = $derived(jobs.filter((item) => item.connectionId === targetId).map((item) => item.name));
  const recipeFields = ['name', 'description', 'cron', 'timezone', 'instructions', 'effort', 'runtime', 'policy'] as const;
  let recipeDraft: NewJobFormState | undefined;
  let recipeBaseline: Pick<NewJobFormState, typeof recipeFields[number]> = createInitialNewJobForm();

  async function fillFromRecipe(template: JobTemplate, trigger: HTMLButtonElement) {
    const draft = newJob;
    if (!draft || busy) return;
    if (recipeDraft !== draft) { recipeDraft = draft; recipeBaseline = createInitialNewJobForm(); }
    if (recipeFields.some((field) => draft[field] !== recipeBaseline[field])) {
      const replace = await shell.confirm?.({
        title: 'Replace your edits?',
        message: `${template.name} replaces the name, description, schedule, instructions, reasoning effort, runtime and output policy.`,
        tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Replace edits',
      });
      if (!replace || busy || !trigger.isConnected || draft !== newJob) return;
    }
    const { name, description, contract, instructions } = buildTemplateCreateInput(template, existingNames, draft.model, draft.branch);
    recipeBaseline = {
      name, description, instructions, cron: contract.cron, timezone: contract.timezone,
      effort: contract.reasoningEffort, runtime: contract.runtime, policy: contract.outputPolicy,
    };
    Object.assign(draft, recipeBaseline, { error: '' });
    onMarkNewJobEdited?.();
  }

  function cloneTemplate() {
    if (!selectedTemplate || createBlocked) return;
    const input = buildTemplateCreateInput(selectedTemplate, existingNames, modelCatalog.models[0]);
    onCreateJob?.({ input, template: selectedTemplate });
  }

  function submitNewJob(event: SubmitEvent) {
    event.preventDefault();
    if (createBlocked || !newJob) return;
    const built = buildBlankJobCreateInput(newJob, jobs);
    if (!built.ok) { newJob.error = built.error; return; }
    onCreateJob?.({ input: built.input });
  }

  async function startSeparateJob(pending: PendingJobCreate, trigger: HTMLButtonElement) {
    const { drafts, accessVersion } = shell;
    const confirmed = await shell.confirm?.({
      title: 'Start a separate job?',
      message: `Stop tracking the original request for ${pending.hold.request.name} on ${pending.repo.name}?`,
      detail: 'This won’t cancel the request. Creating another job could activate two schedules. Nothing new is sent yet.',
      cancelLabel: 'Keep original request', confirmLabel: 'Start a separate job',
    });
    if (confirmed && !busy && trigger.isConnected && shell.drafts === drafts && shell.accessVersion === accessVersion) pending.resolve();
  }

  let jobHeading = $state<HTMLHeadingElement>();
  async function runNow(trigger: HTMLButtonElement) {
    await onRunNow?.();
    await tick();
    if (trigger.isConnected && document.activeElement === document.body) {
      (trigger.disabled ? jobHeading : trigger)?.focus();
    }
  }

  const cronState = $derived(contract ? describeCron(contract.cron) : { valid: false, text: '' });
  const creationNotice = 'Creating this job writes job.yaml and versions/v1.yaml to the selected repository’s artifact branch and activates the schedule.';
  const targetHint = $derived(readyRepos.length && !targetId ? `${uid}-target-hint` : undefined);
  const modelFallback = $derived(modelCatalog.state === 'loading' ? 'Loading models…' : 'Runtime default');
  const modelOptions = $derived.by(() => {
    const set = new Set(modelCatalog.models);
    if (contract?.model) set.add(contract.model);
    return [...set];
  });
</script>

{#snippet creationStatus()}
  <div class="branch-guidance">
    {#if targetHint}
      <p id={targetHint} role="status">The target repository changed or became unavailable. Choose a ready repository to create this job.</p>
    {:else}
      <p role="status">Creating job… Wait for confirmation before leaving.</p>
    {/if}
  </div>
{/snippet}

{#snippet modelHelp()}
  {#if modelCatalog.state === 'loading'}
    {#if mode !== 'edit'}<p class="field-hint" role="status">Wait for models to load before creating this job.</p>{/if}
  {:else if modelCatalog.state !== 'ready'}
    <p class="field-hint" role="status">
      {#if modelCatalog.state === 'unlinked'}
        Link a Copilot account in <a href="/settings/copilot">Settings</a> to load models.
      {:else if modelCatalog.state === 'needs_auth'}
        Reconnect Copilot in <a href="/settings/copilot">Settings</a> to load models.
      {:else if modelCatalog.state === 'empty'}
        No eligible models for this account. Check Copilot access in <a href="/settings/copilot">Settings</a>.
      {:else}
        Copilot models are unavailable. Reload Jobs to try again.
      {/if}
    </p>
  {/if}
{/snippet}

{#if mode === 'recovery'}
  {#each pendingCreates as pending (pending.repo.connectionId)}
    {@const { repo, hold, saved } = pending}
    {@const { name, contract: original } = hold.request}
    <div class="branch-guidance recovery" role={hold.state === 'unknown' && !saved ? 'alert' : 'status'}>
      {#if submitting || hold.state === 'sending'}
        <p>Creating {name} on {repo.name}. Leaving Jobs won’t cancel the request.</p>
      {:else if saved}
        <p>A job named <strong>{saved.name}</strong> is saved on {repo.name}. Review it before creating another schedule.</p>
        <button type="button" disabled={busy} onclick={() => onViewSaved?.(jobKey(saved))}>View saved job</button>
      {:else if hold.state === 'confirmed'}
        <p>The server confirmed creation of <strong>{name}</strong> on {repo.name}. Sync to check the saved job.</p>
        <button type="button" disabled={busy} onclick={(event) => startSeparateJob(pending, event.currentTarget)}>Start a separate job</button>
      {:else if hold.state === 'closed'}
        <p>The original request for <strong>{name}</strong> on {repo.name} can no longer be retried. Check the saved jobs before starting a separate schedule.</p>
        <button type="button" disabled={busy} onclick={(event) => startSeparateJob(pending, event.currentTarget)}>Start a separate job</button>
      {:else if pending.retryable}
        <div>
          <p>Sync found no <strong>{name}</strong> on {repo.name}. Retrying may activate the original schedule. Later edits aren’t included.</p>
          <details>
            <summary>Original schedule and instructions</summary>
            <p>{original.targetBranch} · {original.cron} ({original.timezone}) · {runtimeLabels[original.runtime]} · {original.model || 'Runtime default'} · {original.reasoningEffort}</p>
            <p>{outputPolicyHints[original.outputPolicy]}</p>
            <pre class="code-preview">{hold.request.instructions}</pre>
          </details>
        </div>
        <div class="head-actions">
          <button type="button" disabled={busy} onclick={() => onCreateJob?.({ retry: pending })}>Retry original request</button>
          <button type="button" disabled={busy} onclick={(event) => startSeparateJob(pending, event.currentTarget)}>Start a separate job</button>
        </div>
      {:else if repo.syncErrorCode || repo.creationCheck?.status === 'unconfirmed'}
        <p>Sync could not verify creation of <strong>{name}</strong> on {repo.name}. The schedule may already be active. Check the artifact branch and sync again before retrying.</p>
      {:else}
        <p>Creation of <strong>{name}</strong> on {repo.name} is unconfirmed. The schedule may already be active. Sync to check.</p>
      {/if}
    </div>
  {/each}
{:else if mode === 'header' && job && contract && preview}
  {@const latestVersion = job.versions.at(-1)?.version ?? 0}
  {@const selectedJobBranchReady = !!selectedJobRepo && isRepoReadyForJobs(selectedJobRepo)}
  {@const selectedJobRunning = hasRunningExecution([job])}
  <div class="inspector-head">
    <div class="title-block">
      <div class="title-line">
        <h2 tabindex="-1" bind:this={jobHeading}>{job.name}</h2>
        <span class="chip mono">{`v${latestVersion}`}</span>
        <StatusChip status={{ family: job.status === 'active' ? 'ready' : 'waiting', label: job.status === 'active' ? 'Active' : 'Paused' }} />
      </div>
      <p class="muted">{job.description}</p>
    </div>
    <div class="head-actions">
      <button type="button" disabled={busy || selectedJobRunning || !selectedJobBranchReady}
        {@attach tooltip(runNowTitle(selectedJobRunning, selectedJobBranchReady))} onclick={(event) => runNow(event.currentTarget)}>Run now</button>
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
    <span class="health-meta" data-numeric>{healthMetaText(job, preview, contract.timezone)}</span>
    {#if job.lastScheduleProblem}
      {@const problem = scheduleProblem(job.lastScheduleProblem.code)}
      <p class="schedule-problem" role="status">
        Last scheduled slot skipped · {formatShortDate(job.lastScheduleProblem.at)}. {problem.message}
      </p>
      {#if problem.detail}<details><summary>Schedule details</summary><code>{problem.detail}</code></details>{/if}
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
        <select id={`${uid}-tpl-repo`} bind:value={templateConnectionId} aria-describedby={targetHint} disabled={submitting}>
          {#if targetHint}<option value="" disabled>Choose a repository</option>{/if}
          {#each readyRepos as repo (repo.connectionId)}
            <option value={repo.connectionId}>{repo.name}</option>
          {/each}
        </select>
      {/if}
      <button
        type="button"
        class="primary"
        disabled={createBlocked}
        onclick={cloneTemplate}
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
          Resolve any artifact branch issues or connect a GitHub repository in <a href="/repositories">Repositories</a>.
        {/if}
      </p>
      {#if initializableRepos.length > 0}
        <button type="button" class="primary" disabled={busy} onclick={() => onInitializeBranch?.(initializableRepos[0]!)}>
          Initialize artifact branch
        </button>
      {/if}
    </div>
  {:else if targetHint || submitting}
    {@render creationStatus()}
  {/if}

  <div class="template-meta-strip">
    <div class="meta-cell">
      <span class="meta-label">Schedule</span>
      <strong>{`${describeCron(selectedTemplate.cron).text} (${selectedTemplate.timezone})`}</strong>
      <span class="mono">{selectedTemplate.cron}</span>
    </div>
    <div class="meta-cell">
      <span class="meta-label">Model &amp; effort</span>
      <strong>{modelCatalog.models[0] ?? modelFallback}</strong>
      <span class="muted">{`Reasoning: ${selectedTemplate.reasoningEffort}`}</span>
      {@render modelHelp()}
    </div>
    <div class="meta-cell">
      <span class="meta-label">Runtime</span>
      <strong>{runtimeLabels[selectedTemplate.runtime]}</strong>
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
      <span class="muted">{creationNotice}</span>
      <button
        type="button"
        class="primary"
        disabled={createBlocked}
        onclick={cloneTemplate}
      >
        Create job from template
      </button>
    </div>
  </div>
{:else if mode === 'create' && newJob}
  {@const newPreview = previewSchedule(newJob.cron, newJob.timezone, new Date())}
  <form class="create-form" onsubmit={submitNewJob} oninput={() => onMarkNewJobEdited?.()}>
    <div class="inspector-head">
      <div class="title-block">
        <h2>New scheduled job</h2>
        <p class="muted">{creationNotice}</p>
        <p class="field-hint" role="status">{outputPolicyHints[newJob.policy]}</p>
      </div>
      <div class="head-actions">
        <button type="button" disabled={submitting} onclick={onCancelNewJob}>{held ? 'Close draft' : 'Cancel'}</button>
        <button type="submit" class="primary" disabled={createBlocked}>Create job</button>
      </div>
    </div>

    {#if readyRepos.length === 0}
      <div class="branch-guidance">
        <p>
          <strong>No repository has a ready artifact branch yet.</strong>
          {#if initializableRepos.length > 0}
            Initialize the artifact branch for <span class="mono">{initializableRepos[0]!.name}</span> to persist scheduled jobs.
          {:else}
            Resolve any artifact branch issues or connect a GitHub repository in <a href="/repositories">Repositories</a>.
          {/if}
        </p>
        {#if initializableRepos.length > 0}
          <button type="button" class="primary" disabled={busy} onclick={() => onInitializeBranch?.(initializableRepos[0]!)}>
            Initialize artifact branch
          </button>
        {/if}
      </div>
    {:else if targetHint || submitting}
      {@render creationStatus()}
    {/if}

    {#if newJob.error}
      <p class="notice" role="alert">{newJob.error}</p>
    {/if}

    <fieldset class="create-body" disabled={submitting} aria-label="New job details">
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
          <input id={`${uid}-new-cron`} class="mono-input" type="text" bind:value={newJob.cron} />
          <CronSchedulePresets creating bind:cron={newJob.cron} bind:timezone={newJob.timezone} preview={newPreview} onEdit={onMarkNewJobEdited} />
        </div>
        <div class="field">
          <label for={`${uid}-new-model`}>Model &amp; reasoning effort</label>
          <div class="field-pair">
            <select id={`${uid}-new-model`} bind:value={newJob.model} disabled={modelOptions.length === 0}>
              {#if modelOptions.length === 0}
                <option value="">{modelFallback}</option>
              {:else}
                {#each modelOptions as model (model)}<option>{model}</option>{/each}
              {/if}
            </select>
            <select aria-label="New job reasoning effort" bind:value={newJob.effort}>
              {#each JOB_EFFORTS_LIST as effort (effort)}<option>{effort}</option>{/each}
            </select>
          </div>
          {@render modelHelp()}
        </div>
        <div class="field">
          <span class="field-label">Runtime</span>
          <div class="segmented" role="group" aria-label="New job runtime">
            {#each JOB_RUNTIMES_LIST as rt (rt)}
              <button type="button" class:on={newJob.runtime === rt} aria-pressed={newJob.runtime === rt} onclick={() => { newJob.runtime = rt; onMarkNewJobEdited?.(); }}>{runtimeLabels[rt]}</button>
            {/each}
          </div>
        </div>
        <div class="field">
          <label for={`${uid}-new-repo`}>Target repository &amp; branch</label>
          <div class="field-pair">
            <select id={`${uid}-new-repo`} bind:value={newJob.connectionId} disabled={readyRepos.length === 0} aria-describedby={targetHint}>
              {#if readyRepos.length === 0}
                <option value="">No ready GitHub repositories</option>
              {:else}
                {#if targetHint}<option value="" disabled>Choose a repository</option>{/if}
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
              <button type="button" class:on={newJob.policy === pol} aria-pressed={newJob.policy === pol} onclick={() => { newJob.policy = pol; onMarkNewJobEdited?.(); }}>{outputPolicyLabels[pol]}</button>
            {/each}
          </div>
          {#if jobGuidance(newJob.runtime, newJob.policy)}<p class="notice" role="status">{jobGuidance(newJob.runtime, newJob.policy)}</p>{/if}
        </div>
      </div>

      <div class="create-col editor-col">
        <div class="field grow">
          <label for={`${uid}-new-inst`}>Session instructions (Markdown · saved as v1)</label>
          <textarea id={`${uid}-new-inst`} class="instructions-area" bind:value={newJob.instructions}></textarea>
        </div>
        {#if readyRepos.length > 0}
          <div class="quick-fill">
            <span class="muted">Fill the form without saving:</span>
            {#each starterTemplates.slice(0, 3) as tpl (tpl.id)}
              <button
                type="button"
                class="preset-btn"
                disabled={busy}
                onclick={(event) => void fillFromRecipe(tpl, event.currentTarget)}
              >
                {tpl.name}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    </fieldset>
  </form>
{:else if job && contract && preview}
  <div class="contract-panel" class:split aria-label="Execution contract" use:studioSave>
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
      <input id={`${uid}-cron`} class="mono-input" type="text" bind:value={contract.cron} />
      <CronSchedulePresets {preview} bind:cron={contract.cron} bind:timezone={contract.timezone} />
    </div>

    <div class="field">
      <div class="field-top">
        <label for={`${uid}-model`}>Model &amp; reasoning effort</label>
        <span class="muted">Copilot model</span>
      </div>
      <select id={`${uid}-model`} bind:value={contract.model} disabled={modelOptions.length === 0}>
        {#if !contract.model}<option value="">{modelFallback}</option>{/if}
        {#each modelOptions as model (model)}<option>{model}</option>{/each}
      </select>
      {@render modelHelp()}
      <div class="segmented" role="group" aria-label="Reasoning effort">
        {#each JOB_EFFORTS_LIST as effort (effort)}
          <button
            type="button"
            class:on={contract.reasoningEffort === effort}
            aria-pressed={contract.reasoningEffort === effort}
            onclick={() => { contract.reasoningEffort = effort; }}
          >
            {effort.charAt(0).toUpperCase() + effort.slice(1)}
          </button>
        {/each}
      </div>
    </div>

    <div class="field">
      <div class="field-top">
        <span class="field-label">Runtime</span>
      </div>
      <div class="segmented" role="group" aria-label="Execution runtime">
        {#each JOB_RUNTIMES_LIST as rt (rt)}
          <button
            type="button"
            class:on={contract.runtime === rt}
            aria-pressed={contract.runtime === rt}
            onclick={() => { contract.runtime = rt; }}
          >
            {rt === 'factory_managed' ? 'Factory' : 'GitHub'}
          </button>
        {/each}
      </div>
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
            aria-pressed={contract.outputPolicy === pol}
            onclick={() => { contract.outputPolicy = pol; }}
          >
            {outputPolicyLabels[pol]}
          </button>
        {/each}
      </div>
      <p class="field-hint">{outputPolicyHints[contract.outputPolicy]}</p>
      {#if jobGuidance(contract.runtime, contract.outputPolicy)}<p class="notice" role="status">{jobGuidance(contract.runtime, contract.outputPolicy)}</p>{/if}
    </div>

    <div class="contract-foot">
      <span class="muted" class:dirty={contractDirty}>{contractDirty ? 'Unsaved contract changes' : 'Contract synced'}</span>
      <div class="foot-actions">
        {#if contractDirty}
          <button type="button" disabled={busy} onclick={onRevertContract}>Revert</button>
        {/if}
        <button
          type="button"
          class="primary"
          disabled={!contractDirty || savedChanges.length > 0 || !preview.valid || busy}
          data-save onclick={onSaveContract}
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
  .inspector-head h2:focus { outline: 2px solid var(--link); outline-offset: 2px; }
  .inspector-head p { margin: var(--space-1) 0 0; }
  .title-block { flex: 1; min-inline-size: 200px; }
  .title-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .head-actions, .foot-actions, .empty-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .confirm-delete { border-color: var(--danger); background: var(--danger); color: var(--surface); }
  .confirm-delete:hover:not(:disabled) { background: var(--danger); filter: brightness(0.92); }
  .health-header { padding: var(--space-3) var(--space-5); border-block-end: 1px solid var(--line); background: var(--quiet); display: flex; flex-direction: column; gap: var(--space-3); }
  .health-meta { color: var(--muted); font-size: var(--text-label); }
  .schedule-problem { margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius); border: 1px solid var(--line); background: var(--slate-fill); color: var(--slate-ink); font-size: var(--text-label); }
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
  .recovery { border: 1px solid var(--line); border-radius: var(--radius); overflow-wrap: anywhere; }
  .recovery .code-preview { max-block-size: 12rem; overflow: auto; }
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
  .preset-btn {
    min-height: var(--target);
    padding: 0 var(--space-3);
    font-size: var(--text-label);
    font-weight: 600;
    color: var(--muted);
    border-color: var(--line);
  }
  .field-hint { margin: 0; font-size: var(--text-label); color: var(--muted); }
  .segmented {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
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
    min-inline-size: 0;
    border: 0;
    margin: 0;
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
