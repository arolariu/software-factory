<script module lang="ts">
  class ContractDraft {
    readonly contract: JobContract;
    readonly baseline: JobContract;
    constructor(contract: JobContract, baseline: JobContract) {
      this.contract = contract;
      this.baseline = baseline;
    }
  }
</script>

<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import { lineDiff } from '../../shared/line-diff.js';
  import PaneDivider from '../shell/PaneDivider.svelte';
  import { tabKeys } from '../shell/keys.js';
  import { useShell } from '../shell/context.js';
  import JobRunEvidence from './JobRunEvidence.svelte';
  import { readCopilotCatalog } from '../portal-read.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import { icons } from '../shell/icons.js';
  import { pageTitles } from '../shell/routes.js';
  import StatusChip from '../status/StatusChip.svelte';
  import { trackAction } from '../telemetry/actions.js';
  import {
    acknowledgeBranchDrift,
    createJob,
    deleteJob,
    discardJobDraft,
    formatJobsError,
    getBranchDrift,
    initializeBranch,
    JobsApiError,
    listJobs,
    publishJobDraft,
    recheckBranch,
    saveJobVersion,
    setJobStatus,
    syncJobs,
    triggerJobRun,
    updateJobContract,
  } from './jobs-client.js';
  import {
    availableTimezones,
    buildTemplateCreateInput,
    canAcknowledgeDrift,
    canInitializeRepoBranch,
    canRecheckRepoBranch,
    canReviewRepoDrift,
    describeCron,
    formatDuration,
    formatRunCredits,
    formatShortDate,
    hasRunningExecution,
    hasUnloadedDriftFiles,
    healthMetaText,
    isRepoReadyForJobs,
    jobAttention,
    jobKey,
    jobMetricsText,
    loadFactoryCatalogs,
    nextScheduledRuns,
    outcomeLabel,
    outputPolicyHints,
    outputPolicyLabels,
    pendingDraftCount,
    publishedDraftLabel,
    repoBranchLabel,
    repoBranchTone,
    runAriaLabel,
    runNowTitle,
    runPendingDraftCount,
    runtimeLabels,
    runTileMetric,
    runTileTone,
    schedulePresets,
    slugifyJobName,
    starterTemplates,
    type ArtifactBranchDrift,
    type JobContract,
    type JobExecution,
    type JobRepositoryStatus,
    type JobRuntime,
    type JobTemplate,
    type OutputPolicy,
    type ReasoningEffort,
    type ScheduledJob,
  } from './jobs-model.js';

  type RailMode = 'jobs' | 'templates';
  type FilterMode = 'all' | 'decision' | 'active' | 'paused' | 'failed';
  const studioTabs = ['instructions', 'diff', 'last-run', 'history'] as const;
  type StudioTab = typeof studioTabs[number];

  interface DriftReviewState {
    connectionId: string;
    repoName: string;
    drift: ArtifactBranchDrift;
  }

  const uid = $props.id();
  const shell = useShell();
  const ownerDrafts = shell.drafts;
  type JobDrafts = ReturnType<typeof ownerDrafts.forConnection>;
  let drafts: JobDrafts;
  let width = $state(0);
  let register = $state(244);
  let contractWidth = $state(252);
  let outputHeight = $state(238);
  let inspectorHeight = $state(720);
  const split = $derived(width >= 780);
  const runtimes: readonly JobRuntime[] = ['byoc', 'factory_managed', 'github_managed'];
  const efforts: readonly ReasoningEffort[] = ['low', 'medium', 'high'];
  const policies: readonly OutputPolicy[] = ['report_only', 'draft_issues', 'draft_pr'];

  let jobs = $state<ScheduledJob[]>([]);
  let repositories = $state<JobRepositoryStatus[]>([]);
  let railMode = $state<RailMode>('jobs');
  let filterText = $state('');
  let filterStatus = $state<FilterMode>('all');
  let filterRepository = $state('');
  const ledgerFilters = ['All', 'Pending', 'Failed'] as const;
  let ledgerFilter = $state<typeof ledgerFilters[number]>('All');
  let selectedJobKey = $state<string | null>(null);
  let selectedTemplateId = $state<string>(starterTemplates[0]!.id);
  let templateConnectionId = $state('');
  let creating = $state(false);
  let newJobEdited = $state(false);
  let studioTab = $state<StudioTab>('instructions');
  let editorExpanded = $state(false);
  const contractSplit = $derived(!editorExpanded && split && width - register - 10 >= 528);
  let selectedRunNumber = $state<number | null>(null);
  let inspectedVersion = $state<number | null>(null);
  let diffBaseVersion = $state<number | null>(null);
  let confirmingDelete = $state(false);
  let statusNotice = $state('');
  let errorNotice = $state('');
  let busy = $state(false);
  let syncing = $state(false);
  let driftReview = $state<DriftReviewState | null>(null);

  // Editable contract draft for the currently selected job
  let draftContract = $state<JobContract | null>(null);
  let draftInstructions = $state('');
  let changeNote = $state('');
  let syncedBaseKey = '';
  let syncedJobKey = '';
  let syncedContract = $state.raw<JobContract | null>(null);
  let syncedInstructions = '';

  // New blank job form state
  let newName = $state('');
  let newDescription = $state('');
  let newCron = $state('30 7 * * 1-5');
  let newTimezone = $state('UTC');
  let newConnectionId = $state('');
  let newBranch = $state('main');
  let newModel = $state('');
  let newEffort = $state<ReasoningEffort>('medium');
  let newRuntime = $state<JobRuntime>('factory_managed');
  let newPolicy = $state<OutputPolicy>('draft_issues');
  const initialInstructions = '# Scheduled Copilot Job\n\n1. Inspect the target repository state.\n2. Summarize findings with file paths and evidence.\n3. Stage outputs according to the configured policy without pushing directly.';
  let newInstructions = $state(initialInstructions);
  let createError = $state('');

  // Live catalogs loaded from the factory's own APIs
  let modelCatalog = $state<string[]>([]);
  let skillCatalog = $state<string[]>([]);
  let mcpCatalog = $state<string[]>([]);
  let catalogsLoaded = $state(false);

  const githubRepos = $derived(repositories.filter((repo) => repo.provider === 'github'));
  const readyRepos = $derived(githubRepos.filter(isRepoReadyForJobs));
  const attentionRepos = $derived(githubRepos.filter((repo) => !isRepoReadyForJobs(repo)));
  const initializableRepos = $derived(githubRepos.filter(canInitializeRepoBranch));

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
      if (filterRepository && job.connectionId !== filterRepository) return false;
      const attn = jobAttention(job);
      if (filterStatus === 'decision' && attn.family !== 'decision') return false;
      if (filterStatus === 'active' && job.status !== 'active') return false;
      if (filterStatus === 'paused' && job.status !== 'paused') return false;
      if (filterStatus === 'failed' && attn.family !== 'failed') return false;
      if (q && !`${job.name} ${job.description} ${job.targetRepo} ${job.contract.model}`.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  function cloneContract(c: JobContract): JobContract {
    return {
      cron: c.cron,
      timezone: c.timezone,
      targetBranch: c.targetBranch,
      model: c.model,
      reasoningEffort: c.reasoningEffort,
      runtime: c.runtime,
      skills: [...c.skills],
      mcpServers: [...c.mcpServers],
      outputPolicy: c.outputPolicy,
    };
  }

  function contractChanges(a: JobContract, b: JobContract) {
    return [
      ['Schedule', a.cron, b.cron],
      ['Timezone', a.timezone, b.timezone],
      ['Target branch', a.targetBranch, b.targetBranch],
      ['Model', a.model, b.model],
      ['Reasoning effort', a.reasoningEffort, b.reasoningEffort],
      ['Runtime', runtimeLabels[a.runtime], runtimeLabels[b.runtime]],
      ['Output policy', outputPolicyLabels[a.outputPolicy], outputPolicyLabels[b.outputPolicy]],
      ['Skills', a.skills.join(', '), b.skills.join(', ')],
      ['MCP servers', a.mcpServers.join(', '), b.mcpServers.join(', ')],
    ].filter(([, before, after]) => before !== after);
  }

  const contractsEqual = (a: JobContract, b: JobContract) => contractChanges(a, b).length === 0;

  const selectedJob = $derived(jobs.find((job) => jobKey(job) === selectedJobKey) ?? null);
  const selectedTemplate = $derived<JobTemplate>(starterTemplates.find((tpl) => tpl.id === selectedTemplateId)!);

  const selectedRun = $derived.by<JobExecution | null>(() => {
    if (!selectedJob || selectedJob.executions.length === 0) return null;
    return selectedJob.executions.find((run) => run.number === selectedRunNumber) ?? selectedJob.executions.at(-1)!;
  });
  const latestRun = $derived(selectedJob?.executions.at(-1));
  const anyRunning = $derived(hasRunningExecution(jobs));

  const cronState = $derived(draftContract ? describeCron(draftContract.cron) : { valid: false, text: '' });
  const upcomingRuns = $derived(
    draftContract && cronState.valid ? nextScheduledRuns(draftContract.cron, draftContract.timezone) : [],
  );
  const newCronState = $derived(describeCron(newCron));
  const newUpcomingRuns = $derived(newCronState.valid ? nextScheduledRuns(newCron, newTimezone) : []);

  const contractDirty = $derived.by(() => {
    if (!selectedJob || !draftContract) return false;
    return !contractsEqual(draftContract, selectedJob.contract);
  });
  const savedChanges = $derived(contractDirty && syncedContract && selectedJob
    ? contractChanges(syncedContract, selectedJob.contract) : []);

  const activeDiff = $derived.by(() => {
    if (!selectedJob || selectedJob.versions.length < 2) return null;
    const targetVer = selectedJob.versions.at(-1)!;
    const baseVer = selectedJob.versions.find((v) => v.version === diffBaseVersion) ?? selectedJob.versions.at(-2)!;
    return {
      from: baseVer.version,
      to: targetVer.version,
      lines: lineDiff(baseVer.instructions, targetVer.instructions) ?? [],
    };
  });

  const timezoneOptions = $derived.by(() => {
    const set = new Set(availableTimezones);
    if (draftContract?.timezone) set.add(draftContract.timezone);
    return [...set];
  });
  const modelOptions = $derived.by(() => {
    const set = new Set(modelCatalog);
    if (draftContract?.model) set.add(draftContract.model);
    return [...set];
  });
  const skillOptions = $derived.by(() => {
    const set = new Set(skillCatalog);
    if (draftContract) {
      for (const s of draftContract.skills) set.add(s);
    }
    return [...set];
  });
  const mcpOptions = $derived.by(() => {
    const set = new Set(mcpCatalog);
    if (draftContract) {
      for (const m of draftContract.mcpServers) set.add(m);
    }
    return [...set];
  });

  function syncContractFromJob(job: ScheduledJob) {
    draftContract = cloneContract(job.contract);
    syncedContract = cloneContract(job.contract);
  }

  function syncInstructionsFromJob(job: ScheduledJob) {
    const latest = job.versions.at(-1);
    inspectedVersion = latest?.version ?? null;
    diffBaseVersion = job.versions.length >= 2 ? job.versions.at(-2)!.version : null;
    draftInstructions = latest?.instructions ?? '';
    changeNote = '';
    syncedInstructions = latest?.instructions ?? '';
  }

  function revisionKey(job: ScheduledJob) {
    return `${jobKey(job)}:${job.updatedAt}:${job.currentVersion}`;
  }

  function savedContract(key: string, store = drafts) {
    return store.read(`job-contract:${key}`, (item): item is ContractDraft => item instanceof ContractDraft);
  }

  function savedBuffer(key: string, store = drafts) {
    return store.read(key, (v): v is [string, string] => Array.isArray(v) && v.length === 2 && v.every((s) => typeof s === 'string'));
  }

  function saveBuffer() {
    if (!syncedBaseKey || inspectedVersion === null) return;
    const key = JSON.stringify(['instructions', syncedBaseKey, inspectedVersion]);
    if (draftInstructions !== syncedInstructions || changeNote) drafts.put(key, [draftInstructions, changeNote]);
    else drafts.drop(key);
  }

  function preserveJob() {
    saveBuffer();
    if (!syncedBaseKey) return;
    const key = `job-contract:${syncedBaseKey}`;
    if (draftContract && syncedContract && !contractsEqual(draftContract, syncedContract)) {
      drafts.put(key, new ContractDraft(cloneContract(draftContract), syncedContract));
    } else drafts.drop(key);
  }

  function restoreBuffer() {
    const key = JSON.stringify(['instructions', syncedBaseKey, inspectedVersion]);
    const saved = savedBuffer(key);
    if (saved) [draftInstructions, changeNote] = saved;
  }

  function syncDraftFromJob(job: ScheduledJob | null, preserveUnsaved = false) {
    if (!preserveUnsaved) preserveJob();
    if (!job) {
      draftContract = null;
      draftInstructions = '';
      changeNote = '';
      inspectedVersion = null;
      diffBaseVersion = null;
      selectedRunNumber = null;
      syncedBaseKey = '';
      syncedJobKey = '';
      syncedContract = null;
      syncedInstructions = '';
      return;
    }

    const contractUnsaved = preserveUnsaved
      && draftContract !== null
      && syncedContract !== null
      && !contractsEqual(draftContract, syncedContract);
    if (!contractUnsaved || (draftContract && contractsEqual(draftContract, job.contract))) syncContractFromJob(job);

    const instructionsUnsaved = preserveUnsaved
      && (draftInstructions !== syncedInstructions || changeNote !== '');
    if (!instructionsUnsaved) {
      syncInstructionsFromJob(job);
    } else {
      syncedInstructions = job.versions.at(-1)?.instructions ?? '';
    }

    if (!preserveUnsaved || !job.executions.some((run) => run.number === selectedRunNumber)) selectedRunNumber = null;
    confirmingDelete = false;
    syncedBaseKey = jobKey(job);
    syncedJobKey = revisionKey(job);
    if (!preserveUnsaved) {
      drafts = ownerDrafts.forConnection(job.connectionId);
      ledgerFilter = 'All';
      restoreBuffer();
      const saved = savedContract(syncedBaseKey);
      if (saved) {
        drafts.drop(`job-contract:${syncedBaseKey}`);
        if (!contractsEqual(saved.contract, job.contract)) {
          draftContract = cloneContract(saved.contract);
          syncedContract = saved.baseline;
        }
      }
    }
  }

  $effect(() => {
    if (!selectedJob) {
      if (syncedJobKey !== '') syncDraftFromJob(null);
      return;
    }
    const baseKey = jobKey(selectedJob);
    if (revisionKey(selectedJob) !== syncedJobKey) {
      syncDraftFromJob(selectedJob, syncedBaseKey === baseKey);
    }
  });

  $effect(() => {
    if (readyRepos.length === 0) {
      newConnectionId = '';
      templateConnectionId = '';
      return;
    }
    if (!readyRepos.some((repo) => repo.connectionId === newConnectionId)) {
      newConnectionId = readyRepos[0]!.connectionId;
    }
    if (!readyRepos.some((repo) => repo.connectionId === templateConnectionId)) {
      templateConnectionId = readyRepos[0]!.connectionId;
    }
  });

  // Poll GET /api/jobs every 5 seconds while any job has a running execution.
  $effect(() => {
    if (!anyRunning) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      void listJobs(controller.signal)
        .then((data) => {
          if (controller.signal.aborted) return;
          applySnapshot(data.items, data.repositories);
        })
        .catch(() => {
          // Transient poll failures will retry on the next tick.
        });
    }, 5000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  });

  function applySnapshot(nextJobs: ScheduledJob[], nextRepos: JobRepositoryStatus[]) {
    jobs = nextJobs;
    repositories = nextRepos;
    if (selectedJobKey === null || !nextJobs.some((job) => jobKey(job) === selectedJobKey)) {
      selectedJobKey = nextJobs[0] ? jobKey(nextJobs[0]) : null;
    }
  }

  function replaceJob(updated: ScheduledJob) {
    const key = jobKey(updated);
    jobs = jobs.map((job) => (jobKey(job) === key ? updated : job));
  }

  function applySavedEdit(original: ScheduledJob, updated: ScheduledJob, store: JobDrafts, submitted?: JobContract) {
    const before = revisionKey(original);
    const key = jobKey(original);
    const parked = savedContract(key, store);
    if (submitted && parked && contractsEqual(parked.baseline, original.contract)) {
      if (contractsEqual(parked.contract, submitted)) store.drop(`job-contract:${key}`);
      else store.put(`job-contract:${key}`, new ContractDraft(parked.contract, cloneContract(updated.contract)));
    }
    replaceJob(updated);
    if (selectedJobKey !== key || syncedJobKey !== before) return false;
    syncedJobKey = revisionKey(updated);
    if (submitted) syncedContract = cloneContract(updated.contract);
    return true;
  }

  async function refreshJobs(signal?: AbortSignal, traceContext?: Context) {
    const data = await listJobs(signal, traceContext);
    if (signal?.aborted) return;
    applySnapshot(data.items, data.repositories);
  }

  function leaveNewJob() {
    if (creating && newJobEdited && !window.confirm('Discard the new job?')) return false;
    creating = false;
    return true;
  }

  function chooseRegister(next: RailMode) {
    if (next !== railMode && leaveNewJob()) railMode = next;
  }

  function selectJob(key: string) {
    if (!leaveNewJob()) return;
    railMode = 'jobs';
    selectedJobKey = key;
    studioTab = 'instructions';
    statusNotice = '';
    errorNotice = '';
  }

  async function runAction(fallback: string, work: () => Promise<void>) {
    busy = true;
    errorNotice = '';
    try {
      await work();
    } catch (error) {
      errorNotice = formatJobsError(error, fallback);
    } finally {
      busy = false;
    }
  }

  async function handleSync() {
    syncing = true;
    errorNotice = '';
    try {
      const result = await trackAction('ui.action.job.sync', { 'ui.component': 'JobsPage' }, () => syncJobs());
      applySnapshot(result.items, result.repositories);
      statusNotice = result.syncedCount === 1
        ? 'Synced 1 repository from GitHub.'
        : `Synced ${result.syncedCount} repositories from GitHub.`;
    } catch (error) {
      errorNotice = formatJobsError(error, 'Could not sync jobs from GitHub.');
    } finally {
      syncing = false;
    }
  }

  function saveContract(job: ScheduledJob, contract: JobContract) {
    if (savedChanges.length) return;
    const store = drafts;
    const submitted = cloneContract(contract);
    return runAction(`Could not save execution contract for ${job.name}.`, () =>
      trackAction('ui.action.job.edit', {
        'ui.component': 'JobsPage',
        'connection.id': job.connectionId,
        'job.id': job.id,
        'job.runtime': submitted.runtime,
      }, async () => {
        const payloadContract: JobContract = {
          ...submitted,
          targetBranch: submitted.targetBranch.trim() || 'main',
          skills: submitted.runtime === 'byoc' ? submitted.skills : [],
          mcpServers: submitted.runtime === 'byoc' ? submitted.mcpServers : [],
        };
        const updated = await updateJobContract(job.connectionId, job.id, {
          expectedUpdatedAt: job.updatedAt,
          contract: payloadContract,
        });
        if (applySavedEdit(job, updated, store, submitted) && draftContract && contractsEqual(draftContract, submitted)) {
          draftContract = cloneContract(updated.contract);
        }
        statusNotice = `Saved execution contract for ${updated.name}.`;
      }),
    );
  }

  function revertContract(job: ScheduledJob) {
    syncContractFromJob(job);
    statusNotice = 'Reverted unsaved contract changes.';
    errorNotice = '';
  }

  function toggleLoadoutItem(contract: JobContract, kind: 'skills' | 'mcpServers', item: string) {
    const list = contract[kind];
    contract[kind] = list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
  }

  function selectVersion(job: ScheduledJob, version: number) {
    const entry = job.versions.find((v) => v.version === version);
    if (!entry) return;
    saveBuffer();
    inspectedVersion = version;
    syncedInstructions = draftInstructions = entry.instructions;
    changeNote = '';
    restoreBuffer();
    const latestVersion = job.versions.at(-1)?.version ?? 0;
    if (version < latestVersion) diffBaseVersion = version;
  }

  function saveNewVersion(job: ScheduledJob, latestVersion: number) {
    const store = drafts;
    const version = inspectedVersion;
    const instructions = draftInstructions;
    const submittedNote = changeNote;
    const key = JSON.stringify(['instructions', jobKey(job), version]);
    return runAction(`Could not save new instruction version for ${job.name}.`, () =>
      trackAction('ui.action.job.edit_instructions', {
        'ui.component': 'JobsPage',
        'connection.id': job.connectionId,
        'job.id': job.id,
      }, async () => {
        const nextNum = latestVersion + 1;
        const note = submittedNote.trim() || `Updated instructions (v${nextNum})`;
        const updated = await saveJobVersion(job.connectionId, job.id, {
          expectedVersion: latestVersion,
          note,
          instructions,
        });
        const parked = savedBuffer(key, store);
        if (parked && parked[0] === instructions && parked[1] === submittedNote) store.drop(key);
        if (applySavedEdit(job, updated, store) && inspectedVersion === version && draftInstructions === instructions && changeNote === submittedNote) {
          syncInstructionsFromJob(updated);
        }
        statusNotice = `Saved ${updated.name} instructions as v${updated.currentVersion}.`;
      }),
    );
  }

  function togglePause(job: ScheduledJob) {
    const nextStatus = job.status === 'active' ? 'paused' : 'active';
    return runAction(`Could not update status for ${job.name}.`, () =>
      trackAction('ui.action.job.toggle', {
        'ui.component': 'JobsPage',
        'connection.id': job.connectionId,
        'job.id': job.id,
        'operation.name': nextStatus,
      }, async () => {
        const updated = await setJobStatus(job.connectionId, job.id, {
          expectedUpdatedAt: job.updatedAt,
          status: nextStatus,
        });
        replaceJob(updated);
        statusNotice = nextStatus === 'paused' ? `Paused ${updated.name}.` : `Resumed ${updated.name}.`;
      }),
    );
  }

  function handleRunNow(job: ScheduledJob) {
    return runAction(`Could not trigger a run for ${job.name}.`, () =>
      trackAction('ui.action.job.run_now', {
        'ui.component': 'JobsPage',
        'connection.id': job.connectionId,
        'job.id': job.id,
        'job.runtime': job.contract.runtime,
      }, async () => {
        const execution = await triggerJobRun(job.connectionId, job.id);
        const updated: ScheduledJob = {
          ...job,
          executions: [
            ...job.executions.filter((run) => run.runKey !== execution.runKey),
            execution,
          ],
        };
        replaceJob(updated);
        statusNotice = `Started run #${execution.number} for ${job.name}.`;
      }),
    );
  }

  function resolveDraft(job: ScheduledJob, run: JobExecution, draftId: string, resolution: 'published' | 'discarded') {
    const actionName = resolution === 'published' ? 'ui.action.job.draft_publish' : 'ui.action.job.draft_discard';
    return runAction('Could not resolve draft.', () =>
      trackAction(actionName, {
        'ui.component': 'JobsPage',
        'connection.id': job.connectionId,
        'job.id': job.id,
        'draft.id': draftId,
      }, async () => {
        const updated = resolution === 'published'
          ? await publishJobDraft(job.connectionId, job.id, run.runKey, draftId)
          : await discardJobDraft(job.connectionId, job.id, run.runKey, draftId);
        replaceJob(updated);
        statusNotice = resolution === 'published' ? 'Draft published to target repository.' : 'Draft discarded.';
      }),
    );
  }

  function deleteSelectedJob(job: ScheduledJob) {
    return runAction(`Could not delete job ${job.name}.`, () =>
      trackAction('ui.action.job.delete', {
        'ui.component': 'JobsPage',
        'connection.id': job.connectionId,
        'job.id': job.id,
      }, async () => {
        await deleteJob(job.connectionId, job.id, { expectedUpdatedAt: job.updatedAt });
        const deletedKey = jobKey(job);
        const remaining = jobs.filter((item) => jobKey(item) !== deletedKey);
        jobs = remaining;
        selectedJobKey = remaining[0] ? jobKey(remaining[0]) : null;
        confirmingDelete = false;
        statusNotice = `Deleted job ${job.name}.`;
      }),
    );
  }

  function cloneTemplate(
    template: JobTemplate,
    target: { connectionId: string; targetBranch: string } = { connectionId: templateConnectionId, targetBranch: 'main' },
  ) {
    return runAction(`Could not create job from ${template.name}.`, () =>
      trackAction('ui.action.job.create', {
        'ui.component': 'JobsPage',
        'connection.id': target.connectionId,
        'job.runtime': template.runtime,
        'operation.name': 'clone_template',
      }, async () => {
        const sameRepoNames = jobs
          .filter((job) => job.connectionId === target.connectionId)
          .map((job) => job.name);
        const input = buildTemplateCreateInput(template, sameRepoNames, modelCatalog[0] ?? '', target.targetBranch);
        const created = await createJob(target.connectionId, input);
        jobs = [created, ...jobs];
        railMode = 'jobs';
        creating = false;
        selectedJobKey = jobKey(created);
        studioTab = 'instructions';
        statusNotice = `Created ${created.name} from ${template.name} on ${created.targetRepo}.`;
      }),
    );
  }

  function openNewJobForm() {
    if (creating) return;
    creating = true;
    railMode = 'jobs';
    newJobEdited = false;
    newInstructions = initialInstructions;
    createError = '';
    newName = '';
    newDescription = '';
    if (!newModel && modelCatalog[0]) newModel = modelCatalog[0];
    statusNotice = '';
    errorNotice = '';
  }

  async function submitNewJob(event: SubmitEvent) {
    event.preventDefault();
    const slug = slugifyJobName(newName);
    if (!slug) {
      createError = 'Enter a job name (for example nightly-security-sweep).';
      return;
    }
    if (jobs.some((j) => j.connectionId === newConnectionId && j.name.toLowerCase() === slug)) {
      createError = `A job named "${slug}" already exists on this repository. Choose a distinct name.`;
      return;
    }
    if (!newCronState.valid) {
      createError = newCronState.text;
      return;
    }
    busy = true;
    createError = '';
    try {
      const created = await trackAction('ui.action.job.create', {
        'ui.component': 'JobsPage',
        'connection.id': newConnectionId,
        'job.runtime': newRuntime,
      }, () => createJob(newConnectionId, {
        name: slug,
        description: newDescription.trim() || 'Scheduled Copilot session.',
        contract: {
          cron: newCron.trim(),
          timezone: newTimezone,
          targetBranch: newBranch.trim() || 'main',
          model: newModel,
          reasoningEffort: newEffort,
          runtime: newRuntime,
          skills: [],
          mcpServers: [],
          outputPolicy: newPolicy,
        },
        instructions: newInstructions.trim() || '# Instructions\n',
        versionNote: 'Initial version',
      }));
      jobs = [created, ...jobs];
      creating = false;
      selectedJobKey = jobKey(created);
      studioTab = 'instructions';
      statusNotice = `Created scheduled job ${created.name} (v1).`;
    } catch (error) {
      createError = formatJobsError(error, 'Could not create scheduled job.');
    } finally {
      busy = false;
    }
  }

  function handleInitializeBranch(repo: JobRepositoryStatus) {
    return runAction(`Could not initialize artifact branch for ${repo.name}.`, () =>
      trackAction('ui.action.artifact_branch.initialize', {
        'ui.component': 'JobsPage',
        'connection.id': repo.connectionId,
      }, async (ctx) => {
        const branch = await initializeBranch(repo.connectionId);
        if (branch.state === 'ready') {
          const result = await syncJobs(repo.connectionId, undefined, ctx);
          applySnapshot(result.items, result.repositories);
        } else {
          await refreshJobs(undefined, ctx);
        }
        statusNotice = `Initialized artifact branch for ${repo.name}.`;
      }),
    );
  }

  function handleRecheckBranch(repo: JobRepositoryStatus) {
    return runAction(`Could not recheck artifact branch for ${repo.name}.`, () =>
      trackAction('ui.action.artifact_branch.recheck', {
        'ui.component': 'JobsPage',
        'connection.id': repo.connectionId,
      }, async (ctx) => {
        const branch = await recheckBranch(repo.connectionId);
        if (branch.state === 'ready') {
          const result = await syncJobs(repo.connectionId, undefined, ctx);
          applySnapshot(result.items, result.repositories);
        } else {
          await refreshJobs(undefined, ctx);
        }
        statusNotice = `Rechecked artifact branch for ${repo.name}.`;
      }),
    );
  }

  function handleOpenDriftReview(repo: JobRepositoryStatus) {
    return runAction(`Could not load drift details for ${repo.name}.`, () =>
      trackAction('ui.action.artifact_branch.review_drift', {
        'ui.component': 'JobsPage',
        'connection.id': repo.connectionId,
      }, async () => {
        const drift = await getBranchDrift(repo.connectionId);
        driftReview = { connectionId: repo.connectionId, repoName: repo.name, drift };
      }),
    );
  }

  function handleLoadMoreDrift(review: DriftReviewState) {
    return runAction(`Could not load more drift files for ${review.repoName}.`, async () => {
      const nextPage = await getBranchDrift(review.connectionId, { offset: review.drift.files.length });
      driftReview = {
        ...review,
        drift: {
          ...nextPage,
          files: [...review.drift.files, ...nextPage.files],
        },
      };
    });
  }

  function handleAcknowledgeDrift(review: DriftReviewState) {
    return runAction(`Could not acknowledge drift for ${review.repoName}.`, () =>
      trackAction('ui.action.artifact_branch.acknowledge_drift', {
        'ui.component': 'JobsPage',
        'connection.id': review.connectionId,
      }, async (ctx) => {
        await acknowledgeBranchDrift(review.connectionId);
        driftReview = null;
        const result = await syncJobs(review.connectionId, undefined, ctx);
        applySnapshot(result.items, result.repositories);
        statusNotice = `Acknowledged artifact branch drift for ${review.repoName}.`;
      }),
    );
  }

  function patchLineKind(line: string): 'added' | 'removed' | 'same' {
    if (line.startsWith('+') && !line.startsWith('+++')) return 'added';
    if (line.startsWith('-') && !line.startsWith('---')) return 'removed';
    return 'same';
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (driftReview) driftReview = null;
    else if (confirmingDelete) confirmingDelete = false;
    else if (creating) leaveNewJob();
    else if (editorExpanded) editorExpanded = false;
  }

  onMount(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void refreshJobs(signal).catch((error) => {
      if (signal.aborted) return;
      if (error instanceof JobsApiError && (error.status === 401 || error.status === 403)) return;
      errorNotice = formatJobsError(error, 'Could not load scheduled jobs.');
    });
    void loadFactoryCatalogs(readCopilotCatalog, signal).then((loaded) => {
      if (signal.aborted) return;
      skillCatalog = loaded.skills;
      mcpCatalog = loaded.mcpServers;
      modelCatalog = loaded.models;
      if (!newModel && loaded.models[0]) newModel = loaded.models[0];
      catalogsLoaded = true;
    });
    const release = shell.guardLeave?.(() => creating && newJobEdited);
    return () => { release?.(); preserveJob(); controller.abort(); };
  });
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="jobs-page" class:docked={split && !creating && railMode === 'jobs' && !!selectedRun}>
  <PageHeader
    title={pageTitles.jobs}
    context={jobs.length === 0
      ? 'Scheduled Copilot sessions stored on repository artifact branches'
      : `${activeCount} active · ${pausedCount} paused${decisionCount > 0 ? ` · ${decisionCount} awaiting publish` : ''}`}
  >
    {#snippet actions()}
      <button type="button" disabled={syncing || busy} onclick={handleSync}>
        <svg class="btn-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.refresh} vector-effect="non-scaling-stroke" /></svg>
        {syncing ? 'Syncing…' : 'Sync'}
      </button>
      <button type="button" class="primary" data-primary-action disabled={creating} onclick={openNewJobForm}>
        <svg class="btn-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.plus} vector-effect="non-scaling-stroke" /></svg>
        New job
      </button>
    {/snippet}
  </PageHeader>

  {#if errorNotice}
    <p class="notice status-banner error-banner" role="alert">
      <span>{errorNotice}</span>
      <button type="button" class="quiet-action" onclick={() => { errorNotice = ''; }}>Dismiss</button>
    </p>
  {/if}

  {#if statusNotice}
    <p class="notice status-banner" role="status">
      <span>{statusNotice}</span>
      <button type="button" class="quiet-action" onclick={() => { statusNotice = ''; }}>Dismiss</button>
    </p>
  {/if}

  {#if attentionRepos.length > 0}
    <section class="sheet branch-attention" aria-label="Artifact branch status">
      {#each attentionRepos as repo (repo.connectionId)}
        <div class="branch-row">
          <div class="branch-copy">
            <strong class="mono">{repo.name}</strong>
            <StatusChip status={{ family: repoBranchTone(repo), label: repoBranchLabel(repo) }} />
            {#if repo.artifactBranch?.reasonCode}
              <span class="muted mono">{repo.artifactBranch.reasonCode}</span>
            {/if}
          </div>
          <div class="foot-actions">
            {#if canReviewRepoDrift(repo)}
              <button type="button" class="primary" disabled={busy} onclick={() => handleOpenDriftReview(repo)}>
                Review drift
              </button>
            {/if}
            {#if canInitializeRepoBranch(repo)}
              <button type="button" class="primary" disabled={busy} onclick={() => handleInitializeBranch(repo)}>
                Initialize artifact branch
              </button>
            {/if}
            {#if canRecheckRepoBranch(repo)}
              <button type="button" disabled={busy} onclick={() => handleRecheckBranch(repo)}>
                Recheck
              </button>
            {/if}
          </div>
        </div>
      {/each}
    </section>
  {/if}

  {#if driftReview}
    {@const driftCanAcknowledge = canAcknowledgeDrift(driftReview.drift)}
    {@const driftHasUnloaded = hasUnloadedDriftFiles(driftReview.drift)}
    <section class="sheet drift-panel" aria-label="Artifact branch drift review">
      <div class="inspector-head">
        <div>
          <h2>{`Drift review · ${driftReview.repoName}`}</h2>
          <p class="muted mono">
            {`${driftReview.drift.baseSha?.slice(0, 7) ?? 'none'} → ${driftReview.drift.headSha?.slice(0, 7) ?? 'none'}`}
          </p>
        </div>
        <div class="head-actions">
          <StatusChip
            status={{
              family: driftReview.drift.valid ? 'ready' : 'failed',
              label: driftReview.drift.valid ? 'All job files valid' : 'Invalid job YAML',
            }}
          />
          <button
            type="button"
            class="primary"
            disabled={!driftCanAcknowledge || busy}
            onclick={() => handleAcknowledgeDrift(driftReview!)}
          >
            Acknowledge drift
          </button>
          <button type="button" onclick={() => { driftReview = null; }}>Close</button>
        </div>
      </div>

      <div class="drift-body">
        {#if !driftReview.drift.valid}
          <p class="notice" role="alert">
            One or more job YAML files on the drifted branch failed schema validation. Fix them on GitHub before acknowledging drift.
          </p>
        {/if}
        {#if driftHasUnloaded}
          <p class="notice" role="status">
            Load all remaining changed files before acknowledging drift.
          </p>
        {/if}
        {#if driftReview.drift.files.length === 0 && !driftReview.drift.hasMore}
          <p class="muted">No changed job files found between base and head commits.</p>
        {:else}
          <div class="drift-pagination">
            <span class="muted" data-numeric>
              {`Showing ${driftReview.drift.files.length} of ${driftReview.drift.totalFiles} changed files`}
            </span>
            {#if driftReview.drift.hasMore}
              <button type="button" disabled={busy} onclick={() => handleLoadMoreDrift(driftReview!)}>
                Load more files
              </button>
            {/if}
          </div>
          <ul class="drift-file-list">
            {#each driftReview.drift.files as file (file.path)}
              <li class="drift-file">
                <div class="drift-file-head">
                  <span class="mono"><strong>{file.path}</strong></span>
                  <div class="foot-actions">
                    <span class="chip mono">{file.status}</span>
                    <StatusChip
                      status={{
                        family: file.valid ? 'ready' : 'failed',
                        label: file.valid ? 'Valid' : 'Invalid',
                      }}
                    />
                  </div>
                </div>
                {#if file.validationError}
                  <p class="field-hint error">{file.validationError}</p>
                {/if}
                {#if file.patch}
                  <div class="diff-view" role="region" aria-label={`Diff for ${file.path}`}>
                    {#each file.patch.split('\n') as line, idx (idx)}
                      <div class="diff-line" data-kind={patchLineKind(line)}>
                        <span class="diff-sign" aria-hidden="true"></span>
                        <span>{line || ' '}</span>
                      </div>
                    {/each}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </section>
  {/if}

  <div class="workbench" bind:clientWidth={width} style:grid-template-columns={split ? `${register}px 8px minmax(0, 1fr)` : undefined}>
    <section class="sheet register" aria-label="Jobs and starter templates">
      <div class="mode-switch" role="tablist" aria-label="Register view" use:tabKeys={(i) => chooseRegister(i ? 'templates' : 'jobs')}>
        <button
          type="button"
          role="tab"
          aria-selected={railMode === 'jobs'}
          tabindex={railMode === 'jobs' ? 0 : -1}
          class="mode-tab"
          class:active={railMode === 'jobs'}
          onclick={() => chooseRegister('jobs')}
        >
          {`My Jobs (${jobs.length})`}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={railMode === 'templates'}
          tabindex={railMode === 'templates' ? 0 : -1}
          class="mode-tab"
          class:active={railMode === 'templates'}
          onclick={() => chooseRegister('templates')}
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
              <button type="button" class="primary" onclick={() => { railMode = 'templates'; }}>Browse starter templates</button>
              <button type="button" onclick={openNewJobForm}>Create blank job</button>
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
                  class:selected={current}
                  aria-label={`${job.name} · ${job.targetRepo} · ${attn.label}`}
                  aria-describedby={`${uid}-${key}-outcomes`}
                  aria-current={current ? 'true' : undefined}
                  onclick={() => selectJob(key)}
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

    {#if split}
      <PaneDivider label="Job register width" axis="x" min={206} max={Math.min(440, width - 540)} initial={244}
        value={register} onResize={(n) => { register = n; }} />
    {/if}
    <section class="sheet inspector" aria-label="Job inspector" bind:clientHeight={inspectorHeight}>
      {#if railMode === 'templates'}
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
              onclick={() => cloneTemplate(selectedTemplate)}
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
              <button type="button" class="primary" disabled={busy} onclick={() => handleInitializeBranch(initializableRepos[0]!)}>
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
              onclick={() => cloneTemplate(selectedTemplate)}
            >
              Create job from template
            </button>
          </div>
        </div>
      {:else if creating}
        <form class="create-form" onsubmit={submitNewJob} oninput={() => { newJobEdited = true; }}>
          <div class="inspector-head">
            <div>
              <h2>New scheduled job</h2>
              <p class="muted">Define when Copilot runs, which repository and runtime execute it, and what instructions it follows.</p>
            </div>
            <div class="head-actions">
              <button type="button" onclick={() => { creating = false; }}>Cancel</button>
              <button type="submit" class="primary" disabled={!newConnectionId || busy}>Create job</button>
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
                <button type="button" class="primary" disabled={busy} onclick={() => handleInitializeBranch(initializableRepos[0]!)}>
                  Initialize artifact branch
                </button>
              {/if}
            </div>
          {/if}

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
                    {#each availableTimezones as tz (tz)}<option>{tz}</option>{/each}
                  </select>
                </div>
                <div class="preset-row">
                  {#each schedulePresets.slice(0, 4) as preset (preset.cron)}
                    <button type="button" class="preset-btn" onclick={() => { newCron = preset.cron; }}>{preset.label}</button>
                  {/each}
                </div>
                <p class="field-hint" class:error={!newCronState.valid}>
                  {`${newCronState.text}${newUpcomingRuns.length > 0 ? ` · Next: ${newUpcomingRuns.join(', ')}` : ''}`}
                </p>
              </div>
              <div class="field">
                <label for={`${uid}-new-model`}>Model &amp; reasoning effort</label>
                <div class="field-pair">
                  <select id={`${uid}-new-model`} bind:value={newModel} disabled={modelCatalog.length === 0}>
                    {#if modelCatalog.length === 0}
                      <option value="">{catalogsLoaded ? 'No Copilot models loaded' : 'Loading models…'}</option>
                    {:else}
                      {#each modelCatalog as model (model)}<option>{model}</option>{/each}
                    {/if}
                  </select>
                  <select aria-label="New job reasoning effort" bind:value={newEffort}>
                    {#each efforts as effort (effort)}<option>{effort}</option>{/each}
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
                    <button type="button" class:on={newRuntime === rt} onclick={() => { newRuntime = rt; newJobEdited = true; }}>{runtimeLabels[rt]}</button>
                  {/each}
                </div>
              </div>
              <div class="field">
                <label for={`${uid}-new-repo`}>Target repository &amp; branch</label>
                <div class="field-pair">
                  <select id={`${uid}-new-repo`} bind:value={newConnectionId} disabled={readyRepos.length === 0}>
                    {#if readyRepos.length === 0}
                      <option value="">No ready GitHub repositories</option>
                    {:else}
                      {#each readyRepos as repo (repo.connectionId)}
                        <option value={repo.connectionId}>{repo.name}</option>
                      {/each}
                    {/if}
                  </select>
                  <input aria-label="New job target branch" class="mono-input" type="text" bind:value={newBranch} />
                </div>
              </div>
              <div class="field">
                <span class="field-label">Output policy</span>
                <div class="segmented" role="group" aria-label="New job output policy">
                  {#each policies as pol (pol)}
                    <button type="button" class:on={newPolicy === pol} onclick={() => { newPolicy = pol; newJobEdited = true; }}>{outputPolicyLabels[pol]}</button>
                  {/each}
                </div>
                <p class="field-hint">{outputPolicyHints[newPolicy]}</p>
              </div>
            </div>

            <div class="create-col editor-col">
              <div class="field grow">
                <label for={`${uid}-new-inst`}>Session instructions (Markdown · saved as v1)</label>
                <textarea id={`${uid}-new-inst`} class="instructions-area" bind:value={newInstructions}></textarea>
              </div>
              {#if readyRepos.length > 0}
                <div class="quick-fill">
                  <span class="muted">Or start from a recipe:</span>
                  {#each starterTemplates.slice(0, 3) as tpl (tpl.id)}
                    <button
                      type="button"
                      class="preset-btn"
                      disabled={busy}
                      onclick={() => cloneTemplate(tpl, { connectionId: newConnectionId, targetBranch: newBranch.trim() || 'main' })}
                    >
                      {tpl.name}
                    </button>
                  {/each}
                </div>
              {/if}
            </div>
          </div>
        </form>
      {:else if selectedJob && draftContract}
        {@const job = selectedJob}
        {@const contract = draftContract}
        {@const latest = job.versions.at(-1) ?? null}
        {@const latestVersion = latest?.version ?? 0}
        {@const latestInstructions = latest?.instructions ?? ''}
        {@const selectedJobRepo = repositories.find((repo) => repo.connectionId === job.connectionId) ?? null}
        {@const selectedJobBranchReady = selectedJobRepo ? isRepoReadyForJobs(selectedJobRepo) : false}
        {@const selectedJobRunning = job.executions.some((run) => run.outcome === 'running')}
        {@const instructionsDirty = latest !== null && inspectedVersion === latestVersion && draftInstructions !== latestInstructions}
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
            <button
              type="button"
              disabled={busy || selectedJobRunning || !selectedJobBranchReady}
              title={runNowTitle(selectedJobRunning, selectedJobBranchReady)}
              onclick={() => handleRunNow(job)}
            >
              Run now
            </button>
            <button type="button" disabled={busy} onclick={() => togglePause(job)}>
              {job.status === 'active' ? 'Pause' : 'Resume'}
            </button>
            {#if confirmingDelete}
              <button type="button" class="confirm-delete" disabled={busy} onclick={() => deleteSelectedJob(job)}>Confirm delete</button>
              <button type="button" onclick={() => { confirmingDelete = false; }}>Cancel</button>
            {:else}
              <button type="button" class="danger-action" disabled={busy} onclick={() => { confirmingDelete = true; }}>Delete</button>
            {/if}
          </div>
        </div>

        <div class="health-header">
          <span class="health-meta" data-numeric>{healthMetaText(job, upcomingRuns[0])}</span>
          {#if job.lastScheduleProblem}
            <p class="schedule-problem" role="status">
              {`Last scheduled slot skipped (${job.lastScheduleProblem.code} · ${formatShortDate(job.lastScheduleProblem.at)})`}
            </p>
          {/if}

        </div>

        <div class="dual-body" class:expanded={editorExpanded} class:split={contractSplit}
          style:grid-template-columns={contractSplit ? `${contractWidth}px 8px minmax(0, 1fr)` : undefined}>
          {#if !editorExpanded}
            <div class="contract-panel" aria-label="Execution contract">
              {#if savedChanges.length}
                <div class="notice field" role="alert">
                  <strong>The saved contract changed.</strong>
                  {#each savedChanges as [label, before, after]}
                    <span>{label}: {before || 'None'} → {after || 'None'}</span>
                  {/each}
                  <span>Revert to the saved contract or keep your draft and review it before saving.</span>
                  <button type="button" disabled={busy} onclick={() => { syncedContract = cloneContract(job.contract); }}>Keep my contract</button>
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
                  {#each efforts as effort (effort)}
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
                  {#each runtimes as rt (rt)}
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
                  {#each policies as pol (pol)}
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
                    <button type="button" disabled={busy} onclick={() => revertContract(job)}>Revert</button>
                  {/if}
                  <button
                    type="button"
                    class="primary"
                    disabled={!contractDirty || savedChanges.length > 0 || !cronState.valid || busy}
                    onclick={() => saveContract(job, contract)}
                  >
                    Save contract
                  </button>
                </div>
              </div>
            </div>
          {/if}

          {#if contractSplit}
            <PaneDivider label="Execution contract width" axis="x" value={contractWidth} min={210} initial={252}
              max={Math.min(520, width - (split ? register + 8 : 0) - 300)} onResize={(n) => { contractWidth = n; }} />
          {/if}
          <div class="studio-panel" aria-label="Instructions and execution output">
            <div class="studio-tabs" role="tablist" aria-label="Job details" use:tabKeys={(i) => { studioTab = studioTabs[i]!; }}>
              <button
                type="button"
                role="tab"
                aria-selected={studioTab === 'instructions'}
                tabindex={studioTab === 'instructions' ? 0 : -1}
                class="studio-tab"
                class:on={studioTab === 'instructions'}
                onclick={() => { studioTab = 'instructions'; }}
              >
                {`Instructions (v${latestVersion})`}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={studioTab === 'diff'}
                tabindex={studioTab === 'diff' ? 0 : -1}
                class="studio-tab"
                class:on={studioTab === 'diff'}
                disabled={job.versions.length < 2}
                onclick={() => { studioTab = 'diff'; }}
              >
                {`Diff${activeDiff ? ` v${activeDiff.from} → v${activeDiff.to}` : ''}`}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={studioTab === 'last-run'} tabindex={studioTab === 'last-run' ? 0 : -1}
                class="studio-tab"
                class:on={studioTab === 'last-run'}
                onclick={() => { studioTab = 'last-run'; }}
              >Last Run</button>
              <button type="button" role="tab" class="studio-tab" class:on={studioTab === 'history'}
                aria-selected={studioTab === 'history'} tabindex={studioTab === 'history' ? 0 : -1}
                onclick={() => { studioTab = 'history'; }}>
                Last job runs
                {#if pendingDraftCount(job)}<span aria-hidden="true" class="tab-amber" data-numeric>{pendingDraftCount(job)}</span>{/if}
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
                  {#each [...job.versions].reverse() as ver (ver.version)}
                    <button
                      type="button"
                      class="version-pill mono"
                      class:current={inspectedVersion === ver.version}
                      title={ver.note}
                      onclick={() => selectVersion(job, ver.version)}
                    >
                      {`v${ver.version}`}
                    </button>
                  {/each}
                  <span class="muted char-count" data-numeric>{`${draftInstructions.length} chars`}</span>
                </div>

                {#if inspectedVersion !== null && inspectedVersion < latestVersion}
                  <p class="notice" role="status">
                    {`Viewing historical version v${inspectedVersion}. Editing and saving will create v${latestVersion + 1} from this text.`}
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
                      <button type="button" onclick={() => { draftInstructions = latestInstructions; changeNote = ''; saveBuffer(); }}>Discard edits</button>
                    {/if}
                    <button
                      type="button"
                      class="primary"
                      disabled={busy || latest === null || !draftInstructions.trim() || (inspectedVersion === latestVersion && !instructionsDirty)}
                      onclick={() => saveNewVersion(job, latestVersion)}
                    >
                      {`Save as v${latestVersion + 1}`}
                    </button>
                  </div>
                </div>
              </div>
            {:else if studioTab === 'diff'}
              {@const diff = activeDiff!}
              <div class="studio-body">
                <div class="diff-head">
                  <label for={`${uid}-diff-base`}>Compare against:</label>
                  <select
                    id={`${uid}-diff-base`}
                    value={diff.from}
                    onchange={(event) => { diffBaseVersion = Number(event.currentTarget.value); }}
                  >
                    {#each job.versions.slice(0, -1) as ver (ver.version)}
                      <option value={ver.version}>{`v${ver.version} — ${ver.note}`}</option>
                    {/each}
                  </select>
                  <span class="mono muted">{`→ v${diff.to} (current)`}</span>
                </div>
                <div class="diff-view" role="region" aria-label="Instruction line diff">
                  {#each diff.lines as line, idx (idx)}
                    <div class="diff-line" data-kind={line.kind}>
                      <span class="diff-sign" aria-hidden="true">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}</span>
                      <span>{line.text || ' '}</span>
                    </div>
                  {/each}
                </div>
              </div>
            {:else if studioTab === 'last-run'}
              <section class="studio-body" aria-label="Latest execution">
                {#if latestRun}<JobRunEvidence {job} execution={latestRun} />
                {:else}<p>No run output yet</p>{/if}
              </section>
            {:else}
              <section class="studio-body" aria-label="Execution ledger">
                <div class="segmented ledger-filters" role="group" aria-label="Filter job runs">
                  {#each ledgerFilters as result}
                    <button type="button" class:on={ledgerFilter === result} aria-pressed={ledgerFilter === result}
                      onclick={() => { ledgerFilter = result; }}>{result}</button>
                  {/each}
                </div>
                {#each job.executions.toReversed().filter((run) => ledgerFilter === 'All' ||
                  (ledgerFilter === 'Pending' ? runPendingDraftCount(run) > 0 : run.outcome === 'failed')) as execution (execution.runKey)}
                  <button type="button" class="ledger-row" aria-pressed={selectedRunNumber === execution.number}
                    aria-label={`Pin ${runAriaLabel(execution)}`} onclick={() => { selectedRunNumber = execution.number; }}>
                    <strong>{`#${execution.number}`}</strong>
                    <span>{`${formatShortDate(execution.startedAt)} · v${execution.version} · ${formatDuration(execution.durationSec)}`}</span>
                    <span data-numeric>{formatRunCredits(execution)}</span>
                    <StatusChip status={{ family: runTileTone(execution.outcome), label: outcomeLabel(execution.outcome) }} />
                    {#if runPendingDraftCount(execution)}<span class="pending-count">{runTileMetric(execution)}</span>{/if}
                  </button>
                {:else}<p>{job.executions.length ? 'No job runs match this filter.' : 'No executions recorded yet.'}</p>{/each}
              </section>
            {/if}
          </div>
        </div>
        {#if selectedRun}
          {#if split}
            <PaneDivider label="Output height" axis="y" value={outputHeight} initial={238} min={148} max={inspectorHeight - 332}
              endPane={`${uid}-output`} onResize={(n) => { outputHeight = n; }} />
          {/if}
          <section class="pinned" id={`${uid}-output`} aria-label="Pinned output" style:block-size={split ? `${outputHeight}px` : undefined}>
            <div class="pin-head">
              <strong>{selectedRunNumber === null ? 'Following latest' : `Pinned #${selectedRun.number}`}</strong>
              {#if selectedRunNumber !== null}
                <button type="button" class="quiet-action" onclick={() => { selectedRunNumber = null; }}>Follow latest</button>
              {/if}
            </div>
            <JobRunEvidence {job} execution={selectedRun} />
                  {#if selectedRun.drafts.length > 0}
                    <ul class="draft-list">
                      {#each selectedRun.drafts as draft (draft.id)}
                        <li class="draft-item" data-status={draft.status}>
                          <div class="draft-top">
                            <span class="chip mono">{draft.kind === 'pr' ? 'Draft PR' : 'Draft issue'}</span>
                            <strong>{draft.title}</strong>
                          </div>
                          <p class="muted">{draft.summary}</p>
                          <div class="draft-foot">
                            <span class="mono muted">{job.targetRepo}</span>
                            {#if draft.status === 'pending'}
                              <div class="foot-actions">
                                <button
                                  type="button"
                                  class="primary"
                                  disabled={busy}
                                  onclick={() => resolveDraft(job, selectedRun, draft.id, 'published')}
                                >
                                  Publish to GitHub
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onclick={() => resolveDraft(job, selectedRun, draft.id, 'discarded')}
                                >
                                  Discard
                                </button>
                              </div>
                            {:else if draft.status === 'publishing'}
                              <div class="foot-actions">
                                <StatusChip status={{ family: 'working', label: 'Publishing…' }} />
                              </div>
                            {:else}
                              <div class="foot-actions">
                                {#if draft.status === 'published' && draft.publishedUrl}
                                  <a href={draft.publishedUrl} target="_blank" rel="noopener noreferrer">
                                    {publishedDraftLabel(draft)}
                                  </a>
                                {/if}
                                <StatusChip
                                  status={{
                                    family: draft.status === 'published' ? 'ready' : 'waiting',
                                    label: draft.status === 'published' ? 'Published' : 'Discarded',
                                  }}
                                />
                              </div>
                            {/if}
                          </div>
                        </li>
                      {/each}
                    </ul>
                  {:else if !selectedRun.output?.reportMarkdown}
                    <p class="muted">No staged work items or pull requests were produced by this execution.</p>
                  {/if}
          </section>
        {/if}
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
  .error-banner {
    background: var(--red-fill);
    color: var(--red-ink);
    border-color: color-mix(in srgb, var(--red-mark) 35%, transparent);
  }
  .branch-attention {
    display: flex;
    flex-direction: column;
  }
  .branch-row {
    padding: var(--space-3) var(--space-4);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .branch-row:not(:first-child) { border-block-start: 1px solid var(--line); }
  .branch-copy { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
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
  .drift-panel { display: flex; flex-direction: column; }
  .drift-body { padding: var(--space-4) var(--space-5); display: flex; flex-direction: column; gap: var(--space-3); }
  .drift-pagination {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .drift-file-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--space-3); }
  .drift-file { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); }
  .drift-file-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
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
  .workbench {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
    row-gap: var(--space-3);
    overflow-wrap: anywhere;
    flex: 1;
  }
  .register, .inspector {
    display: flex;
    flex-direction: column;
    min-inline-size: 0;
  }
  .register { max-block-size: 76vh; overflow: auto; }
  .jobs-page.docked { block-size: calc(100dvh - 76px); }
  .docked .workbench { min-block-size: 0; grid-template-rows: minmax(0, 1fr); align-items: stretch; }
  .docked .register { max-block-size: none; }
  .docked .inspector { min-block-size: 0; overflow: auto; }
  .docked .inspector > :global(*) { flex-shrink: 0; }
  .docked .inspector .dual-body { flex: 1 0 204px; min-block-size: 204px; block-size: auto; }
  .docked .studio-panel { min-block-size: 0; }
  .workbench > :global([role='separator']) { align-self: stretch; }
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
  .health-meta { color: var(--muted); font-size: var(--text-label); }
  .schedule-problem {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius);
    border: 1px solid color-mix(in srgb, var(--amber-mark) 45%, transparent);
    background: var(--amber-fill);
    color: var(--amber-ink);
    font-size: var(--text-label);
  }
  .ledger-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; gap: var(--space-2); text-align: start; font-size: var(--text-label); border-color: var(--line); }
  .ledger-row[aria-pressed='true'] { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
  .ledger-row .pending-count { grid-column: 2 / -1; color: var(--muted); }
  .ledger-filters { align-self: start; flex-shrink: 0; }
  .pinned { overflow: auto; display: grid; align-content: start; gap: var(--space-3); background: var(--canvas); padding: 0 var(--space-4) var(--space-3); }
  .pin-head { position: sticky; top: 0; background: var(--canvas); display: flex; justify-content: space-between; align-items: center; min-block-size: 30px; border-bottom: 1px solid var(--line); }
  .dual-body {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    flex: 1;
  }
  .dual-body.split, .dual-body.expanded { block-size: clamp(310px, 45vh, 640px); flex: none; grid-template-rows: minmax(0, 1fr); }
  .split .contract-panel, .studio-body { overflow: auto; min-inline-size: 0; }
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
    flex-wrap: wrap;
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
    min-block-size: 126px;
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
    .field-pair { grid-template-columns: minmax(0, 1fr) 96px; }
    .studio-tabs { gap: 2px; padding-inline: var(--space-2); }
    .studio-tab { padding: var(--space-2) var(--space-1); }
    .expand-btn { padding: 0 var(--space-1); }
  }
  @media (max-width: 960px) {
    .dual-body, .create-body { grid-template-columns: minmax(0, 1fr); }
    .contract-panel { border-inline-end: 0; border-block-end: 1px solid var(--line); }
    .template-meta-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 820px) {
    .workbench { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 640px) {
    .register { max-block-size: 38vh; }
    .note-input { flex: 1 1 100%; }
  }
  @media (prefers-reduced-motion: reduce) {
    .job-row { transition: none; }
  }
</style>
