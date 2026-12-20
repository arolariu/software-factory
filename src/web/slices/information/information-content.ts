import { runtimeInformation, type InformationRuntimeId } from './runtime-information.js';

/** Top-level accordion section identifiers in the Information field report. */
export type InformationSectionId = 'factory' | 'runtimes' | 'path';

/** Identifier for every selectable station and section record in Information. */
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

/** Label/value fact entry rendered in the Field notes column of an Information record. */
export interface InformationField {
  label: string;
  value: string;
}

/** Complete read-only field-report record for one station or section in Information. */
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

/** Accordion section header metadata and default record target. */
export interface InformationSection {
  id: InformationSectionId;
  label: string;
  context: string;
  defaultRecord: InformationRecordId;
}

/** Visual station role on the RuntimeSwitchyard diagram. */
export type InformationMapNodeKind = 'origin' | 'junction' | 'runtime' | 'stage' | 'destination';

/** Interactive station button metadata rendered on the RuntimeSwitchyard route map. */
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

/** Ordered accordion sections in the Information report. */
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

/** Complete lookup dictionary of Information field-report records keyed by {@link InformationRecordId}. */
export const informationRecords: Readonly<Record<InformationRecordId, InformationRecord>> = {
  factory: {
    id: 'factory',
    section: 'factory',
    label: 'The factory',
    title: 'You control the change. Your repository keeps the record.',
    summary: 'Software Factory is a self-hosted portal for one owner. Draft and triage issues on GitHub.com or in Classic Git, supervise Copilot and review pull requests.',
    fields: [
      { label: 'Purpose', value: 'Turn an open issue into a reviewed pull request.' },
      { label: 'Owner', value: 'You start runs, approve plans and decide whether to merge.' },
      { label: 'Repository', value: 'In Settings › Connections, enter a GitHub.com URL or choose Classic Git for a repository on the factory host.' },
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
    title: 'Start with one open issue.',
    summary: 'Choose an issue on GitHub.com or in a trusted Classic Git repository on the factory host. Classic Git supports Factory-managed only. Publishing a new issue does not start a run.',
    fields: [
      { label: 'Draft', value: 'A tool-less local session calls Copilot. The factory can supply repository documentation.' },
      { label: 'Publish', value: 'Review the suggested text before creating the issue.' },
      { label: 'Start', value: 'Choose an available runtime and confirm the run.' },
      { label: 'Availability', value: 'Authorize Copilot separately for either repository type. Check repository access and runtime requirements.' },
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
    summary: 'All three runtimes use one branch and one draft pull request on GitHub.com. With Classic Git, review the local pull request in the portal. There are no hosted checks.',
    fields: [
      { label: 'Plan', value: 'Approve a specific revision before implementation.' },
      { label: 'Review', value: 'Inspect the latest commit, unresolved findings and any available checks.' },
      { label: 'Merge', value: 'Confirm a hosted merge in the portal or on GitHub. For Classic Git, review both branch tips before confirming a local merge.' },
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
    title: 'Three runtimes share one contract.',
    summary: 'For GitHub.com, choose the GitHub-managed cloud agent, Factory-managed local sessions or BYOC containers on a paired runner. Classic Git supports Factory-managed only.',
    fields: [
      { label: 'GitHub-managed', value: 'GitHub-hosted cloud agent and a GitHub-only workflow.' },
      { label: 'Factory-managed', value: 'Multi-phase local Copilot SDK sessions on the factory host.' },
      { label: 'BYOC', value: 'Hardened container sessions on a paired Rust runner over an encrypted iroh QUIC link.' },
      { label: 'Access', value: 'All three issue-run modes need a linked Copilot account and repository permissions; BYOC also requires Team runs set to all and an online runner.' },
    ],
    evidence: [
      'A run never switches runtimes automatically.',
      'Configure run shows the choices available for the selected issue.',
      'All three modes wait for plan approval and leave the merge to you.',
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
    summary: 'Local Copilot SDK sessions plan, implement and review changes. With Classic Git, each run uses a separate clone and creates a local pull request for review with no hosted checks.',
    fields: runtimeFields('factory'),
    evidence: [
      'Use only trusted repositories. Shell commands run on the factory host without a sandbox. Model calls still go to Copilot.',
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
    title: 'BYOC runs containers on your compute.',
    summary: 'A paired Rust runner executes Copilot SDK sessions in hardened containers over encrypted iroh QUIC, with pinned loadouts, live Activity and owner questions.',
    fields: runtimeFields('byoc'),
    evidence: [
      'Needs Team runs set to all, valid role loadouts and an online, Copilot-authorized runner with a working container engine.',
      'Pinned skills, plugins (/loadout, no hooks/LSP) and remote HTTPS MCP run live; local stdio MCP awaits sandbox proof.',
      'Scheduled jobs remain GitHub-managed or Factory-managed only.',
    ],
    runtime: 'byoc',
    stage: null,
  },
  'production-path': {
    id: 'production-path',
    section: 'path',
    label: 'Production path',
    title: 'Follow an issue from scope to delivery.',
    summary: 'All three runtimes share the same five stages. Select a station for details.',
    fields: [
      { label: 'Scope', value: 'One work item, repository and runtime.' },
      { label: 'Plan', value: 'Approve a revision, request changes or reject the plan.' },
      { label: 'Implement', value: 'Agent sessions work inside the selected boundary.' },
      { label: 'Review and deliver', value: 'Inspect findings, available checks and any remaining conflicts before merging.' },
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
    summary: 'A local Copilot SDK reviewer inspects each piece with bounded fix rounds, followed by automatic conflict resolution when needed. You review the pull request and decide whether to merge.',
    fields: [
      { label: 'Review', value: 'Local Copilot SDK reviewer with up to 2 bounded fix passes.' },
      { label: 'Conflicts', value: 'Local conflict-resolution session with optional owner retry guidance.' },
      { label: 'Customizations', value: runtimeInformation.factory.customizations },
      { label: 'Merge', value: 'Confirm a hosted merge in the portal or on GitHub. For Classic Git, switch all worktrees off the target branch before merging in the portal.' },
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
    title: 'The BYOC runner prepares and pushes the plan.',
    summary: 'A planner container writes plan.md and adr.md with your pinned loadout. The runner pushes the branch. The factory verifies the changes on GitHub and opens a draft pull request for your approval.',
    fields: [
      { label: 'Planner', value: 'One isolated Copilot SDK container session on the bound runner.' },
      { label: 'Loadout', value: 'Pinned skills, plugins and remote HTTPS MCP tools for the Planner role.' },
      { label: 'Owner decision', value: 'Approve the revision, request changes or reject.' },
      { label: 'Revision limit', value: 'Up to 3 plan revisions.' },
    ],
    evidence: [
      'Approval binds the exact plan revision before implementation starts.',
      'Live Copilot SDK events stream into Run Activity and questions surface in Needs you.',
      'The factory checks the pushed paths and plan files without a local checkout.',
    ],
    runtime: 'byoc',
    stage: 'plan',
  },
  'byoc-implement': {
    id: 'byoc-implement',
    section: 'path',
    label: 'BYOC implementation',
    title: 'Runner containers implement each approved piece.',
    summary: 'The runner works through approved pieces in dependency order on the same branch. It mounts skills and plugins read-only and routes remote HTTPS MCP calls through the factory.',
    fields: [
      { label: 'Session', value: 'A separate container for each implementation, review or fix pass.' },
      { label: 'Capacity', value: 'Runs on different issues can proceed in parallel within the runner and account limits.' },
      { label: 'Loadout', value: 'Read-only /loadout/skills and /loadout/plugin plus remote HTTPS MCP via the factory gateway.' },
      { label: 'Output', value: 'One draft pull request per run.' },
    ],
    evidence: [
      'MCP vault secrets stay on the factory host and never reach the runner.',
      'Hooks and LSP configs are stripped from materialized plugins.',
      'Local stdio MCP servers return SANDBOX_UNAVAILABLE pending OS-sandbox proof.',
    ],
    runtime: 'byoc',
    stage: 'implement',
  },
  'byoc-review': {
    id: 'byoc-review',
    section: 'path',
    label: 'BYOC review',
    title: 'Runner review, conflict resolution and owner merge.',
    summary: 'A runner reviewer session checks each piece with bounded fix passes, followed by conflict resolution when needed. You inspect the pull request and decide when to merge.',
    fields: [
      { label: 'Reviewer', value: 'Isolated Copilot SDK reviewer session on the bound runner.' },
      { label: 'Fix rounds', value: 'Up to 2 bounded review/fix rounds.' },
      { label: 'Questions', value: 'Sessions can ask owner questions answered live from the run page.' },
      { label: 'Merge', value: 'Explicit owner merge in the portal or on GitHub.' },
    ],
    evidence: [
      'Review findings, activity events and conflict resolution stay durable on the run.',
      'Ready means the pull request is inspectable, never automatically merged.',
      'Stopping a run cancels any active runner lease and leaves the pull request untouched.',
    ],
    runtime: 'byoc',
    stage: 'review',
  },
};

/** Interactive map stations rendered across the three runtime lanes of the switchyard. */
export const informationMapNodes: readonly InformationMapNode[] = [
  { id: 'work-item', kind: 'origin', label: 'Work item', accessibleLabel: 'Open the work item record', recordId: 'scope', section: 'factory', runtime: null, lanePosition: null },
  { id: 'runtime-junction', kind: 'junction', label: 'Runtime junction', accessibleLabel: 'Open the runtime contract', recordId: 'runtime-contract', section: 'runtimes', runtime: null, lanePosition: null },
  { id: 'runtime-github', kind: 'runtime', label: 'GitHub-managed', accessibleLabel: 'Open GitHub-managed runtime information', recordId: 'github-managed', section: 'runtimes', runtime: 'github', lanePosition: 0 },
  { id: 'runtime-factory', kind: 'runtime', label: 'Factory-managed', accessibleLabel: 'Open Factory-managed runtime information', recordId: 'factory-managed', section: 'runtimes', runtime: 'factory', lanePosition: 0 },
  { id: 'runtime-byoc', kind: 'runtime', label: 'BYOC', accessibleLabel: 'Open BYOC runtime information', recordId: 'byoc', section: 'runtimes', runtime: 'byoc', lanePosition: 0 },
  { id: 'github-plan', kind: 'stage', label: 'Plan on draft PR', accessibleLabel: 'Open the GitHub-managed plan stage', recordId: 'github-plan', section: 'path', runtime: 'github', lanePosition: 0 },
  { id: 'github-implement', kind: 'stage', label: 'Cloud agent implements', accessibleLabel: 'Open the GitHub-managed implementation stage', recordId: 'github-implement', section: 'path', runtime: 'github', lanePosition: 1 },
  { id: 'github-review', kind: 'stage', label: 'Review and fix', accessibleLabel: 'Open the GitHub-managed review stage', recordId: 'github-review', section: 'path', runtime: 'github', lanePosition: 2 },
  { id: 'factory-direct', kind: 'stage', label: 'Local SDK plan', accessibleLabel: 'Open the Factory-managed plan stage', recordId: 'factory-direct', section: 'path', runtime: 'factory', lanePosition: 0 },
  { id: 'factory-implement', kind: 'stage', label: 'Local SDK implement', accessibleLabel: 'Open the Factory-managed implementation stage', recordId: 'factory-implement', section: 'path', runtime: 'factory', lanePosition: 1 },
  { id: 'factory-review', kind: 'stage', label: 'Review & resolve', accessibleLabel: 'Open the Factory-managed review stage', recordId: 'factory-review', section: 'path', runtime: 'factory', lanePosition: 2 },
  { id: 'byoc-plan', kind: 'stage', label: 'Runner plan', accessibleLabel: 'Open the BYOC plan stage', recordId: 'byoc-plan', section: 'path', runtime: 'byoc', lanePosition: 0 },
  { id: 'byoc-implement', kind: 'stage', label: 'Runner implement', accessibleLabel: 'Open the BYOC implementation stage', recordId: 'byoc-implement', section: 'path', runtime: 'byoc', lanePosition: 1 },
  { id: 'byoc-review', kind: 'stage', label: 'Review & resolve', accessibleLabel: 'Open the BYOC review stage', recordId: 'byoc-review', section: 'path', runtime: 'byoc', lanePosition: 2 },
  { id: 'pull-request', kind: 'destination', label: 'Pull request', accessibleLabel: 'Open the pull-request destination record', recordId: 'destination', section: 'factory', runtime: null, lanePosition: null },
];
