export type JobRuntime = 'byoc' | 'factory_managed' | 'github_managed';
export type ReasoningEffort = 'low' | 'medium' | 'high';
export type OutputPolicy = 'report_only' | 'draft_issues' | 'draft_pr';
export type JobStatus = 'active' | 'paused';
export type ExecutionOutcome = 'succeeded' | 'needs_decision' | 'running' | 'failed';
export type AttentionFamily = 'decision' | 'working' | 'ready' | 'waiting' | 'failed';

export interface StagedDraft {
  id: string;
  kind: 'issue' | 'pr';
  title: string;
  summary: string;
  repository: string;
  status: 'pending' | 'published' | 'discarded';
}

export interface JobExecution {
  number: number;
  startedAt: string;
  durationSec: number;
  credits: number | null;
  version: number;
  outcome: ExecutionOutcome;
  summary: string;
  errorDetail?: string;
  drafts?: StagedDraft[];
}

export interface InstructionVersion {
  version: number;
  savedAt: string;
  note: string;
  body: string;
}

export interface JobContract {
  cron: string;
  timezone: string;
  targetRepo: string;
  targetBranch: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  runtime: JobRuntime;
  skills: string[];
  mcpServers: string[];
  outputPolicy: OutputPolicy;
}

export interface ScheduledJob extends JobContract {
  id: string;
  name: string;
  description: string;
  status: JobStatus;
  versions: InstructionVersion[];
  executions: JobExecution[];
}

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

export const FACTORY_WIDE_REPO = 'Factory-wide (all repositories)';

export const runtimeLabels: Record<JobRuntime, string> = {
  byoc: 'BYOC Runner',
  factory_managed: 'Factory-managed',
  github_managed: 'GitHub-managed',
};

export const outputPolicyLabels: Record<OutputPolicy, string> = {
  report_only: 'Report only',
  draft_issues: 'Draft issues',
  draft_pr: 'Draft PR',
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
    runtime: 'byoc',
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
    description: 'Summarize open pull requests waiting on review, held CI checks, and 7-day credit burn across connected repositories.',
    cron: '0 8 * * *',
    timezone: 'UTC',
    reasoningEffort: 'low',
    runtime: 'factory_managed',
    outputPolicy: 'report_only',
    instructions: `# Daily PR & Review Digest

1. List open pull requests across connected repositories sorted by age and review wait time.
2. Flag PRs with failing checks, merge conflicts, or unanswered review questions.
3. Include a concise summary of recent credit usage and stalled work.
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

export const JOBS_STORAGE_KEY = 'factory.jobs.v1';

export function loadJobsState(): ScheduledJob[] {
  try {
    const raw = localStorage.getItem(JOBS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed as ScheduledJob[];
  } catch {
    // Return empty state when storage is unavailable or corrupted.
  }
  return [];
}

export function saveJobsState(jobs: readonly ScheduledJob[]): void {
  try {
    localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(jobs));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function parseField(part: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const segment of part.split(',')) {
    const trimmed = segment.trim();
    if (!trimmed) return null;
    const [rangePart, stepPart] = trimmed.split('/');
    const step = stepPart === undefined ? 1 : Number.parseInt(stepPart, 10);
    if (!Number.isInteger(step) || step <= 0) return null;
    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart!.includes('-')) {
        const [a, b] = rangePart!.split('-').map((v) => Number.parseInt(v, 10));
        if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) return null;
        start = a;
        end = b;
      } else {
        const val = Number.parseInt(rangePart!, 10);
        if (!Number.isInteger(val) || val < min || val > max) return null;
        start = val;
        end = stepPart === undefined ? val : max;
      }
    }
    for (let value = start; value <= end; value += step) out.add(value);
  }
  return out.size > 0 ? out : null;
}

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
}

export function parseCron(expr: string): ParsedCron | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minutes = parseField(parts[0]!, 0, 59);
  const hours = parseField(parts[1]!, 0, 23);
  const doms = parseField(parts[2]!, 1, 31);
  const months = parseField(parts[3]!, 1, 12);
  const dows = parseField(parts[4]!, 0, 6);
  if (!minutes || !hours || !doms || !months || !dows) return null;
  return { minutes, hours, doms, months, dows };
}

const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function describeCron(expr: string): { valid: boolean; text: string } {
  const parsed = parseCron(expr);
  if (!parsed) return { valid: false, text: 'Enter 5 cron fields: min hour day month weekday' };
  const parts = expr.trim().split(/\s+/);
  const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
  const hhmm = /^\d+$/.test(hour) && /^\d+$/.test(min)
    ? `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`
    : null;
  if (hhmm && dom === '*' && month === '*') {
    if (dow === '*') return { valid: true, text: `Daily at ${hhmm}` };
    if (dow === '1-5') return { valid: true, text: `Weekdays at ${hhmm}` };
    if (/^[0-6]$/.test(dow)) return { valid: true, text: `Every ${dayNames[Number(dow)]} at ${hhmm}` };
  }
  if (/^\*\/(\d+)$/.test(hour) && /^\d+$/.test(min) && dom === '*' && month === '*' && dow === '*') {
    const step = hour.slice(2);
    return { valid: true, text: `Every ${step} hours at :${min.padStart(2, '0')}` };
  }
  return { valid: true, text: `Custom schedule (${expr.trim()})` };
}

export function nextScheduledRuns(expr: string, timezone: string, fromDate = new Date(), count = 3): string[] {
  const parsed = parseCron(expr);
  if (!parsed) return [];
  const results: string[] = [];
  const cursor = new Date(fromDate.getTime());
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  const limit = 60 * 24 * 35;
  for (let i = 0; i < limit && results.length < count; i++) {
    const m = cursor.getUTCMinutes();
    const h = cursor.getUTCHours();
    const d = cursor.getUTCDate();
    const mo = cursor.getUTCMonth() + 1;
    const w = cursor.getUTCDay();
    if (parsed.months.has(mo) && parsed.doms.has(d) && parsed.dows.has(w) && parsed.hours.has(h) && parsed.minutes.has(m)) {
      const day = dayNames[w]!;
      const mon = monthNames[mo - 1]!;
      const hh = String(h).padStart(2, '0');
      const mm = String(m).padStart(2, '0');
      const tzTag = timezone === 'UTC' ? '' : ` ${timezone.split('/').at(-1)}`;
      results.push(`${day} ${mon} ${d} ${hh}:${mm}${tzTag}`);
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  return results;
}

export function pendingDraftCount(job: ScheduledJob): number {
  let total = 0;
  for (const run of job.executions) {
    if (!run.drafts) continue;
    for (const draft of run.drafts) {
      if (draft.status === 'pending') total += 1;
    }
  }
  return total;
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
    const count = run.drafts?.filter((d) => d.status === 'pending').length ?? 1;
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

export interface FactoryCatalogs {
  repos: string[];
  models: string[];
  skills: string[];
  mcpServers: string[];
}

async function readNamedItems(url: string, signal: AbortSignal): Promise<string[] | null> {
  const res = await fetch(url, { signal });
  if (!res.ok) return null;
  const body = await res.json() as { items?: Array<{ name?: string }> };
  const names = (body.items ?? []).map((item) => item.name).filter((n): n is string => typeof n === 'string' && n.length > 0);
  return [...new Set(names)];
}

export async function loadFactoryCatalogs(
  readModels: (accountId: string, signal: AbortSignal) => Promise<{ models: Array<{ id: string; policy: string }> | null }>,
  signal: AbortSignal,
): Promise<FactoryCatalogs> {
  const result: FactoryCatalogs = { repos: [FACTORY_WIDE_REPO], models: [], skills: [], mcpServers: [] };
  await Promise.allSettled([
    readNamedItems('/api/connections', signal).then((names) => {
      if (names) result.repos = [FACTORY_WIDE_REPO, ...names];
    }),
    readNamedItems('/api/settings/skills', signal).then((names) => {
      if (names) result.skills = names;
    }),
    readNamedItems('/api/settings/mcp-servers', signal).then((names) => {
      if (names) result.mcpServers = names;
    }),
    fetch('/api/copilot/accounts', { signal }).then(async (res) => {
      if (!res.ok) return;
      const accounts = await res.json() as { defaultAccountId?: string | null; items?: Array<{ id: string; state: string }> };
      const items = accounts.items ?? [];
      const account = items.find((item) => item.id === accounts.defaultAccountId) ?? items[0];
      if (!account || account.state === 'needs_auth') return;
      const catalog = await readModels(account.id, signal);
      if (catalog.models) {
        result.models = [...new Set(catalog.models.filter((m) => m.policy !== 'disabled').map((m) => m.id))];
      }
    }),
  ]);
  return result;
}

export function createJobFromTemplate(
  template: JobTemplate,
  existingNames: readonly string[],
  defaultRepo = FACTORY_WIDE_REPO,
  defaultModel = '',
): ScheduledJob {
  const taken = new Set(existingNames.map((n) => n.toLowerCase()));
  let slug = template.slug;
  let suffix = 2;
  while (taken.has(slug.toLowerCase())) {
    slug = `${template.slug}-${suffix}`;
    suffix += 1;
  }
  const now = new Date().toISOString();
  return {
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: slug,
    description: template.description,
    status: 'active',
    cron: template.cron,
    timezone: template.timezone,
    targetRepo: template.runtime === 'factory_managed' ? FACTORY_WIDE_REPO : defaultRepo,
    targetBranch: 'main',
    model: defaultModel,
    reasoningEffort: template.reasoningEffort,
    runtime: template.runtime,
    skills: [],
    mcpServers: [],
    outputPolicy: template.outputPolicy,
    versions: [{
      version: 1,
      savedAt: now,
      note: `Created from ${template.name} template`,
      body: template.instructions,
    }],
    executions: [],
  };
}
