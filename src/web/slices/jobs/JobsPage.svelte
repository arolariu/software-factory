<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { JobDto, JobExecutionDto, JobRepositoryStatusDto, JobsListResponse } from '../../../shared/slices/jobs/schemas.js';
  import type { JobContractDocument } from '../../../shared/slices/jobs/yaml-schema.js';
  import { useShell } from '../../shell/context.js';
  import { readCopilotCatalog } from '../../shell/http/client.js';
  import { bindRouteRead, type Source } from '../../shell/http/route-read.svelte.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import PaneDivider from '../../shell/layout/PaneDivider.svelte';
  import { pageTitles } from '../../shell/routing/routes.js';
  import { icons } from '../../shell/ui/icons.js';
  import NoticeBanner from '../../shell/ui/NoticeBanner.svelte';
  import {
    formatJobsError, loadDriftPages, JobsApiError, runAcknowledgeDriftAction, runBranchMutationAction, runDeleteJobAction,
    runResolveDraftAction, runReviewDriftAction, runSaveVersionAction, runToggleJobAction, runUpdateContractAction,
  } from './api.js';
  import BranchDriftDialog from './components/BranchDriftDialog.svelte';
  import JobContractPane from './components/JobContractPane.svelte';
  import JobInstructionStudio from './components/JobInstructionStudio.svelte';
  import JobOutputDrawer from './components/JobOutputDrawer.svelte';
  import JobsRailPane from './components/JobsRailPane.svelte';
  import {
    CONTRACT_SPLIT_MIN_REMAINING_WIDTH, DEFAULT_CONTRACT_WIDTH, DEFAULT_INSPECTOR_HEIGHT,
    DEFAULT_OUTPUT_HEIGHT, DEFAULT_REGISTER_WIDTH,
    JOBS_POLL_INTERVAL_MS, MAX_CONTRACT_WIDTH, MAX_REGISTER_WIDTH, MIN_CONTRACT_WIDTH,
    MIN_OUTPUT_HEIGHT, MIN_REGISTER_WIDTH, SPLIT_WORKBENCH_MIN_WIDTH,
  } from './constants.js';
  import { discardNewJobPrompt, includeJobRun, pendingJobCreates, REVIEW_JOB, reviewJobRun, savedJobForReview,
    STALE_JOB, submitJobCreate, syncJobsForReview, UNKNOWN_RUN, type JobCreateAction } from './job-confirmations.js';
  import {
    canInitializeRepoBranch, cloneContract, computeTotalMeasuredCredits, contractChanges, contractsEqual,
    createInitialNewJobForm, filterJobsList, hasRunningExecution, isRepoReadyForJobs, jobInstructionDraftKey, jobKey, jobRevisionKey,
    loadFactoryCatalogs, parkInstructionDraft, parkJobDrafts, previewSchedule,
    pendingDraftCount, readSavedInstructionDraft, reconcileParkedContract, refreshedJobTarget, restoreJobDrafts,
    starterTemplates, type DriftReviewState, type FactoryCatalogs, type FilterMode, type JobDraftStore,
    type JobTemplate, type LedgerFilter, type NewJobFormState, type RailMode, type StudioTab,
  } from './model.js';

  const { read }: { read: Source<JobsListResponse> } = $props();
  const uid = $props.id(), shell = useShell(), ownerDrafts = shell.drafts, askedJob = $derived(shell.url.searchParams.get('job'));
  let drafts = $state.raw<ReturnType<typeof ownerDrafts.forConnection>>();
  let width = $state(0), register = $state(DEFAULT_REGISTER_WIDTH);
  let contractWidth = $state(DEFAULT_CONTRACT_WIDTH), outputHeight = $state(DEFAULT_OUTPUT_HEIGHT);
  let inspectorHeight = $state(DEFAULT_INSPECTOR_HEIGHT);
  const split = $derived(width >= SPLIT_WORKBENCH_MIN_WIDTH);

  let jobs = $state<JobDto[]>([]), repositories = $state<JobRepositoryStatusDto[]>([]);
  let railMode = $state<RailMode>('jobs'), filterText = $state(''), filterStatus = $state<FilterMode>('all');
  let filterRepository = $state(''), ledgerFilter = $state<LedgerFilter>('All');
  let selectedJobKey = $state(shell.url.searchParams.get('job')), selectedTemplateId = $state(starterTemplates[0]!.id);
  let templateConnectionId = $state(''), templateReviewed = $state(false);
  let creating = $state(false), newJobEdited = $state(false);
  let studioTab = $state<StudioTab>('instructions'), editorExpanded = $state(false);
  const contractSplit = $derived(!editorExpanded && split && width - register - 10 >= CONTRACT_SPLIT_MIN_REMAINING_WIDTH);
  let selectedRunNumber = $state<number | null>(null), inspectedVersion = $state<number | null>(null);
  let diffBaseVersion = $state<number | null>(null), confirmingDelete = $state(false);
  let statusNotice = $state(''), errorNotice = $state(''), syncing = $state(false), syncFailed = $state(false);
  let operation = $state<'write' | 'guarded' | null>(null), submission = $state.raw<JobCreateAction | null>(null);
  const submitting = $derived(submission !== null);
  const busy = $derived(operation !== null || submitting);
  let driftReview = $state<DriftReviewState | null>(null);
  let listError = $state(''), syncWarning = $state(''), listed = $state(false);
  const staleJobs = new Set<string>();

  let draftContract = $state<JobContractDocument | null>(null), draftInstructions = $state(''), changeNote = $state('');
  let syncedBaseKey = '', syncedJobKey = '', selectionVersion = 0;
  let syncedInstructions = $state('');
  let syncedContract = $state.raw<JobContractDocument | null>(null);
  let newJob = $state<NewJobFormState>(createInitialNewJobForm());
  let modelCatalog = $state.raw<FactoryCatalogs>({ state: 'loading', models: [] });

  const githubRepos = $derived(repositories.filter((repo) => repo.provider === 'github'));
  const readyRepos = $derived(githubRepos.filter(isRepoReadyForJobs));
  const pendingCreates = $derived(submission?.retry ? [submission.retry] : submitting ? [] : pendingJobCreates(ownerDrafts, githubRepos, jobs));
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

  function syncContractFromJob(job: JobDto) {
    draftContract = cloneContract(job.contract); syncedContract = cloneContract(job.contract);
  }
  function syncInstructionsFromJob(job: JobDto) {
    const latest = job.versions.at(-1);
    inspectedVersion = latest?.version ?? null;
    diffBaseVersion = job.versions.length >= 2 ? job.versions.at(-2)!.version : null;
    draftInstructions = latest?.instructions ?? ''; changeNote = ''; syncedInstructions = latest?.instructions ?? '';
  }
  const saveBuffer = () => parkInstructionDraft(drafts, syncedBaseKey, inspectedVersion, draftInstructions, syncedInstructions, changeNote);
  const preserveJob = () => parkJobDrafts(drafts, syncedBaseKey, inspectedVersion, draftInstructions, syncedInstructions, changeNote, draftContract, syncedContract);
  function openVersion(job: JobDto, entry: JobDto['versions'][number]) {
    inspectedVersion = entry.version; syncedInstructions = entry.instructions;
    const key = jobInstructionDraftKey(syncedBaseKey, entry.version);
    [draftInstructions, changeNote] = (drafts && readSavedInstructionDraft(key, drafts)) ?? [entry.instructions, ''];
    drafts?.drop(key);
    if (entry.version < job.currentVersion) diffBaseVersion = entry.version;
  }

  function syncDraftFromJob(job: JobDto | null, preserveUnsaved = false) {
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
      const { version, saved } = restoreJobDrafts(job, store);
      if (version) openVersion(job, version);
      if (saved) { draftContract = cloneContract(saved.contract); syncedContract = saved.baseline; }
    }
  }

  $effect(() => {
    if (!selectedJob) { if (syncedJobKey !== '') syncDraftFromJob(null); return; }
    if (jobRevisionKey(selectedJob) !== syncedJobKey) syncDraftFromJob(selectedJob, syncedBaseKey === jobKey(selectedJob));
  });
  // Back and Forward can ask for another job without building the page again. One that's gone by now asks for nothing.
  $effect(() => { if (askedJob) untrack(() => { if (!listed || jobs.some((job) => jobKey(job) === askedJob)) showJob(askedJob); }); });
  function showJob(key: string) { railMode = 'jobs'; creating = false; selectedJobKey = key; studioTab = 'instructions'; }
  const list = bindRouteRead('factory:jobs', () => read, (result) => {
    if (result.ok) return applySnapshot(result.value);
    selectionVersion++;
    const error = result.error;
    if (error instanceof JobsApiError && (error.status === 401 || error.status === 403)) {
      for (const repo of repositories) ownerDrafts.retireConnection(repo.connectionId);
      driftReview = null;
      listed = false; jobs = []; repositories = []; selectedJobKey = null;
      templateConnectionId = ''; templateReviewed = false;
      creating = false; newJob = createInitialNewJobForm(); statusNotice = ''; errorNotice = ''; syncWarning = '';
      listError = 'Check your sign-in and repository access to load scheduled jobs.';
    } else listError = formatJobsError(error, 'Could not load scheduled jobs.');
  });
  const { signal } = list;
  $effect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => {
      // A guarded command must still see changes while waiting for CSRF.
      if (!list.pending && operation !== 'write' && !syncing) void list.refresh();
    }, JOBS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  });

  function applySnapshot({ items: nextJobs, repositories: nextRepos }: JobsListResponse) {
    const previous = readyRepos;
    listError = ''; listed = true;
    jobs = nextJobs; repositories = nextRepos;
    newJob.connectionId = refreshedJobTarget(newJob.connectionId, previous, readyRepos, creating && (newJobEdited || !!newJob.name));
    templateReviewed ||= railMode === 'templates' && !!templateConnectionId;
    templateConnectionId = refreshedJobTarget(templateConnectionId, previous, readyRepos, templateReviewed);
    if (!nextJobs.some((job) => jobKey(job) === selectedJobKey)) selectedJobKey = nextJobs[0] ? jobKey(nextJobs[0]) : null;
  }
  const replaceJob = (updated: JobDto) => {
    const key = jobKey(updated); jobs = jobs.map((job) => (jobKey(job) === key ? updated : job));
  };
  function applySavedEdit(original: JobDto, updated: JobDto, store: JobDraftStore | undefined, submitted?: JobContractDocument) {
    const before = jobRevisionKey(original), key = jobKey(original);
    if (store && submitted) reconcileParkedContract(store, original, submitted, updated.contract);
    replaceJob(updated);
    if (selectedJobKey !== key || syncedJobKey !== before) return false;
    syncedJobKey = jobRevisionKey(updated);
    if (submitted) syncedContract = cloneContract(updated.contract);
    return true;
  }

  async function leaveNewJob() {
    if (submitting) return false;
    const draft = newJob;
    if (creating && newJobEdited && !await shell.confirm?.(discardNewJobPrompt(draft.name))) return false;
    if (submitting || draft !== newJob) return false;
    creating = false; return true;
  }
  const chooseRegister = async (next: RailMode) => { if (next !== railMode && await leaveNewJob()) railMode = next; };
  async function selectJob(key: string) {
    if (!await leaveNewJob()) return;
    pendingCreates.find(({ saved }) => saved && jobKey(saved) === key)?.resolve();
    showJob(key); forgetAddress(); statusNotice = ''; errorNotice = '';
  }
  const forgetAddress = () => { if (shell.url.search) shell.replaceView('/jobs'); };

  async function runAction(fallback: string, work: () => Promise<void>, mode: 'write' | 'guarded' = 'write') {
    if (mode === 'write') list.cancel();
    const key = selectedJobKey; operation = mode; errorNotice = '';
    try { await work(); } catch (error) {
      if (key && error instanceof JobsApiError && ['JOB_CHANGED', 'JOB_RUN_ALREADY_ACTIVE'].includes(error.code)) staleJobs.add(key);
      errorNotice = formatJobsError(error, fallback);
    } finally { operation = null; }
  }

  async function handleSync() {
    syncing = true; errorNotice = ''; statusNotice = '';
    try {
      const result = await syncJobsForReview(ownerDrafts, signal, pendingCreates);
      list.cancel(); syncFailed = false; staleJobs.clear();
      applySnapshot(result.snapshot);
      ({ statusNotice, syncWarning } = result);
    } catch (error) { syncFailed = true; errorNotice = formatJobsError(error, 'Could not sync jobs from GitHub.'); } finally { syncing = false; }
  }

  function saveContract(job: JobDto, contract: JobContractDocument) {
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

  function saveNewVersion(job: JobDto, latestVersion: number) {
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

  function togglePause(job: JobDto) {
    const nextStatus = job.status === 'active' ? 'paused' : 'active';
    return runAction(`Could not update status for ${job.name}.`, async () => {
      const updated = await runToggleJobAction(job, nextStatus);
      replaceJob(updated);
      statusNotice = nextStatus === 'paused' ? `Paused ${updated.name}.` : `Resumed ${updated.name}.`;
    });
  }

  async function handleRunNow(job: JobDto) {
    const version = selectionVersion, needsReview = reviewNeeded;
    const stale = () => syncFailed || !!listError || staleJobs.has(jobKey(job));
    const current = () => stale() || syncing || creating || railMode !== 'jobs' || selectionVersion !== version ||
      (!needsReview && reviewNeeded) ? null : savedJobForReview(selectedJob, selectedJobRepo);
    const guard = await reviewJobRun(shell, current, job, needsReview, signal);
    if (signal.aborted || guard === 'cancel') return;
    if (guard === 'unknown') { errorNotice = UNKNOWN_RUN; return; }
    if (guard === 'changed' || busy || !guard.valid()) { errorNotice = stale() ? STALE_JOB : REVIEW_JOB; return; }
    return runAction(`Could not trigger a run for ${job.name}.`, async () => {
      const execution = await guard.trigger();
      if (execution === 'changed') { errorNotice = REVIEW_JOB; return; }
      if (execution === 'unknown') { errorNotice = UNKNOWN_RUN; return; }
      list.cancel(); jobs = includeJobRun(jobs, job, execution);
      if (selectedJobKey === jobKey(job)) statusNotice = `${guard.retry ? 'Confirmed' : 'Started'} run #${execution.number} for ${job.name}.`;
    }, 'guarded');
  }

  function resolveDraft(job: JobDto, run: JobExecutionDto, draftId: string, resolution: 'published' | 'discarded', guard?: () => void) {
    return runAction('Could not resolve draft.', async () => {
      const updated = await runResolveDraftAction(job, run.runKey, draftId, resolution, guard);
      list.cancel(); replaceJob(updated);
      statusNotice = resolution === 'published' ? 'Draft published to target repository.' : 'Draft discarded.';
    }, guard ? 'guarded' : 'write');
  }

  function deleteSelectedJob(job: JobDto) {
    return runAction(`Could not delete job ${job.name}.`, async () => {
      await runDeleteJobAction(job);
      const remaining = jobs.filter((item) => jobKey(item) !== jobKey(job));
      jobs = remaining; selectedJobKey = remaining[0] ? jobKey(remaining[0]) : null;
      confirmingDelete = false; statusNotice = `Deleted job ${job.name}.`;
    });
  }

  function openNewJobForm() {
    if (creating || submitting) return;
    creating = true; railMode = 'jobs'; newJobEdited = false;
    newJob = { ...createInitialNewJobForm(newJob.model || modelCatalog.models[0], newJob.connectionId || readyRepos[0]?.connectionId), branch: newJob.branch };
    statusNotice = ''; errorNotice = '';
  }

  async function createJob(action: JobCreateAction) {
    const { template, retry } = action;
    const draft = newJob, id = retry?.repo.connectionId ?? (template ? templateConnectionId : draft.connectionId);
    if (busy || syncing || !id) return;
    const selected = () => retry ? !syncFailed && !listError : template
      ? railMode === 'templates' && selectedTemplate === template && templateConnectionId === id
      : creating && draft.connectionId === id;
    const current = () => !signal.aborted && shell.drafts === ownerDrafts && draft === newJob && selected();
    const snapshot = () => ({ jobs, repo: current() ? readyRepos.find((repo) => repo.connectionId === id) : undefined });
    submission = action; draft.error = ''; errorNotice = ''; statusNotice = '';
    try {
      const created = await submitJobCreate(shell, signal, action, snapshot, () => { list.cancel(); operation = 'write'; });
      if (!current()) return;
      if (!created) { if (!retry) newJobEdited = false; return; }
      jobs = [created, ...jobs];
      statusNotice = template ? `Created ${created.name} from ${template.name} on ${created.targetRepo}.` : `Created scheduled job ${created.name} (v1).`;
      if (retry && creating && newJobEdited) return;
      showJob(jobKey(created)); forgetAddress();
    } catch (error) {
      if (!current()) return;
      if (retry) errorNotice = 'Could not send the retry. Sync to check the original request.';
      else if (template) errorNotice = formatJobsError(error, `Could not create job from ${template.name}.`);
      else draft.error = formatJobsError(error, 'Could not create scheduled job.');
    } finally { submission = null; operation = null; }
  }

  function handleBranchMutation(repo: JobRepositoryStatusDto, action: 'initialize' | 'recheck') {
    return runAction(`Could not ${action} artifact branch for ${repo.name}.`, async () => {
      const out = await runBranchMutationAction(repo.connectionId, action);
      const snapshot = out.synced ?? out.listed;
      if (snapshot) applySnapshot(snapshot);
      statusNotice = `${action === 'initialize' ? 'Initialized' : 'Rechecked'} artifact branch for ${repo.name}.`;
    });
  }

  function handleOpenDriftReview(repo: JobRepositoryStatusDto) {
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
      driftReview = null;
      if (!review.drift.headSha) throw new Error('Recheck the branch and review drift again.');
      applySnapshot(await runAcknowledgeDriftAction(review.connectionId, review.drift.headSha));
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
    void loadFactoryCatalogs(readCopilotCatalog, signal)
      .catch((): FactoryCatalogs => ({ state: 'unavailable', models: [] }))
      .then((loaded) => {
        if (signal.aborted) return;
        modelCatalog = loaded; newJob.model ||= loaded.models[0] ?? '';
      });
    const release = shell.guardLeave?.(() => submitting || pendingCreates.some(({ hold }) => hold.state === 'sending')
      ? 'Leaving won’t cancel a job creation request already sent. Check Jobs before trying again.' : creating && newJobEdited);
    return () => { release?.(); preserveJob(); };
  });
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="jobs-page" class:docked>
  <PageHeader title={pageTitles.jobs} context={jobs.length === 0
    ? 'Scheduled Copilot sessions stored on repository artifact branches'
    : `${activeCount} active · ${pausedCount} paused${decisionCount > 0 ? ` · ${decisionCount} awaiting publish` : ''}`}>
    {#snippet actions()}
      <button type="button" disabled={!listed || syncing || busy} onclick={handleSync}>
        <svg class="btn-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.refresh} vector-effect="non-scaling-stroke" /></svg>
        {syncing ? 'Syncing…' : 'Sync'}
      </button>
      <button type="button" class="primary" data-primary-action disabled={!listed || creating || submitting} onclick={openNewJobForm}>
        <svg class="btn-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.plus} vector-effect="non-scaling-stroke" /></svg>
        New job
      </button>
    {/snippet}
  </PageHeader>
  {#if listError}
    <NoticeBanner variant="alert" message={listError} actionLabel={list.pending || busy || syncing ? '' : 'Retry jobs'} onAction={() => void list.refresh()} />
  {:else if !listed}
    <p class="notice" role="status">Loading scheduled jobs...</p>
  {/if}
  {#if syncWarning}<NoticeBanner variant="alert" message={syncWarning} onDismiss={() => { syncWarning = ''; }} />{/if}
  {#if errorNotice}<NoticeBanner variant="alert" message={errorNotice} onDismiss={() => { errorNotice = ''; }} />{/if}
  {#if statusNotice}<NoticeBanner variant="status" message={statusNotice} onDismiss={() => { statusNotice = ''; }} />{/if}
  {#if listed}{@render workbench()}{/if}
</div>

{#snippet workbench()}
  <JobContractPane mode="recovery" {uid} {submitting} busy={busy || syncing || syncFailed || !!listError} {pendingCreates} onViewSaved={selectJob} onCreateJob={createJob} />
  <BranchDriftDialog {attentionRepos} {driftReview} {busy} {errorNotice}
    onOpenDriftReview={(repo) => void handleOpenDriftReview(repo)}
    onInitializeBranch={(repo) => void handleBranchMutation(repo, 'initialize')}
    onRecheckBranch={(repo) => void handleBranchMutation(repo, 'recheck')}
    onAcknowledgeDrift={(review) => void handleAcknowledgeDrift(review)}
    onLoadMoreDrift={handleLoadMoreDrift}
    onCloseDrift={() => { driftReview = null; }} />

  <div class="workbench" bind:clientWidth={width} style:grid-template-columns={split ? `${register}px 8px minmax(0, 1fr)` : undefined}>
    <JobsRailPane {uid} {docked} {railMode} {creating} {submitting} {jobs} {filteredJobs} {repositories}
      {selectedJobKey} {selectedTemplateId} bind:filterText bind:filterStatus bind:filterRepository
      {activeCount} {pausedCount} {decisionCount} {totalMeasuredCredits}
      onChooseRegister={chooseRegister} onSelectJob={selectJob}
      onSelectTemplate={(id) => { selectedTemplateId = id; templateReviewed = true; }} onOpenNewJobForm={openNewJobForm} />

    {#if split}
      <PaneDivider storageKey="jobs.register" label="Job register width" axis="x" min={MIN_REGISTER_WIDTH} max={Math.min(MAX_REGISTER_WIDTH, width - 540)}
        initial={DEFAULT_REGISTER_WIDTH} value={register} onResize={(n) => { register = n; }} />
    {/if}

    <section class="sheet inspector" aria-label="Job inspector" bind:clientHeight={inspectorHeight}>
      {#if railMode === 'templates' || creating}
        <JobContractPane mode={creating ? 'create' : 'template'} {uid} busy={busy || syncing} {submitting}
          {jobs} {modelCatalog} {readyRepos} {initializableRepos} {pendingCreates}
          {selectedTemplate} bind:templateConnectionId={() => templateConnectionId, (id: string) => { templateConnectionId = id; templateReviewed = true; }}
          bind:newJob onCreateJob={createJob} onCancelNewJob={leaveNewJob}
          onMarkNewJobEdited={() => { newJobEdited = true; }}
          onInitializeBranch={(repo) => void handleBranchMutation(repo, 'initialize')} />
      {:else if selectedJob && draftContract}
        {@const job = selectedJob}
        {@const contract = draftContract}
        {@const preview = previewSchedule(contract.cron, contract.timezone, new Date())}
        <JobContractPane mode="header" {uid} busy={busy || syncing} {job} {selectedJobRepo} {contract} {preview} bind:confirmingDelete
          onRunNow={() => handleRunNow(job)} onTogglePause={() => void togglePause(job)}
          onConfirmDelete={() => void deleteSelectedJob(job)} />

        <div class="dual-body" class:expanded={editorExpanded} class:split={contractSplit}
          style:grid-template-columns={contractSplit ? `${contractWidth}px 8px minmax(0, 1fr)` : undefined}>
          {#if !editorExpanded}
            <JobContractPane mode="edit" {uid} {busy} split={contractSplit}
              {modelCatalog} {job} {selectedJobRepo} bind:contract={draftContract} {preview} {contractDirty} {savedChanges}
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
          <JobOutputDrawer {uid} {split} {outputHeight} {job} {selectedRun} bind:selectedRunNumber {busy} {syncing}
            unavailable={syncFailed || !!listError || selectedJobRepo?.repositoryId !== job.repositoryId}
            onResolveDraft={(run, draftId, res, guard) => resolveDraft(job, run, draftId, res, guard)} />
        {/if}
      {:else}
        <JobContractPane mode="empty" {uid} {busy}
          onOpenTemplates={() => { railMode = 'templates'; }} onOpenBlankJob={openNewJobForm} />
      {/if}
    </section>
  </div>
{/snippet}

<style>
  .jobs-page { display: flex; flex-direction: column; gap: var(--space-4); min-block-size: calc(100dvh - 76px); }
  .btn-icon { inline-size: 14px; block-size: 14px; }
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
