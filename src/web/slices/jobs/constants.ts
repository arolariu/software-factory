import type {
  JobContractDocument,
} from '../../../shared/slices/jobs/yaml-schema.js';

type JobRuntime = JobContractDocument['runtime'];
type ReasoningEffort = JobContractDocument['reasoningEffort'];
type OutputPolicy = JobContractDocument['outputPolicy'];

/** Starter recipe descriptor displayed in the Jobs rail and quick-fill bar. */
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

/** One-click cron schedule preset displayed in the contract and new-job forms. */
export interface SchedulePreset {
  label: string;
  cron: string;
}

/** Polling interval in milliseconds (`5s`) while any job has a running execution. */
export const JOBS_POLL_INTERVAL_MS = 5_000;

/** Minimum workbench width in pixels (`780px`) enabling the resizable two-column rail/inspector split. */
export const SPLIT_WORKBENCH_MIN_WIDTH = 780;

/** Minimum remaining inspector width in pixels (`528px`) enabling the side-by-side contract/studio split. */
export const CONTRACT_SPLIT_MIN_REMAINING_WIDTH = 528;

/** Default job register rail width in pixels (`244px`). */
export const DEFAULT_REGISTER_WIDTH = 244;
/** Minimum job register rail width in pixels (`206px`). */
export const MIN_REGISTER_WIDTH = 206;
/** Maximum job register rail width in pixels (`440px`). */
export const MAX_REGISTER_WIDTH = 440;

/** Default execution contract pane width in pixels (`252px`). */
export const DEFAULT_CONTRACT_WIDTH = 252;
/** Minimum execution contract pane width in pixels (`210px`). */
export const MIN_CONTRACT_WIDTH = 210;
/** Maximum execution contract pane width in pixels (`520px`). */
export const MAX_CONTRACT_WIDTH = 520;

/** Default pinned output drawer height in pixels (`238px`). */
export const DEFAULT_OUTPUT_HEIGHT = 238;
/** Minimum pinned output drawer height in pixels (`148px`). */
export const MIN_OUTPUT_HEIGHT = 148;
/** Initial inspector container height fallback in pixels (`720px`). */
export const DEFAULT_INSPECTOR_HEIGHT = 720;

/** Ordered studio tab identifiers inside `JobInstructionStudio.svelte`. */
export const STUDIO_TABS = ['instructions', 'diff', 'last-run', 'history'] as const;

/** Execution ledger filter options inside `JobInstructionStudio.svelte`. */
export const LEDGER_FILTERS = ['All', 'Pending', 'Failed'] as const;

/** Ordered execution runtime choices rendered in segmented controls. */
export const JOB_RUNTIMES_LIST: readonly JobRuntime[] = ['byoc', 'factory_managed', 'github_managed'];

/** Ordered reasoning-effort choices rendered in segmented controls. */
export const JOB_EFFORTS_LIST: readonly ReasoningEffort[] = ['low', 'medium', 'high'];

/** Ordered output-policy choices rendered in segmented controls. */
export const JOB_POLICIES_LIST: readonly OutputPolicy[] = ['report_only', 'draft_issues', 'draft_pr'];

export const JOB_OUTPUTS: Readonly<Record<JobRuntime, readonly OutputPolicy[]>> = {
  byoc: [],
  factory_managed: ['report_only', 'draft_issues'],
  github_managed: ['draft_pr'],
};

/** Default cron schedule pre-populated in the new-job creation form. */
export const DEFAULT_NEW_JOB_CRON = '30 7 * * 1-5';

/** Default IANA timezone pre-populated in the new-job creation form. */
export const DEFAULT_NEW_JOB_TIMEZONE = 'UTC';

/** Default target Git branch pre-populated in the new-job creation form. */
export const DEFAULT_NEW_JOB_BRANCH = 'main';

/** Default Markdown instruction template pre-populated in the new-job creation form. */
export const INITIAL_NEW_JOB_INSTRUCTIONS =
  '# Scheduled Copilot Job\n\n1. Inspect the target repository state.\n2. Summarize findings with file paths and evidence.\n3. Stage outputs according to the configured policy without pushing directly.';

/** Actionable user-facing error messages mapped from backend `JobsApiError` problem codes. */
export const JOBS_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  JOB_CHANGED: 'This job was updated elsewhere. Click Sync to load the latest version before retrying.',
  JOB_NAME_TAKEN: 'A job with this name already exists on this repository. Choose a distinct name.',
  JOB_RUN_ALREADY_ACTIVE: 'A run is already active for this job.',
  JOB_DRAFT_ALREADY_RESOLVED: 'This draft was already resolved. Sync to load the latest state.',
  JOB_INVALID_YAML: 'A job YAML file on the artifact branch is invalid.',
  ARTIFACT_BRANCH_DRIFTED: 'The repository artifact branch has unreviewed drift. Review drift before making changes.',
  ARTIFACT_BRANCH_NEEDS_RECOVERY: 'The repository artifact branch needs recovery. Recheck the branch before continuing.',
  CAPABILITY_UNAVAILABLE:
    'Check the artifact branch and runtime. Use Factory-managed for Report only or Draft issues, or GitHub-managed for Draft PR on GitHub.com. BYOC jobs cannot run yet.',
  REQUEST_ID_REUSED: 'This request was already processed. Please try again.',
};

/** Standard cron schedule presets offered in job contract and creation editors. */
export const SCHEDULE_PRESETS: readonly SchedulePreset[] = [
  { label: 'Hourly', cron: '0 * * * *' },
  { label: 'Every 6h', cron: '0 */6 * * *' },
  { label: 'Weekdays 09:00', cron: '0 9 * * 1-5' },
  { label: 'Daily 00:00', cron: '0 0 * * *' },
  { label: 'Weekdays 07:30', cron: '30 7 * * 1-5' },
  { label: 'Daily 08:00', cron: '0 8 * * *' },
  { label: 'Weekly Mon 09:00', cron: '0 9 * * 1' },
  { label: 'Weekly Wed 14:00', cron: '0 14 * * 3' },
  { label: 'Weekly Fri 16:00', cron: '0 16 * * 5' },
];

/** Curated IANA timezone options offered in job schedule pickers. */
export const AVAILABLE_TIMEZONES: readonly string[] = [
  'UTC',
  'Europe/Bucharest',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
];

/** Human-readable runtime display labels. */
export const RUNTIME_LABELS: Readonly<Record<JobRuntime, string>> = {
  byoc: 'BYOC (definition only)',
  factory_managed: 'Factory-managed',
  github_managed: 'GitHub-managed',
};

/** Human-readable output-policy display labels. */
export const OUTPUT_POLICY_LABELS: Readonly<Record<OutputPolicy, string>> = {
  report_only: 'Report only',
  draft_issues: 'Draft issues',
  draft_pr: 'Draft PR',
};

/** Explanatory hints describing each output policy's runtime behavior. */
export const OUTPUT_POLICY_HINTS: Readonly<Record<OutputPolicy, string>> = {
  report_only: 'Factory-managed saves the report on the artifact branch.',
  draft_issues: 'Factory-managed saves drafts on the artifact branch. You choose which issues to publish.',
  draft_pr: 'GitHub-managed creates a tracking issue with your instructions and assigns it to Copilot when the job runs.',
};

/** Built-in repository-scoped scheduled job starter templates. */
export const STARTER_TEMPLATES: readonly JobTemplate[] = [
  {
    id: 'tpl-ci-triage',
    name: 'Nightly CI Failure Triage',
    slug: 'nightly-ci-triage',
    description:
      'Cluster failed default-branch workflows from the past 24 hours, skip known flakes, and stage deduplicated draft issues.',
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
    description:
      'Check lockfiles and pinned toolchains for advisories; prepare a single scoped draft PR only when tests stay green.',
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
    description:
      'Summarize open pull requests waiting on review, held CI checks, and recent repository activity on the target branch.',
    cron: '0 8 * * *',
    reasoningEffort: 'low',
    timezone: 'UTC',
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
    description:
      'Compare recently merged PRs against repository documentation and architecture notes to catch stale docs.',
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
    description:
      'Identify merged branches older than 30 days and open issues that have been idle across multiple sprints.',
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
