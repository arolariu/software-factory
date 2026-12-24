<script lang="ts">
  import type { JobDto, JobRepositoryStatusDto } from '../../../../shared/slices/jobs/schemas.js';
  import { tabKeys } from '../../../shell/ui/keys.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import {
    describeCron,
    jobAttention,
    jobKey,
    jobMetricsText,
    outputPolicyLabels,
    runAriaLabel,
    runtimeLabels,
    runTileTone,
    starterTemplates,
    type FilterMode,
    type RailMode,
  } from '../model.js';

  let {
    uid,
    docked,
    railMode,
    creating,
    submitting,
    jobs,
    filteredJobs,
    repositories,
    selectedJobKey,
    selectedTemplateId,
    filterText = $bindable(),
    filterStatus = $bindable(),
    filterRepository = $bindable(),
    activeCount,
    pausedCount,
    decisionCount,
    totalMeasuredCredits,
    onChooseRegister,
    onSelectJob,
    onSelectTemplate,
    onOpenNewJobForm,
  }: {
    uid: string;
    docked: boolean;
    railMode: RailMode;
    creating: boolean;
    submitting: boolean;
    jobs: readonly JobDto[];
    filteredJobs: readonly JobDto[];
    repositories: readonly JobRepositoryStatusDto[];
    selectedJobKey: string | null;
    selectedTemplateId: string;
    filterText: string;
    filterStatus: FilterMode;
    filterRepository: string;
    activeCount: number;
    pausedCount: number;
    decisionCount: number;
    totalMeasuredCredits: number;
    onChooseRegister: (mode: RailMode) => void;
    onSelectJob: (key: string) => void;
    onSelectTemplate: (templateId: string) => void;
    onOpenNewJobForm: () => void;
  } = $props();
</script>

<section class="sheet register" class:docked aria-label="Jobs and starter templates">
  <div class="mode-switch" role="tablist" aria-label="Register view" use:tabKeys={(i) => onChooseRegister(i ? 'templates' : 'jobs')}>
    <button
      type="button"
      role="tab"
      disabled={submitting}
      aria-selected={railMode === 'jobs'}
      tabindex={railMode === 'jobs' ? 0 : -1}
      class="mode-tab"
      class:active={railMode === 'jobs'}
      onclick={() => onChooseRegister('jobs')}
    >
      {`My Jobs (${jobs.length})`}
    </button>
    <button
      type="button"
      role="tab"
      disabled={submitting}
      aria-selected={railMode === 'templates'}
      tabindex={railMode === 'templates' ? 0 : -1}
      class="mode-tab"
      class:active={railMode === 'templates'}
      onclick={() => onChooseRegister('templates')}
    >
      {`Starter Templates (${starterTemplates.length})`}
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
        <option value="all">{`All (${jobs.length})`}</option>
        <option value="decision">{`Needs publish (${decisionCount})`}</option>
        <option value="active">{`Active (${activeCount})`}</option>
        <option value="paused">{`Paused (${pausedCount})`}</option>
        <option value="failed">Failed</option>
      </select>
      {#if repositories.length > 1 || filterRepository}
        <select class="repo-filter" aria-label="Filter jobs by repository" bind:value={filterRepository}>
          <option value="">All repositories</option>
          {#each repositories as repo (repo.connectionId)}
            <option value={repo.connectionId}>{repo.name}</option>
          {/each}
        </select>
      {/if}
    </div>

    {#if jobs.length === 0}
      <div class="state-panel empty-register">
        <p class="state-heading">No scheduled jobs yet</p>
        <p class="muted">Schedule reports, issue drafts or draft pull requests. Job instructions and results are visible to repository readers on the artifact branch.</p>
        <div class="empty-actions">
          <button type="button" class="primary" disabled={submitting} onclick={() => onChooseRegister('templates')}>Browse starter templates</button>
          <button type="button" disabled={submitting} onclick={onOpenNewJobForm}>Create blank job</button>
        </div>
      </div>
    {:else if filteredJobs.length === 0}
      <div class="state-panel empty-register">
        <p class="state-heading">No jobs match this filter</p>
        <p class="muted">Clear the search text or switch back to All jobs.</p>
        <button type="button" onclick={() => { filterText = filterRepository = ''; filterStatus = 'all'; }}>Clear filters</button>
      </div>
    {:else}
      <ul class="job-list">
        {#each filteredJobs as job (jobKey(job))}
          {@const attn = jobAttention(job)}
          {@const key = jobKey(job)}
          {@const current = !creating && selectedJobKey === key}
          <li>
            <button
              type="button"
              class="job-row"
              disabled={submitting}
              class:selected={current}
              aria-label={`${job.name} · ${job.targetRepo} · ${attn.label}`}
              aria-describedby={`${uid}-${key}-outcomes`}
              aria-current={current ? 'true' : undefined}
              onclick={() => onSelectJob(key)}
            >
              <div class="row-top">
                <span class="job-name">{job.name}</span>
                <StatusChip status={{ family: attn.family, label: attn.label }} />
              </div>
              <div class="row-meta">
                <span>{describeCron(job.contract.cron).text}</span>
                <span>{`${runtimeLabels[job.contract.runtime]}${job.contract.model ? ` · ${job.contract.model}` : ''}`}</span>
              </div>
              <div class="row-meta">
                <span><span class="mono">{`v${job.versions.at(-1)?.version ?? 0}`}</span>{` · ${job.targetRepo}`}</span>
                <span data-numeric>{jobMetricsText(job)}</span>
              </div>
              <span class="pills" id={`${uid}-${key}-outcomes`}>
                {#each Array(10) as _, i}
                  {@const execution = job.executions[job.executions.length - 10 + i]}
                  <span role="img" data-tone={execution ? runTileTone(execution.outcome) : 'empty'}
                    aria-label={execution ? runAriaLabel(execution) : 'No execution'}
                    title={execution ? runAriaLabel(execution) : 'No execution'}></span>
                {/each}
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}

    <div class="register-foot" data-numeric>
      <span>{`${activeCount} active · ${pausedCount} paused`}</span>
      <span>{totalMeasuredCredits > 0 ? `${totalMeasuredCredits} credits measured` : 'No measured runs'}</span>
    </div>
  {:else}
    <div class="template-intro">
      <p class="muted">Select a tested recipe to inspect its full instructions and schedule, then clone it onto a connected repository in one click.</p>
    </div>
    <ul class="job-list">
      {#each starterTemplates as template (template.id)}
        {@const current = selectedTemplateId === template.id}
        <li>
          <button
            type="button"
            class="job-row"
            disabled={submitting}
            class:selected={current}
            aria-current={current ? 'true' : undefined}
            onclick={() => onSelectTemplate(template.id)}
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

<style>
  .register {
    display: flex;
    flex-direction: column;
    min-inline-size: 0;
    max-block-size: 76vh;
    overflow: auto;
  }
  .register.docked { max-block-size: none; }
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
  .mode-tab:hover:not(:disabled) { background: var(--selection); color: var(--ink); }
  .mode-tab.active {
    background: var(--surface);
    color: var(--action-hover);
    border-block-end-color: var(--action);
  }
  .filter-bar {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: var(--space-2);
    padding: var(--space-3);
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
  }
  .filter-bar input { min-inline-size: 0; inline-size: 100%; }
  .repo-filter { grid-column: 1 / -1; min-inline-size: 0; }
  .filter-bar input, .filter-bar select { min-height: var(--control); font-size: var(--text-label); }
  .template-intro {
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
  }
  .template-intro p { margin: 0; font-size: var(--text-label); }
  .job-list { margin: 0; padding: 0; list-style: none; }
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
  .job-row:hover:not(:disabled) { background: var(--quiet); }
  .job-row.selected { background: var(--selection); }
  .pills { display: grid; grid-template-columns: repeat(10, 1fr); gap: 3px; margin-top: 3px; }
  .pills span { block-size: 6px; border-radius: 2px; background: var(--line); }
  .pills [data-tone='ready'] { background: var(--green-mark); }
  .pills [data-tone='failed'] { background: var(--red-mark); }
  .pills [data-tone='working'] { background: var(--blue-mark); }
  .pills [data-tone='decision'] { background: var(--amber-mark); }
  .row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .job-name { font-weight: 700; color: var(--ink); overflow-wrap: anywhere; }
  .row-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    color: var(--muted);
    font-size: var(--text-label);
  }
  .template-desc { margin: 0; font-size: var(--text-label); }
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
  .empty-register { padding: var(--space-5); }
  .empty-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .mono { font-family: var(--mono); }
  .sr-only {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  @media (max-width: 640px) {
    .register { max-block-size: 38vh; }
    .register.docked { max-block-size: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .job-row { transition: none; }
  }
</style>
