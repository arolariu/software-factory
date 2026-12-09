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
  model: string;
  reasoningEffort: ReasoningEffort;
  runtime: JobRuntime;
  skills: string[];
  mcpServers: string[];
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

export const defaultModels: readonly string[] = [
  'claude-sonnet-4.6',
  'claude-haiku-4.5',
  'claude-opus-4.6',
  'gpt-5.4',
];

export const defaultSkillsCatalog: readonly string[] = [
  'ci-triage',
  'dependency-audit',
  'adr-review',
  'release-notes',
  'branch-hygiene',
];

export const defaultMcpCatalog: readonly string[] = [
  'github-mcp',
  'azure-devops-mcp',
  'playwright-mcp',
];

export const defaultRepoCatalog: readonly string[] = [
  'Factory-wide (all repositories)',
  'arolariu/software-factory',
  'arolariu/payments-api',
  'arolariu/design-tokens',
];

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
    description: 'Cluster failed main-branch workflows from the past 24 hours, skip known flakes, and stage deduplicated draft issues.',
    cron: '30 7 * * 1-5',
    timezone: 'UTC',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'medium',
    runtime: 'byoc',
    skills: ['ci-triage'],
    mcpServers: ['github-mcp'],
    outputPolicy: 'draft_issues',
    instructions: `# Nightly CI Failure Triage

1. Inspect failed GitHub Actions workflows on the target branch over the last 24 hours.
2. Cluster failures by test suite and error signature; skip flaky tests already linked to an open \`flaky-ci\` issue.
3. For each new failure cluster, stage one **Draft work item** containing:
   - Exact reproduction command (\`npm test -- <file>\`)
   - First failing commit SHA and short diff summary
   - Suggested owner module from \`AGENTS.md\`

## Guardrails
- Never push branches, open PRs, or post comments on GitHub directly.
- If runner credentials or GitHub rate limits fail, stop cleanly and record partial coverage.`,
  },
  {
    id: 'tpl-dep-audit',
    name: 'Weekly Dependency & CVE Audit',
    slug: 'weekly-dep-audit',
    description: 'Check lockfiles and pinned toolchains for advisories; prepare a single scoped draft PR only when tests stay green.',
    cron: '0 9 * * 1',
    timezone: 'UTC',
    model: 'gpt-5.4',
    reasoningEffort: 'high',
    runtime: 'byoc',
    skills: ['dependency-audit'],
    mcpServers: ['github-mcp'],
    outputPolicy: 'draft_pr',
    instructions: `# Weekly Dependency & CVE Audit

1. Audit \`package-lock.json\` and \`Cargo.lock\` for high or critical advisories.
2. Preserve exact pinned version rules from ADR 0024; never introduce semver ranges.
3. Run \`npm run check\` and targeted tests for any touched package.
4. Stage a single **Draft PR** only when checks pass; otherwise write a findings report.`,
  },
  {
    id: 'tpl-pr-digest',
    name: 'Daily PR & Review Digest',
    slug: 'daily-pr-digest',
    description: 'Summarize open pull requests waiting on review, held CI checks, and 7-day credit burn across connected repositories.',
    cron: '0 8 * * *',
    timezone: 'UTC',
    model: 'claude-haiku-4.5',
    reasoningEffort: 'low',
    runtime: 'factory_managed',
    skills: [],
    mcpServers: [],
    outputPolicy: 'report_only',
    instructions: `# Daily PR & Review Digest

1. List open pull requests across connected repositories sorted by age and review wait time.
2. Flag PRs with failing checks, merge conflicts, or unanswered Copilot review questions.
3. Include a 3-line summary of yesterday's credit usage and stalled work.
4. Produce a report only — take no write actions on any platform.`,
  },
  {
    id: 'tpl-docs-drift',
    name: 'Docs & ADR Drift Check',
    slug: 'docs-drift-check',
    description: 'Compare merged PRs from the last 7 days against GLOSSARY.md, AGENTS.md, and architecture diagrams to catch stale docs.',
    cron: '0 14 * * 3',
    timezone: 'UTC',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'medium',
    runtime: 'byoc',
    skills: ['adr-review'],
    mcpServers: ['github-mcp'],
    outputPolicy: 'draft_issues',
    instructions: `# Docs & ADR Drift Check

1. Inspect commits merged to \`main\` in the last 7 days.
2. Flag new modules, routes, or terminology missing from \`GLOSSARY.md\` or \`docs/architecture/README.md\`.
3. Stage draft work items grouped by document with exact file paths and line references.`,
  },
  {
    id: 'tpl-branch-hygiene',
    name: 'Stale Branch & Issue Hygiene',
    slug: 'stale-branch-sweep',
    description: 'Identify merged branches older than 30 days and draft-ready issues that have been idle for two sprints.',
    cron: '0 16 * * 5',
    timezone: 'UTC',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'low',
    runtime: 'byoc',
    skills: ['branch-hygiene'],
    mcpServers: ['github-mcp'],
    outputPolicy: 'report_only',
    instructions: `# Stale Branch & Issue Hygiene

1. List branches merged into \`main\` more than 30 days ago with no open pull request.
2. List open issues with no activity in the last 28 days and summarize whether they are superseded.
3. Produce a cleanup checklist report only; never delete branches or close issues automatically.`,
  },
];

export const JOBS_STORAGE_KEY = 'factory.jobs.prototype.v1';

export function createInitialJobs(): ScheduledJob[] {
  return [
    {
      id: 'job-ci-triage',
      name: 'nightly-ci-triage',
      description: 'Inspect nightly main CI failures and stage deduplicated draft issues.',
      status: 'active',
      cron: '30 7 * * 1-5',
      timezone: 'UTC',
      targetRepo: 'arolariu/software-factory',
      targetBranch: 'main',
      model: 'claude-sonnet-4.6',
      reasoningEffort: 'medium',
      runtime: 'byoc',
      skills: ['ci-triage'],
      mcpServers: ['github-mcp'],
      outputPolicy: 'draft_issues',
      versions: [
        {
          version: 1,
          savedAt: '2026-11-24T11:22:00Z',
          note: 'Created from Nightly CI Failure Triage template',
          body: `# Nightly CI Failure Triage\n\n1. Inspect failed GitHub Actions workflows on \`arolariu/software-factory\` (\`main\`) over the last 24h.\n2. Group failures by test file and skip flaky tests.\n3. Produce a summary report.`,
        },
        {
          version: 2,
          savedAt: '2026-11-29T18:05:00Z',
          note: 'Switched output policy to staged Draft work items',
          body: `# Nightly CI Failure Triage\n\n1. Inspect failed GitHub Actions workflows on \`arolariu/software-factory\` (\`main\`) over the last 24h.\n2. Cluster failures by test file and error signature; skip flaky tests.\n3. For each new failure cluster, stage a **Draft work item** with exact repro command.`,
        },
        {
          version: 3,
          savedAt: '2026-12-03T09:40:00Z',
          note: 'Added first failing commit SHA and guardrails',
          body: `# Nightly CI Failure Triage\n\n1. Inspect failed GitHub Actions workflows on \`arolariu/software-factory\` (\`main\`) over the last 24h.\n2. Cluster failures by test suite and error signature; skip any test marked flaky.\n3. For each new failure cluster, stage a **Draft work item** with:\n   - Exact repro command (\`npm test -- <file>\`)\n   - First failing commit SHA and diff summary\n\n## Guardrails\n- Never push branches, open PRs, or post comments directly.`,
        },
        {
          version: 4,
          savedAt: '2026-12-08T14:12:00Z',
          note: 'Tightened flake dedup and required AGENTS.md owner module',
          body: `# Nightly CI Failure Triage\n\n1. Inspect failed GitHub Actions workflows on \`arolariu/software-factory\` (\`main\`) over the last 24h.\n2. Cluster failures by test suite and error signature; skip flaky tests linked to an open \`flaky-ci\` issue.\n3. For each new failure cluster, stage a **Draft work item** with:\n   - Exact repro command (\`npm test -- <file>\`)\n   - First failing commit SHA and diff summary\n   - Suggested owner module from \`AGENTS.md\`\n\n## Guardrails\n- Never push branches, open PRs, or post comments directly.\n- Record partial coverage if runner or API limits fail.`,
        },
      ],
      executions: [
        { number: 5, startedAt: '2026-11-26T07:30:00Z', durationSec: 74, credits: 1.1, version: 1, outcome: 'succeeded', summary: 'All 12 main workflows green. No drafts staged.' },
        { number: 6, startedAt: '2026-11-27T07:30:00Z', durationSec: 91, credits: 1.4, version: 1, outcome: 'succeeded', summary: '1 known flake skipped (#41). No new issues.' },
        { number: 7, startedAt: '2026-11-28T07:30:00Z', durationSec: 86, credits: 1.3, version: 2, outcome: 'succeeded', summary: 'Staged 1 draft issue (published by owner).' },
        { number: 8, startedAt: '2026-12-01T07:30:00Z', durationSec: 19, credits: 0, version: 2, outcome: 'failed', summary: 'BYOC runner win-dev-01 was offline at scheduled fire.', errorDetail: 'Runner heartbeat missed for 14m; no session started and 0 credits billed.' },
        { number: 9, startedAt: '2026-12-02T07:30:00Z', durationSec: 98, credits: 1.5, version: 2, outcome: 'succeeded', summary: 'All workflows green after runner reconnect.' },
        { number: 10, startedAt: '2026-12-03T07:30:00Z', durationSec: 81, credits: 1.2, version: 3, outcome: 'succeeded', summary: 'All 14 workflows green. No drafts staged.' },
        { number: 11, startedAt: '2026-12-04T07:30:00Z', durationSec: 118, credits: 1.9, version: 3, outcome: 'succeeded', summary: 'Staged 1 draft issue for SQLite busy-timeout test (published).' },
        { number: 12, startedAt: '2026-12-05T07:30:00Z', durationSec: 79, credits: 1.2, version: 3, outcome: 'succeeded', summary: 'All workflows green.' },
        { number: 13, startedAt: '2026-12-08T07:30:00Z', durationSec: 92, credits: 1.4, version: 4, outcome: 'succeeded', summary: '2 flakes deduplicated against #58; no new root causes.' },
        {
          number: 14,
          startedAt: '2026-12-09T07:30:00Z',
          durationSec: 108,
          credits: 1.6,
          version: 4,
          outcome: 'needs_decision',
          summary: 'Staged 2 draft work items from Playwright timeout clusters on main.',
          drafts: [
            {
              id: 'draft-14-a',
              kind: 'issue',
              title: 'Playwright AppShell.e2e times out waiting for scope picker after 30s',
              summary: 'Failed in 3 of last 5 main builds after commit 9a1f20c. Repro: npx playwright test src/web/AppShell.e2e.test.ts. Owner module: src/web/shell.',
              repository: 'arolariu/software-factory',
              status: 'pending',
            },
            {
              id: 'draft-14-b',
              kind: 'issue',
              title: 'BYOC heartbeat mock leaks timer across vitest worker reuse',
              summary: 'Observed twice on Windows runner after commit 4e8b11d. Repro: npx vitest run src/server/runs/scheduler.test.ts. Owner module: src/server/runs.',
              repository: 'arolariu/software-factory',
              status: 'pending',
            },
          ],
        },
      ],
    },
    {
      id: 'job-pr-digest',
      name: 'daily-pr-digest',
      description: 'Cross-repository digest of open PRs waiting on review, held CI, and daily credit burn.',
      status: 'active',
      cron: '0 8 * * *',
      timezone: 'UTC',
      targetRepo: 'Factory-wide (all repositories)',
      targetBranch: 'main',
      model: 'claude-haiku-4.5',
      reasoningEffort: 'low',
      runtime: 'factory_managed',
      skills: [],
      mcpServers: [],
      outputPolicy: 'report_only',
      versions: [
        { version: 1, savedAt: '2026-11-20T08:15:00Z', note: 'Initial digest prompt', body: starterTemplates[2]!.instructions },
        { version: 2, savedAt: '2026-12-01T10:00:00Z', note: 'Added credit burn summary line', body: `${starterTemplates[2]!.instructions}\n5. Highlight any single run over 5 credits.` },
        { version: 3, savedAt: '2026-12-06T09:12:00Z', note: 'Grouped PRs by repository', body: `${starterTemplates[2]!.instructions}\n5. Group pull requests by repository and highlight runs over 5 credits.` },
      ],
      executions: [
        { number: 12, startedAt: '2026-12-04T08:00:00Z', durationSec: 38, credits: 0.4, version: 2, outcome: 'succeeded', summary: '3 open PRs summarized across 3 repos; 0 held checks.' },
        { number: 13, startedAt: '2026-12-05T08:00:00Z', durationSec: 41, credits: 0.4, version: 2, outcome: 'succeeded', summary: '4 open PRs summarized; 1 waiting on reviewer.' },
        { number: 14, startedAt: '2026-12-06T08:00:00Z', durationSec: 36, credits: 0.3, version: 3, outcome: 'succeeded', summary: '2 open PRs summarized; 14.2 credits spent in last 7d.' },
        { number: 15, startedAt: '2026-12-07T08:00:00Z', durationSec: 39, credits: 0.4, version: 3, outcome: 'succeeded', summary: '2 open PRs summarized; all checks passing.' },
        { number: 16, startedAt: '2026-12-08T08:00:00Z', durationSec: 44, credits: 0.5, version: 3, outcome: 'succeeded', summary: '5 open PRs summarized; 1 conflict flagged.' },
        { number: 17, startedAt: '2026-12-09T08:00:00Z', durationSec: 42, credits: null, version: 3, outcome: 'running', summary: 'Reading open pull requests across 3 connected repositories…' },
      ],
    },
    {
      id: 'job-dep-audit',
      name: 'weekly-dep-audit',
      description: 'Weekly lockfile CVE scan with pinned-version compliance checks.',
      status: 'active',
      cron: '0 9 * * 1',
      timezone: 'UTC',
      targetRepo: 'arolariu/software-factory',
      targetBranch: 'main',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      runtime: 'byoc',
      skills: ['dependency-audit'],
      mcpServers: ['github-mcp'],
      outputPolicy: 'draft_pr',
      versions: [
        { version: 1, savedAt: '2026-11-18T11:00:00Z', note: 'Created from Weekly Dependency Audit template', body: starterTemplates[1]!.instructions },
        { version: 2, savedAt: '2026-12-02T15:30:00Z', note: 'Added Cargo.lock verification', body: `${starterTemplates[1]!.instructions}\n5. Verify \`cargo test --locked\` in \`src-byoc\` before staging any PR.` },
      ],
      executions: [
        { number: 1, startedAt: '2026-11-18T09:00:00Z', durationSec: 164, credits: 2.9, version: 1, outcome: 'succeeded', summary: '0 high/critical CVEs found.' },
        { number: 2, startedAt: '2026-11-25T09:00:00Z', durationSec: 182, credits: 3.3, version: 1, outcome: 'succeeded', summary: '1 moderate advisory noted in report; no PR required.' },
        { number: 3, startedAt: '2026-12-02T09:00:00Z', durationSec: 171, credits: 3.1, version: 2, outcome: 'succeeded', summary: 'All npm and Cargo pins verified clean.' },
        { number: 4, startedAt: '2026-12-09T09:00:00Z', durationSec: 168, credits: 3.0, version: 2, outcome: 'succeeded', summary: 'Clean audit across 412 npm and 84 Cargo crates.' },
      ],
    },
    {
      id: 'job-docs-drift',
      name: 'docs-drift-check',
      description: 'Verify GLOSSARY.md and architecture docs stay aligned after main merges.',
      status: 'active',
      cron: '0 14 * * 3',
      timezone: 'UTC',
      targetRepo: 'arolariu/software-factory',
      targetBranch: 'main',
      model: 'claude-sonnet-4.6',
      reasoningEffort: 'medium',
      runtime: 'byoc',
      skills: ['adr-review'],
      mcpServers: ['github-mcp'],
      outputPolicy: 'draft_issues',
      versions: [
        { version: 1, savedAt: '2026-11-21T14:00:00Z', note: 'Initial docs drift check', body: starterTemplates[3]!.instructions },
        { version: 2, savedAt: '2026-12-01T16:20:00Z', note: 'Include Mermaid diagram checks', body: `${starterTemplates[3]!.instructions}\n4. Verify Mermaid diagrams under \`docs/architecture/diagrams/\` match current module names.` },
      ],
      executions: [
        { number: 1, startedAt: '2026-11-19T14:00:00Z', durationSec: 88, credits: 1.3, version: 1, outcome: 'succeeded', summary: 'No drift detected across 9 merged PRs.' },
        { number: 2, startedAt: '2026-11-26T14:00:00Z', durationSec: 94, credits: 1.4, version: 1, outcome: 'succeeded', summary: '1 glossary addition drafted and published.' },
        { number: 3, startedAt: '2026-12-03T14:00:00Z', durationSec: 11, credits: 0, version: 2, outcome: 'failed', summary: 'BYOC runner win-dev-01 was offline.', errorDetail: 'Could not open iroh channel to paired runner win-dev-01. Reconnect runner or switch runtime.' },
      ],
    },
    {
      id: 'job-stale-branches',
      name: 'stale-branch-sweep',
      description: 'Weekly checklist of merged branches older than 30 days.',
      status: 'paused',
      cron: '0 16 * * 5',
      timezone: 'UTC',
      targetRepo: 'arolariu/payments-api',
      targetBranch: 'main',
      model: 'claude-sonnet-4.6',
      reasoningEffort: 'low',
      runtime: 'byoc',
      skills: ['branch-hygiene'],
      mcpServers: ['github-mcp'],
      outputPolicy: 'report_only',
      versions: [
        { version: 1, savedAt: '2026-11-15T10:10:00Z', note: 'Created from Stale Branch Hygiene template', body: starterTemplates[4]!.instructions },
      ],
      executions: [
        { number: 1, startedAt: '2026-11-21T16:00:00Z', durationSec: 34, credits: 0.4, version: 1, outcome: 'succeeded', summary: 'Found 6 merged branches older than 30 days.' },
        { number: 2, startedAt: '2026-11-28T16:00:00Z', durationSec: 31, credits: 0.4, version: 1, outcome: 'succeeded', summary: 'Found 2 remaining stale branches.' },
      ],
    },
  ];
}

export function loadJobsState(): ScheduledJob[] {
  try {
    const raw = localStorage.getItem(JOBS_STORAGE_KEY);
    if (!raw) return createInitialJobs();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed as ScheduledJob[];
  } catch {
    // Fall back to seeded state when storage is unavailable.
  }
  return createInitialJobs();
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

export function createJobFromTemplate(
  template: JobTemplate,
  existingNames: readonly string[],
  defaultRepo = 'arolariu/software-factory',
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
    targetRepo: template.runtime === 'factory_managed' ? 'Factory-wide (all repositories)' : defaultRepo,
    targetBranch: 'main',
    model: template.model,
    reasoningEffort: template.reasoningEffort,
    runtime: template.runtime,
    skills: [...template.skills],
    mcpServers: [...template.mcpServers],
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
