import type { InformationRuntimeId } from './runtime-information.js';

export type InformationSectionId = 'factory' | 'runtimes' | 'path';

export type InformationRecordId =
  | 'factory'
  | 'scope'
  | 'destination'
  | 'runtime-contract'
  | 'github-managed'
  | 'factory-managed'
  | 'byoc'
  | 'production-path'
  | 'github-plan'
  | 'github-implement'
  | 'github-review'
  | 'factory-direct'
  | 'factory-implement'
  | 'factory-review'
  | 'byoc-plan'
  | 'byoc-implement'
  | 'byoc-review';

export interface InformationField {
  label: string;
  value: string;
}

export interface InformationRecord {
  id: InformationRecordId;
  section: InformationSectionId;
  label: string;
  title: string;
  summary: string;
  fields: readonly InformationField[];
  evidence: readonly string[];
  runtime: InformationRuntimeId | null;
  stage: 'scope' | 'plan' | 'implement' | 'review' | 'deliver' | null;
}

export interface InformationSection {
  id: InformationSectionId;
  label: string;
  context: string;
  defaultRecord: InformationRecordId;
}

export type InformationMapNodeKind = 'origin' | 'junction' | 'runtime' | 'stage' | 'destination';

export interface InformationMapNode {
  id: string;
  kind: InformationMapNodeKind;
  label: string;
  accessibleLabel: string;
  recordId: InformationRecordId;
  section: InformationSectionId;
  runtime: InformationRuntimeId | null;
  lanePosition: 0 | 1 | 2 | null;
}

export const informationRecordIds = [
  'factory',
  'scope',
  'destination',
  'runtime-contract',
  'github-managed',
  'factory-managed',
  'byoc',
  'production-path',
  'github-plan',
  'github-implement',
  'github-review',
  'factory-direct',
  'factory-implement',
  'factory-review',
  'byoc-plan',
  'byoc-implement',
  'byoc-review',
] as const satisfies readonly InformationRecordId[];

export const informationSections: readonly InformationSection[] = [
  {
    id: 'factory',
    label: 'The factory',
    context: 'Purpose, ownership and boundaries',
    defaultRecord: 'factory',
  },
  {
    id: 'runtimes',
    label: 'The runtimes',
    context: 'Compute, fit and capability',
    defaultRecord: 'runtime-contract',
  },
  {
    id: 'path',
    label: 'Production path',
    context: 'Stages, handoffs and evidence',
    defaultRecord: 'production-path',
  },
];

export const informationRecords: Readonly<Record<InformationRecordId, InformationRecord>> = {
  factory: {
    id: 'factory',
    section: 'factory',
    label: 'The factory',
    title: 'The factory is a control room, not another runtime.',
    summary: 'Software Factory is a self-hosted portal for one owner. It connects repositories, helps draft work, coordinates Copilot runs and keeps the resulting decisions and pull-request evidence visible while the source platforms remain authoritative.',
    fields: [
      { label: 'Purpose', value: 'Move one scoped work item to a pull request the owner and team can inspect.' },
      { label: 'Owner', value: 'One person starts, approves, answers, steers, recovers and stops consequential work.' },
      { label: 'Platforms', value: 'GitHub and Azure DevOps keep work items, pull requests, reviews and merges.' },
      { label: 'Boundary', value: 'It is not a Git host, CI system, editor, tenant service or agent runtime of its own.' },
    ],
    evidence: [
      'Every external write begins with owner intent.',
      'Run events are persisted before the portal is notified.',
      'Prompts, transcripts, tokens and MCP secrets do not enter events.',
      'The owner remains responsible for the final platform decision.',
    ],
    runtime: null,
    stage: null,
  },
  scope: {
    id: 'scope',
    section: 'factory',
    label: 'Work item',
    title: 'The work item fixes the entry contract.',
    summary: 'One run resolves one selected work item on one runtime. The owner binds the repository, intended change and runtime before any agent session starts.',
    fields: [
      { label: 'Input', value: 'One work item from a connected GitHub or Azure DevOps repository.' },
      { label: 'Start', value: 'An explicit owner operation persists and starts the run.' },
      { label: 'Runtime', value: 'Chosen once for the run; no automatic fallback changes the route.' },
      { label: 'Availability', value: 'Unavailable routes show a reason and a fix instead of hidden transfer.' },
    ],
    evidence: [
      'The selected work item and repository reference travel with the run.',
      'The runtime binding is part of the durable run model.',
      'Drafting alone creates no repository write.',
      'Needs you exposes the next owner handoff.',
    ],
    runtime: null,
    stage: 'scope',
  },
  destination: {
    id: 'destination',
    section: 'factory',
    label: 'Pull request',
    title: 'The pull request returns the work to the source platform.',
    summary: 'The factory coordinates and records the run, but GitHub or Azure DevOps remains the authoritative destination. GitHub-managed pull requests can be inspected and merged in the portal or on GitHub; other runtimes return the pull request to the connected source platform.',
    fields: [
      { label: 'GitHub-managed', value: 'One pull request per run, from plan through review.' },
      { label: 'Factory-managed', value: 'One pull request per local-session run.' },
      { label: 'BYOC', value: 'One draft pull request per approved piece.' },
      { label: 'Merge', value: 'GitHub-managed in the portal or on GitHub; Factory-managed and BYOC on the connected source platform.' },
    ],
    evidence: [
      'Ready means reviewable, not merged.',
      'Platform pull-request references remain attached to the run.',
      'Review and readiness evidence returns without prompts or transcripts.',
      'The team decides when and how to merge.',
    ],
    runtime: null,
    stage: 'deliver',
  },
  'runtime-contract': {
    id: 'runtime-contract',
    section: 'runtimes',
    label: 'Runtime junction',
    title: 'Three runtimes share one contract.',
    summary: 'The runtime decides where the agent loop runs, how sessions are shaped and which capabilities exist. Availability, lifecycle operations and normalized events still flow through one run model.',
    fields: [
      { label: 'GitHub-managed', value: 'GitHub-hosted cloud agent and a GitHub-only workflow.' },
      { label: 'Factory-managed', value: 'One local Copilot SDK session on the factory host.' },
      { label: 'BYOC', value: 'Session containers on a paired owner runner.' },
      { label: 'Contract', value: 'Capabilities, availability, lifecycle operations and normalized evidence.' },
    ],
    evidence: [
      'The runtime is chosen once for the whole run.',
      'The portal derives controls from capabilities, not runtime names.',
      'No unavailable route silently falls through to another adapter.',
      'Needs you and recovery remain consistent across adapters.',
    ],
    runtime: null,
    stage: null,
  },
  'github-managed': {
    id: 'github-managed',
    section: 'runtimes',
    label: 'GitHub-managed',
    title: 'GitHub-managed keeps the route on GitHub.',
    summary: 'GitHub’s Copilot cloud agent performs the work on GitHub-hosted compute. The factory starts and steers the task through GitHub APIs and tracks one draft pull request from plan through review.',
    fields: [
      { label: 'Compute', value: 'GitHub-hosted compute.' },
      { label: 'Best fit', value: 'GitHub work the cloud agent can own end to end.' },
      { label: 'Session model', value: 'A cloud-agent workflow on one draft pull request.' },
      { label: 'Session creation', value: 'Uses @copilot and the GitHub API to schedule Copilot agentic sessions.' },
      { label: 'Output', value: 'One pull request per run.' },
    ],
    evidence: [
      'The plan is a commit on the draft pull request.',
      'Implementation begins after owner approval.',
      'Mention review can lead to native Copilot code review and bounded fixes.',
      'Factory-managed skills and MCP tools are not attached.',
    ],
    runtime: 'github',
    stage: null,
  },
  'factory-managed': {
    id: 'factory-managed',
    section: 'runtimes',
    label: 'Factory-managed',
    title: 'Factory-managed is the simple local route.',
    summary: 'A thin Copilot SDK wrapper runs one local session on the Software Factory host. It is recommended for small, well-described work and handles all offline drafting.',
    fields: [
      { label: 'Compute', value: 'The Software Factory host.' },
      { label: 'Best fit', value: 'Small repository changes and all work-item drafting.' },
      { label: 'Session model', value: 'One local Copilot session with file tools.' },
      { label: 'Session creation', value: 'Creates Copilot agentic sessions with the Copilot SDK on that host platform.' },
      { label: 'Output', value: 'One pull request per run.' },
    ],
    evidence: [
      'There is no separate plan phase.',
      'Task sessions use file tools, not a shell.',
      'The owner reviews the pull request.',
      'Drafting sessions are offline and tool-less.',
    ],
    runtime: 'factory',
    stage: null,
  },
  byoc: {
    id: 'byoc',
    section: 'runtimes',
    label: 'BYOC',
    title: 'BYOC puts deeper work on owner compute.',
    summary: 'A paired Rust runner creates isolated session containers for a planner, implementers and reviewer. The factory coordinates leases, capacity, loadouts and the resulting platform evidence.',
    fields: [
      { label: 'Compute', value: 'A paired owner runner and its container engine.' },
      { label: 'Best fit', value: 'Larger or multi-part work and Azure DevOps.' },
      { label: 'Session model', value: 'Planner, implementers and reviewer.' },
      { label: 'Session creation', value: 'An installable Rust-based worker creates, hosts, maintains, and orchestrates Copilot sessions.' },
      { label: 'Output', value: 'One draft pull request per approved piece.' },
    ],
    evidence: [
      'Only BYOC receives factory-managed skills, plugins and MCP tools.',
      'One container and Copilot home isolate each session.',
      'MCP secrets stay in the factory vault.',
      'Sessions start as runner capacity and account limits allow.',
    ],
    runtime: 'byoc',
    stage: null,
  },
  'production-path': {
    id: 'production-path',
    section: 'path',
    label: 'Production path',
    title: 'Five stages keep the owner oriented.',
    summary: 'Scope, plan, implement, review and deliver form a shared reading path across all runtimes. The page only shows a stage where that runtime actually provides it.',
    fields: [
      { label: 'Scope', value: 'One work item, repository and runtime.' },
      { label: 'Plan', value: 'Owner approval where the runtime creates a plan.' },
      { label: 'Implement', value: 'Agent sessions work inside the selected boundary.' },
      { label: 'Review and deliver', value: 'Findings resolve before pull-request evidence is ready.' },
    ],
    evidence: [
      'Needs you names plans, questions, recovery and decisions.',
      'Events preserve normalized state without transcripts.',
      'Uncertain effects enter recovery instead of blind retry.',
      'The final merge remains an owner decision.',
    ],
    runtime: null,
    stage: null,
  },
  'github-plan': {
    id: 'github-plan',
    section: 'path',
    label: 'GitHub plan',
    title: 'GitHub-managed plans on a draft pull request.',
    summary: 'The cloud agent writes a plan commit to the run’s draft pull request. The owner approves that revision or asks for another before implementation begins.',
    fields: [
      { label: 'Evidence', value: 'Plan files committed on the draft pull request.' },
      { label: 'Owner decision', value: 'Approve the revision or request another.' },
      { label: 'Binding', value: 'The approved commit SHA.' },
      { label: 'Limit', value: 'Up to 3 plan revisions.' },
    ],
    evidence: [
      'The plan stays with the change.',
      'Approval is explicit and revision-specific.',
      'Implementation starts only after approval.',
    ],
    runtime: 'github',
    stage: 'plan',
  },
  'github-implement': {
    id: 'github-implement',
    section: 'path',
    label: 'GitHub implementation',
    title: 'The cloud agent implements the approved route.',
    summary: 'After owner approval, an @copilot mention asks the cloud agent to implement the approved plan in GitHub’s agent environment.',
    fields: [
      { label: 'Compute', value: 'GitHub-hosted agent environment.' },
      { label: 'Work item', value: 'The approved issue and plan commit.' },
      { label: 'Branch', value: 'The run’s draft pull-request branch.' },
      { label: 'Evidence', value: 'Commits, checks and pull-request state.' },
    ],
    evidence: [
      'The factory observes the agent task and pull request.',
      'Questions and workflow approval remain owner-visible.',
      'The route stays GitHub-managed for the whole run.',
    ],
    runtime: 'github',
    stage: 'implement',
  },
  'github-review': {
    id: 'github-review',
    section: 'path',
    label: 'GitHub review',
    title: 'GitHub review turns findings into bounded fixes.',
    summary: 'A clean mention-review verdict can schedule native Copilot code review once for that head. Actionable findings return through a bounded fix pass.',
    fields: [
      { label: 'First review', value: 'Copilot mention review on the pull request.' },
      { label: 'Fallback', value: 'Native Copilot code review for a clean first verdict.' },
      { label: 'Fix passes', value: 'Up to 2 review/fix rounds.' },
      { label: 'Result', value: 'Reviewable evidence, not an automatic merge.' },
    ],
    evidence: [
      'Actionable findings are reconciled with existing review topics.',
      'Each retry reconciles its effect instead of duplicating it.',
      'The owner decides unresolved material and merge timing.',
    ],
    runtime: 'github',
    stage: 'review',
  },
  'factory-direct': {
    id: 'factory-direct',
    section: 'path',
    label: 'Factory direct route',
    title: 'Factory-managed goes directly to implementation.',
    summary: 'Factory-managed has no separate plan stage. Once the owner starts a small, well-described task, one local session moves directly into the task workspace.',
    fields: [
      { label: 'Plan', value: 'No separate plan phase.' },
      { label: 'Entry', value: 'The owner’s scoped task description.' },
      { label: 'Session slot', value: 'One factory-managed task session per instance.' },
      { label: 'Boundary', value: 'A task workspace with file tools and permission checks.' },
    ],
    evidence: [
      'The absent stage is shown explicitly, not collapsed into planning.',
      'Other factory task sessions wait for the slot.',
      'Drafting sessions do not use this task-session slot.',
    ],
    runtime: 'factory',
    stage: 'implement',
  },
  'factory-implement': {
    id: 'factory-implement',
    section: 'path',
    label: 'Factory implementation',
    title: 'One local session changes the task workspace.',
    summary: 'A Copilot SDK session uses file tools inside one task workspace on the factory host. The factory checks the diff, commits, pushes and opens the pull request.',
    fields: [
      { label: 'Session', value: 'One local Copilot SDK session.' },
      { label: 'Tools', value: 'File tools only; no shell.' },
      { label: 'Check', value: 'Mechanical diff review before commit.' },
      { label: 'Publish', value: 'Factory push and pull-request creation.' },
    ],
    evidence: [
      'The workspace is isolated to the run.',
      'Changes outside the task root or into .github/workflows are rejected by the check.',
      'A session question becomes a Needs you item.',
    ],
    runtime: 'factory',
    stage: 'implement',
  },
  'factory-review': {
    id: 'factory-review',
    section: 'path',
    label: 'Factory owner review',
    title: 'The owner reviews a Factory-managed pull request.',
    summary: 'Factory-managed has no separate automated review phase. The owner receives the platform pull request after the local session and factory checks complete.',
    fields: [
      { label: 'Review', value: 'Performed by the owner on the source platform.' },
      { label: 'Automation', value: 'No separate factory review session.' },
      { label: 'Evidence', value: 'Diff, commit and pull-request reference.' },
      { label: 'Merge', value: 'Explicit owner action on the platform.' },
    ],
    evidence: [
      'The absence of automated review is visible.',
      'Ready means the platform pull request is inspectable.',
      'Unresolved material remains a person-owned decision.',
    ],
    runtime: 'factory',
    stage: 'review',
  },
  'byoc-plan': {
    id: 'byoc-plan',
    section: 'path',
    label: 'BYOC plan',
    title: 'A BYOC planner proposes approved pieces.',
    summary: 'A planner session creates one validated plan revision with 1 to 6 pieces, dependencies and acceptance checks. The owner approves or asks for another revision.',
    fields: [
      { label: 'Planner', value: 'One Copilot session in the run’s paired runner.' },
      { label: 'Pieces', value: '1 to 6 approved units of work.' },
      { label: 'Dependencies', value: 'Piece order and blocked relationships.' },
      { label: 'Revision limit', value: 'Up to 3 plan revisions.' },
    ],
    evidence: [
      'Approval binds the exact planner revision.',
      'Approved pieces are filed on the platform with dependencies.',
      'The plan is explicit owner evidence, not a transcript.',
    ],
    runtime: 'byoc',
    stage: 'plan',
  },
  'byoc-implement': {
    id: 'byoc-implement',
    section: 'path',
    label: 'BYOC implementation',
    title: 'One implementer works on each approved piece.',
    summary: 'The runner starts isolated implementer containers as capacity allows, with a pinned loadout and scoped access for the repository and selected MCP tools.',
    fields: [
      { label: 'Session', value: 'One isolated implementer per piece.' },
      { label: 'Capacity', value: 'Runner capacity and the account session limit.' },
      { label: 'Push', value: 'The runner pushes only the bound session branch.' },
      { label: 'Output', value: 'One draft pull request per approved piece.' },
    ],
    evidence: [
      'A session’s Copilot home carries the pinned loadout.',
      'MCP calls cross the runner link through the factory gateway.',
      'The session container contains no vault credentials.',
    ],
    runtime: 'byoc',
    stage: 'implement',
  },
  'byoc-review': {
    id: 'byoc-review',
    section: 'path',
    label: 'BYOC review',
    title: 'A reviewer checks each BYOC pull-request head.',
    summary: 'A reviewer session inspects one pull-request head. Findings trigger a bounded fix pass, and the next review binds to the new head.',
    fields: [
      { label: 'Reviewer', value: 'One review session per pull-request head.' },
      { label: 'Fix rounds', value: 'Up to 2 bounded rounds.' },
      { label: 'Piece link', value: 'The review remains attached to its approved piece.' },
      { label: 'Result', value: 'Ready for the owner and team, not automatically merged.' },
    ],
    evidence: [
      'Review outcomes and pull-request refs remain durable.',
      'A failed or uncertain stage exposes a named recovery path.',
      'The merge gate stays explicit on the platform.',
    ],
    runtime: 'byoc',
    stage: 'review',
  },
};

export const informationMapNodes: readonly InformationMapNode[] = [
  { id: 'work-item', kind: 'origin', label: 'Work item', accessibleLabel: 'Open the work item record', recordId: 'scope', section: 'factory', runtime: null, lanePosition: null },
  { id: 'runtime-junction', kind: 'junction', label: 'Runtime junction', accessibleLabel: 'Open the runtime contract', recordId: 'runtime-contract', section: 'runtimes', runtime: null, lanePosition: null },
  { id: 'runtime-github', kind: 'runtime', label: 'GitHub-managed', accessibleLabel: 'Open GitHub-managed runtime information', recordId: 'github-managed', section: 'runtimes', runtime: 'github', lanePosition: 0 },
  { id: 'runtime-factory', kind: 'runtime', label: 'Factory-managed', accessibleLabel: 'Open Factory-managed runtime information', recordId: 'factory-managed', section: 'runtimes', runtime: 'factory', lanePosition: 0 },
  { id: 'runtime-byoc', kind: 'runtime', label: 'BYOC', accessibleLabel: 'Open BYOC runtime information', recordId: 'byoc', section: 'runtimes', runtime: 'byoc', lanePosition: 0 },
  { id: 'github-plan', kind: 'stage', label: 'Plan on draft PR', accessibleLabel: 'Open the GitHub-managed plan stage', recordId: 'github-plan', section: 'path', runtime: 'github', lanePosition: 0 },
  { id: 'github-implement', kind: 'stage', label: 'Cloud agent implements', accessibleLabel: 'Open the GitHub-managed implementation stage', recordId: 'github-implement', section: 'path', runtime: 'github', lanePosition: 1 },
  { id: 'github-review', kind: 'stage', label: 'Review and fix', accessibleLabel: 'Open the GitHub-managed review stage', recordId: 'github-review', section: 'path', runtime: 'github', lanePosition: 2 },
  { id: 'factory-direct', kind: 'stage', label: 'No separate plan', accessibleLabel: 'Open the Factory-managed direct route', recordId: 'factory-direct', section: 'path', runtime: 'factory', lanePosition: 0 },
  { id: 'factory-implement', kind: 'stage', label: 'One local session', accessibleLabel: 'Open the Factory-managed implementation stage', recordId: 'factory-implement', section: 'path', runtime: 'factory', lanePosition: 1 },
  { id: 'factory-review', kind: 'stage', label: 'Owner review', accessibleLabel: 'Open the Factory-managed review stage', recordId: 'factory-review', section: 'path', runtime: 'factory', lanePosition: 2 },
  { id: 'byoc-plan', kind: 'stage', label: 'Planner and pieces', accessibleLabel: 'Open the BYOC plan stage', recordId: 'byoc-plan', section: 'path', runtime: 'byoc', lanePosition: 0 },
  { id: 'byoc-implement', kind: 'stage', label: 'Implementers', accessibleLabel: 'Open the BYOC implementation stage', recordId: 'byoc-implement', section: 'path', runtime: 'byoc', lanePosition: 1 },
  { id: 'byoc-review', kind: 'stage', label: 'Reviewer and PRs', accessibleLabel: 'Open the BYOC review stage', recordId: 'byoc-review', section: 'path', runtime: 'byoc', lanePosition: 2 },
  { id: 'pull-request', kind: 'destination', label: 'Pull request', accessibleLabel: 'Open the pull-request destination record', recordId: 'destination', section: 'factory', runtime: null, lanePosition: null },
];
