<script lang="ts">
  import { onMount } from 'svelte';
  import type { ApiDto } from '../../shared/api/schemas.js';
  import { readCopilotCatalog } from '../portal-read.js';
  import { lineDiff } from '../settings/line-diff.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import { icons } from '../shell/icons.js';
  import { pageTitles } from '../shell/routes.js';
  import StatusChip from '../status/StatusChip.svelte';
  import {
    availableTimezones, averageCredits, createJobFromTemplate, describeCron, FACTORY_WIDE_REPO, formatDuration,
    jobAttention, loadJobsState, nextScheduledRuns, outputPolicyLabels, passRate, pendingDraftCount, runtimeLabels,
    saveJobsState, schedulePresets, starterTemplates,
    type JobContract, type JobExecution, type JobRuntime, type JobTemplate, type OutputPolicy, type ReasoningEffort,
    type ScheduledJob,
  } from './jobs-model.js';

  type RailMode = 'jobs' | 'templates';
  type FilterMode = 'all' | 'decision' | 'active' | 'paused' | 'failed';
  type StudioTab = 'instructions' | 'diff' | 'output';

  const uid = $props.id();
  const runtimes: readonly JobRuntime[] = ['byoc', 'factory_managed', 'github_managed'];
  const efforts: readonly ReasoningEffort[] = ['low', 'medium', 'high'];
  const policies: readonly OutputPolicy[] = ['report_only', 'draft_issues', 'draft_pr'];

  const initialJobs = loadJobsState();
  let jobs = $state<ScheduledJob[]>(initialJobs);
  let railMode = $state<RailMode>('jobs');
  let filterText = $state('');
  let filterStatus = $state<FilterMode>('all');
  let selectedJobId = $state<string | null>(initialJobs[0]?.id ?? null);
  let selectedTemplateId = $state<string>(starterTemplates[0]!.id);
  let creating = $state(false);
  let studioTab = $state<StudioTab>('instructions');
  let editorExpanded = $state(false);
  let selectedRunNumber = $state<number | null>(null);
  let inspectedVersion = $state<number | null>(null);
  let diffBaseVersion = $state<number | null>(null);
  let confirmingDelete = $state(false);
  let statusNotice = $state('');

  // Editable contract draft for the currently selected job
  let draftContract = $state<JobContract | null>(null);
  let draftInstructions = $state('');
  let changeNote = $state('');

  // New blank job form state
  let newName = $state('');
  let newDescription = $state('');
  let newCron = $state('30 7 * * 1-5');
  let newTimezone = $state('UTC');
  let newRepo = $state(FACTORY_WIDE_REPO);
  let newBranch = $state('main');
  let newModel = $state('');
  let newEffort = $state<ReasoningEffort>('medium');
  let newRuntime = $state<JobRuntime>('byoc');
  let newPolicy = $state<OutputPolicy>('draft_issues');
  let newInstructions = $state('# Scheduled Copilot Job\n\n1. Inspect the target repository state.\n2. Summarize findings with file paths and evidence.\n3. Stage outputs according to the configured policy without pushing directly.');
  let createError = $state('');

  // Live catalogs loaded strictly from the factory's own APIs (no mock defaults)
  let repoCatalog = $state<string[]>([FACTORY_WIDE_REPO]);
  let modelCatalog = $state<string[]>([]);
  let skillCatalog = $state<string[]>([]);
  let mcpCatalog = $state<string[]>([]);
  let catalogsLoaded = $state(false);

  const activeCount = $derived(jobs.filter((job) => job.status === 'active').length);
  const pausedCount = $derived(jobs.filter((job) => job.status === 'paused').length);
  const decisionCount = $derived(jobs.filter((job) => pendingDraftCount(job) > 0).length);
  const totalMeasuredCredits = $derived.by(() => {
    let sum = 0;
    for (const job of jobs) {
      for (const run of job.executions) {
        if (run.credits !== null) sum += run.credits;
      }
    }
    return Math.round(sum * 10) / 10;
  });

  const filteredJobs = $derived.by(() => {
    const q = filterText.trim().toLowerCase();
    return jobs.filter((job) => {
      const attn = jobAttention(job);
      if (filterStatus === 'decision' && attn.family !== 'decision') return false;
      if (filterStatus === 'active' && job.status !== 'active') return false;
      if (filterStatus === 'paused' && job.status !== 'paused') return false;
      if (filterStatus === 'failed' && attn.family !== 'failed') return false;
      if (q && !`${job.name} ${job.description} ${job.targetRepo} ${job.model}`.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  const selectedJob = $derived(jobs.find((job) => job.id === selectedJobId) ?? null);
  const selectedTemplate = $derived<JobTemplate>(
    starterTemplates.find((tpl) => tpl.id === selectedTemplateId) ?? starterTemplates[0]!,
  );

  const currentVersion = $derived(selectedJob ? selectedJob.versions.at(-1)! : null);
  const latestExecutions = $derived(selectedJob ? selectedJob.executions.slice(-10) : []);
  const selectedRun = $derived.by<JobExecution | null>(() => {
    if (!selectedJob || selectedJob.executions.length === 0) return null;
    if (selectedRunNumber !== null) {
      const found = selectedJob.executions.find((run) => run.number === selectedRunNumber);
      if (found) return found;
    }
    return selectedJob.executions.at(-1) ?? null;
  });
  const selectedRunPendingDrafts = $derived(
    selectedRun?.drafts?.filter((draft) => draft.status === 'pending').length ?? 0,
  );

  const cronState = $derived(draftContract ? describeCron(draftContract.cron) : { valid: true, text: '' });
  const upcomingRuns = $derived(draftContract && cronState.valid ? nextScheduledRuns(draftContract.cron, draftContract.timezone) : []);
  const newCronState = $derived(describeCron(newCron));
  const newUpcomingRuns = $derived(newCronState.valid ? nextScheduledRuns(newCron, newTimezone) : []);

  const contractDirty = $derived.by(() => {
    if (!selectedJob || !draftContract) return false;
    return (
      draftContract.cron !== selectedJob.cron ||
      draftContract.timezone !== selectedJob.timezone ||
      draftContract.targetRepo !== selectedJob.targetRepo ||
      draftContract.targetBranch !== selectedJob.targetBranch ||
      draftContract.model !== selectedJob.model ||
      draftContract.reasoningEffort !== selectedJob.reasoningEffort ||
      draftContract.runtime !== selectedJob.runtime ||
      draftContract.outputPolicy !== selectedJob.outputPolicy ||
      draftContract.skills.join(',') !== selectedJob.skills.join(',') ||
      draftContract.mcpServers.join(',') !== selectedJob.mcpServers.join(',')
    );
  });

  const instructionsDirty = $derived(
    currentVersion !== null && inspectedVersion === currentVersion.version && draftInstructions !== currentVersion.body,
  );

  const activeDiff = $derived.by(() => {
    if (!selectedJob || selectedJob.versions.length < 2) return null;
    const targetVer = selectedJob.versions.at(-1)!;
    const baseVer = selectedJob.versions.find((v) => v.version === diffBaseVersion) ?? selectedJob.versions.at(-2)!;
    return {
      from: baseVer.version,
      to: targetVer.version,
      lines: lineDiff(baseVer.body, targetVer.body),
    };
  });

  function syncDraftFromJob(job: ScheduledJob | null) {
    if (!job) {
      draftContract = null;
      draftInstructions = '';
      inspectedVersion = null;
      diffBaseVersion = null;
      selectedRunNumber = null;
      return;
    }
    draftContract = {
      cron: job.cron,
      timezone: job.timezone,
      targetRepo: job.targetRepo,
      targetBranch: job.targetBranch,
      model: job.model,
      reasoningEffort: job.reasoningEffort,
      runtime: job.runtime,
      skills: [...job.skills],
      mcpServers: [...job.mcpServers],
      outputPolicy: job.outputPolicy,
    };
    const latest = job.versions.at(-1)!;
    inspectedVersion = latest.version;
    diffBaseVersion = job.versions.length >= 2 ? job.versions.at(-2)!.version : null;
    draftInstructions = latest.body;
    selectedRunNumber = job.executions.at(-1)?.number ?? null;
    changeNote = '';
    confirmingDelete = false;
  }

  $effect(() => {
    syncDraftFromJob(selectedJob);
  });

  function persist(next: ScheduledJob[]) {
    jobs = next;
    saveJobsState(next);
  }

  function selectJob(id: string) {
    railMode = 'jobs';
    creating = false;
    selectedJobId = id;
    studioTab = 'instructions';
    statusNotice = '';
  }

  function updateJob(id: string, mutate: (job: ScheduledJob) => ScheduledJob) {
    persist(jobs.map((job) => (job.id === id ? mutate(job) : job)));
  }

  function saveContract() {
    if (!selectedJob || !draftContract || !cronState.valid) return;
    const saved = { ...draftContract, skills: [...draftContract.skills], mcpServers: [...draftContract.mcpServers] };
    if (saved.runtime !== 'byoc') {
      saved.skills = [];
      saved.mcpServers = [];
    }
    updateJob(selectedJob.id, (job) => ({ ...job, ...saved }));
    statusNotice = `Saved execution contract for ${selectedJob.name}.`;
  }

  function revertContract() {
    if (!selectedJob) return;
    syncDraftFromJob(selectedJob);
    statusNotice = 'Reverted unsaved contract changes.';
  }

  function toggleLoadoutItem(kind: 'skills' | 'mcpServers', item: string) {
    if (!draftContract || draftContract.runtime !== 'byoc') return;
    const list = draftContract[kind];
    draftContract[kind] = list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
  }

  function selectVersion(version: number) {
    if (!selectedJob) return;
    const entry = selectedJob.versions.find((v) => v.version === version);
    if (!entry) return;
    inspectedVersion = version;
    draftInstructions = entry.body;
    if (version < selectedJob.versions.at(-1)!.version) diffBaseVersion = version;
  }

  function saveNewVersion() {
    if (!selectedJob || !currentVersion || !draftInstructions.trim()) return;
    const nextNum = currentVersion.version + 1;
    const note = changeNote.trim() || `Updated instructions (v${nextNum})`;
    updateJob(selectedJob.id, (job) => ({
      ...job,
      versions: [
        ...job.versions,
        { version: nextNum, savedAt: new Date().toISOString(), note, body: draftInstructions },
      ],
    }));
    inspectedVersion = nextNum;
    diffBaseVersion = currentVersion.version;
    changeNote = '';
    statusNotice = `Saved ${selectedJob.name} instructions as v${nextNum}.`;
  }

  const modelOptions = $derived.by(() => {
    const set = new Set(modelCatalog);
    if (draftContract?.model) set.add(draftContract.model);
    return [...set];
  });
  const repoOptions = $derived.by(() => {
    const set = new Set(repoCatalog);
    if (draftContract?.targetRepo) set.add(draftContract.targetRepo);
    return [...set];
  });
  const skillOptions = $derived.by(() => {
    const set = new Set(skillCatalog);
    for (const s of draftContract?.skills ?? []) set.add(s);
    return [...set];
  });
  const mcpOptions = $derived.by(() => {
    const set = new Set(mcpCatalog);
    for (const m of draftContract?.mcpServers ?? []) set.add(m);
    return [...set];
  });

  function togglePause() {
    if (!selectedJob) return;
    const nextStatus = selectedJob.status === 'active' ? 'paused' : 'active';
    updateJob(selectedJob.id, (job) => ({ ...job, status: nextStatus }));
    statusNotice = nextStatus === 'paused' ? `Paused ${selectedJob.name}.` : `Resumed ${selectedJob.name}.`;
  }

  function resolveDraft(runNumber: number, draftId: string, resolution: 'published' | 'discarded') {
    if (!selectedJob) return;
    updateJob(selectedJob.id, (job) => ({
      ...job,
      executions: job.executions.map((run) => {
        if (run.number !== runNumber || !run.drafts) return run;
        const nextDrafts = run.drafts.map((d) => (d.id === draftId ? { ...d, status: resolution } : d));
        const stillPending = nextDrafts.some((d) => d.status === 'pending');
        return {
          ...run,
          drafts: nextDrafts,
          outcome: stillPending ? 'needs_decision' : 'succeeded',
          summary: stillPending ? run.summary : 'All staged outputs resolved by owner.',
        };
      }),
    }));
    statusNotice = resolution === 'published' ? 'Draft published to target repository.' : 'Draft discarded.';
  }

  function deleteSelectedJob() {
    if (!selectedJob) return;
    const removedName = selectedJob.name;
    const remaining = jobs.filter((job) => job.id !== selectedJob.id);
    persist(remaining);
    selectedJobId = remaining[0]?.id ?? null;
    confirmingDelete = false;
    statusNotice = `Deleted job ${removedName}.`;
  }

  function cloneTemplate(template: JobTemplate) {
    const defaultRepo = repoCatalog[1] ?? FACTORY_WIDE_REPO;
    const defaultModel = modelCatalog[0] ?? '';
    const created = createJobFromTemplate(template, jobs.map((j) => j.name), defaultRepo, defaultModel);
    persist([created, ...jobs]);
    railMode = 'jobs';
    creating = false;
    selectedJobId = created.id;
    studioTab = 'instructions';
    statusNotice = `Created ${created.name} from ${template.name}. Customize its schedule, model, and instructions below.`;
  }

  function openNewJobForm() {
    creating = true;
    railMode = 'jobs';
    createError = '';
    newName = '';
    newDescription = '';
    if (!newModel && modelCatalog[0]) newModel = modelCatalog[0];
    if (newRepo === FACTORY_WIDE_REPO && repoCatalog[1]) newRepo = repoCatalog[1];
    statusNotice = '';
  }

  function submitNewJob(event: SubmitEvent) {
    event.preventDefault();
    const slug = newName.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!slug) {
      createError = 'Enter a job name (for example nightly-security-sweep).';
      return;
    }
    if (jobs.some((j) => j.name.toLowerCase() === slug)) {
      createError = `A job named "${slug}" already exists. Choose a distinct name.`;
      return;
    }
    if (!newCronState.valid) {
      createError = newCronState.text;
      return;
    }
    const created: ScheduledJob = {
      id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: slug,
      description: newDescription.trim() || 'Scheduled Copilot session.',
      status: 'active',
      cron: newCron.trim(),
      timezone: newTimezone,
      targetRepo: newRepo,
      targetBranch: newBranch.trim() || 'main',
      model: newModel,
      reasoningEffort: newEffort,
      runtime: newRuntime,
      skills: [],
      mcpServers: [],
      outputPolicy: newPolicy,
      versions: [{
        version: 1,
        savedAt: new Date().toISOString(),
        note: 'Initial version',
        body: newInstructions.trim() || '# Instructions\n',
      }],
      executions: [],
    };
    persist([created, ...jobs]);
    creating = false;
    selectedJobId = created.id;
    studioTab = 'instructions';
    statusNotice = `Created scheduled job ${created.name} (v1).`;
  }

  function runTileTone(outcome: JobExecution['outcome']): 'ready' | 'failed' | 'decision' | 'working' {
    if (outcome === 'needs_decision') return 'decision';
    if (outcome === 'failed') return 'failed';
    if (outcome === 'running') return 'working';
    return 'ready';
  }

  function outcomeLabel(outcome: JobExecution['outcome']): string {
    if (outcome === 'needs_decision') return 'Needs publish';
    if (outcome === 'failed') return 'Failed';
    if (outcome === 'running') return 'Running';
    return 'Succeeded';
  }

  function formatRunCredits(run: JobExecution, compact = false): string {
    if (run.credits !== null) return compact ? `${run.credits}cr` : `${run.credits} cr`;
    return run.outcome === 'running' ? (compact ? 'live' : 'running') : (compact ? '—' : 'unmeasured');
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (confirmingDelete) confirmingDelete = false;
    else if (creating) creating = false;
    else if (editorExpanded) editorExpanded = false;
  }

  function formatShortDate(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }) + ' UTC';
  }

  onMount(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.allSettled([
      fetch('/api/connections', { signal })
        .then(async (res) => {
          if (!res.ok) return;
          const body = await res.json() as { items?: Array<{ name?: string }> };
          const names = (body.items ?? []).map((item) => item.name).filter((n): n is string => typeof n === 'string' && n.length > 0);
          if (!signal.aborted) {
            repoCatalog = [FACTORY_WIDE_REPO, ...new Set(names)];
          }
        }),
      fetch('/api/settings/skills', { signal })
        .then(async (res) => {
          if (!res.ok) return;
          const body = await res.json() as { items?: Array<{ name?: string }> };
          const names = (body.items ?? []).map((item) => item.name).filter((n): n is string => typeof n === 'string' && n.length > 0);
          if (!signal.aborted) skillCatalog = [...new Set(names)];
        }),
      fetch('/api/settings/mcp-servers', { signal })
        .then(async (res) => {
          if (!res.ok) return;
          const body = await res.json() as { items?: Array<{ name?: string }> };
          const names = (body.items ?? []).map((item) => item.name).filter((n): n is string => typeof n === 'string' && n.length > 0);
          if (!signal.aborted) mcpCatalog = [...new Set(names)];
        }),
      fetch('/api/copilot/accounts', { signal })
        .then(async (res) => {
          if (!res.ok) return;
          const accounts = await res.json() as Partial<ApiDto<'copilotAccounts'>>;
          const items = Array.isArray(accounts.items) ? accounts.items : [];
          const account = items.find((item) => item.id === accounts.defaultAccountId) ?? items[0];
          if (!account || account.state === 'needs_auth' || signal.aborted) return;
          const catalog = await readCopilotCatalog(account.id, signal);
          if (!signal.aborted && Array.isArray(catalog.models)) {
            const ids = catalog.models.filter((m) => m.policy !== 'disabled').map((m) => m.id);
            modelCatalog = [...new Set(ids)];
            if (!newModel && modelCatalog[0]) newModel = modelCatalog[0];
          }
        }),
    ]).finally(() => {
      if (!signal.aborted) catalogsLoaded = true;
    });
    return () => controller.abort();
  });
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="jobs-page">
  <PageHeader
    title={pageTitles.jobs}
    context={jobs.length === 0
      ? 'Factory-wide scheduled Copilot sessions'
      : `${activeCount} active · ${pausedCount} paused${decisionCount > 0 ? ` · ${decisionCount} awaiting publish` : ''}`}
  >
    {#snippet actions()}
      <button type="button" class="primary" data-primary-action onclick={openNewJobForm}>
        <svg class="btn-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.plus} vector-effect="non-scaling-stroke" /></svg>
        New job
      </button>
    {/snippet}
  </PageHeader>

  {#if statusNotice}
    <p class="notice status-banner" role="status">
      <span>{statusNotice}</span>
      <button type="button" class="quiet-action" onclick={() => { statusNotice = ''; }}>Dismiss</button>
    </p>
  {/if}

  <div class="workbench">
    <section class="sheet register" aria-label="Jobs and starter templates">
      <div class="mode-switch" role="tablist" aria-label="Register view">
        <button
          type="button"
          role="tab"
          aria-selected={railMode === 'jobs'}
          class="mode-tab"
          class:active={railMode === 'jobs'}
          onclick={() => { railMode = 'jobs'; }}
        >
          My Jobs <span class="tab-count" data-numeric>({jobs.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={railMode === 'templates'}
          class="mode-tab"
          class:active={railMode === 'templates'}
          onclick={() => { railMode = 'templates'; creating = false; }}
        >
          Starter Templates <span class="tab-count" data-numeric>({starterTemplates.length})</span>
        </button>
      </div>

      {#if railMode === 'jobs'}
        <div class="filter-bar">
          <label class="sr-only" for={`${uid}-filter`}>Filter jobs</label>
          <input
            id={`${uid}-filter`}
            type="search"
            placeholder="Filter jobs…"
            bind:value={filterText}
          />
          <label class="sr-only" for={`${uid}-status`}>Status filter</label>
          <select id={`${uid}-status`} bind:value={filterStatus}>
            <option value="all">All ({jobs.length})</option>
            <option value="decision">Needs publish ({decisionCount})</option>
            <option value="active">Active ({activeCount})</option>
            <option value="paused">Paused ({pausedCount})</option>
            <option value="failed">Failed</option>
          </select>
        </div>

        {#if jobs.length === 0}
          <div class="state-panel empty-register">
            <p class="state-heading">No scheduled jobs yet</p>
            <p class="muted">Schedule recurring Copilot sessions for nightly CI triage, dependency audits, or daily PR digests. Every external write waits for your publish approval.</p>
            <div class="empty-actions">
              <button type="button" class="primary" onclick={() => { railMode = 'templates'; }}>Browse starter templates</button>
              <button type="button" onclick={openNewJobForm}>Create blank job</button>
            </div>
          </div>
        {:else if filteredJobs.length === 0}
          <div class="state-panel empty-register">
            <p class="state-heading">No jobs match this filter</p>
            <p class="muted">Clear the search text or switch back to All jobs.</p>
            <button type="button" onclick={() => { filterText = ''; filterStatus = 'all'; }}>Clear filters</button>
          </div>
        {:else}
          <ul class="job-list">
            {#each filteredJobs as job (job.id)}
              {@const attn = jobAttention(job)}
              {@const rate = passRate(job.executions)}
              {@const avg = averageCredits(job.executions)}
              {@const current = !creating && selectedJobId === job.id}
              <li>
                <button
                  type="button"
                  class="job-row"
                  class:selected={current}
                  aria-current={current ? 'true' : undefined}
                  onclick={() => selectJob(job.id)}
                >
                  <div class="row-top">
                    <span class="job-name">{job.name}</span>
                    <StatusChip status={{ family: attn.family, label: attn.label }} />
                  </div>
                  <div class="row-meta">
                    <span>{describeCron(job.cron).text}</span>
                    <span>{runtimeLabels[job.runtime]}{job.model ? ` · ${job.model}` : ''}</span>
                  </div>
                  <div class="row-meta">
                    <span><span class="mono">v{job.versions.at(-1)?.version ?? 1}</span> · {outputPolicyLabels[job.outputPolicy]}</span>
                    <span data-numeric>
                      {#if rate !== null}
                        {rate}% ok{#if avg !== null} · {avg} cr avg{/if}
                      {:else}
                        Not run yet
                      {/if}
                    </span>
                  </div>
                </button>
              </li>
            {/each}
          </ul>
        {/if}

        <div class="register-foot" data-numeric>
          <span>{activeCount} active · {pausedCount} paused</span>
          <span>{totalMeasuredCredits > 0 ? `${totalMeasuredCredits} credits measured` : 'No measured runs'}</span>
        </div>
      {:else}
        <div class="template-intro">
          <p class="muted">Select a tested recipe to inspect its full instructions and schedule, then clone it into your factory in one click.</p>
        </div>
        <ul class="job-list">
          {#each starterTemplates as template (template.id)}
            {@const current = selectedTemplate.id === template.id}
            <li>
              <button
                type="button"
                class="job-row"
                class:selected={current}
                aria-current={current ? 'true' : undefined}
                onclick={() => { selectedTemplateId = template.id; }}
              >
                <div class="row-top">
                  <span class="job-name">{template.name}</span>
                  <span class="chip">{outputPolicyLabels[template.outputPolicy]}</span>
                </div>
                <p class="template-desc muted">{template.description}</p>
                <div class="row-meta">
                  <span>{describeCron(template.cron).text}</span>
                  <span>{runtimeLabels[template.runtime]}</span>
                </div>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="sheet inspector" aria-label="Job inspector">
      {#if railMode === 'templates'}
        <div class="inspector-head">
          <div>
            <h2>{selectedTemplate.name}</h2>
            <p class="muted">{selectedTemplate.description}</p>
          </div>
          <div class="head-actions">
            <button type="button" class="primary" onclick={() => cloneTemplate(selectedTemplate)}>
              Use this template
            </button>
          </div>
        </div>

        <div class="template-meta-strip">
          <div class="meta-cell">
            <span class="meta-label">Schedule</span>
            <strong>{describeCron(selectedTemplate.cron).text} ({selectedTemplate.timezone})</strong>
            <span class="mono">{selectedTemplate.cron}</span>
          </div>
          <div class="meta-cell">
            <span class="meta-label">Model &amp; effort</span>
            <strong>{modelCatalog[0] ?? 'Selected on job'}</strong>
            <span class="muted">Reasoning: {selectedTemplate.reasoningEffort}</span>
          </div>
          <div class="meta-cell">
            <span class="meta-label">Runtime &amp; loadout</span>
            <strong>{runtimeLabels[selectedTemplate.runtime]}</strong>
            <span class="muted">
              {selectedTemplate.runtime === 'byoc' ? 'Attach factory skills & MCP on job' : 'No skills or MCP (BYOC only)'}
            </span>
          </div>
          <div class="meta-cell">
            <span class="meta-label">Output policy</span>
            <strong>{outputPolicyLabels[selectedTemplate.outputPolicy]}</strong>
            <span class="muted">Owner approves external writes</span>
          </div>
        </div>

        <div class="template-preview roomy">
          <div class="section-bar">
            <h3>Included instructions (Markdown)</h3>
            <span class="mono muted">Clones as v1 · fully editable after creation</span>
          </div>
          <pre class="code-preview">{selectedTemplate.instructions}</pre>
          <div class="template-cta">
            <span class="muted">Cloning creates an active draft job in My Jobs with this contract pre-filled.</span>
            <button type="button" class="primary" onclick={() => cloneTemplate(selectedTemplate)}>
              Create job from template
            </button>
          </div>
        </div>
      {:else if creating}
        <form class="create-form" onsubmit={submitNewJob}>
          <div class="inspector-head">
            <div>
              <h2>New scheduled job</h2>
              <p class="muted">Define when Copilot runs, which model and runtime execute it, and what instructions it follows.</p>
            </div>
            <div class="head-actions">
              <button type="button" onclick={() => { creating = false; }}>Cancel</button>
              <button type="submit" class="primary">Create job</button>
            </div>
          </div>

          {#if createError}
            <p class="notice" role="alert">{createError}</p>
          {/if}

          <div class="create-body">
            <div class="create-col">
              <div class="field">
                <label for={`${uid}-new-name`}>Job name</label>
                <input id={`${uid}-new-name`} type="text" placeholder="nightly-security-sweep" bind:value={newName} required />
              </div>
              <div class="field">
                <label for={`${uid}-new-desc`}>Short description</label>
                <input id={`${uid}-new-desc`} type="text" placeholder="What this recurring Copilot session checks or produces" bind:value={newDescription} />
              </div>
              <div class="field">
                <label for={`${uid}-new-cron`}>Schedule (5-field cron) &amp; timezone</label>
                <div class="field-pair">
                  <input id={`${uid}-new-cron`} class="mono-input" type="text" bind:value={newCron} />
                  <select aria-label="New job timezone" bind:value={newTimezone}>
                    {#each availableTimezones as tz (tz)}<option value={tz}>{tz}</option>{/each}
                  </select>
                </div>
                <div class="preset-row">
                  {#each schedulePresets.slice(0, 4) as preset (preset.cron)}
                    <button type="button" class="preset-btn" onclick={() => { newCron = preset.cron; }}>{preset.label}</button>
                  {/each}
                </div>
                <p class="field-hint" class:error={!newCronState.valid}>
                  {newCronState.text}{#if newUpcomingRuns.length > 0} · Next: {newUpcomingRuns.join(', ')}{/if}
                </p>
              </div>
              <div class="field">
                <label for={`${uid}-new-model`}>Model &amp; reasoning effort</label>
                <div class="field-pair">
                  <select id={`${uid}-new-model`} bind:value={newModel} disabled={modelCatalog.length === 0}>
                    {#if modelCatalog.length === 0}
                      <option value="">{catalogsLoaded ? 'No Copilot models loaded' : 'Loading models…'}</option>
                    {:else}
                      {#each modelCatalog as model (model)}<option value={model}>{model}</option>{/each}
                    {/if}
                  </select>
                  <select aria-label="New job reasoning effort" bind:value={newEffort}>
                    {#each efforts as effort (effort)}<option value={effort}>{effort}</option>{/each}
                  </select>
                </div>
                {#if catalogsLoaded && modelCatalog.length === 0}
                  <p class="field-hint">Link a Copilot account in <a href="/settings/copilot">Settings</a> to choose a model.</p>
                {/if}
              </div>
              <div class="field">
                <span class="field-label">Runtime</span>
                <div class="segmented" role="group" aria-label="New job runtime">
                  {#each runtimes as rt (rt)}
                    <button type="button" class:on={newRuntime === rt} onclick={() => { newRuntime = rt; }}>{runtimeLabels[rt]}</button>
                  {/each}
                </div>
              </div>
              <div class="field">
                <label for={`${uid}-new-repo`}>Target repository &amp; branch</label>
                <div class="field-pair">
                  <select id={`${uid}-new-repo`} bind:value={newRepo}>
                    {#each repoCatalog as repo (repo)}<option value={repo}>{repo}</option>{/each}
                  </select>
                  <input aria-label="New job target branch" class="mono-input" type="text" bind:value={newBranch} />
                </div>
              </div>
              <div class="field">
                <span class="field-label">Output policy</span>
                <div class="segmented" role="group" aria-label="New job output policy">
                  {#each policies as pol (pol)}
                    <button type="button" class:on={newPolicy === pol} onclick={() => { newPolicy = pol; }}>{outputPolicyLabels[pol]}</button>
                  {/each}
                </div>
              </div>
            </div>

            <div class="create-col editor-col">
              <div class="field grow">
                <label for={`${uid}-new-inst`}>Session instructions (Markdown · saved as v1)</label>
                <textarea id={`${uid}-new-inst`} class="instructions-area" bind:value={newInstructions}></textarea>
              </div>
              <div class="quick-fill">
                <span class="muted">Or start from a recipe:</span>
                {#each starterTemplates.slice(0, 3) as tpl (tpl.id)}
                  <button type="button" class="preset-btn" onclick={() => cloneTemplate(tpl)}>{tpl.name}</button>
                {/each}
              </div>
            </div>
          </div>
        </form>
      {:else if selectedJob && draftContract && currentVersion}
        {@const avg = averageCredits(selectedJob.executions)}
        {@const rate = passRate(selectedJob.executions)}
        <div class="inspector-head">
          <div class="title-block">
            <div class="title-line">
              <h2>{selectedJob.name}</h2>
              <span class="chip mono">v{currentVersion.version}</span>
              <StatusChip status={{ family: selectedJob.status === 'active' ? 'ready' : 'waiting', label: selectedJob.status === 'active' ? 'Active' : 'Paused' }} />
            </div>
            <p class="muted">{selectedJob.description}</p>
          </div>
          <div class="head-actions">
            <button type="button" disabled title="Scheduled job execution backend is not connected yet">Run now</button>
            <button type="button" onclick={togglePause}>{selectedJob.status === 'active' ? 'Pause' : 'Resume'}</button>
            {#if confirmingDelete}
              <button type="button" class="confirm-delete" onclick={deleteSelectedJob}>Confirm delete</button>
              <button type="button" onclick={() => { confirmingDelete = false; }}>Cancel</button>
            {:else}
              <button type="button" class="danger-action" onclick={() => { confirmingDelete = true; }}>Delete</button>
            {/if}
          </div>
        </div>

        <div class="health-header" aria-label="Recent execution history">
          <div class="health-top">
            <strong>Last {latestExecutions.length > 0 ? latestExecutions.length : 10} executions</strong>
            <span class="health-meta" data-numeric>
              {#if upcomingRuns[0] && selectedJob.status === 'active'}
                Next fire: {upcomingRuns[0]}
              {:else if selectedJob.status === 'paused'}
                Schedule paused
              {:else}
                Check cron syntax
              {/if}
              {#if rate !== null} · {rate}% passed{/if}
              {#if avg !== null} · Avg {avg} cr/run{/if}
            </span>
          </div>

          {#if latestExecutions.length > 0}
            <div class="health-bars" role="group" aria-label="Execution runs">
              {#each latestExecutions as run (run.number)}
                {@const isSelected = selectedRun?.number === run.number}
                {@const tone = runTileTone(run.outcome)}
                <button
                  type="button"
                  class="run-tile"
                  class:selected={isSelected}
                  data-tone={tone}
                  aria-pressed={isSelected}
                  aria-label={`Execution #${run.number}, ${run.outcome.replace('_', ' ')}, ${run.credits !== null ? `${run.credits} credits` : 'in progress'}`}
                  onclick={() => { selectedRunNumber = run.number; }}
                >
                  <span class="mono">#{run.number}</span>
                  <span class="tile-metric" data-numeric>
                    {#if run.outcome === 'needs_decision'}
                      {@const count = run.drafts?.filter((d) => d.status === 'pending').length ?? 1}
                      {count} {count === 1 ? 'draft' : 'drafts'}
                    {:else if run.outcome === 'failed'}
                      failed
                    {:else}
                      {formatRunCredits(run, true)}
                    {/if}
                  </span>
                </button>
              {/each}
            </div>

            {#if selectedRun}
              <div
                class="run-summary-bar"
                data-decision={selectedRunPendingDrafts > 0 ? 'true' : undefined}
                data-failed={selectedRun.outcome === 'failed' ? 'true' : undefined}
              >
                <div class="run-summary-copy">
                  <strong data-numeric>
                    Run #{selectedRun.number} ({formatShortDate(selectedRun.startedAt)} · {formatDuration(selectedRun.durationSec)} · {formatRunCredits(selectedRun)} · v{selectedRun.version}):
                  </strong>
                  <span>{selectedRun.summary}</span>
                </div>
                <div class="run-summary-actions">
                  {#if selectedRunPendingDrafts > 0}
                    <button type="button" class="primary" onclick={() => { studioTab = 'output'; }}>
                      Review {selectedRunPendingDrafts} {selectedRunPendingDrafts === 1 ? 'draft' : 'drafts'}
                    </button>
                  {:else}
                    <button type="button" onclick={() => { studioTab = 'output'; }}>Inspect output</button>
                  {/if}
                </div>
              </div>
            {/if}
          {:else}
            <div class="run-summary-bar">
              <span>No executions recorded yet. Recent runs, credits, and staged outputs will appear here once the job scheduler backend runs this job.</span>
            </div>
          {/if}
        </div>

        <div class="dual-body" class:expanded={editorExpanded}>
          {#if !editorExpanded}
            <div class="contract-panel" aria-label="Execution contract">
              <div class="field">
                <div class="field-top">
                  <label for={`${uid}-cron`}>Schedule &amp; timezone</label>
                  <span class="muted">{cronState.valid ? cronState.text : 'Invalid cron'}</span>
                </div>
                <div class="field-pair">
                  <input id={`${uid}-cron`} class="mono-input" type="text" bind:value={draftContract.cron} />
                  <select aria-label="Timezone" bind:value={draftContract.timezone}>
                    {#each availableTimezones as tz (tz)}<option value={tz}>{tz}</option>{/each}
                  </select>
                </div>
                <div class="preset-row">
                  {#each schedulePresets.slice(0, 4) as preset (preset.cron)}
                    <button
                      type="button"
                      class="preset-btn"
                      class:active={draftContract.cron.trim() === preset.cron}
                      onclick={() => { if (draftContract) draftContract.cron = preset.cron; }}
                    >
                      {preset.label}
                    </button>
                  {/each}
                </div>
                {#if cronState.valid && upcomingRuns.length > 0}
                  <div class="next-runs" data-numeric>
                    <span class="muted">Next:</span>
                    {#each upcomingRuns as fire, idx (idx)}
                      <span class="chip mono">{fire}</span>
                    {/each}
                  </div>
                {:else if !cronState.valid}
                  <p class="field-hint error">{cronState.text}</p>
                {/if}
              </div>

              <div class="field">
                <div class="field-top">
                  <label for={`${uid}-model`}>Model &amp; reasoning effort</label>
                  <span class="muted">Copilot model</span>
                </div>
                <select id={`${uid}-model`} bind:value={draftContract.model} disabled={modelOptions.length === 0}>
                  {#if modelOptions.length === 0}
                    <option value="">{catalogsLoaded ? 'No Copilot models loaded' : 'Loading models…'}</option>
                  {:else}
                    {#if !draftContract.model}<option value="">Select a model…</option>{/if}
                    {#each modelOptions as model (model)}<option value={model}>{model}</option>{/each}
                  {/if}
                </select>
                {#if catalogsLoaded && modelOptions.length === 0}
                  <p class="field-hint">Link a Copilot account in <a href="/settings/copilot">Settings</a> to load models.</p>
                {/if}
                <div class="segmented" role="group" aria-label="Reasoning effort">
                  {#each efforts as effort (effort)}
                    <button
                      type="button"
                      class:on={draftContract.reasoningEffort === effort}
                      onclick={() => { if (draftContract) draftContract.reasoningEffort = effort; }}
                    >
                      {effort.charAt(0).toUpperCase() + effort.slice(1)}
                    </button>
                  {/each}
                </div>
              </div>

              <div class="field">
                <div class="field-top">
                  <span class="field-label">Runtime &amp; BYOC loadout</span>
                  <span class="muted">{draftContract.runtime === 'byoc' ? 'Runner receives skills & MCP' : 'No skills or MCP'}</span>
                </div>
                <div class="segmented" role="group" aria-label="Execution runtime">
                  {#each runtimes as rt (rt)}
                    <button
                      type="button"
                      class:on={draftContract.runtime === rt}
                      onclick={() => { if (draftContract) draftContract.runtime = rt; }}
                    >
                      {rt === 'byoc' ? 'BYOC' : rt === 'factory_managed' ? 'Factory' : 'GitHub'}
                    </button>
                  {/each}
                </div>
                {#if draftContract.runtime === 'byoc'}
                  <div class="loadout-group">
                    <span class="muted sub-label">Skills</span>
                    {#if skillOptions.length > 0}
                      <div class="chip-grid">
                        {#each skillOptions as skill (skill)}
                          {@const attached = draftContract.skills.includes(skill)}
                          <button
                            type="button"
                            class="toggle-chip mono"
                            class:on={attached}
                            aria-pressed={attached}
                            onclick={() => toggleLoadoutItem('skills', skill)}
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
                          {@const attached = draftContract.mcpServers.includes(server)}
                          <button
                            type="button"
                            class="toggle-chip mono"
                            class:on={attached}
                            aria-pressed={attached}
                            onclick={() => toggleLoadoutItem('mcpServers', server)}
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
                  <p class="field-hint">Skills and MCP tools attach to BYOC Runner sessions only. Switch runtime to BYOC to attach loadouts.</p>
                {/if}
              </div>

              <div class="field">
                <div class="field-top">
                  <label for={`${uid}-repo`}>Target repository &amp; output policy</label>
                  <span class="muted">Owner-gated writes</span>
                </div>
                <div class="field-pair">
                  <select id={`${uid}-repo`} bind:value={draftContract.targetRepo}>
                    {#each repoOptions as repo (repo)}<option value={repo}>{repo}</option>{/each}
                  </select>
                  <input aria-label="Target branch" class="mono-input" type="text" bind:value={draftContract.targetBranch} />
                </div>
                <div class="segmented" role="group" aria-label="Output policy">
                  {#each policies as pol (pol)}
                    <button
                      type="button"
                      class:on={draftContract.outputPolicy === pol}
                      onclick={() => { if (draftContract) draftContract.outputPolicy = pol; }}
                    >
                      {outputPolicyLabels[pol]}
                    </button>
                  {/each}
                </div>
              </div>

              <div class="contract-foot">
                <span class="muted">{contractDirty ? 'Unsaved contract changes' : 'Contract synced'}</span>
                <div class="foot-actions">
                  {#if contractDirty}
                    <button type="button" onclick={revertContract}>Revert</button>
                  {/if}
                  <button type="button" class="primary" disabled={!contractDirty || !cronState.valid} onclick={saveContract}>
                    Save contract
                  </button>
                </div>
              </div>
            </div>
          {/if}

          <div class="studio-panel" aria-label="Instructions and execution output">
            <div class="studio-tabs" role="tablist" aria-label="Job details">
              <button
                type="button"
                role="tab"
                aria-selected={studioTab === 'instructions'}
                class="studio-tab"
                class:on={studioTab === 'instructions'}
                onclick={() => { studioTab = 'instructions'; }}
              >
                Instructions (v{currentVersion.version})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={studioTab === 'diff'}
                class="studio-tab"
                class:on={studioTab === 'diff'}
                disabled={selectedJob.versions.length < 2}
                onclick={() => { studioTab = 'diff'; }}
              >
                Diff{activeDiff ? ` v${activeDiff.from} → v${activeDiff.to}` : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={studioTab === 'output'}
                class="studio-tab"
                class:on={studioTab === 'output'}
                onclick={() => { studioTab = 'output'; }}
              >
                {selectedRun ? `Run #${selectedRun.number}` : 'Output'}
                {#if selectedRunPendingDrafts > 0}
                  <span class="tab-amber" data-numeric>{selectedRunPendingDrafts}</span>
                {/if}
              </button>
              <button
                type="button"
                class="expand-btn"
                onclick={() => { editorExpanded = !editorExpanded; }}
              >
                {editorExpanded ? 'Show contract' : 'Expand'}
              </button>
            </div>

            {#if studioTab === 'instructions'}
              <div class="studio-body">
                <div class="version-bar" aria-label="Instruction versions">
                  <span class="muted">History:</span>
                  {#each [...selectedJob.versions].reverse() as ver (ver.version)}
                    <button
                      type="button"
                      class="version-pill mono"
                      class:current={inspectedVersion === ver.version}
                      title={ver.note}
                      onclick={() => selectVersion(ver.version)}
                    >
                      v{ver.version}
                    </button>
                  {/each}
                  <span class="muted char-count" data-numeric>{draftInstructions.length} chars</span>
                </div>

                {#if inspectedVersion !== null && inspectedVersion < currentVersion.version}
                  <p class="notice" role="status">
                    Viewing historical version v{inspectedVersion}. Editing and saving will create v{currentVersion.version + 1} from this text.
                  </p>
                {/if}

                <label class="sr-only" for={`${uid}-inst`}>Session instructions in Markdown</label>
                <textarea
                  id={`${uid}-inst`}
                  class="instructions-area"
                  bind:value={draftInstructions}
                ></textarea>

                <div class="studio-foot">
                  <label class="sr-only" for={`${uid}-note`}>Version change note</label>
                  <input
                    id={`${uid}-note`}
                    type="text"
                    class="note-input"
                    placeholder="Change note for next version (optional)…"
                    bind:value={changeNote}
                  />
                  <div class="foot-actions">
                    {#if instructionsDirty}
                      <button type="button" onclick={() => { draftInstructions = currentVersion.body; changeNote = ''; }}>Discard</button>
                    {/if}
                    <button
                      type="button"
                      class="primary"
                      disabled={!draftInstructions.trim() || (inspectedVersion === currentVersion.version && !instructionsDirty)}
                      onclick={saveNewVersion}
                    >
                      Save as v{currentVersion.version + 1}
                    </button>
                  </div>
                </div>
              </div>
            {:else if studioTab === 'diff'}
              <div class="studio-body">
                {#if activeDiff && activeDiff.lines}
                  <div class="diff-head">
                    <label for={`${uid}-diff-base`}>Compare against:</label>
                    <select
                      id={`${uid}-diff-base`}
                      value={activeDiff.from}
                      onchange={(event) => { diffBaseVersion = Number(event.currentTarget.value); }}
                    >
                      {#each selectedJob.versions.slice(0, -1) as ver (ver.version)}
                        <option value={ver.version}>v{ver.version} — {ver.note}</option>
                      {/each}
                    </select>
                    <span class="mono muted">→ v{activeDiff.to} (current)</span>
                  </div>
                  <div class="diff-view" role="region" aria-label="Instruction line diff">
                    {#each activeDiff.lines as line, idx (idx)}
                      <div class="diff-line" data-kind={line.kind}>
                        <span class="diff-sign" aria-hidden="true">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}</span>
                        <span>{line.text || ' '}</span>
                      </div>
                    {/each}
                  </div>
                {:else}
                  <div class="state-panel">
                    <p class="state-heading">No earlier version to compare</p>
                    <p class="muted">Save an instruction edit to create v2 and unlock line-by-line diffs.</p>
                  </div>
                {/if}
              </div>
            {:else}
              <div class="studio-body roomy">
                {#if selectedRun}
                  <div class="output-meta">
                    <div>
                      <strong>Execution #{selectedRun.number}</strong>
                      <span class="muted"> · {formatShortDate(selectedRun.startedAt)} · {formatDuration(selectedRun.durationSec)} · v{selectedRun.version}</span>
                    </div>
                    <StatusChip
                      status={{
                        family: runTileTone(selectedRun.outcome),
                        label: outcomeLabel(selectedRun.outcome),
                      }}
                    />
                  </div>
                  <p class="output-summary">{selectedRun.summary}</p>
                  {#if selectedRun.errorDetail}
                    <p class="notice" role="alert">{selectedRun.errorDetail}</p>
                  {/if}
                  {#if selectedRun.drafts && selectedRun.drafts.length > 0}
                    <ul class="draft-list">
                      {#each selectedRun.drafts as draft (draft.id)}
                        <li class="draft-item" data-status={draft.status}>
                          <div class="draft-top">
                            <span class="chip mono">{draft.kind === 'pr' ? 'Draft PR' : 'Draft issue'}</span>
                            <strong>{draft.title}</strong>
                          </div>
                          <p class="muted">{draft.summary}</p>
                          <div class="draft-foot">
                            <span class="mono muted">{draft.repository}</span>
                            {#if draft.status === 'pending'}
                              <div class="foot-actions">
                                <button type="button" class="primary" onclick={() => resolveDraft(selectedRun.number, draft.id, 'published')}>
                                  Publish to GitHub
                                </button>
                                <button type="button" onclick={() => resolveDraft(selectedRun.number, draft.id, 'discarded')}>
                                  Discard
                                </button>
                              </div>
                            {:else}
                              <StatusChip
                                status={{
                                  family: draft.status === 'published' ? 'ready' : 'waiting',
                                  label: draft.status === 'published' ? 'Published' : 'Discarded',
                                }}
                              />
                            {/if}
                          </div>
                        </li>
                      {/each}
                    </ul>
                  {:else}
                    <p class="muted">No staged work items or pull requests were produced by this execution.</p>
                  {/if}
                {:else}
                  <div class="state-panel">
                    <p class="state-heading">No run output yet</p>
                    <p class="muted">Run this job once to inspect measured credits, summaries, and staged drafts here.</p>
                  </div>
                {/if}
              </div>
            {/if}
          </div>
        </div>
      {:else}
        <div class="state-panel inspector-empty">
          <p class="state-heading">Select a scheduled job or start from a template</p>
          <p class="muted">Choose a job from the register to inspect its recent runs, edit its schedule and model contract, or switch to Starter Templates to create a new recurring Copilot session.</p>
          <div class="empty-actions">
            <button type="button" class="primary" onclick={() => { railMode = 'templates'; }}>Open Starter Templates</button>
            <button type="button" onclick={openNewJobForm}>New blank job</button>
          </div>
        </div>
      {/if}
    </section>
  </div>
</div>

<style>
  .jobs-page {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-block-size: calc(100dvh - 76px);
  }
  .btn-icon { inline-size: 14px; block-size: 14px; }
  .status-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
  }
  .workbench {
    display: grid;
    grid-template-columns: clamp(236px, 23vw, 320px) minmax(0, 1fr);
    gap: var(--space-3);
    align-items: stretch;
    flex: 1;
  }
  .register, .inspector {
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .mode-switch {
    display: grid;
    grid-template-columns: 1fr 1fr;
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
  }
  .mode-tab {
    border: 0;
    border-radius: 0;
    border-block-end: 2px solid transparent;
    background: transparent;
    color: var(--muted);
    padding: var(--space-3);
    font-size: var(--text-body);
    font-weight: 600;
  }
  .mode-tab:hover { background: var(--selection); color: var(--ink); }
  .mode-tab.active {
    background: var(--surface);
    color: var(--action-hover);
    border-block-end-color: var(--action);
  }
  .tab-count { font-weight: 500; }
  .filter-bar {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: var(--space-2);
    padding: var(--space-3);
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
  }
  .filter-bar input { min-inline-size: 0; inline-size: 100%; }
  .filter-bar input, .filter-bar select { min-height: var(--control); font-size: var(--text-label); }
  .template-intro {
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
  }
  .template-intro p { margin: 0; font-size: var(--text-label); }
  .job-list {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .job-list li { border-block-end: 1px solid var(--line); }
  .job-row {
    inline-size: 100%;
    text-align: start;
    border: 0;
    border-radius: 0;
    background: var(--surface);
    padding: var(--space-3) var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    font-weight: 400;
    transition: background-color var(--motion);
  }
  .job-row:hover { background: var(--quiet); }
  .job-row.selected { background: var(--selection); }
  .row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .job-name {
    font-weight: 700;
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  .row-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    color: var(--muted);
    font-size: var(--text-label);
  }
  .template-desc {
    margin: 0;
    font-size: var(--text-label);
  }
  .register-foot {
    margin-block-start: auto;
    padding: var(--space-3) var(--space-4);
    background: var(--quiet);
    border-block-start: 1px solid var(--line);
    display: flex;
    justify-content: space-between;
    gap: var(--space-2);
    color: var(--muted);
    font-size: var(--text-label);
  }
  .empty-register, .inspector-empty { padding: var(--space-5); }
  .empty-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .inspector-head {
    padding: var(--space-4) var(--space-5);
    border-block-end: 1px solid var(--line);
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .title-block { flex: 1; min-inline-size: 200px; }
  .title-block h2, .inspector-head h2 {
    margin: 0;
    font-size: var(--text-section);
    font-weight: 700;
  }
  .title-block p, .inspector-head p { margin: var(--space-1) 0 0; }
  .title-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .head-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); flex: none; }
  .confirm-delete {
    border-color: var(--danger);
    background: var(--danger);
    color: var(--surface);
  }
  .confirm-delete:hover:not(:disabled) {
    background: var(--danger);
    filter: brightness(0.92);
  }
  .health-header {
    padding: var(--space-3) var(--space-5);
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .health-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .health-meta { color: var(--muted); }
  .health-bars {
    display: grid;
    grid-template-columns: repeat(10, minmax(0, 1fr));
    gap: var(--space-2);
  }
  .run-tile {
    min-height: 36px;
    padding: var(--space-1);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1px;
    white-space: nowrap;
    border-radius: var(--radius);
    border: 1px solid var(--line);
    font-size: var(--text-label);
    font-weight: 600;
    line-height: 1.25;
    transition: border-color var(--motion), background-color var(--motion);
  }
  .run-tile[data-tone='ready'] { background: var(--green-fill); color: var(--green-ink); border-color: color-mix(in srgb, var(--green-mark) 35%, transparent); }
  .run-tile[data-tone='failed'] { background: var(--red-fill); color: var(--red-ink); border-color: color-mix(in srgb, var(--red-mark) 35%, transparent); }
  .run-tile[data-tone='working'] { background: var(--blue-fill); color: var(--blue-ink); border-color: color-mix(in srgb, var(--blue-mark) 35%, transparent); }
  .run-tile[data-tone='decision'] { background: var(--amber-fill); color: var(--amber-ink); border-color: color-mix(in srgb, var(--amber-mark) 45%, transparent); }
  .run-tile.selected {
    outline: 2px solid var(--action);
    outline-offset: 1px;
  }
  .tile-metric { font-weight: 600; }
  .run-summary-bar {
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius);
    border: 1px solid var(--line);
    background: var(--surface);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .run-summary-bar[data-decision='true'] {
    background: var(--amber-fill);
    color: var(--amber-ink);
    border-color: color-mix(in srgb, var(--amber-mark) 45%, transparent);
  }
  .run-summary-bar[data-failed='true'] {
    background: var(--red-fill);
    color: var(--red-ink);
    border-color: color-mix(in srgb, var(--red-mark) 35%, transparent);
  }
  .run-summary-copy { display: flex; flex-wrap: wrap; gap: var(--space-1); flex: 1; min-inline-size: 0; }
  .run-summary-actions { display: flex; gap: var(--space-2); }
  .dual-body {
    display: grid;
    grid-template-columns: minmax(248px, 44%) minmax(0, 1fr);
    flex: 1;
  }
  .dual-body.expanded { grid-template-columns: minmax(0, 1fr); }
  .contract-panel {
    padding: var(--space-3) var(--space-4);
    border-inline-end: 1px solid var(--line);
    background: var(--canvas);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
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
  .foot-actions { display: flex; gap: var(--space-2); }
  .studio-panel { display: flex; flex-direction: column; min-inline-size: 0; background: var(--surface); }
  .studio-tabs {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-3) 0;
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
    overflow-x: auto;
  }
  .studio-tab {
    flex: none;
    white-space: nowrap;
    border: 0;
    border-radius: var(--radius) var(--radius) 0 0;
    border-block-end: 2px solid transparent;
    background: transparent;
    color: var(--muted);
    padding: var(--space-2) var(--space-2);
    font-size: var(--text-label);
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
  }
  .studio-tab.on { background: var(--surface); color: var(--action-hover); border-block-end-color: var(--action); }
  .tab-amber {
    padding: 0 var(--space-2);
    border-radius: var(--radius);
    background: var(--amber-fill);
    color: var(--amber-ink);
    font-size: var(--text-label);
  }
  .expand-btn {
    flex: none;
    white-space: nowrap;
    margin-inline-start: auto;
    margin-block-end: var(--space-1);
    min-height: var(--target);
    padding: 0 var(--space-2);
    font-size: var(--text-label);
  }
  .studio-body {
    padding: var(--space-4) var(--space-5);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    flex: 1;
  }
  .version-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .version-pill {
    min-height: var(--target);
    padding: 0 var(--space-3);
    font-size: var(--text-label);
    border-color: var(--line);
    color: var(--muted);
  }
  .version-pill.current {
    background: var(--selection);
    border-color: var(--action);
    color: var(--action-hover);
  }
  .char-count { margin-inline-start: auto; }
  .instructions-area {
    flex: 1;
    min-block-size: 220px;
    inline-size: 100%;
    resize: vertical;
    font: var(--text-body)/1.5 var(--mono);
  }
  .studio-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .note-input { flex: 1 1 200px; min-inline-size: 0; }
  .diff-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .diff-view {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    overflow: auto;
    max-block-size: 380px;
    font: var(--text-label)/1.5 var(--mono);
  }
  .diff-line {
    display: grid;
    grid-template-columns: 20px 1fr;
    padding: 1px var(--space-3);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .diff-line[data-kind='added'] { background: var(--green-fill); color: var(--green-ink); }
  .diff-line[data-kind='removed'] { background: var(--red-fill); color: var(--red-ink); }
  .diff-sign { user-select: none; font-weight: 700; }
  .output-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .output-summary { margin: 0; }
  .draft-list {
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .draft-item {
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .draft-item:not(:first-child) { border-block-start: 1px solid var(--line); }
  .draft-top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .draft-item p { margin: 0; }
  .draft-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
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
    .health-bars { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    .run-tile { flex-direction: row; justify-content: space-between; padding: var(--space-1) var(--space-2); min-height: var(--control); }
    .field-pair { grid-template-columns: minmax(0, 1fr) 96px; }
    .studio-tabs { gap: 2px; padding-inline: var(--space-2); }
    .studio-tab { padding: var(--space-2) var(--space-1); }
    .expand-btn { padding: 0 var(--space-1); }
  }
  @media (max-width: 960px) {
    .dual-body, .create-body { grid-template-columns: minmax(0, 1fr); }
    .contract-panel { border-inline-end: 0; border-block-end: 1px solid var(--line); }
    .expand-btn { display: none; }
    .template-meta-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 820px) {
    .workbench { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 640px) {
    .health-bars { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .note-input { flex: 1 1 100%; }
  }
  @media (prefers-reduced-motion: reduce) {
    .job-row, .run-tile { transition: none; }
  }
</style>
