import type { RunnersResponseDto } from '../../../shared/slices/runners/schemas.js';
import type { ArtifactBranchReasonCode, ArtifactBranchState } from '../../../shared/slices/artifacts/manifest.js';
import type { CopilotAccountsDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type { FlowStatus, InstanceSettings } from '../../../shared/slices/settings/schemas.js';
import type { LoadoutsSummary } from '../loadouts/DefaultLoadouts.svelte';
import type {
  PhaseTab,
  RunModelsState,
  RuntimeLaneOption,
  RuntimeTab,
  StatusBadge,
  StatusFamily,
} from './types.js';

/** Telemetry `ui.component` attribute value preserved for Settings workspace actions and logs. */
export const MANAGEMENT_TELEMETRY_COMPONENT = 'Management' as const;

/** Ordered phase tabs rendered in the Agentic Runs workspace. */
export const SETTINGS_PHASE_TABS: readonly PhaseTab[] = [
  'planner',
  'implementer',
  'reviewer',
  'merger',
];

/** Ordered runtime tabs rendered in the Managed Runtimes workspace. */
export const SETTINGS_RUNTIME_TABS: readonly RuntimeTab[] = ['github', 'factory', 'byoc'];

/** Short tab button labels for each managed runtime. */
export const RUNTIME_TAB_TITLES: Readonly<Record<RuntimeTab, string>> = {
  github: 'GitHub',
  factory: 'Factory',
  byoc: 'BYOC',
};

/** Minimum tab-strip width (px) enabling the side-by-side split phase workspace. */
export const SETTINGS_SPLIT_MIN_WIDTH_PX = 680;

/** Default initial width (px) of the resizable phase index column. */
export const DEFAULT_PHASE_PANE_WIDTH_PX = 184;

/** Minimum width (px) of the resizable phase index column. */
export const MIN_PHASE_PANE_WIDTH_PX = 142;

/** Maximum width cap (px) of the resizable phase index column. */
export const MAX_PHASE_PANE_WIDTH_PX = 312;

/** Minimum remaining content width (px) reserved to the right of the phase index column. */
export const PHASE_CONTENT_MIN_REMAINDER_PX = 492;

/** Maximum polling attempts for post-connect or provisioning artifact-branch status refreshes. */
export const MAX_ARTIFACT_POLL_ATTEMPTS = 10;

/** Delay (ms) between automatic artifact-branch status poll ticks. */
export const ARTIFACT_POLL_INTERVAL_MS = 1_500;

/** Inline status helper copy for non-ready run-model catalog states. */
export const RUN_MODELS_HELP: Partial<Record<RunModelsState, string>> = {
  loading: 'Loading models...',
  unlinked: 'Link GitHub Copilot to list models.',
  reauth: 'Reconnect GitHub Copilot to list models.',
  failed: "Models couldn't be loaded. Reload this page to try again.",
};

/** Human-readable titles for Copilot account quota categories. */
export const QUOTA_LABELS: ReadonlyMap<string, string> = new Map([
  ['chat', 'Chat'],
  ['completions', 'Completions'],
  ['premium_interactions', 'Premium interactions'],
]);

/** Human-readable status chip labels for repository artifact-branch states. */
export const ARTIFACT_BRANCH_STATE_LABELS: Readonly<Record<ArtifactBranchState, string>> = {
  pending: 'Pending',
  provisioning: 'Provisioning',
  ready: 'Ready',
  drifted: 'Drifted',
  unavailable: 'Unavailable',
  needs_recovery: 'Needs recovery',
};

/** Actionable recovery guidance per `ArtifactBranchReasonCode`. */
export const ARTIFACT_BRANCH_REASON_TEXT: Readonly<Record<ArtifactBranchReasonCode, string>> = {
  MISSING_WRITE_PERMISSION:
    'Repository write permission is required to initialize the artifact branch.',
  EMPTY_REPOSITORY:
    'The repository is empty. Create an initial commit, then click Initialize.',
  RULESET_BLOCKED:
    'A repository ruleset or branch protection rule blocked updating the artifact branch.',
  PLATFORM_UNSUPPORTED:
    'Artifact branches are not supported for this repository platform.',
  EXTERNAL_COMMITS_DETECTED:
    'External commits were detected on the artifact branch. Review them on GitHub, then click Acknowledge drift or Recheck.',
  FOREIGN_BRANCH_CONTENT:
    'A branch with this name contains non-Factory content. Inspect, rename, or remove the conflicting branch on GitHub, then click Recheck.',
  BRANCH_DELETED:
    'The artifact branch was deleted on GitHub. Click Initialize to recreate it or Recheck to verify.',
  OWNER_ALIAS_UNAVAILABLE:
    'Could not resolve the owner alias for this connection. Reconnect the repository or click Recheck.',
  PROVISIONING_UNCERTAIN:
    'Artifact branch initialization had an uncertain outcome. Click Recheck to verify its status.',
};

/** Visual status-chip family mapping per `ArtifactBranchState`. */
export const ARTIFACT_BRANCH_FAMILIES: Readonly<Record<ArtifactBranchState, StatusFamily>> = {
  pending: 'waiting',
  provisioning: 'working',
  ready: 'ready',
  drifted: 'action',
  unavailable: 'action',
  needs_recovery: 'action',
};

/** Selectable runtime policy cards displayed under Managed Runtimes -> Team runs. */
export const RUNTIME_LANES: readonly RuntimeLaneOption[] = [
  {
    value: 'off',
    title: 'Off',
    badge: 'Paused',
    family: 'waiting',
    summary: 'No automated team runs on connected repositories',
    github: false,
    factory: false,
    byoc: false,
  },
  {
    value: 'factory_managed',
    title: 'Factory-managed only',
    badge: 'Local',
    family: 'working',
    summary: 'Local Copilot SDK sessions on this host only',
    github: false,
    factory: true,
    byoc: false,
  },
  {
    value: 'all',
    title: 'All runtimes',
    badge: 'All modes',
    family: 'working',
    summary: 'GitHub cloud agents, local host sessions, and paired BYOC runners available',
    github: true,
    factory: true,
    byoc: true,
  },
];

/** Folder-tab badge descriptors for each `teamRuns` mode. */
export const COMPUTE_BADGES: Readonly<Record<InstanceSettings['teamRuns'], StatusBadge>> = {
  all: { text: 'All modes', family: 'working' },
  factory_managed: { text: 'Factory only', family: 'working' },
  off: { text: 'Off', family: 'waiting' },
};

const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;

export function connectionsTabSummary(
  connections: ConnectionsDto['items'] | undefined,
  accounts: CopilotAccountsDto['items'] | undefined,
  enabled: boolean | undefined,
) {
  const repos = connections ? plural(connections.length, 'repo') : 'Repositories unavailable';
  const copilot = !enabled ? 'Copilot off' : !accounts ? 'Copilot unavailable'
    : accounts.length ? `${accounts.length} Copilot` : 'Copilot unlinked';
  function badge(): StatusBadge {
    if (!connections || !accounts) return { text: 'Unavailable', family: 'failed' };
    const attention = connections.some((c) => c.provider === 'github' &&
      (c.artifactBranch?.state === 'drifted' || c.artifactBranch?.state === 'needs_recovery'));
    if (attention || accounts.some((a) => a.state === 'needs_auth')) return { text: 'Action needed', family: 'action' };
    const pending = connections.reduce((sum, c) => sum + (c.artifactBranch?.pendingMetadataCount ?? 0), 0);
    if (pending > 0) return { text: `${pending} pending`, family: 'waiting' };
    return connections.length ? { text: 'Ready', family: 'ready' } : { text: 'Setup', family: 'waiting' };
  }
  return { badge: badge(), meta: `${repos} · ${copilot}` };
}

export function agenticTabSummary(
  dirty: boolean,
  defaults: 'hidden' | 'failed' | 'ready',
  planner: string,
  summary: LoadoutsSummary | null | undefined,
) {
  const model = defaults === 'ready' ? planner || 'No default model' : 'BYOC loadouts';
  function badge(): StatusBadge {
    if (dirty || summary?.unsaved) return { text: 'Unsaved', family: 'action' };
    if (summary === null || defaults === 'failed') return { text: 'Unavailable', family: 'action' };
    if (summary && !summary.ready) return { text: `${summary.blockedCount} blocked`, family: 'action' };
    return summary ? { text: 'Ready', family: 'ready' } : { text: 'Loading', family: 'waiting' };
  }
  return { badge: badge(), meta: `${model} · ${summary ? plural(summary.totalTools, 'tool') : '4 phases'}` };
}

export function runtimesTabSummary(mode: InstanceSettings['teamRuns'], device: string | undefined, count: number | undefined) {
  return { badge: COMPUTE_BADGES[mode], meta: `${device || 'This host'} · ${count === undefined ? 'BYOC runners' : plural(count, 'runner')}` };
}

/** Status-chip family mapping for the BYOC iroh QUIC gateway state. */
export const GATEWAY_FAMILIES: Readonly<
  Record<RunnersResponseDto['gateway']['state'], StatusFamily>
> = {
  ready: 'ready',
  starting: 'working',
  unavailable: 'waiting',
};

/** Terminal recovery guidance displayed when a GitHub device flow ends without pending/ready state. */
export const DEVICE_FLOW_RECOVERY_TEXT: Partial<Record<FlowStatus['state'], string>> = {
  failed:
    'GitHub approval could not be verified. Check the GitHub App installation and approved read permissions if you were connecting a repository, then try again.',
  expired: 'That device code expired. Cancel this attempt and request a new code.',
  cancelled: 'This attempt was cancelled. Return to Settings to start again.',
  complete: 'This attempt is already complete. Return to Settings.',
};

/** Fallback banner/toast error message displayed when a Settings request fails. */
export const SETTINGS_ACTION_ERROR_MESSAGE =
  'That action could not be completed. Check your session or try again.';

/** Toast confirmation message displayed when instance or run-default settings are saved. */
export const SETTINGS_SAVED_TOAST_MESSAGE = 'Settings saved.';
