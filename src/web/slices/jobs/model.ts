import { context, type Context } from '@opentelemetry/api';
import type {
  ArtifactBranchDriftFileDto,
  ArtifactBranchDriftResponse,
  ArtifactBranchStatus,
} from '../../../shared/slices/artifacts/schemas.js';
import {
  describeCron,
  nextScheduledInstants,
  nextScheduledRuns,
  parseCron,
  validateTimezone,
  type ParsedCron,
} from '../../../shared/slices/jobs/cron.js';
import type {
  JobDto,
  JobExecutionDto,
  JobInstructionVersionDto,
  JobRepositoryStatusDto,
} from '../../../shared/slices/jobs/schemas.js';
import type { JobContractDocument, JobRunDraft } from '../../../shared/slices/jobs/yaml-schema.js';
import type { DraftArea } from '../../shell/context.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';
import type { CreateJobInput } from './api.js';
import {
  AVAILABLE_TIMEZONES,
  DEFAULT_NEW_JOB_BRANCH,
  DEFAULT_NEW_JOB_CRON,
  DEFAULT_NEW_JOB_TIMEZONE,
  INITIAL_NEW_JOB_INSTRUCTIONS,
  LEDGER_FILTERS,
  OUTPUT_POLICY_HINTS,
  OUTPUT_POLICY_LABELS,
  RUNTIME_LABELS,
  SCHEDULE_PRESETS,
  STARTER_TEMPLATES,
  STUDIO_TABS,
  type JobTemplate,
  type SchedulePreset,
} from './constants.js';

export {
  describeCron,
  nextScheduledInstants,
  nextScheduledRuns,
  parseCron,
  validateTimezone,
  type JobTemplate,
  type ParsedCron,
  type SchedulePreset,
};

export type JobRuntime = JobContractDocument['runtime'];
export type ReasoningEffort = JobContractDocument['reasoningEffort'];
export type OutputPolicy = JobContractDocument['outputPolicy'];
export type JobStatus = JobDto['status'];
export type ExecutionOutcome = JobExecutionDto['outcome'];
export type AttentionFamily = 'decision' | 'working' | 'ready' | 'waiting' | 'failed';

export type StagedDraft = JobRunDraft;
export type JobExecution = JobExecutionDto;
export type InstructionVersion = JobInstructionVersionDto;
export type JobContract = JobContractDocument;
export type ScheduledJob = JobDto;
export type JobRepositoryStatus = JobRepositoryStatusDto;
export type ArtifactBranchDrift = ArtifactBranchDriftResponse;
export type ArtifactBranchDriftFile = ArtifactBranchDriftFileDto;
export type { ArtifactBranchStatus };

/** Active rail mode in `JobsRailPane.svelte`. */
export type RailMode = 'jobs' | 'templates';

/** Status filter mode in `JobsRailPane.svelte`. */
export type FilterMode = 'all' | 'decision' | 'active' | 'paused' | 'failed';

/** Active studio tab in `JobInstructionStudio.svelte`. */
export type StudioTab = (typeof STUDIO_TABS)[number];

/** Active execution ledger filter in `JobInstructionStudio.svelte`. */
export type LedgerFilter = (typeof LEDGER_FILTERS)[number];

/** Active drift review state rendered in `BranchDriftDialog.svelte`. */
export interface DriftReviewState {
  connectionId: string;
  repoName: string;
  drift: ArtifactBranchDrift;
}

/** Mutable form state backing the new scheduled job creation view. */
export interface NewJobFormState {
  name: string;
  description: string;
  cron: string;
  timezone: string;
  connectionId: string;
  branch: string;
  model: string;
  effort: ReasoningEffort;
  runtime: JobRuntime;
  policy: OutputPolicy;
  instructions: string;
  error: string;
}

/** Parked contract draft stored in `shell.drafts` across job switches and navigation. */
export class ContractDraft {
  readonly contract: JobContract;
  readonly baseline: JobContract;

  constructor(contract: JobContract, baseline: JobContract) {
    this.contract = contract;
    this.baseline = baseline;
  }
}

/** Standard cron schedule presets. */
export const schedulePresets = SCHEDULE_PRESETS;
/** Curated IANA timezone options. */
export const availableTimezones = AVAILABLE_TIMEZONES;
/** Human-readable runtime labels. */
export const runtimeLabels = RUNTIME_LABELS;
/** Human-readable output-policy labels. */
export const outputPolicyLabels = OUTPUT_POLICY_LABELS;
/** Explanatory output-policy hints. */
export const outputPolicyHints = OUTPUT_POLICY_HINTS;
/** Built-in starter job templates. */
export const starterTemplates = STARTER_TEMPLATES;

/** Creates a fresh initial {@link NewJobFormState}. */
export function createInitialNewJobForm(defaultModel = '', connectionId = ''): NewJobFormState {
  return {
    name: '',
    description: '',
    cron: DEFAULT_NEW_JOB_CRON,
    timezone: DEFAULT_NEW_JOB_TIMEZONE,
    connectionId,
    branch: DEFAULT_NEW_JOB_BRANCH,
    model: defaultModel,
    effort: 'medium',
    runtime: 'factory_managed',
    policy: 'draft_issues',
    instructions: INITIAL_NEW_JOB_INSTRUCTIONS,
    error: '',
  };
}

/** Deep-clones a {@link JobContract} including `skills` and `mcpServers` arrays. */
export function cloneContract(c: JobContract): JobContract {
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

/** Computes human-readable `[fieldLabel, before, after]` tuples differing between `a` and `b`. */
export function contractChanges(a: JobContract, b: JobContract): Array<[string, string, string]> {
  return (
    [
      ['Schedule', a.cron, b.cron],
      ['Timezone', a.timezone, b.timezone],
      ['Target branch', a.targetBranch, b.targetBranch],
      ['Model', a.model, b.model],
      ['Reasoning effort', a.reasoningEffort, b.reasoningEffort],
      ['Runtime', runtimeLabels[a.runtime], runtimeLabels[b.runtime]],
      ['Output policy', outputPolicyLabels[a.outputPolicy], outputPolicyLabels[b.outputPolicy]],
      ['Skills', a.skills.join(', '), b.skills.join(', ')],
      ['MCP servers', a.mcpServers.join(', '), b.mcpServers.join(', ')],
    ] as Array<[string, string, string]>
  ).filter(([, before, after]) => before !== after);
}

/** Returns `true` when two {@link JobContract} values have identical field values. */
export function contractsEqual(a: JobContract, b: JobContract): boolean {
  return contractChanges(a, b).length === 0;
}

/** Toggles `item` inside `contract.skills` or `contract.mcpServers` in place. */
export function toggleLoadoutItem(contract: JobContract, kind: 'skills' | 'mcpServers', item: string): void {
  const list = contract[kind];
  contract[kind] = list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

/** Classifies a unified diff patch line as `'added'`, `'removed'`, or `'same'`. */
export function patchLineKind(line: string): 'added' | 'removed' | 'same' {
  if (line.startsWith('+') && !line.startsWith('+++')) return 'added';
  if (line.startsWith('-') && !line.startsWith('---')) return 'removed';
  return 'same';
}

/** Filters `jobs` by search query, status mode, and repository connection ID. */
export function filterJobsList(
  jobs: readonly ScheduledJob[],
  filterText: string,
  filterStatus: FilterMode,
  filterRepository: string,
): ScheduledJob[] {
  const q = filterText.trim().toLowerCase();
  return jobs.filter((job) => {
    if (filterRepository && job.connectionId !== filterRepository) return false;
    const attn = jobAttention(job);
    if (filterStatus === 'decision' && attn.family !== 'decision') return false;
    if (filterStatus === 'active' && job.status !== 'active') return false;
    if (filterStatus === 'paused' && job.status !== 'paused') return false;
    if (filterStatus === 'failed' && attn.family !== 'failed') return false;
    if (q && !`${job.name} ${job.description} ${job.targetRepo} ${job.contract.model}`.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });
}

/** Sums measured AI credits across all job executions, rounded to 1 decimal place. */
export function computeTotalMeasuredCredits(jobs: readonly ScheduledJob[]): number {
  let sum = 0;
  for (const job of jobs) {
    for (const run of job.executions) {
      if (run.credits !== null) sum += run.credits;
    }
  }
  return Math.round(sum * 10) / 10;
}

/** Normalizes a raw job name into a lowercase hyphenated slug. */
export function slugifyJobName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Picks `baseSlug` or the lowest available `${baseSlug}-${n}` not present in `existingNames`. */
export function nextAvailableJobSlug(baseSlug: string, existingNames: readonly string[]): string {
  const taken = new Set(existingNames.map((n) => n.toLowerCase()));
  let slug = baseSlug;
  let suffix = 2;
  while (taken.has(slug.toLowerCase())) {
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  return slug;
}

/** Builds a {@link CreateJobInput} payload from a {@link JobTemplate} and target repository context. */
export function buildTemplateCreateInput(
  template: JobTemplate,
  existingNames: readonly string[],
  defaultModel = '',
  targetBranch = 'main',
): CreateJobInput {
  return {
    name: nextAvailableJobSlug(template.slug, existingNames),
    description: template.description,
    contract: {
      cron: template.cron,
      timezone: template.timezone,
      targetBranch,
      model: defaultModel,
      reasoningEffort: template.reasoningEffort,
      runtime: template.runtime,
      skills: [],
      mcpServers: [],
      outputPolicy: template.outputPolicy,
    },
    instructions: template.instructions,
    versionNote: `Created from ${template.name} template`,
  };
}

/** Returns `true` when `repo` is a GitHub connection with a `ready` artifact branch. */
export function isRepoReadyForJobs(repo: JobRepositoryStatus): boolean {
  return repo.provider === 'github' && repo.artifactBranch?.state === 'ready';
}

/** Returns `true` when `repo` can initialize (or re-initialize after deletion) its artifact branch. */
export function canInitializeRepoBranch(repo: JobRepositoryStatus): boolean {
  if (repo.provider !== 'github') return false;
  const branch = repo.artifactBranch;
  return (
    !branch
    || branch.state === 'pending'
    || (branch.state === 'drifted' && branch.reasonCode === 'BRANCH_DELETED')
  );
}

/** Returns `true` when `repo`'s artifact branch supports a `Recheck` probe. */
export function canRecheckRepoBranch(repo: JobRepositoryStatus): boolean {
  if (repo.provider !== 'github' || !repo.artifactBranch) return false;
  const { state } = repo.artifactBranch;
  return state === 'ready' || state === 'provisioning' || state === 'needs_recovery' || state === 'drifted';
}

/** Returns `true` when `repo`'s artifact branch is drifted due to external commits and can be reviewed. */
export function canReviewRepoDrift(repo: JobRepositoryStatus): boolean {
  return (
    repo.provider === 'github'
    && repo.artifactBranch?.state === 'drifted'
    && repo.artifactBranch.reasonCode === 'EXTERNAL_COMMITS_DETECTED'
  );
}

/** Returns `true` when `drift` has unloaded pagination pages or omitted truncated files. */
export function hasUnloadedDriftFiles(drift: ArtifactBranchDrift): boolean {
  return drift.hasMore || (drift.truncated && drift.omittedCount > 0);
}

/** Returns `true` when all changed files in `drift` are loaded and schema-valid. */
export function canAcknowledgeDrift(drift: ArtifactBranchDrift): boolean {
  return drift.valid && !hasUnloadedDriftFiles(drift);
}

/** Counts unresolved (`pending` or `publishing`) drafts on a single execution. */
export function runPendingDraftCount(run: JobExecution): number {
  return run.drafts.filter((draft) => draft.status === 'pending' || draft.status === 'publishing').length;
}

/** Returns executions older than the latest `visibleCount` tiles that still have pending decisions. */
export function olderPendingRunsFor(executions: readonly JobExecution[], visibleCount = 10): JobExecution[] {
  if (executions.length <= visibleCount) return [];
  return executions
    .slice(0, -visibleCount)
    .filter((run) => run.outcome === 'needs_decision' || runPendingDraftCount(run) > 0);
}

/** Formats a summary badge label for an older execution awaiting draft review. */
export function olderPendingRunLabel(run: JobExecution): string {
  const count = runPendingDraftCount(run);
  if (count === 0) return `Older run #${run.number} · needs decision`;
  return `Older run #${run.number} · ${count} ${count === 1 ? 'draft' : 'drafts'}`;
}

/** Maps a repository's artifact-branch status to a `StatusChip` tone family. */
export function repoBranchTone(repo: JobRepositoryStatus): AttentionFamily {
  if (repo.provider !== 'github' || !repo.artifactBranch) return 'waiting';
  const { state } = repo.artifactBranch;
  if (state === 'ready') return 'ready';
  if (state === 'provisioning') return 'working';
  if (state === 'drifted' || state === 'needs_recovery') return 'failed';
  return 'waiting';
}

/** Formats a concise status chip label for a repository's artifact branch. */
export function repoBranchLabel(repo: JobRepositoryStatus): string {
  if (repo.provider !== 'github') return 'GitHub required';
  if (!repo.artifactBranch || repo.artifactBranch.state === 'pending') return 'Branch not initialized';
  const { state } = repo.artifactBranch;
  if (state === 'ready') return 'Branch ready';
  if (state === 'provisioning') return 'Branch initializing';
  if (state === 'drifted') return 'Branch drifted';
  if (state === 'needs_recovery') return 'Needs recovery';
  return 'Branch unavailable';
}

/** Builds a unique composite key (`connectionId:id`) for a scheduled job. */
export function jobKey(job: Pick<ScheduledJob, 'connectionId' | 'id'>): string {
  return `${job.connectionId}:${job.id}`;
}

/** Counts unresolved (`pending` or `publishing`) drafts across all executions of `job`. */
export function pendingDraftCount(job: ScheduledJob): number {
  let total = 0;
  for (const run of job.executions) {
    for (const draft of run.drafts) {
      if (draft.status === 'pending' || draft.status === 'publishing') total += 1;
    }
  }
  return total;
}

/** Returns `true` when any job in `jobs` has an execution in `'running'` outcome. */
export function hasRunningExecution(jobs: readonly ScheduledJob[]): boolean {
  return jobs.some((job) => job.executions.some((run) => run.outcome === 'running'));
}

/** Computes the primary attention chip (`family`, `label`, `pendingDrafts`) for `job`. */
export function jobAttention(job: ScheduledJob): { family: AttentionFamily; label: string; pendingDrafts: number } {
  const pendingDrafts = pendingDraftCount(job);
  if (pendingDrafts > 0) {
    return {
      family: 'decision',
      label: pendingDrafts === 1 ? '1 draft to publish' : `${pendingDrafts} drafts to publish`,
      pendingDrafts,
    };
  }
  const latest = job.executions.at(-1);
  if (latest?.outcome === 'running') {
    return { family: 'working', label: `Running · ${latest.durationSec}s`, pendingDrafts: 0 };
  }
  if (job.status === 'paused') return { family: 'waiting', label: 'Paused', pendingDrafts: 0 };
  if (latest?.outcome === 'failed') return { family: 'failed', label: 'Last run failed', pendingDrafts: 0 };
  return { family: 'ready', label: 'Scheduled', pendingDrafts: 0 };
}

/** Computes mean measured AI credits across `executions`, rounded to 1 decimal place, or `null`. */
export function averageCredits(executions: readonly JobExecution[]): number | null {
  const measured = executions.map((e) => e.credits).filter((c): c is number => c !== null);
  if (measured.length === 0) return null;
  const total = measured.reduce((sum, val) => sum + val, 0);
  return Math.round((total / measured.length) * 10) / 10;
}

/** Computes integer pass percentage (`0..100`) across finished `executions`, or `null`. */
export function passRate(executions: readonly JobExecution[]): number | null {
  const finished = executions.filter((e) => e.outcome !== 'running');
  if (finished.length === 0) return null;
  const passed = finished.filter((e) => e.outcome === 'succeeded' || e.outcome === 'needs_decision').length;
  return Math.round((passed / finished.length) * 100);
}

/** Formats elapsed seconds as `Ns`, `Nm`, or `Nm Ns`. */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

/** Maps a job execution outcome to a status tone family. */
export function runTileTone(outcome: JobExecution['outcome']): 'ready' | 'failed' | 'decision' | 'working' {
  if (outcome === 'needs_decision') return 'decision';
  if (outcome === 'failed') return 'failed';
  if (outcome === 'running') return 'working';
  return 'ready';
}

/** Formats a human-readable outcome label for `outcome`. */
export function outcomeLabel(outcome: JobExecution['outcome']): string {
  if (outcome === 'needs_decision') return 'Needs publish';
  if (outcome === 'failed') return 'Failed';
  if (outcome === 'running') return 'Running';
  return 'Succeeded';
}

/** Formats measured or unmeasured AI credits for an execution (`compact` omits space/uses `—`). */
export function formatRunCredits(run: JobExecution, compact = false): string {
  if (run.credits !== null) return compact ? `${run.credits}cr` : `${run.credits} cr`;
  return run.outcome === 'running' ? (compact ? 'live' : 'running') : compact ? '—' : 'unmeasured';
}

/** Formats an ISO-8601 timestamp into short `Mon DD, HH:MM UTC` form. */
export function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  })} UTC`;
}

/** Formats a compact metric label (`N drafts`, `failed`, or credits) for an execution row. */
export function runTileMetric(run: JobExecution): string {
  if (run.outcome === 'needs_decision') {
    const count = run.drafts.filter((d) => d.status === 'pending' || d.status === 'publishing').length || 1;
    return `${count} ${count === 1 ? 'draft' : 'drafts'}`;
  }
  if (run.outcome === 'failed') return 'failed';
  return formatRunCredits(run, true);
}

/** Formats the secondary pass-rate and average-credit summary shown on a job rail row. */
export function jobMetricsText(job: ScheduledJob): string {
  const rate = passRate(job.executions);
  if (rate === null) return 'Not run yet';
  const avg = averageCredits(job.executions);
  return avg !== null ? `${rate}% ok · ${avg} cr avg` : `${rate}% ok`;
}

/** Formats the health header summary combining next fire time, pass rate, and average credits. */
export function healthMetaText(job: ScheduledJob, nextFire: string | undefined): string {
  const lead =
    nextFire && job.status === 'active'
      ? `Next fire: ${nextFire}`
      : job.status === 'paused'
        ? 'Schedule paused'
        : 'Check cron syntax';
  const rate = passRate(job.executions);
  const avg = averageCredits(job.executions);
  return `${lead}${rate !== null ? ` · ${rate}% passed` : ''}${avg !== null ? ` · Avg ${avg} cr/run` : ''}`;
}

/** Formats the summary heading for a job execution. */
export function runSummaryHeading(run: JobExecution): string {
  return `Run #${run.number} (${formatShortDate(run.startedAt)} · ${formatDuration(run.durationSec)} · ${formatRunCredits(run)} · v${run.version}):`;
}

/** Formats the accessible label for an execution tile or ledger button. */
export function runAriaLabel(run: JobExecution): string {
  return `Execution #${run.number}, ${run.outcome.replace('_', ' ')}, ${formatRunCredits(run)}`;
}

/** Formats the tooltip title for the `Run now` action button. */
export function runNowTitle(running: boolean, branchReady: boolean): string {
  if (running) return 'A run is already active for this job';
  if (!branchReady) return 'Initialize or recover the repository artifact branch before running';
  return 'Trigger an immediate manual run';
}

/** Extracts ordered external GitHub links (`PR #N`, `Issue #N`, `Agent task`) from `ref`. */
export function externalRefLinks(ref: JobExecution['externalRef']): Array<{ label: string; url: string }> {
  if (!ref) return [];
  const links: Array<{ label: string; url: string }> = [];
  if (ref.pullUrl) links.push({ label: ref.pullNumber ? `PR #${ref.pullNumber}` : 'View PR', url: ref.pullUrl });
  if (ref.issueUrl) {
    links.push({ label: ref.issueNumber ? `Issue #${ref.issueNumber}` : 'Tracking issue', url: ref.issueUrl });
  }
  if (ref.taskUrl) links.push({ label: 'Agent task', url: ref.taskUrl });
  return links;
}

/** Formats the anchor text for a published draft link (`Issue #N`, `PR #N`, or `View on GitHub`). */
export function publishedDraftLabel(draft: StagedDraft): string {
  if (!draft.publishedNumber) return 'View on GitHub';
  return draft.kind === 'pr' ? `PR #${draft.publishedNumber}` : `Issue #${draft.publishedNumber}`;
}

/** Loaded model, skill, and MCP server catalog names for job contract pickers. */
export interface FactoryCatalogs {
  models: string[];
  skills: string[];
  mcpServers: string[];
}

async function readNamedItems(url: string, signal: AbortSignal, traceContext?: Context): Promise<string[] | null> {
  const res = await tracedFetch(url, { signal }, traceContext);
  if (!res.ok) return null;
  const body = (await res.json()) as { items?: Array<{ name?: string }> };
  const names = (body.items ?? [])
    .map((item) => item.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0);
  return [...new Set(names)];
}

/** Loads available Copilot models, skills, and MCP servers in parallel using `tracedFetch`. */
export async function loadFactoryCatalogs(
  readModels: (accountId: string, signal: AbortSignal) => Promise<{ models: Array<{ id: string; policy: string }> | null }>,
  signal: AbortSignal,
): Promise<FactoryCatalogs> {
  const parentCtx = context.active();
  const result: FactoryCatalogs = { models: [], skills: [], mcpServers: [] };
  await Promise.allSettled([
    readNamedItems('/api/settings/skills', signal, parentCtx).then((names) => {
      if (names) result.skills = names;
    }),
    readNamedItems('/api/settings/mcp-servers', signal, parentCtx).then((names) => {
      if (names) result.mcpServers = names;
    }),
    tracedFetch('/api/copilot/accounts', { signal }, parentCtx).then(async (res) => {
      if (!res.ok) return;
      const accounts = (await res.json()) as {
        defaultAccountId?: string | null;
        items?: Array<{ id: string; state: string }>;
      };
      const items = accounts.items ?? [];
      const account = items.find((item) => item.id === accounts.defaultAccountId) ?? items[0];
      if (!account || account.state === 'needs_auth') return;
      const catalog = await context.with(parentCtx, () => readModels(account.id, signal));
      if (catalog.models) {
        result.models = [...new Set(catalog.models.filter((m) => m.policy !== 'disabled').map((m) => m.id))];
      }
    }),
  ]);
  return result;
}

/** Minimal connection-scoped draft store interface matching `shell.drafts.forConnection`. */
export interface JobDraftStore {
  read<T>(key: string, guard: (value: unknown) => value is T): T | undefined;
  put(key: string, value: unknown, area?: DraftArea): void;
  drop(key: string): void;
}

/** Returns a stable revision key combining connection, job ID, `updatedAt`, and `currentVersion`. */
export function jobRevisionKey(job: ScheduledJob): string {
  return `${jobKey(job)}:${job.updatedAt}:${job.currentVersion}`;
}

/** Returns the draft-store key for parked instruction text and change note on a job version. */
export function jobInstructionDraftKey(baseKey: string, version: number | null): string {
  return JSON.stringify(['instructions', baseKey, version]);
}

/** Reads a parked {@link ContractDraft} from a connection draft store. */
export function readSavedContractDraft(baseKey: string, store: JobDraftStore): ContractDraft | undefined {
  return store.read(`job-contract:${baseKey}`, (item): item is ContractDraft => item instanceof ContractDraft);
}

/** Reads a parked `[instructions, changeNote]` tuple from a connection draft store. */
export function readSavedInstructionDraft(key: string, store: JobDraftStore): [string, string] | undefined {
  return store.read(
    key,
    (v): v is [string, string] => Array.isArray(v) && v.length === 2 && v.every((s) => typeof s === 'string'),
  );
}

export function restoreJobDrafts(job: ScheduledJob, store: JobDraftStore) {
  const key = jobKey(job);
  const version = job.versions.findLast(({ version }) => readSavedInstructionDraft(jobInstructionDraftKey(key, version), store));
  const saved = readSavedContractDraft(key, store);
  if (saved) store.drop(`job-contract:${key}`);
  return { version, saved: saved && !contractsEqual(saved.contract, job.contract) ? saved : undefined };
}

/** A save can finish after the owner has edited the contract again and switched jobs. */
export function reconcileParkedContract(store: JobDraftStore, original: ScheduledJob, submitted: JobContract, updated: JobContract) {
  const key = jobKey(original);
  const parked = readSavedContractDraft(key, store);
  if (!parked || !contractsEqual(parked.baseline, original.contract)) return;
  if (contractsEqual(parked.contract, submitted)) store.drop(`job-contract:${key}`);
  else store.put(`job-contract:${key}`, new ContractDraft(parked.contract, cloneContract(updated)), 'Jobs');
}

/** Parks or drops unsaved instruction edits and change note in the connection draft store. */
export function parkInstructionDraft(
  store: JobDraftStore | undefined,
  baseKey: string,
  version: number | null,
  draftInstructions: string,
  syncedInstructions: string,
  changeNote: string,
): void {
  if (!store || !baseKey || version === null) return;
  const key = jobInstructionDraftKey(baseKey, version);
  if (draftInstructions !== syncedInstructions || changeNote) store.put(key, [draftInstructions, changeNote], 'Jobs');
  else store.drop(key);
}

/** Parks or drops both instruction edits and contract edits when navigating away from a job. */
export function parkJobDrafts(
  store: JobDraftStore | undefined,
  baseKey: string,
  version: number | null,
  draftInstructions: string,
  syncedInstructions: string,
  changeNote: string,
  draftContract: JobContract | null,
  syncedContract: JobContract | null,
): void {
  parkInstructionDraft(store, baseKey, version, draftInstructions, syncedInstructions, changeNote);
  if (!store || !baseKey) return;
  const key = `job-contract:${baseKey}`;
  if (draftContract && syncedContract && !contractsEqual(draftContract, syncedContract)) {
    store.put(key, new ContractDraft(cloneContract(draftContract), syncedContract), 'Jobs');
  } else {
    store.drop(key);
  }
}

/** Validates a blank new-job submission and builds its `CreateJobInput` or returns an error string. */
export function buildBlankJobCreateInput(
  form: NewJobFormState,
  existingJobs: readonly ScheduledJob[],
): { ok: true; input: CreateJobInput } | { ok: false; error: string } {
  const slug = slugifyJobName(form.name);
  if (!slug) return { ok: false, error: 'Enter a job name (for example nightly-security-sweep).' };
  if (existingJobs.some((j) => j.connectionId === form.connectionId && j.name.toLowerCase() === slug)) {
    return { ok: false, error: `A job named "${slug}" already exists on this repository. Choose a distinct name.` };
  }
  const cronCheck = describeCron(form.cron);
  if (!cronCheck.valid) return { ok: false, error: cronCheck.text };
  return {
    ok: true,
    input: {
      name: slug,
      description: form.description.trim() || 'Scheduled Copilot session.',
      contract: {
        cron: form.cron.trim(),
        timezone: form.timezone,
        targetBranch: form.branch.trim() || 'main',
        model: form.model,
        reasoningEffort: form.effort,
        runtime: form.runtime,
        skills: [],
        mcpServers: [],
        outputPolicy: form.policy,
      },
      instructions: form.instructions.trim() || '# Instructions\n',
      versionNote: 'Initial version',
    },
  };
}

