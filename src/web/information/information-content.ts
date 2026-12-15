import { runtimeInformation, type InformationRuntimeId } from './runtime-information.js';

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

function runtimeFields(id: InformationRuntimeId): InformationField[] {
  const runtime = runtimeInformation[id];
  return [
    { label: 'Compute', value: runtime.computeLocation },
    { label: 'Best fit', value: runtime.recommendedUse },
    { label: 'Sessions', value: runtime.sessionModel },
    { label: 'Start', value: runtime.sessionCreation },
    { label: 'Output', value: runtime.pullRequestOutput },
  ];
}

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
    title: 'You control the change. GitHub keeps the record.',
    summary: 'Software Factory is a self-hosted portal for one owner. Draft and triage issues, supervise Copilot and inspect the resulting pull requests without leaving the portal.',
    fields: [
      { label: 'Purpose', value: 'Turn an open GitHub issue into a reviewed pull request.' },
      { label: 'Owner', value: 'You start runs, approve plans and decide whether to merge.' },
      { label: 'Platform', value: 'Managed setup connects to GitHub.com.' },
      { label: 'History', value: 'Track progress in Runs and compare usage and costs in Insights.' },
    ],
    evidence: [
      'Closing the browser does not stop the factory.',
      'Connecting a writable repository can create an artifact branch.',
      'Anyone with repository read access can see its artifacts.',
    ],
    runtime: null,
    stage: null,
  },
  scope: {
    id: 'scope',
    section: 'factory',
    label: 'Work item',
    title: 'Start with one open GitHub issue.',
    summary: 'Choose an issue in a connected GitHub.com repository, or draft and publish a new one. Starting a run is separate from publishing the issue.',
    fields: [
      { label: 'Draft', value: 'A tool-less local session calls Copilot. The factory can supply repository documentation.' },
      { label: 'Publish', value: 'Review the suggested text before creating the issue.' },
      { label: 'Start', value: 'Choose an available runtime and confirm the run.' },
      { label: 'Availability', value: 'Check repository access, Copilot and the requirements for that runtime.' },
    ],
    evidence: [
      'Uploading screenshots can write to the artifact branch before you publish.',
      'A draft suggestion does not create an issue.',
      'If starting the run fails, the published issue still exists.',
    ],
    runtime: null,
    stage: 'scope',
  },
  destination: {
    id: 'destination',
    section: 'factory',
    label: 'Pull request',
    title: 'You decide when to merge.',
    summary: 'Both available runtimes use one branch and one draft pull request on GitHub. Inspect the plan, changes, review findings and checks before you merge.',
    fields: [
      { label: 'Plan', value: 'Approve a specific revision before implementation.' },
      { label: 'Review', value: 'Check the latest commit and any unresolved findings.' },
      { label: 'Merge', value: 'Confirm the merge in the portal or on GitHub.' },
      { label: 'Protection', value: 'GitHub permissions and branch rules still apply.' },
    ],
    evidence: [
      'The factory never merges automatically.',
      'A run ready for review can still have a draft pull request.',
      'The portal checks that the pull request head matches the commit you confirmed.',
    ],
    runtime: null,
    stage: 'deliver',
  },
  'runtime-contract': {
    id: 'runtime-contract',
    section: 'runtimes',
    label: 'Runtime junction',
    title: 'Two runtimes can work on GitHub issues.',
    summary: 'Choose GitHub-managed for the cloud agent or factory-managed for local Copilot SDK sessions. The BYOC route shows a proposed workflow, not a third launch option.',
    fields: [
      { label: 'GitHub-managed', value: 'GitHub-hosted cloud agent and a GitHub-only workflow.' },
      { label: 'Factory-managed', value: 'Multi-phase local Copilot SDK sessions on the factory host.' },
      { label: 'BYOC', value: 'Pair a runner, authorize Copilot and check status. Execution is not available.' },
      { label: 'Access', value: 'Both issue-run modes need a linked Copilot account and repository permissions.' },
    ],
    evidence: [
      'A run never switches runtimes automatically.',
      'Configure run shows the choices available for the selected issue.',
      'Both modes wait for plan approval and leave the merge to you.',
    ],
    runtime: null,
    stage: null,
  },
  'github-managed': {
    id: 'github-managed',
    section: 'runtimes',
    label: 'GitHub-managed',
    title: 'GitHub-managed runs in the cloud.',
    summary: 'GitHub’s Copilot cloud agent works in the repository. The factory follows the draft pull request from the plan commit through review.',
    fields: runtimeFields('github'),
    evidence: [
      'The plan is a commit on the draft pull request.',
      'Implementation begins after owner approval.',
      'Mention review can lead to native Copilot code review and bounded fixes.',
      runtimeInformation.github.customizations,
    ],
    runtime: 'github',
    stage: null,
  },
  'factory-managed': {
    id: 'factory-managed',
    section: 'runtimes',
    label: 'Factory-managed',
    title: 'Factory-managed runs on your host.',
    summary: 'Local Copilot SDK sessions plan, implement and review the change. The factory handles Git pushes, pull requests and conflict resolution. Model calls still go to Copilot.',
    fields: runtimeFields('factory'),
    evidence: [
      'Only use this mode with code you trust to run on the factory host.',
      'The host needs Git 2.38 or newer.',
      'These sessions do not use @copilot mentions or the Agent Tasks API.',
      runtimeInformation.factory.customizations,
    ],
    runtime: 'factory',
    stage: null,
  },
  byoc: {
    id: 'byoc',
    section: 'runtimes',
    label: 'BYOC',
    title: 'You can pair a BYOC runner, but not start a run on it.',
    summary: 'Use Runners to pair a machine, authorize Copilot and check its connection. The BYOC stages on the map describe the proposed design.',
    fields: runtimeFields('byoc'),
    evidence: [
      'An online runner cannot execute issue runs or scheduled jobs.',
      runtimeInformation.byoc.communication,
      runtimeInformation.byoc.customizations,
    ],
    runtime: 'byoc',
    stage: null,
  },
  'production-path': {
    id: 'production-path',
    section: 'path',
    label: 'Production path',
    title: 'Follow an issue from scope to delivery.',
    summary: 'The two available modes share the same five stages. Select a station for details. The BYOC stages show proposed behavior only.',
    fields: [
      { label: 'Scope', value: 'One work item, repository and runtime.' },
      { label: 'Plan', value: 'Approve a revision, request changes or reject the plan.' },
      { label: 'Implement', value: 'Agent sessions work inside the selected boundary.' },
      { label: 'Review and deliver', value: 'Inspect findings, checks and any remaining conflicts before merging.' },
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
    title: 'The cloud agent implements the approved plan.',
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
      { label: 'Next review', value: 'Native Copilot code review for a clean first verdict.' },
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
    label: 'Factory plan',
    title: 'Factory-managed plans locally on a draft pull request.',
    summary: 'A local Copilot SDK planner session writes plan.md and adr.md in the run workspace. The factory commits, pushes and opens a draft pull request for owner approval before implementation begins.',
    fields: [
      { label: 'Planner', value: 'One local Copilot SDK session on the factory host.' },
      { label: 'Evidence', value: 'Plan files committed and pushed by the factory to a draft pull request.' },
      { label: 'Owner decision', value: 'Approve the revision, request changes or reject.' },
      { label: 'Limit', value: 'Up to 3 plan revisions; zero @copilot or Agent Tasks API calls.' },
    ],
    evidence: [
      'Approval binds the exact plan revision before implementation starts.',
      'The factory owns git commit, push and draft pull-request creation.',
      'Unlike issue drafting, run planning uses a Git workspace.',
    ],
    runtime: 'factory',
    stage: 'plan',
  },
  'factory-implement': {
    id: 'factory-implement',
    section: 'path',
    label: 'Factory implementation',
    title: 'Local Copilot SDK sessions implement each approved piece.',
    summary: 'The implementer works in a dedicated Git workspace with file and shell tools. The factory checks protected paths, commits and pushes to the same pull request.',
    fields: [
      { label: 'Session', value: 'Local Copilot SDK implementer per piece.' },
      { label: 'Tools', value: 'File tools and workspace-scoped shell tools.' },
      { label: 'Check', value: 'Protected-path diff guard before commit and push.' },
      { label: 'Publish', value: 'Factory-owned git push to the run pull request; zero @copilot or Agent Tasks API.' },
    ],
    evidence: [
      'The workspace is not an operating system sandbox.',
      'Workspace checks guard .git and .github/workflows.',
      'The factory supplies a bundled role package, not your saved skills, plugins or MCP tools.',
    ],
    runtime: 'factory',
    stage: 'implement',
  },
  'factory-review': {
    id: 'factory-review',
    section: 'path',
    label: 'Factory review & merge',
    title: 'Local review, conflict resolution and owner merge.',
    summary: 'A local Copilot SDK reviewer inspects each piece with bounded fix rounds, followed by automatic conflict resolution when needed. The owner merges the pull request in the portal or on GitHub.',
    fields: [
      { label: 'Review', value: 'Local Copilot SDK reviewer with up to 2 bounded fix passes.' },
      { label: 'Conflicts', value: 'Local conflict-resolution session with optional owner retry guidance.' },
      { label: 'Customizations', value: runtimeInformation.factory.customizations },
      { label: 'Merge', value: 'Explicit owner merge in the portal or on GitHub.' },
    ],
    evidence: [
      'Review findings and conflict-resolution attempts stay durable on the run.',
      'Ready means the platform pull request is inspectable, never automatically merged.',
      'Zero @copilot mentions or GitHub Agent Tasks API calls.',
    ],
    runtime: 'factory',
    stage: 'review',
  },
  'byoc-plan': {
    id: 'byoc-plan',
    section: 'path',
    label: 'BYOC plan',
    title: 'Proposed BYOC planning',
    summary: 'In the proposed workflow, a planner on the paired runner would split the issue into pieces for you to approve. Runner pairing does not enable this stage.',
    fields: [
      { label: 'Planner', value: 'One Copilot session in the run’s paired runner.' },
      { label: 'Pieces', value: '1 to 6 approved units of work.' },
      { label: 'Dependencies', value: 'Piece order and blocked relationships.' },
      { label: 'Revision limit', value: 'Up to 3 plan revisions.' },
    ],
    evidence: [
      'BYOC planning is not available.',
      'Approval would bind the plan revision and its dependencies.',
      'The factory would file each approved piece separately.',
    ],
    runtime: 'byoc',
    stage: 'plan',
  },
  'byoc-implement': {
    id: 'byoc-implement',
    section: 'path',
    label: 'BYOC implementation',
    title: 'Proposed BYOC implementation',
    summary: 'The proposed runner would start a session container for each approved piece as capacity allows. Saving a loadout does not deliver it to a session.',
    fields: [
      { label: 'Session', value: 'One isolated implementer per piece.' },
      { label: 'Capacity', value: 'Runner capacity and the account session limit.' },
      { label: 'Push', value: 'One branch per piece.' },
      { label: 'Output', value: 'One draft pull request per approved piece.' },
    ],
    evidence: [
      'BYOC implementation is not available.',
      'Each session would get a pinned loadout.',
      'A separate factory MCP gateway would handle tool calls.',
    ],
    runtime: 'byoc',
    stage: 'implement',
  },
  'byoc-review': {
    id: 'byoc-review',
    section: 'path',
    label: 'BYOC review',
    title: 'Proposed BYOC review',
    summary: 'A reviewer would inspect each piece at a specific pull-request head. After fixes, the next review would refer to the new head.',
    fields: [
      { label: 'Reviewer', value: 'One review session per pull-request head.' },
      { label: 'Fix rounds', value: 'Up to 2 bounded rounds.' },
      { label: 'Piece link', value: 'A separate review for each approved piece.' },
      { label: 'Result', value: 'Ready for the owner and team, not automatically merged.' },
    ],
    evidence: [
      'BYOC review is not available.',
      'The proposal keeps review findings with each piece.',
      'You would decide when to merge each pull request.',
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
  { id: 'runtime-byoc', kind: 'runtime', label: 'BYOC (planned)', accessibleLabel: 'Open BYOC runtime information (execution planned)', recordId: 'byoc', section: 'runtimes', runtime: 'byoc', lanePosition: 0 },
  { id: 'github-plan', kind: 'stage', label: 'Plan on draft PR', accessibleLabel: 'Open the GitHub-managed plan stage', recordId: 'github-plan', section: 'path', runtime: 'github', lanePosition: 0 },
  { id: 'github-implement', kind: 'stage', label: 'Cloud agent implements', accessibleLabel: 'Open the GitHub-managed implementation stage', recordId: 'github-implement', section: 'path', runtime: 'github', lanePosition: 1 },
  { id: 'github-review', kind: 'stage', label: 'Review and fix', accessibleLabel: 'Open the GitHub-managed review stage', recordId: 'github-review', section: 'path', runtime: 'github', lanePosition: 2 },
  { id: 'factory-direct', kind: 'stage', label: 'Local SDK plan', accessibleLabel: 'Open the Factory-managed plan stage', recordId: 'factory-direct', section: 'path', runtime: 'factory', lanePosition: 0 },
  { id: 'factory-implement', kind: 'stage', label: 'Local SDK implement', accessibleLabel: 'Open the Factory-managed implementation stage', recordId: 'factory-implement', section: 'path', runtime: 'factory', lanePosition: 1 },
  { id: 'factory-review', kind: 'stage', label: 'Review & resolve', accessibleLabel: 'Open the Factory-managed review stage', recordId: 'factory-review', section: 'path', runtime: 'factory', lanePosition: 2 },
  { id: 'byoc-plan', kind: 'stage', label: 'Planner and pieces', accessibleLabel: 'Open the BYOC plan stage', recordId: 'byoc-plan', section: 'path', runtime: 'byoc', lanePosition: 0 },
  { id: 'byoc-implement', kind: 'stage', label: 'Implementers', accessibleLabel: 'Open the BYOC implementation stage', recordId: 'byoc-implement', section: 'path', runtime: 'byoc', lanePosition: 1 },
  { id: 'byoc-review', kind: 'stage', label: 'Reviewer and PRs', accessibleLabel: 'Open the BYOC review stage', recordId: 'byoc-review', section: 'path', runtime: 'byoc', lanePosition: 2 },
  { id: 'pull-request', kind: 'destination', label: 'Pull request', accessibleLabel: 'Open the pull-request destination record', recordId: 'destination', section: 'factory', runtime: null, lanePosition: null },
];
