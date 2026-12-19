<script lang="ts">
  import { onMount } from 'svelte';
  import { useShell } from '../../shell/context.js';
  import { readCopilotCatalog } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import PaneDivider from '../../shell/layout/PaneDivider.svelte';
  import { pageTitles } from '../../shell/routing/routes.js';
  import { icons } from '../../shell/ui/icons.js';
  import {
    formatJobsError, loadDriftPages, JobsApiError, listJobs,
    runAcknowledgeDriftAction, runBranchMutationAction, runCreateJobAction, runDeleteJobAction,
    runResolveDraftAction, runReviewDriftAction, runSaveVersionAction, runSyncJobsAction,
    runToggleJobAction, runUpdateContractAction,
  } from './api.js';
  import BranchDriftDialog from './components/BranchDriftDialog.svelte';
  import JobContractPane from './components/JobContractPane.svelte';
  import JobInstructionStudio from './components/JobInstructionStudio.svelte';
  import JobOutputDrawer from './components/JobOutputDrawer.svelte';
  import JobsRailPane from './components/JobsRailPane.svelte';
  import {
    CONTRACT_SPLIT_MIN_REMAINING_WIDTH, DEFAULT_CONTRACT_WIDTH, DEFAULT_INSPECTOR_HEIGHT,
    DEFAULT_OUTPUT_HEIGHT, DEFAULT_REGISTER_WIDTH, INITIAL_NEW_JOB_INSTRUCTIONS,
    JOBS_POLL_INTERVAL_MS, MAX_CONTRACT_WIDTH, MAX_REGISTER_WIDTH, MIN_CONTRACT_WIDTH,
    MIN_OUTPUT_HEIGHT, MIN_REGISTER_WIDTH, SPLIT_WORKBENCH_MIN_WIDTH,
  } from './constants.js';
  import { discardNewJobPrompt, includeJobRun, jobRunGuard, REVIEW_JOB, reviewJobRun, savedJobForReview, STALE_JOB, UNKNOWN_RUN } from './job-confirmations.js';
  import {
    buildBlankJobCreateInput, buildTemplateCreateInput, canInitializeRepoBranch, cloneContract,
    computeTotalMeasuredCredits, contractChanges, ContractDraft, contractsEqual,
    createInitialNewJobForm, filterJobsList, hasRunningExecution,
    isRepoReadyForJobs, jobInstructionDraftKey, jobKey, jobRevisionKey,
    loadFactoryCatalogs, nextScheduledRuns, parkInstructionDraft, parkJobDrafts,
    pendingDraftCount, readSavedContractDraft, readSavedInstructionDraft,
    starterTemplates, type DriftReviewState, type FilterMode, type JobContract, type JobDraftStore,
    type JobExecution, type JobRepositoryStatus, type JobTemplate, type LedgerFilter,
    type NewJobFormState, type RailMode, type ScheduledJob, type StudioTab,
  } from './model.js';

  const uid = $props.id(), shell = useShell(), ownerDrafts = shell.drafts;
  let drafts = $state.raw<ReturnType<typeof ownerDrafts.forConnection>>();
  let width = $state(0), register = $state(DEFAULT_REGISTER_WIDTH);
  let contractWidth = $state(DEFAULT_CONTRACT_WIDTH), outputHeight = $state(DEFAULT_OUTPUT_HEIGHT);
  let inspectorHeight = $state(DEFAULT_INSPECTOR_HEIGHT);
  const split = $derived(width >= SPLIT_WORKBENCH_MIN_WIDTH);

  let jobs = $state<ScheduledJob[]>([]), repositories = $state<JobRepositoryStatus[]>([]);
  let railMode = $state<RailMode>('jobs'), filterText = $state(''), filterStatus = $state<FilterMode>('all');
  let filterRepository = $state(''), ledgerFilter = $state<LedgerFilter>('All');
  let selectedJobKey = $state<string | null>(null), selectedTemplateId = $state(starterTemplates[0]!.id);
  let templateConnectionId = $state(''), creating = $state(false), newJobEdited = $state(false);
  let studioTab = $state<StudioTab>('instructions'), editorExpanded = $state(false);
  const contractSplit = $derived(!editorExpanded && split && width - register - 10 >= CONTRACT_SPLIT_MIN_REMAINING_WIDTH);
  let selectedRunNumber = $state<number | null>(null), inspectedVersion = $state<number | null>(null);
  let diffBaseVersion = $state<number | null>(null), confirmingDelete = $state(false);
  let statusNotice = $state(''), errorNotice = $state(''), busy = $state(false), syncing = $state(false);
  let driftReview = $state<DriftReviewState | null>(null);
  const controller = new AbortController(), { signal } = controller;
  const runHolds = new Map<string, string>();
  let poll: AbortController | undefined, syncFailed = $state(false), pollFailed = $state(false);

  let draftContract = $state<JobContract | null>(null), draftInstructions = $state(''), changeNote = $state('');
  let syncedBaseKey = '', syncedJobKey = '', selectionVersion = 0;
  let syncedInstructions = $state('');
  let syncedContract = $state.raw<JobContract | null>(null);
  let newJob = $state<NewJobFormState>(createInitialNewJobForm());
  let modelCatalog = $state<string[]>([]), skillCatalog = $state<string[]>([]), mcpCatalog = $state<string[]>([]);
  let catalogsLoaded = $state(false);

  const githubRepos = $derived(repositories.filter((repo) => repo.provider === 'github'));
  const readyRepos = $derived(githubRepos.filter(isRepoReadyForJobs));
  const attentionRepos = $derived(githubRepos.filter((repo) => !isRepoReadyForJobs(repo)));
  const initializableRepos = $derived(githubRepos.filter(canInitializeRepoBranch));
  const activeCount = $derived(jobs.filter((job) => job.status === 'active').length);
  const pausedCount = $derived(jobs.filter((job) => job.status === 'paused').length);
  const decisionCount = $derived(jobs.filter((job) => pendingDraftCount(job) > 0).length);
  const totalMeasuredCredits = $derived(computeTotalMeasuredCredits(jobs));
  const filteredJobs = $derived(filterJobsList(jobs, filterText, filterStatus, filterRepository));

  const selectedJob = $derived(jobs.find((job) => jobKey(job) === selectedJobKey) ?? null);
  const selectedJobRepo = $derived(repositories.find((repo) => repo.connectionId === selectedJob?.connectionId) ?? null);
  const selectedTemplate = $derived<JobTemplate>(starterTemplates.find((tpl) => tpl.id === selectedTemplateId)!);
  const latestRun = $derived(selectedJob?.executions.at(-1));
  const selectedRun = $derived(selectedJob?.executions.find((run) => run.number === selectedRunNumber) ?? latestRun ?? null);
  const anyRunning = $derived(hasRunningExecution(jobs));
  const docked = $derived(split && !creating && railMode === 'jobs' && !!selectedRun);
  const contractDirty = $derived(Boolean(selectedJob && draftContract && !contractsEqual(draftContract, selectedJob.contract)));
  const instructionsDirty = $derived(inspectedVersion !== null && draftInstructions !== syncedInstructions);
  const reviewNeeded = $derived(contractDirty || instructionsDirty || !!changeNote || inspectedVersion !== selectedJob?.currentVersion);
  $effect(() => drafts?.watch('Jobs', () => contractDirty || instructionsDirty || !!changeNote));
  const savedChanges = $derived(contractDirty && syncedContract && selectedJob ? contractChanges(syncedContract, selectedJob.contract) : []);

  function syncContractFromJob(job: ScheduledJob) {
    draftContract = cloneContract(job.contract); syncedContract = cloneContract(job.contract);
  }
  function syncInstructionsFromJob(job: ScheduledJob) {
    const latest = job.versions.at(-1);
    inspectedVersion = latest?.version ?? null;
    diffBaseVersion = job.versions.length >= 2 ? job.versions.at(-2)!.version : null;
    draftInstructions = latest?.instructions ?? ''; changeNote = ''; syncedInstructions = latest?.instructions ?? '';
  }
  const saveBuffer = () => parkInstructionDraft(drafts, syncedBaseKey, inspectedVersion, draftInstructions, syncedInstructions, changeNote);
  const preserveJob = () => parkJobDrafts(drafts, syncedBaseKey, inspectedVersion, draftInstructions, syncedInstructions, changeNote, draftContract, syncedContract);
  function openVersion(job: ScheduledJob, entry: ScheduledJob['versions'][number]) {
    inspectedVersion = entry.version; syncedInstructions = entry.instructions;
    const key = jobInstructionDraftKey(syncedBaseKey, entry.version);
    [draftInstructions, changeNote] = (drafts && readSavedInstructionDraft(key, drafts)) ?? [entry.instructions, ''];
    drafts?.drop(key);
    if (entry.version < job.currentVersion) diffBaseVersion = entry.version;
  }

  function syncDraftFromJob(job: ScheduledJob | null, preserveUnsaved = false) {
    selectionVersion++;
    if (!preserveUnsaved) preserveJob();
    if (!job) {
      drafts = undefined;
      draftContract = null; draftInstructions = ''; changeNote = ''; inspectedVersion = null; diffBaseVersion = null;
      selectedRunNumber = null; syncedBaseKey = ''; syncedJobKey = ''; syncedContract = null; syncedInstructions = '';
      return;
    }
    const contractUnsaved = preserveUnsaved && draftContract !== null && syncedContract !== null && !contractsEqual(draftContract, syncedContract);
    if (!contractUnsaved || (draftContract && contractsEqual(draftContract, job.contract))) syncContractFromJob(job);
    const instructionsUnsaved = preserveUnsaved && (draftInstructions !== syncedInstructions || changeNote !== '');
    if (!instructionsUnsaved) syncInstructionsFromJob(job);
    if (!preserveUnsaved || !job.executions.some((run) => run.number === selectedRunNumber)) selectedRunNumber = null;
    confirmingDelete = false;
    syncedBaseKey = jobKey(job); syncedJobKey = jobRevisionKey(job);
    if (!preserveUnsaved) {
      const store = ownerDrafts.forConnection(job.connectionId);
      drafts = store; ledgerFilter = 'All';
      const parked = job.versions.findLast(({ version }) => readSavedInstructionDraft(jobInstructionDraftKey(syncedBaseKey, version), store));
      if (parked) openVersion(job, parked);
      const saved = readSavedContractDraft(syncedBaseKey, store);
      if (saved) {
        store.drop(`job-contract:${syncedBaseKey}`);
        if (!contractsEqual(saved.contract, job.contract)) {
          draftContract = cloneContract(saved.contract); syncedContract = saved.baseline;
        }
      }
    }
  }

  $effect(() => {
    if (!selectedJob) { if (syncedJobKey !== '') syncDraftFromJob(null); return; }
    if (jobRevisionKey(selectedJob) !== syncedJobKey) syncDraftFromJob(selectedJob, syncedBaseKey === jobKey(selectedJob));
  });

  $effect(() => {
    if (readyRepos.length === 0) { newJob.connectionId = ''; templateConnectionId = ''; return; }
    if (!readyRepos.some((repo) => repo.connectionId === newJob.connectionId)) newJob.connectionId = readyRepos[0]!.connectionId;
    if (!readyRepos.some((repo) => repo.connectionId === templateConnectionId)) templateConnectionId = readyRepos[0]!.connectionId;
  });

  $effect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => {
      if (poll && !poll.signal.aborted) return;
      const request = poll = new AbortController();
      void listJobs(request.signal).then((data) => {
        if (!request.signal.aborted) { pollFailed = false; applySnapshot(data.items, data.repositories); }
      }).catch(() => { if (!request.signal.aborted) { pollFailed = true; selectionVersion++; } })
        .finally(() => { if (poll === request) poll = undefined; });
    }, JOBS_POLL_INTERVAL_MS);
    return () => { clearInterval(timer); poll?.abort(); };
  });

  function applySnapshot(nextJobs: ScheduledJob[], nextRepos: JobRepositoryStatus[]) {
    jobs = nextJobs; repositories = nextRepos;
    if (selectedJobKey === null || !nextJobs.some((job) => jobKey(job) === selectedJobKey)) {
      selectedJobKey = nextJobs[0] ? jobKey(nextJobs[0]) : null;
    }
  }
  const replaceJob = (updated: ScheduledJob) => {
    const key = jobKey(updated); jobs = jobs.map((job) => (jobKey(job) === key ? updated : job));
  };
  function applySavedEdit(original: ScheduledJob, updated: ScheduledJob, store: JobDraftStore | undefined, submitted?: JobContract) {
    const before = jobRevisionKey(original), key = jobKey(original);
    const parked = store ? readSavedContractDraft(key, store) : undefined;
    if (store && submitted && parked && contractsEqual(parked.baseline, original.contract)) {
      if (contractsEqual(parked.contract, submitted)) store.drop(`job-contract:${key}`);
      else store.put(`job-contract:${key}`, new ContractDraft(parked.contract, cloneContract(updated.contract)), 'Jobs');
    }
    replaceJob(updated);
    if (selectedJobKey !== key || syncedJobKey !== before) return false;
    syncedJobKey = jobRevisionKey(updated);
    if (submitted) syncedContract = cloneContract(updated.contract);
    return true;
  }

  async function leaveNewJob() {
    if (creating && newJobEdited && !await shell.confirm?.(discardNewJobPrompt(newJob.name))) return false;
    creating = false; return true;
  }
  const chooseRegister = async (next: RailMode) => { if (next !== railMode && await leaveNewJob()) railMode = next; };
  async function selectJob(key: string) {
    if (!await leaveNewJob()) return;
    railMode = 'jobs'; selectedJobKey = key; studioTab = 'instructions'; statusNotice = ''; errorNotice = '';
  }

  async function runAction(fallback: string, work: () => Promise<void>) {
    const key = selectedJobKey; busy = true; errorNotice = '';
    try { await work(); } catch (error) {
      if (key && error instanceof JobsApiError && ['JOB_CHANGED', 'JOB_RUN_ALREADY_ACTIVE'].includes(error.code)) runHolds.set(key, STALE_JOB);
      errorNotice = formatJobsError(error, fallback);
    } finally { busy = false; }
  }

  async function handleSync() {
    syncing = true; errorNotice = '';
    try {
      const result = await runSyncJobsAction();
      poll?.abort(); syncFailed = pollFailed = false; runHolds.clear();
      applySnapshot(result.items, result.repositories);
      statusNotice = result.syncedCount === 1 ? 'Synced 1 repository from GitHub.' : `Synced ${result.syncedCount} repositories from GitHub.`;
    } catch (error) { syncFailed = true; errorNotice = formatJobsError(error, 'Could not sync jobs from GitHub.'); } finally { syncing = false; }
  }

  function saveContract(job: ScheduledJob, contract: JobContract) {
    if (savedChanges.length) return;
    const store = drafts, submitted = cloneContract(contract);
    return runAction(`Could not save execution contract for ${job.name}.`, async () => {
      const updated = await runUpdateContractAction(job, submitted);
      if (applySavedEdit(job, updated, store, submitted) && draftContract && contractsEqual(draftContract, submitted)) {
        draftContract = cloneContract(updated.contract);
      }
      statusNotice = `Saved execution contract for ${updated.name}.`;
    });
  }

  function saveNewVersion(job: ScheduledJob, latestVersion: number) {
    const store = drafts, version = inspectedVersion, instructions = draftInstructions, submittedNote = changeNote;
    const key = jobInstructionDraftKey(jobKey(job), version);
    return runAction(`Could not save new instruction version for ${job.name}.`, async () => {
      const note = submittedNote.trim() || `Updated instructions (v${latestVersion + 1})`;
      const updated = await runSaveVersionAction(job, latestVersion, note, instructions);
      const parked = store ? readSavedInstructionDraft(key, store) : undefined;
      if (store && parked && parked[0] === instructions && parked[1] === submittedNote) store.drop(key);
      if (applySavedEdit(job, updated, store) && inspectedVersion === version && draftInstructions === instructions && changeNote === submittedNote) {
        syncInstructionsFromJob(updated);
      }
      statusNotice = `Saved ${updated.name} instructions as v${updated.currentVersion}.`;
    });
  }

  function togglePause(job: ScheduledJob) {
    const nextStatus = job.status === 'active' ? 'paused' : 'active';
    return runAction(`Could not update status for ${job.name}.`, async () => {
      const updated = await runToggleJobAction(job, nextStatus);
      replaceJob(updated);
      statusNotice = nextStatus === 'paused' ? `Paused ${updated.name}.` : `Resumed ${updated.name}.`;
    });
  }

  async function handleRunNow(job: ScheduledJob) {
    const held = runHolds.get(jobKey(job)), version = selectionVersion, needsReview = reviewNeeded;
    if (held) { errorNotice = held; return; }
    const current = () => syncFailed || pollFailed || syncing || creating || railMode !== 'jobs' || selectionVersion !== version ||
      (!needsReview && reviewNeeded) ? null : savedJobForReview(selectedJob, selectedJobRepo);
    const guard = jobRunGuard(shell, current, job, signal);
    const decision = await reviewJobRun(shell, current, job, needsReview, signal);
    if (signal.aborted || decision === 'cancel') return;
    if (decision === 'changed' || busy || !guard.valid()) { errorNotice = syncFailed || pollFailed ? STALE_JOB : REVIEW_JOB; return; }
    return runAction(`Could not trigger a run for ${job.name}.`, async () => {
      const execution = await guard.trigger();
      if (execution === 'changed') { errorNotice = REVIEW_JOB; return; }
      if (execution === 'unknown') { runHolds.set(jobKey(job), UNKNOWN_RUN); errorNotice = UNKNOWN_RUN; return; }
      poll?.abort(); jobs = includeJobRun(jobs, job, execution);
      if (selectedJobKey === jobKey(job)) statusNotice = `Started run #${execution.number} for ${job.name}.`;
    });
  }

  function resolveDraft(job: ScheduledJob, run: JobExecution, draftId: string, resolution: 'published' | 'discarded', guard?: () => void) {
    return runAction('Could not resolve draft.', async () => {
      replaceJob(await runResolveDraftAction(job, run.runKey, draftId, resolution, guard));
      statusNotice = resolution === 'published' ? 'Draft published to target repository.' : 'Draft discarded.';
    });
  }

  function deleteSelectedJob(job: ScheduledJob) {
    return runAction(`Could not delete job ${job.name}.`, async () => {
      await runDeleteJobAction(job);
      const remaining = jobs.filter((item) => jobKey(item) !== jobKey(job));
      jobs = remaining; selectedJobKey = remaining[0] ? jobKey(remaining[0]) : null;
      confirmingDelete = false; statusNotice = `Deleted job ${job.name}.`;
    });
  }

  function cloneTemplate(template: JobTemplate, target = { connectionId: templateConnectionId, targetBranch: 'main' }) {
    return runAction(`Could not create job from ${template.name}.`, async () => {
      const sameRepoNames = jobs.filter((j) => j.connectionId === target.connectionId).map((j) => j.name);
      const input = buildTemplateCreateInput(template, sameRepoNames, modelCatalog[0] ?? '', target.targetBranch);
      const created = await runCreateJobAction(target.connectionId, input, 'clone_template');
      jobs = [created, ...jobs]; railMode = 'jobs'; creating = false;
      selectedJobKey = jobKey(created); studioTab = 'instructions';
      statusNotice = `Created ${created.name} from ${template.name} on ${created.targetRepo}.`;
    });
  }

  function openNewJobForm() {
    if (creating) return;
    creating = true; railMode = 'jobs'; newJobEdited = false;
    newJob.instructions = INITIAL_NEW_JOB_INSTRUCTIONS; newJob.error = ''; newJob.name = ''; newJob.description = '';
    if (!newJob.model && modelCatalog[0]) newJob.model = modelCatalog[0];
    statusNotice = ''; errorNotice = '';
  }

  async function submitNewJob(event: SubmitEvent) {
    event.preventDefault();
    const built = buildBlankJobCreateInput(newJob, jobs);
    if (!built.ok) { newJob.error = built.error; return; }
    busy = true; newJob.error = '';
    try {
      const created = await runCreateJobAction(newJob.connectionId, built.input);
      jobs = [created, ...jobs]; creating = false; selectedJobKey = jobKey(created);
      studioTab = 'instructions'; statusNotice = `Created scheduled job ${created.name} (v1).`;
    } catch (error) { newJob.error = formatJobsError(error, 'Could not create scheduled job.'); } finally { busy = false; }
  }

  function handleBranchMutation(repo: JobRepositoryStatus, action: 'initialize' | 'recheck') {
    return runAction(`Could not ${action} artifact branch for ${repo.name}.`, async () => {
      const out = await runBranchMutationAction(repo.connectionId, action);
      if (out.synced) applySnapshot(out.synced.items, out.synced.repositories);
      else if (out.listed) applySnapshot(out.listed.items, out.listed.repositories);
      statusNotice = `${action === 'initialize' ? 'Initialized' : 'Rechecked'} artifact branch for ${repo.name}.`;
    });
  }

  function handleOpenDriftReview(repo: JobRepositoryStatus) {
    return runAction(`Could not load drift details for ${repo.name}.`, async () => {
      driftReview = { connectionId: repo.connectionId, repoName: repo.name, drift: await runReviewDriftAction(repo.connectionId) };
    });
  }
  function handleLoadMoreDrift(review: DriftReviewState, all = false) {
    return runAction(`Could not load more drift files for ${review.repoName}.`, async () => {
      const drift = await loadDriftPages(review.connectionId, review.drift, all, signal);
      if (driftReview === review) driftReview = { ...review, drift };
    });
  }
  function handleAcknowledgeDrift(review: DriftReviewState) {
    return runAction(`Could not acknowledge drift for ${review.repoName}.`, async () => {
      const synced = await runAcknowledgeDriftAction(review.connectionId);
      driftReview = null; applySnapshot(synced.items, synced.repositories);
      statusNotice = `Acknowledged artifact branch drift for ${review.repoName}.`;
    });
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || busy) return;
    if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
    if (driftReview) driftReview = null;
    else if (confirmingDelete) confirmingDelete = false;
    else if (creating) leaveNewJob();
    else if (editorExpanded) editorExpanded = false;
  }

  onMount(() => {
    void listJobs(signal).then(({ items, repositories }) => { if (!signal.aborted) applySnapshot(items, repositories); }).catch((error) => {
      if (signal.aborted || (error instanceof JobsApiError && (error.status === 401 || error.status === 403))) return;
      errorNotice = formatJobsError(error, 'Could not load scheduled jobs.');
    });
    void loadFactoryCatalogs(readCopilotCatalog, signal).then((loaded) => {
      if (signal.aborted) return;
      skillCatalog = loaded.skills; mcpCatalog = loaded.mcpServers; modelCatalog = loaded.models;
      if (!newJob.model && loaded.models[0]) newJob.model = loaded.models[0];
      catalogsLoaded = true;
    });
    const release = shell.guardLeave?.(() => creating && newJobEdited);
    return () => { release?.(); preserveJob(); controller.abort(); };
  });
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="jobs-page" class:docked>
  <PageHeader title={pageTitles.jobs} context={jobs.length === 0
    ? 'Scheduled Copilot sessions stored on repository artifact branches'
    : `${activeCount} active · ${pausedCount} paused${decisionCount > 0 ? ` · ${decisionCount} awaiting publish` : ''}`}>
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

  <BranchDriftDialog {attentionRepos} {driftReview} {busy} {errorNotice}
    onOpenDriftReview={(repo) => void handleOpenDriftReview(repo)}
    onInitializeBranch={(repo) => void handleBranchMutation(repo, 'initialize')}
    onRecheckBranch={(repo) => void handleBranchMutation(repo, 'recheck')}
    onAcknowledgeDrift={(review) => void handleAcknowledgeDrift(review)}
    onLoadMoreDrift={handleLoadMoreDrift}
    onCloseDrift={() => { driftReview = null; }} />

  <div class="workbench" bind:clientWidth={width} style:grid-template-columns={split ? `${register}px 8px minmax(0, 1fr)` : undefined}>
    <JobsRailPane {uid} {docked} {railMode} {creating} {jobs} {filteredJobs} {repositories}
      {selectedJobKey} {selectedTemplateId} bind:filterText bind:filterStatus bind:filterRepository
      {activeCount} {pausedCount} {decisionCount} {totalMeasuredCredits}
      onChooseRegister={chooseRegister} onSelectJob={selectJob}
      onSelectTemplate={(id) => { selectedTemplateId = id; }} onOpenNewJobForm={openNewJobForm} />

    {#if split}
      <PaneDivider storageKey="jobs.register" label="Job register width" axis="x" min={MIN_REGISTER_WIDTH} max={Math.min(MAX_REGISTER_WIDTH, width - 540)}
        initial={DEFAULT_REGISTER_WIDTH} value={register} onResize={(n) => { register = n; }} />
    {/if}

    <section class="sheet inspector" aria-label="Job inspector" bind:clientHeight={inspectorHeight}>
      {#if railMode === 'templates'}
        <JobContractPane mode="template" {uid} {busy} {catalogsLoaded} {modelCatalog} {readyRepos} {initializableRepos}
          {selectedTemplate} bind:templateConnectionId
          onCloneTemplate={(tpl, target) => void cloneTemplate(tpl, target)}
          onInitializeBranch={(repo) => void handleBranchMutation(repo, 'initialize')} />
      {:else if creating}
        <JobContractPane mode="create" {uid} {busy} {catalogsLoaded} {modelCatalog} {readyRepos} {initializableRepos}
          bind:newJob onSubmitNewJob={submitNewJob} onCancelNewJob={() => { creating = false; }}
          onMarkNewJobEdited={() => { newJobEdited = true; }}
          onCloneTemplate={(tpl, target) => void cloneTemplate(tpl, target)}
          onInitializeBranch={(repo) => void handleBranchMutation(repo, 'initialize')} />
      {:else if selectedJob && draftContract}
        {@const job = selectedJob}
        {@const contract = draftContract}
        <JobContractPane mode="header" {uid} busy={busy || syncing} {job} {selectedJobRepo}
          nextUpcomingRun={nextScheduledRuns(contract.cron, contract.timezone)[0]} bind:confirmingDelete
          onRunNow={() => handleRunNow(job)} onTogglePause={() => void togglePause(job)}
          onConfirmDelete={() => void deleteSelectedJob(job)} />

        <div class="dual-body" class:expanded={editorExpanded} class:split={contractSplit}
          style:grid-template-columns={contractSplit ? `${contractWidth}px 8px minmax(0, 1fr)` : undefined}>
          {#if !editorExpanded}
            <JobContractPane mode="edit" {uid} {busy} split={contractSplit} {catalogsLoaded}
              {modelCatalog} {skillCatalog} {mcpCatalog} {job} {selectedJobRepo} bind:contract={draftContract} {contractDirty} {savedChanges}
              onKeepContract={() => { syncedContract = cloneContract(job.contract); }}
              onRevertContract={() => { syncContractFromJob(job); statusNotice = 'Reverted unsaved contract changes.'; errorNotice = ''; }}
              onSaveContract={() => void saveContract(job, contract)} />
          {/if}
          {#if contractSplit}
            <PaneDivider storageKey="jobs.contract" label="Execution contract width" axis="x" value={contractWidth} min={MIN_CONTRACT_WIDTH} initial={DEFAULT_CONTRACT_WIDTH}
              max={Math.min(MAX_CONTRACT_WIDTH, width - (split ? register + 8 : 0) - 300)} onResize={(n) => { contractWidth = n; }} />
          {/if}
          <JobInstructionStudio {uid} {job} {busy} bind:studioTab bind:editorExpanded
            {inspectedVersion} {instructionsDirty} bind:diffBaseVersion bind:draftInstructions bind:changeNote
            bind:ledgerFilter bind:selectedRunNumber {latestRun}
            onSelectVersion={(ver) => { saveBuffer(); openVersion(job, ver); }}
            onDiscardInstructionEdits={() => { draftInstructions = syncedInstructions; changeNote = ''; saveBuffer(); }}
            onSaveNewVersion={(ver) => void saveNewVersion(job, ver)} />
        </div>

        {#if selectedRun}
          {#if split}
            <PaneDivider storageKey="jobs.output" label="Output height" axis="y" value={outputHeight} initial={DEFAULT_OUTPUT_HEIGHT} min={MIN_OUTPUT_HEIGHT}
              max={inspectorHeight - 332} endPane={`${uid}-output`} onResize={(n) => { outputHeight = n; }} />
          {/if}
          <JobOutputDrawer {uid} {split} {outputHeight} {job} {selectedRun} {selectedRunNumber} {busy} stale={syncFailed || pollFailed || syncing || !selectedJobRepo}
            canCompare={!syncFailed && !pollFailed && selectedJobRepo?.repositoryId === job.repositoryId}
            onFollowLatest={() => { selectedRunNumber = null; }}
            onResolveDraft={(run, draftId, res, guard) => resolveDraft(job, run, draftId, res, guard)} />
        {/if}
      {:else}
        <JobContractPane mode="empty" {uid} {busy}
          onOpenTemplates={() => { railMode = 'templates'; }} onOpenBlankJob={openNewJobForm} />
      {/if}
    </section>
  </div>
</div>

<style>
  .jobs-page { display: flex; flex-direction: column; gap: var(--space-4); min-block-size: calc(100dvh - 76px); }
  .btn-icon { inline-size: 14px; block-size: 14px; }
  .status-banner { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); }
  .error-banner { background: var(--red-fill); color: var(--red-ink); border-color: color-mix(in srgb, var(--red-mark) 35%, transparent); }
  .workbench { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; row-gap: var(--space-3); overflow-wrap: anywhere; flex: 1; }
  .inspector { display: flex; flex-direction: column; min-inline-size: 0; }
  .jobs-page.docked { block-size: calc(100dvh - 76px); }
  .docked .workbench { min-block-size: 0; grid-template-rows: minmax(0, 1fr); align-items: stretch; }
  .docked .inspector { min-block-size: 0; overflow: auto; }
  .docked .inspector > :global(*) { flex-shrink: 0; }
  .docked .inspector .dual-body { flex: 1 0 204px; min-block-size: 204px; block-size: auto; }
  .workbench > :global([role='separator']) { align-self: stretch; }
  .dual-body { display: grid; grid-template-columns: minmax(0, 1fr); flex: 1; }
  .dual-body.split, .dual-body.expanded { block-size: clamp(310px, 45vh, 640px); flex: none; grid-template-rows: minmax(0, 1fr); }
  .dual-body.expanded { grid-template-columns: minmax(0, 1fr); }
  @media (max-width: 960px) { .dual-body { grid-template-columns: minmax(0, 1fr); } }
  @media (max-width: 820px) { .workbench { grid-template-columns: minmax(0, 1fr); } }
</style>
