import { context, type Context } from '@opentelemetry/api';
import type {
  ArtifactBranchDriftFileDto,
  ArtifactBranchDriftResponse,
  JobDto,
  JobExecutionDto,
  JobInstructionVersionDto,
  JobRepositoryStatusDto,
} from '../../shared/api/job-schemas.js';
import type { ArtifactBranchStatus } from '../../shared/artifacts.js';
import type { JobContractDocument, JobRunDraft } from '../../shared/jobs-schema.js';
import { tracedFetch } from '../shell/telemetry/fetch.js';
import type { CreateJobInput } from './jobs-client.js';

export {
  describeCron,
  nextScheduledRuns,
  parseCron,
  validateTimezone,
  type ParsedCron,
} from '../../shared/jobs-cron.js';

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

export interface JobTemplate {
  id: string;
  name: string;
  slug: string;
  description: string;
  cron: string;
  timezone: string;
  reasoningEffort: ReasoningEffort;
  runtime: JobRuntime;
  outputPolicy: OutputPolicy;
  instructions: string;
}

export interface SchedulePreset {
  label: string;
  cron: string;
}

export const schedulePresets: readonly SchedulePreset[] = [
  { label: 'Weekdays 07:30', cron: '30 7 * * 1-5' },
  { label: 'Daily 08:00', cron: '0 8 * * *' },
  { label: 'Weekly Mon 09:00', cron: '0 9 * * 1' },
  { label: 'Weekly Wed 14:00', cron: '0 14 * * 3' },
  { label: 'Weekly Fri 16:00', cron: '0 16 * * 5' },
  { label: 'Every 6 hours', cron: '0 */6 * * *' },
];

export const availableTimezones: readonly string[] = [
  'UTC',
  'Europe/Bucharest',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
];

export const runtimeLabels: Record<JobRuntime, string> = {
  byoc: 'BYOC (definition only)',
  factory_managed: 'Factory-managed',
  github_managed: 'GitHub-managed',
};

export const outputPolicyLabels: Record<OutputPolicy, string> = {
  report_only: 'Report only',
  draft_issues: 'Draft issues',
  draft_pr: 'Draft PR',
};

export const outputPolicyHints: Record<OutputPolicy, string> = {
  report_only: 'Factory-managed saves the report on the artifact branch.',
  draft_issues: 'Factory-managed saves drafts on the artifact branch. You choose which issues to publish.',
  draft_pr: 'GitHub-managed creates a tracking issue with your instructions and assigns it to Copilot when the job runs.',
};

export const starterTemplates: readonly JobTemplate[] = [
  {
    id: 'tpl-ci-triage',
    name: 'Nightly CI Failure Triage',
    slug: 'nightly-ci-triage',
    description: 'Cluster failed default-branch workflows from the past 24 hours, skip known flakes, and stage deduplicated draft issues.',
    cron: '30 7 * * 1-5',
    timezone: 'UTC',
    reasoningEffort: 'medium',
    runtime: 'factory_managed',
    outputPolicy: 'draft_issues',
    instructions: `# Nightly CI Failure Triage

1. Inspect failed CI workflows on the target branch over the last 24 hours.
2. Cluster failures by test suite and error signature; skip flaky tests already linked to an open issue.
3. For each new failure cluster, stage one **Draft work item** containing:
   - Exact reproduction command
   - First failing commit SHA and short diff summary
   - Affected files and owner module

## Guardrails
- Never push branches, open PRs, or post comments directly.
- If runner credentials or platform rate limits fail, stop cleanly and record partial coverage.`,
  },
  {
    id: 'tpl-dep-audit',
    name: 'Weekly Dependency & CVE Audit',
    slug: 'weekly-dep-audit',
    description: 'Check lockfiles and pinned toolchains for advisories; prepare a single scoped draft PR only when tests stay green.',
    cron: '0 9 * * 1',
    timezone: 'UTC',
    reasoningEffort: 'high',
    runtime: 'byoc',
    outputPolicy: 'draft_pr',
    instructions: `# Weekly Dependency & CVE Audit

1. Audit repository lockfiles for high or critical security advisories.
2. Keep dependency versions exact and consistent with repository policy.
3. Run type-checking and targeted tests for any touched package.
4. Stage a single **Draft PR** only when checks pass; otherwise write a findings report.`,
  },
  {
    id: 'tpl-pr-digest',
    name: 'Daily PR & Review Digest',
    slug: 'daily-pr-digest',
    description: 'Summarize open pull requests waiting on review, held CI checks, and recent repository activity on the target branch.',
    cron: '0 8 * * *',
    timezone: 'UTC',
    reasoningEffort: 'low',
    runtime: 'factory_managed',
    outputPolicy: 'report_only',
    instructions: `# Daily PR & Review Digest

1. List open pull requests in the target repository sorted by age and review wait time.
2. Flag PRs with failing checks, merge conflicts, or unanswered review questions.
3. Include a concise summary of recent commits and stalled work on the target branch.
4. Produce a report only — take no write actions on any platform.`,
  },
  {
    id: 'tpl-docs-drift',
    name: 'Docs & ADR Drift Check',
    slug: 'docs-drift-check',
    description: 'Compare recently merged PRs against repository documentation and architecture notes to catch stale docs.',
    cron: '0 14 * * 3',
    timezone: 'UTC',
    reasoningEffort: 'medium',
    runtime: 'byoc',
    outputPolicy: 'draft_issues',
    instructions: `# Docs & ADR Drift Check

1. Inspect commits merged to the target branch in the last 7 days.
2. Flag new modules, routes, or terminology missing from repository docs or ADRs.
3. Stage draft work items grouped by document with exact file paths and line references.`,
  },
  {
    id: 'tpl-branch-hygiene',
    name: 'Stale Branch & Issue Hygiene',
    slug: 'stale-branch-sweep',
    description: 'Identify merged branches older than 30 days and open issues that have been idle across multiple sprints.',
    cron: '0 16 * * 5',
    timezone: 'UTC',
    reasoningEffort: 'low',
    runtime: 'byoc',
    outputPolicy: 'report_only',
    instructions: `# Stale Branch & Issue Hygiene

1. List branches merged into the target branch more than 30 days ago with no open pull request.
2. List open issues with no recent activity and summarize whether they are superseded.
3. Produce a cleanup checklist report only; never delete branches or close issues automatically.`,
  },
];

export function slugifyJobName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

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

export function isRepoReadyForJobs(repo: JobRepositoryStatus): boolean {
  return repo.provider === 'github' && repo.artifactBranch?.state === 'ready';
}

export function canInitializeRepoBranch(repo: JobRepositoryStatus): boolean {
  if (repo.provider !== 'github') return false;
  const branch = repo.artifactBranch;
  return !branch
    || branch.state === 'pending'
    || (branch.state === 'drifted' && branch.reasonCode === 'BRANCH_DELETED');
}

export function canRecheckRepoBranch(repo: JobRepositoryStatus): boolean {
  if (repo.provider !== 'github' || !repo.artifactBranch) return false;
  const { state } = repo.artifactBranch;
  return state === 'ready' || state === 'provisioning' || state === 'needs_recovery' || state === 'drifted';
}

export function canReviewRepoDrift(repo: JobRepositoryStatus): boolean {
  return repo.provider === 'github'
    && repo.artifactBranch?.state === 'drifted'
    && repo.artifactBranch.reasonCode === 'EXTERNAL_COMMITS_DETECTED';
}

export function hasUnloadedDriftFiles(drift: ArtifactBranchDrift): boolean {
  return drift.hasMore || (drift.truncated && drift.omittedCount > 0);
}

export function canAcknowledgeDrift(drift: ArtifactBranchDrift): boolean {
  return drift.valid && !hasUnloadedDriftFiles(drift);
}

export function runPendingDraftCount(run: JobExecution): number {
  return run.drafts.filter((draft) => draft.status === 'pending' || draft.status === 'publishing').length;
}

export function olderPendingRunsFor(executions: readonly JobExecution[], visibleCount = 10): JobExecution[] {
  if (executions.length <= visibleCount) return [];
  return executions
    .slice(0, -visibleCount)
    .filter((run) => run.outcome === 'needs_decision' || runPendingDraftCount(run) > 0);
}

export function olderPendingRunLabel(run: JobExecution): string {
  const count = runPendingDraftCount(run);
  if (count === 0) return `Older run #${run.number} · needs decision`;
  return `Older run #${run.number} · ${count} ${count === 1 ? 'draft' : 'drafts'}`;
}

export function repoBranchTone(repo: JobRepositoryStatus): AttentionFamily {
  if (repo.provider !== 'github' || !repo.artifactBranch) return 'waiting';
  const { state } = repo.artifactBranch;
  if (state === 'ready') return 'ready';
  if (state === 'provisioning') return 'working';
  if (state === 'drifted' || state === 'needs_recovery') return 'failed';
  return 'waiting';
}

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

export function jobKey(job: Pick<ScheduledJob, 'connectionId' | 'id'>): string {
  return `${job.connectionId}:${job.id}`;
}

export function pendingDraftCount(job: ScheduledJob): number {
  let total = 0;
  for (const run of job.executions) {
    for (const draft of run.drafts) {
      if (draft.status === 'pending' || draft.status === 'publishing') total += 1;
    }
  }
  return total;
}

export function hasRunningExecution(jobs: readonly ScheduledJob[]): boolean {
  return jobs.some((job) => job.executions.some((run) => run.outcome === 'running'));
}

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
  if (latest?.outcome === 'running') return { family: 'working', label: `Running · ${latest.durationSec}s`, pendingDrafts: 0 };
  if (job.status === 'paused') return { family: 'waiting', label: 'Paused', pendingDrafts: 0 };
  if (latest?.outcome === 'failed') return { family: 'failed', label: 'Last run failed', pendingDrafts: 0 };
  return { family: 'ready', label: 'Scheduled', pendingDrafts: 0 };
}

export function averageCredits(executions: readonly JobExecution[]): number | null {
  const measured = executions.map((e) => e.credits).filter((c): c is number => c !== null);
  if (measured.length === 0) return null;
  const total = measured.reduce((sum, val) => sum + val, 0);
  return Math.round((total / measured.length) * 10) / 10;
}

export function passRate(executions: readonly JobExecution[]): number | null {
  const finished = executions.filter((e) => e.outcome !== 'running');
  if (finished.length === 0) return null;
  const passed = finished.filter((e) => e.outcome === 'succeeded' || e.outcome === 'needs_decision').length;
  return Math.round((passed / finished.length) * 100);
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

export function runTileTone(outcome: JobExecution['outcome']): 'ready' | 'failed' | 'decision' | 'working' {
  if (outcome === 'needs_decision') return 'decision';
  if (outcome === 'failed') return 'failed';
  if (outcome === 'running') return 'working';
  return 'ready';
}

export function outcomeLabel(outcome: JobExecution['outcome']): string {
  if (outcome === 'needs_decision') return 'Needs publish';
  if (outcome === 'failed') return 'Failed';
  if (outcome === 'running') return 'Running';
  return 'Succeeded';
}

export function formatRunCredits(run: JobExecution, compact = false): string {
  if (run.credits !== null) return compact ? `${run.credits}cr` : `${run.credits} cr`;
  return run.outcome === 'running' ? (compact ? 'live' : 'running') : (compact ? '—' : 'unmeasured');
}

export function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })} UTC`;
}

export function runTileMetric(run: JobExecution): string {
  if (run.outcome === 'needs_decision') {
    const count = run.drafts.filter((d) => d.status === 'pending' || d.status === 'publishing').length || 1;
    return `${count} ${count === 1 ? 'draft' : 'drafts'}`;
  }
  if (run.outcome === 'failed') return 'failed';
  return formatRunCredits(run, true);
}

export function jobMetricsText(job: ScheduledJob): string {
  const rate = passRate(job.executions);
  if (rate === null) return 'Not run yet';
  const avg = averageCredits(job.executions);
  return avg !== null ? `${rate}% ok · ${avg} cr avg` : `${rate}% ok`;
}

export function healthMetaText(job: ScheduledJob, nextFire: string | undefined): string {
  const lead = nextFire && job.status === 'active'
    ? `Next fire: ${nextFire}`
    : job.status === 'paused' ? 'Schedule paused' : 'Check cron syntax';
  const rate = passRate(job.executions);
  const avg = averageCredits(job.executions);
  return `${lead}${rate !== null ? ` · ${rate}% passed` : ''}${avg !== null ? ` · Avg ${avg} cr/run` : ''}`;
}

export function runSummaryHeading(run: JobExecution): string {
  return `Run #${run.number} (${formatShortDate(run.startedAt)} · ${formatDuration(run.durationSec)} · ${formatRunCredits(run)} · v${run.version}):`;
}

export function runAriaLabel(run: JobExecution): string {
  return `Execution #${run.number}, ${run.outcome.replace('_', ' ')}, ${formatRunCredits(run)}`;
}

export function runNowTitle(running: boolean, branchReady: boolean): string {
  if (running) return 'A run is already active for this job';
  if (!branchReady) return 'Initialize or recover the repository artifact branch before running';
  return 'Trigger an immediate manual run';
}

export function externalRefLinks(ref: JobExecution['externalRef']): Array<{ label: string; url: string }> {
  if (!ref) return [];
  const links: Array<{ label: string; url: string }> = [];
  if (ref.pullUrl) links.push({ label: ref.pullNumber ? `PR #${ref.pullNumber}` : 'View PR', url: ref.pullUrl });
  if (ref.issueUrl) links.push({ label: ref.issueNumber ? `Issue #${ref.issueNumber}` : 'Tracking issue', url: ref.issueUrl });
  if (ref.taskUrl) links.push({ label: 'Agent task', url: ref.taskUrl });
  return links;
}

export function publishedDraftLabel(draft: StagedDraft): string {
  if (!draft.publishedNumber) return 'View on GitHub';
  return draft.kind === 'pr' ? `PR #${draft.publishedNumber}` : `Issue #${draft.publishedNumber}`;
}

export interface FactoryCatalogs {
  models: string[];
  skills: string[];
  mcpServers: string[];
}

async function readNamedItems(url: string, signal: AbortSignal, traceContext?: Context): Promise<string[] | null> {
  const res = await tracedFetch(url, { signal }, traceContext);
  if (!res.ok) return null;
  const body = await res.json() as { items?: Array<{ name?: string }> };
  const names = (body.items ?? []).map((item) => item.name).filter((n): n is string => typeof n === 'string' && n.length > 0);
  return [...new Set(names)];
}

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
      const accounts = await res.json() as { defaultAccountId?: string | null; items?: Array<{ id: string; state: string }> };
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
