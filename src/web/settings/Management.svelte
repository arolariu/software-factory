<script lang="ts">
  import { context, type Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type { RunnersResponseDto } from '../../shared/api/byoc-schemas.js';
  import type { ApiDto, ArtifactBranchStatus, AuthorizationIntent } from '../../shared/api/schemas.js';
  import type { ArtifactBranchReasonCode, ArtifactBranchState } from '../../shared/artifacts.js';
  import type { InstanceSettings, SetupStatus, FlowStatus } from '../../shared/api/management-schemas.js';
  import { toolWarningThreshold } from '../../shared/loadout-limits.js';
  import When from '../format/When.svelte';
  import { readCopilotCatalog, requestVersion } from '../portal-read.js';
  import { workModeLabel } from '../runs/labels.js';
  import { icons } from '../shell/icons.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import { shortcuts } from '../shell/preferences.svelte.js';
  import ShortcutSetting from '../shell/ShortcutSetting.svelte';
  import { useShell } from '../shell/context.js';
  import { pageTitles } from '../shell/routes.js';
  import { trackAction } from '../telemetry/actions.js';
  import { tracedFetch } from '../telemetry/fetch.js';
  import { logUiEvent } from '../telemetry/logger.js';
  import DefaultLoadouts, { type LoadoutRole, type LoadoutsSummary } from './DefaultLoadouts.svelte';

  const shell = useShell();

  type SettingsTab = 'connections' | 'crew' | 'compute' | 'preferences';
  type StatusFamily = 'ready' | 'working' | 'action' | 'waiting' | 'failed';
  type Flow = { flowId: string; browserInstructions: { userCode: string } };
  type RunDefaults = ApiDto<'runDefaults'>;
  type CatalogModel = NonNullable<ApiDto<'copilotCatalog'>['models']>[number];
  type RunModelsState = 'loading' | 'unlinked' | 'reauth' | 'failed' | 'ready';

  const tabOrder: readonly SettingsTab[] = ['connections', 'crew', 'compute', 'preferences'];
  let activeTab = $state<SettingsTab>('connections');
  let activeCrewRole = $state<LoadoutRole>('planner');
  let loadoutsSummary = $state<LoadoutsSummary>();
  let runnersData = $state<RunnersResponseDto | null>(null);

  let setup = $state<SetupStatus>();
  let settings = $state<InstanceSettings>();
  let me = $state<ApiDto<'me'>>();
  let connections = $state<ApiDto<'connections'>['items']>([]);
  let copilotAccounts = $state<ApiDto<'copilotAccounts'>['items']>([]);
  let defaultCopilotAccount = $state<string | null>(null);
  let catalog = $state<{ accountId: string; data: ApiDto<'copilotCatalog'>; checkedAt: number }>();
  let runDefaultsStatus = $state<'hidden' | 'failed' | 'ready'>('hidden');
  let savedRunDefaults = $state<RunDefaults | null>(null);
  let runWorkMode = $state('');
  let plannerModel = $state('');
  let implementerModel = $state('');
  let reviewerModel = $state('');
  let mergerModel = $state('');
  let stagedModelNote = $state('');
  let runModels = $state<CatalogModel[]>([]);
  let runModelsState = $state<RunModelsState>('loading');
  const runModelsHelp: Partial<Record<RunModelsState, string>> = {
    loading: 'Loading models...',
    unlinked: 'Link GitHub Copilot to list models.',
    reauth: 'Reconnect GitHub Copilot to list models.',
    failed: "Models couldn't be loaded. Reload this page to try again.",
  };
  const runModelsNote = $derived(runModelsHelp[runModelsState]);
  const runModelLoads = requestVersion();
  // Run defaults list the models of the default Copilot account, or else of the first account that doesn't need reauthorization.
  const runModelsAccount = $derived(copilotAccounts.find((account) => account.id === defaultCopilotAccount)
    ?? copilotAccounts.find((account) => account.state !== 'needs_auth') ?? copilotAccounts[0]);
  const quotaLabels = new Map([['chat', 'Chat'], ['completions', 'Completions'], ['premium_interactions', 'Premium interactions']]);
  const artifactBranchStateLabels: Record<ArtifactBranchState, string> = {
    pending: 'Pending',
    provisioning: 'Provisioning',
    ready: 'Ready',
    drifted: 'Drifted',
    unavailable: 'Unavailable',
    needs_recovery: 'Needs recovery',
  };
  const artifactBranchReasonText: Record<ArtifactBranchReasonCode, string> = {
    MISSING_WRITE_PERMISSION: 'Repository write permission is required to initialize the artifact branch.',
    EMPTY_REPOSITORY: 'The repository is empty. Create an initial commit, then click Initialize.',
    RULESET_BLOCKED: 'A repository ruleset or branch protection rule blocked updating the artifact branch.',
    PLATFORM_UNSUPPORTED: 'Artifact branches are not supported for this repository platform.',
    EXTERNAL_COMMITS_DETECTED: 'External commits were detected on the artifact branch. Review them on GitHub, then click Acknowledge drift or Recheck.',
    FOREIGN_BRANCH_CONTENT: 'A branch with this name contains non-Factory content. Inspect, rename, or remove the conflicting branch on GitHub, then click Recheck.',
    BRANCH_DELETED: 'The artifact branch was deleted on GitHub. Click Initialize to recreate it or Recheck to verify.',
    OWNER_ALIAS_UNAVAILABLE: 'Could not resolve the owner alias for this connection. Reconnect the repository or click Recheck.',
    PROVISIONING_UNCERTAIN: 'Artifact branch initialization had an uncertain outcome. Click Recheck to verify its status.',
  };

  const runtimeLanes: readonly {
    value: InstanceSettings['teamRuns'];
    title: string;
    badge: string;
    family: StatusFamily;
    summary: string;
    github: boolean;
    factory: boolean;
    byoc: boolean;
  }[] = [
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

  const hashTabs: Readonly<Record<string, SettingsTab>> = {
    connections: 'connections',
    crew: 'crew',
    loadouts: 'crew',
    compute: 'compute',
    'team-runs': 'compute',
    runners: 'compute',
    preferences: 'preferences',
    'keyboard-shortcuts': 'preferences',
  };
  const artifactBranchFamilies: Record<ArtifactBranchState, StatusFamily> = {
    pending: 'waiting',
    provisioning: 'working',
    ready: 'ready',
    drifted: 'action',
    unavailable: 'action',
    needs_recovery: 'action',
  };
  const computeBadges: Record<InstanceSettings['teamRuns'], { text: string; family: StatusFamily }> = {
    all: { text: 'All modes', family: 'working' },
    factory_managed: { text: 'Factory only', family: 'working' },
    off: { text: 'Off', family: 'waiting' },
  };
  const shortcutBadges: Record<typeof shortcuts.mode, { text: string; family: StatusFamily; meta: string }> = {
    on: { text: 'Keys On', family: 'ready', meta: 'Single-key /, R, G, ?' },
    modifier: { text: 'Alt + Key', family: 'working', meta: 'Alt + /, R, G, ?' },
    off: { text: 'Keys Off', family: 'waiting', meta: 'Ctrl K only' },
  };
  const gatewayFamilies: Record<RunnersResponseDto['gateway']['state'], StatusFamily> = {
    ready: 'ready',
    starting: 'working',
    unavailable: 'waiting',
  };

  function tabFromHash(hash: string): SettingsTab | null {
    return hashTabs[hash.replace(/^#/, '').toLowerCase()] ?? null;
  }

  function ownerInitials(name: string): string {
    const parts = name.trim().split(/[\s-]+/).filter(Boolean);
    return parts.length > 1
      ? `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase()
      : name.trim().slice(0, 2).toUpperCase();
  }

  function artifactBranchFamily(branch: ArtifactBranchStatus | null | undefined): StatusFamily {
    return branch ? artifactBranchFamilies[branch.state as ArtifactBranchState] : 'waiting';
  }

  function artifactBranchStateLabel(branch: ArtifactBranchStatus | null | undefined): string {
    return branch ? artifactBranchStateLabels[branch.state as ArtifactBranchState] : 'Not initialized';
  }

  function artifactBranchReason(branch: ArtifactBranchStatus | null | undefined): string | null {
    if (!branch) return 'Artifact branch has not been initialized yet.';
    return branch.reasonCode ? artifactBranchReasonText[branch.reasonCode as ArtifactBranchReasonCode] : null;
  }

  function canInitializeArtifactBranch(branch: ArtifactBranchStatus | null | undefined): boolean {
    return !branch
      || branch.state === 'unavailable'
      || branch.state === 'pending'
      || (branch.state === 'drifted' && branch.reasonCode === 'BRANCH_DELETED');
  }

  function canRecheckArtifactBranch(branch: ArtifactBranchStatus | null | undefined): boolean {
    return !!branch && (
      branch.state === 'ready'
      || branch.state === 'provisioning'
      || branch.state === 'needs_recovery'
      || branch.state === 'drifted'
    );
  }

  function canAcknowledgeArtifactBranchDrift(branch: ArtifactBranchStatus | null | undefined): boolean {
    return branch?.state === 'drifted' && branch.reasonCode === 'EXTERNAL_COMMITS_DETECTED';
  }

  function modelNameFor(id: string): string {
    return runModels.find((model) => model.id === id)?.name ?? id;
  }

  function quotaPercent(used: number, limit: number | null, unlimited: boolean): number {
    if (unlimited) return 100;
    return limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  }

  function selectTab(tab: SettingsTab) {
    activeTab = tab;
    if (location.pathname === '/settings' || location.pathname === '/setup') {
      history.replaceState(null, '', `${location.pathname}${location.search}#${tab}`);
    }
  }

  function applyPlannerModelToAll() {
    implementerModel = plannerModel;
    reviewerModel = plannerModel;
    mergerModel = plannerModel;
    stagedModelNote = '';
  }

  function assignCatalogModelToCrew(model: CatalogModel) {
    plannerModel = model.id;
    implementerModel = model.id;
    reviewerModel = model.id;
    mergerModel = model.id;
    stagedModelNote = `Staged ${model.name} for all roles — click Save to apply.`;
    selectTab('crew');
  }

  function onTabKeydown(event: KeyboardEvent, index: number) {
    const targets: Readonly<Record<string, number>> = {
      ArrowRight: (index + 1) % tabOrder.length,
      ArrowLeft: (index - 1 + tabOrder.length) % tabOrder.length,
      Home: 0,
      End: tabOrder.length - 1,
    };
    const next = targets[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const targetTab = tabOrder[next]!;
    selectTab(targetTab);
    document.getElementById(`settings-tab-${targetTab}`)?.focus();
  }

  const MAX_ARTIFACT_POLL_ATTEMPTS = 10;
  let postConnectPoll = $state(false);
  let artifactPollAttempts = $state(0);

  function runArtifactBranchAction(connectionId: string, action: 'initialize' | 'recheck' | 'acknowledge-drift') {
    artifactPollAttempts = 0;
    const actionName = action === 'acknowledge-drift'
      ? 'ui.action.artifact_branch.acknowledge_drift'
      : `ui.action.artifact_branch.${action}`;
    void perform(() => trackAction(actionName, { 'ui.component': 'Management', 'connection.id': connectionId }, async (ctx) => {
      try {
        await mutate(`/api/connections/${encodeURIComponent(connectionId)}/artifacts/branch/${action}`, 'POST', undefined, ctx);
      } finally {
        try {
          connections = (await read<ApiDto<'connections'>>('/api/connections', undefined, ctx)).items;
        } catch {
          // Keep the original action error surfaced by perform().
        }
      }
    }));
  }

  $effect(() => {
    const needsPoll = connections.some((c) =>
      c.provider === 'github'
      && (c.artifactBranch?.state === 'provisioning'
        || (postConnectPoll && (!c.artifactBranch || c.artifactBranch.state === 'pending'))));
    if (!needsPoll) {
      if (postConnectPoll) postConnectPoll = false;
      if (artifactPollAttempts !== 0) artifactPollAttempts = 0;
      return;
    }
    if (busy || artifactPollAttempts >= MAX_ARTIFACT_POLL_ATTEMPTS) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || lifetime.signal.aborted) return;
      void read<ApiDto<'connections'>>('/api/connections')
        .then((next) => { if (!cancelled && !lifetime.signal.aborted) connections = next.items; })
        .catch(() => {})
        .finally(() => { if (!cancelled && !lifetime.signal.aborted) artifactPollAttempts += 1; });
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });
  let flow = $state<Flow>();
  let flowState = $state<FlowStatus['state']>('pending');
  let copiedCode = $state(false);
  const flowHelp: Partial<Record<FlowStatus['state'], string>> = {
    failed: 'GitHub approval could not be verified. Check the GitHub App installation and approved read permissions if you were connecting a repository, then try again.',
    expired: 'That device code expired. Cancel this attempt and request a new code.',
    cancelled: 'This attempt was cancelled. Return to Settings to start again.',
    complete: 'This attempt is already complete. Return to Settings.',
  };
  const recovery = $derived(flowHelp[flowState]);
  let code = $state('');
  let repo = $state('');
  let teamRunsMode = $state<InstanceSettings['teamRuns']>('all');
  let visualEvidenceEnabled = $state(false);
  let factoryManagedMaxConcurrent = $state(2);
  let deviceLabel = $state('');
  let paired = $state(false);
  let busy = $state(false);
  let message = $state('');
  const lifetime = new AbortController();

  // Derived telemetry for the 4 flush folder blueprint tabs.
  const pendingMetadataTotal = $derived(connections.reduce((sum, conn) => sum + (conn.artifactBranch?.pendingMetadataCount ?? 0), 0));
  const branchAttentionCount = $derived(connections.filter((conn) =>
    conn.provider === 'github' && (conn.artifactBranch?.state === 'drifted' || conn.artifactBranch?.state === 'needs_recovery')).length);
  const reauthCopilotCount = $derived(copilotAccounts.filter((account) => account.state === 'needs_auth').length);
  const connectionsTabBadge = $derived.by((): { text: string; family: StatusFamily } => {
    if (branchAttentionCount > 0 || reauthCopilotCount > 0) return { text: 'Action needed', family: 'action' };
    if (pendingMetadataTotal > 0) return { text: `${pendingMetadataTotal} pending`, family: 'waiting' };
    if (connections.length > 0) return { text: 'Ready', family: 'ready' };
    return { text: 'Setup', family: 'waiting' };
  });
  const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;
  const connectionsTabMeta = $derived.by(() => {
    const repoPart = plural(connections.length, 'repo');
    const copilotPart = !settings?.copilotEnabled
      ? 'Copilot off'
      : copilotAccounts.length > 0
        ? `${copilotAccounts.length} Copilot`
        : 'Copilot unlinked';
    return `${repoPart} · ${copilotPart}`;
  });
  const runDefaultsDirty = $derived(
    savedRunDefaults !== null && (
      (runWorkMode || null) !== (savedRunDefaults.workMode ?? null)
      || (plannerModel || null) !== (savedRunDefaults.plannerModel ?? null)
      || (implementerModel || null) !== (savedRunDefaults.implementerModel ?? null)
      || (reviewerModel || null) !== (savedRunDefaults.reviewerModel ?? null)
      || (mergerModel || null) !== (savedRunDefaults.mergerModel ?? null)
    ),
  );
  const crewTabBadge = $derived.by((): { text: string; family: StatusFamily } => {
    if (runDefaultsDirty) return { text: 'Unsaved', family: 'action' };
    if (loadoutsSummary && !loadoutsSummary.ready) {
      return { text: `${loadoutsSummary.blockedCount} blocked`, family: 'action' };
    }
    if (loadoutsSummary) return { text: 'Ready', family: 'ready' };
    return { text: 'Loading', family: 'waiting' };
  });
  const crewTabMeta = $derived.by(() => {
    const modelPart = runDefaultsStatus === 'ready'
      ? (plannerModel ? modelNameFor(plannerModel) : 'No default model')
      : 'BYOC loadouts';
    const toolsPart = loadoutsSummary ? `${loadoutsSummary.totalTools} tools` : '3 roles';
    return `${modelPart} · ${toolsPart}`;
  });
  const computeTabBadge = $derived(computeBadges[teamRunsMode]);
  const computeTabMeta = $derived.by(() => {
    const dev = settings?.deviceLabel || 'This host';
    return runnersData ? `${dev} · ${plural(runnersData.runners.length, 'runner')}` : `${dev} · BYOC runners`;
  });
  const preferencesTabInfo = $derived(shortcutBadges[shortcuts.mode]);

  const tabItems = $derived([
    { id: 'connections' as const, label: 'Connections', icon: icons['pull-requests'], badge: connectionsTabBadge, meta: connectionsTabMeta },
    { id: 'crew' as const, label: 'Crew & Loadouts', icon: icons.skills, badge: crewTabBadge, meta: crewTabMeta },
    { id: 'compute' as const, label: 'Compute & Runs', icon: icons.runners, badge: computeTabBadge, meta: computeTabMeta },
    { id: 'preferences' as const, label: 'Preferences', icon: icons.settings, badge: preferencesTabInfo, meta: preferencesTabInfo.meta },
  ]);

  const canMatchAllModels = $derived(
    !!plannerModel && (implementerModel !== plannerModel || reviewerModel !== plannerModel || mergerModel !== plannerModel),
  );

  async function read<T>(url: string, init?: RequestInit, traceContext?: Context): Promise<T> {
    const response = await tracedFetch(url, { ...init, signal: lifetime.signal }, traceContext ?? context.active());
    if (!response.ok) throw new Error(`Factory request failed (${response.status}).`);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }

  async function mutate<T>(path: string, method: string, payload?: object, traceContext?: Context) {
    const parentCtx = traceContext ?? context.active();
    const { csrfToken } = await read<{ csrfToken: string }>('/api/auth/csrf', undefined, parentCtx);
    return read<T>(path, {
      method, headers: { 'X-CSRF-Token': csrfToken, ...(payload && { 'Content-Type': 'application/json' }) },
      ...(payload && { body: JSON.stringify(payload) }),
    }, parentCtx);
  }

  async function perform(action: () => Promise<void>, saving = false) {
    if (busy) return;
    busy = true;
    message = '';
    try { await action(); }
    catch (error) {
      if (lifetime.signal.aborted) return;
      message = 'That action could not be completed. Check your session or try again.';
      if (saving) {
        logUiEvent('error', 'UI_SETTINGS_SAVE_FAILED', { 'ui.component': 'Management' }, error);
        shell.notifyToast({ kind: 'error', message });
      }
    }
    finally { busy = false; }
  }

  async function loadSetup(traceContext?: Context) {
    setup = await read<SetupStatus>('/api/setup/status', undefined, traceContext);
    paired = setup.paired;
    return setup;
  }

  async function loadRunnersSummary(traceContext?: Context) {
    try {
      const response = await tracedFetch('/api/runners', { signal: lifetime.signal }, traceContext ?? context.active());
      if (!response.ok) return;
      const body: unknown = await response.json();
      if (typeof body === 'object' && body !== null && 'runners' in body && Array.isArray(body.runners)
        && 'gateway' in body && 'settings' in body) {
        runnersData = body as RunnersResponseDto;
      }
    } catch {
      // Optional telemetry: Settings stays usable even if the runners endpoint is unavailable.
    }
  }

  async function load(traceContext?: Context) {
    const parentCtx = traceContext ?? context.active();
    catalog = undefined;
    copilotAccounts = [];
    defaultCopilotAccount = null;
    runDefaultsStatus = 'hidden';
    runnersData = null;
    if ((await loadSetup(parentCtx)).signInAvailable) {
      const active = await read<{ flow: Flow | null }>('/api/authorization/flows', undefined, parentCtx);
      flow = active.flow ?? undefined;
    }
    const identity = await tracedFetch('/api/me', { signal: lifetime.signal }, parentCtx);
    if (identity.status === 401) { me = undefined; return; }
    if (!identity.ok) throw new Error('Could not load identity.');
    me = await identity.json() as ApiDto<'me'>;
    settings = await read<InstanceSettings>('/api/settings/instance', undefined, parentCtx);
    showTeamRuns(settings);
    connections = (await read<ApiDto<'connections'>>('/api/connections', undefined, parentCtx)).items;
    void loadRunnersSummary(parentCtx);
    if (settings.copilotEnabled) {
      const { items, defaultAccountId } = await read<ApiDto<'copilotAccounts'>>('/api/copilot/accounts', undefined, parentCtx);
      copilotAccounts = items;
      defaultCopilotAccount = defaultAccountId;
      await loadRunDefaults(parentCtx);
    }
  }

  onMount(() => {
    const fromHash = tabFromHash(location.hash);
    if (fromHash) activeTab = fromHash;
    const onHash = () => {
      const next = tabFromHash(location.hash);
      if (next) activeTab = next;
    };
    window.addEventListener('hashchange', onHash);
    void perform(load);
    return () => {
      window.removeEventListener('hashchange', onHash);
      lifetime.abort();
    };
  });

  function pair() {
    void perform(() => trackAction('ui.action.auth.setup_pair', { 'ui.component': 'Management' }, async () => {
      const submitted = code.trim();
      code = '';
      await mutate('/api/setup/pair', 'POST', { code: submitted });
      paired = true;
    }));
  }

  function start(intent: AuthorizationIntent) {
    copiedCode = false;
    const attrs: Record<string, string | number | boolean> = {
      'ui.component': 'Management',
      'auth.provider': 'github',
      'operation.name': intent.intent,
    };
    if ('connectionId' in intent && intent.connectionId) attrs['connection.id'] = intent.connectionId;
    void perform(() => trackAction('ui.action.auth.device_flow_start', attrs, async () => {
      flow = await mutate<Flow>('/api/authorization/flows', 'POST', intent);
      flowState = 'pending';
    }));
  }

  async function copyDeviceCode(userCode: string) {
    try {
      await navigator.clipboard.writeText(userCode);
      copiedCode = true;
    } catch {
      copiedCode = false;
    }
  }

  function check(current: Flow) {
    void perform(() => trackAction('ui.action.auth.device_flow_complete', {
      'ui.component': 'Management',
      'flow.id': current.flowId,
    }, async (ctx) => {
      const path = `/api/authorization/flows/${current.flowId}`;
      const { state } = await read<FlowStatus>(path, undefined, ctx);
      flowState = state;
      if (state === 'ready') {
        await mutate(`${path}/complete`, 'POST', undefined, ctx);
        flow = undefined;
        postConnectPoll = true;
        artifactPollAttempts = 0;
        await load(ctx);
        shell.refreshSession?.();
      }
    }));
  }

  function cancel(current: Flow) {
    void perform(() => trackAction('ui.action.auth.device_flow_cancel', {
      'ui.component': 'Management',
      'flow.id': current.flowId,
    }, async (ctx) => {
      await mutate(`/api/authorization/flows/${current.flowId}`, 'DELETE', undefined, ctx);
      flow = undefined;
      if (!me) await loadSetup(ctx);
    }));
  }

  function toggle(previous: InstanceSettings) {
    void perform(() => trackAction('ui.action.settings.save_instance', {
      'ui.component': 'Management',
      'operation.name': 'toggle_repository_auth',
    }, async () => {
      settings = await mutate<InstanceSettings>('/api/settings/instance', 'PUT', {
        version: previous.version, repositoryEnabled: !previous.repositoryEnabled,
      });
    }));
  }

  function showTeamRuns(current: InstanceSettings) {
    teamRunsMode = current.teamRuns;
    visualEvidenceEnabled = current.visualEvidenceEnabled;
    factoryManagedMaxConcurrent = current.factoryManagedMaxConcurrent ?? 2;
    deviceLabel = current.deviceLabel;
  }

  function saveTeamRuns(previous: InstanceSettings) {
    void perform(() => trackAction('ui.action.settings.save_instance', {
      'ui.component': 'Management',
      'operation.name': 'team_runs',
    }, async () => {
      const trimmedDeviceLabel = deviceLabel.trim();
      const clampedConcurrency = Math.min(8, Math.max(1, Math.round(Number(factoryManagedMaxConcurrent) || 2)));
      settings = await mutate<InstanceSettings>('/api/settings/instance', 'PUT', {
        version: previous.version, repositoryEnabled: previous.repositoryEnabled, teamRuns: teamRunsMode,
        visualEvidenceEnabled,
        factoryManagedMaxConcurrent: clampedConcurrency,
        ...(trimmedDeviceLabel && trimmedDeviceLabel !== previous.deviceLabel
          ? { deviceLabel: trimmedDeviceLabel }
          : {}),
      });
      showTeamRuns(settings);
      shell.notifyToast({ kind: 'success', message: 'Settings saved.' });
    }), true);
  }

  function checkCatalog(accountId: string) {
    void perform(() => trackAction('ui.action.settings.check_copilot_catalog', { 'ui.component': 'Management' }, async () => {
      catalog = undefined;
      const data = await mutate<ApiDto<'copilotCatalog'>>(`/api/copilot/accounts/${encodeURIComponent(accountId)}/catalog`, 'POST');
      catalog = { accountId, data, checkedAt: Date.now() };
    }));
  }

  function setDefaultCopilotAccount(accountId: string | null) {
    void perform(() => trackAction('ui.action.settings.set_default_copilot', { 'ui.component': 'Management' }, async () => {
      await mutate('/api/copilot/accounts/default', 'PUT', { accountId });
      defaultCopilotAccount = accountId;
      shell.refreshSession?.();
    }));
  }

  async function loadRunDefaults(traceContext?: Context) {
    try {
      const response = await tracedFetch('/api/copilot/run-defaults', { signal: lifetime.signal }, traceContext ?? context.active());
      // 409 means this Factory doesn't offer team runs, so there are no run defaults to set.
      if (response.status === 409) return;
      if (!response.ok) throw new Error(`Factory request failed (${response.status}).`);
      showRunDefaults(await response.json() as RunDefaults);
    } catch {
      runDefaultsStatus = 'failed';
    }
  }

  function showRunDefaults(defaults: RunDefaults) {
    savedRunDefaults = defaults;
    stagedModelNote = '';
    runWorkMode = defaults.workMode ?? '';
    plannerModel = defaults.plannerModel ?? '';
    implementerModel = defaults.implementerModel ?? '';
    reviewerModel = defaults.reviewerModel ?? '';
    mergerModel = defaults.mergerModel ?? '';
    runDefaultsStatus = 'ready';
  }

  function saveRunDefaults() {
    void perform(() => trackAction('ui.action.settings.save_run_defaults', {
      'ui.component': 'Management',
      ...(runWorkMode ? { 'run.mode': runWorkMode } : {}),
    }, async () => {
      showRunDefaults(await mutate<RunDefaults>('/api/copilot/run-defaults', 'PUT', {
        workMode: runWorkMode || null, plannerModel: plannerModel || null, implementerModel: implementerModel || null,
        reviewerModel: reviewerModel || null, mergerModel: mergerModel || null,
      }));
      shell.notifyToast({ kind: 'success', message: 'Settings saved.' });
    }), true);
  }

  // Not through perform: the catalog takes a few seconds, and the rest of Settings stays usable meanwhile.
  async function loadRunModels(account: ApiDto<'copilotAccounts'>['items'][number] | undefined) {
    const ticket = runModelLoads.next();
    runModels = [];
    runModelsState = !account ? 'unlinked' : account.state === 'needs_auth' ? 'reauth' : 'loading';
    if (!account || account.state === 'needs_auth') return;
    const models = await readCopilotCatalog(account.id, lifetime.signal)
      .then((data) => data.models, () => null);
    if (!runModelLoads.current(ticket)) return;
    runModels = models?.filter((model) => model.policy === 'enabled') ?? [];
    runModelsState = models ? 'ready' : 'failed';
  }

  $effect(() => {
    if (runDefaultsStatus === 'ready') void loadRunModels(runModelsAccount);
  });
</script>

{#snippet runModelOptions(value: string)}
  <option value="">No default</option>
  {#each runModels as model}<option value={model.id}>{model.name}</option>{/each}
  <!-- A saved model the account doesn't list stays selectable, so saving keeps it. -->
  {#if value && !runModels.some((model) => model.id === value)}
    <option {value}>{runModelsState === 'ready' ? `${value} (not available)` : value}</option>
  {/if}
{/snippet}

{#snippet tabIcon(path: string)}
  <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>
{/snippet}

{#snippet byocStation(role: LoadoutRole, stepTitle: string, label: string, selectId: string, value: string, onChange: (next: string) => void)}
  {@const summary = loadoutsSummary?.roles[role]}
  <div class="station" class:selected={activeCrewRole === role}>
    <div class="station-head">
      <button type="button" class="station-pick" aria-pressed={activeCrewRole === role}
        onclick={() => { activeCrewRole = role; }}>{stepTitle}</button>
      {#if summary}
        <span class="status" data-family={summary.ready ? 'ready' : 'action'} data-numeric title={`Warn above ${toolWarningThreshold} tools`}>
          {summary.tools}/{toolWarningThreshold}
        </span>
      {/if}
    </div>
    <label for={selectId}>{label}</label>
    <select id={selectId} {value} aria-describedby={runModelsNote ? 'run-models-note' : undefined}
      onchange={(event) => onChange(event.currentTarget.value)}>
      {@render runModelOptions(value)}
    </select>
    <span class="station-meta" data-numeric>
      {summary ? `${plural(summary.skills, 'skill')} · ${plural(summary.tools, 'tool')}` : 'BYOC loadout'}
    </span>
  </div>
{/snippet}

<div class="settings-wrap">
  <PageHeader title={pageTitles.settings} context="Sign-in, repository connections, Copilot and team runs">
    {#snippet actions()}
      {#if me && settings}
        <span class="instance-pill">
          <span class="status" data-family="ready">Claimed</span>
          <code>{settings.deviceLabel}</code>
        </span>
      {/if}
    {/snippet}
  </PageHeader>

  <section class="settings" aria-label="Settings workspace">
  {#if message}<p class="notice banner-notice" role="alert">{message}</p>{/if}

  {#if flow}
    {@const current = flow}
    <div class="sheet">
      <div class="band approval">
        <h2>Approve in GitHub</h2>
        {#if recovery}
          <p role="status">{recovery}</p>
        {:else}
          <p>Open <a href="https://github.com/login/device" target="_blank" rel="noreferrer">GitHub device approval</a> and enter this code. Then return here to check approval.</p>
          <div class="device-code-row">
            <code class="device-code">{flow.browserInstructions.userCode}</code>
            <button type="button" onclick={() => void copyDeviceCode(current.browserInstructions.userCode)}>
              {copiedCode ? 'Copied' : 'Copy code'}
            </button>
          </div>
        {/if}
        <p class="muted" aria-live="polite">{`Authorization: ${flowState}`}</p>
        <div class="controls">
          <button class="primary" type="button" onclick={() => check(current)} disabled={busy || !!recovery}>Check approval</button>
          <button type="button" onclick={() => cancel(current)} disabled={busy}>Cancel authorization</button>
        </div>
      </div>
      <div class="band" id="keyboard-shortcuts">
        <ShortcutSetting />
      </div>
    </div>
  {:else if me && settings}
    {@const currentSettings = settings}
      <div class="folder-tabs" role="tablist" aria-label="Settings sections">
        {#each tabItems as tab, index (tab.id)}
          <button
            type="button"
            role="tab"
            id={`settings-tab-${tab.id}`}
            class="ftab"
            class:active={activeTab === tab.id}
            aria-selected={activeTab === tab.id}
            aria-controls={`panel-${tab.id}`}
            tabindex={activeTab === tab.id ? 0 : -1}
            onclick={() => selectTab(tab.id)}
            onkeydown={(event) => onTabKeydown(event, index)}
          >
            <span class="ftab-row">
              <span class="ftab-label">{@render tabIcon(tab.icon)} {tab.label}</span>
              <span class="status" data-family={tab.badge.family}>{tab.badge.text}</span>
            </span>
            <span class="ftab-meta" data-numeric>{tab.meta}</span>
          </button>
        {/each}
      </div>

      <div class="ledger">
        <!-- Tab 1: Connections -->
        <div
          id="panel-connections"
          class="panel"
          role="tabpanel"
          aria-labelledby="settings-tab-connections"
          hidden={activeTab !== 'connections'}
        >
          <div class="band">
            <div class="band-head">
              <h2>Account</h2>
              <div class="controls">
                <button class="policy" type="button" disabled={busy}
                  onclick={() => toggle(currentSettings)}>{settings.repositoryEnabled ? 'Disable repository authorization' : 'Enable repository authorization'}</button>
                <button type="button" disabled={busy} onclick={() => void perform(() => trackAction('ui.action.auth.logout', { 'ui.component': 'Management' }, async (ctx) => {
                  await mutate('/api/auth/logout', 'POST', undefined, ctx);
                  await load(ctx);
                  shell.refreshSession?.();
                }))}>Sign out</button>
              </div>
            </div>
            <div class="owner-strip">
              <span class="avatar" aria-hidden="true">{ownerInitials(me.user.displayName)}</span>
              <div class="owner-meta">
                <p class="owner-name">{`Signed in as ${me.user.displayName}`}</p>
                <p class="muted provenance">{`GitHub App Client ID: ${settings.githubClientId}.`}</p>
              </div>
            </div>
          </div>

          <div class="band">
            <div class="band-head">
              <div>
                <h2>Repository connections</h2>
                <p class="muted desc">Install the GitHub App on the repositories you want to read. Connecting a repository will ask for approval.</p>
              </div>
            </div>
            <form class="connect-form" onsubmit={(event) => { event.preventDefault(); start({ intent: 'connect', repositoryUrl: repo }); }}>
              <label class="connect-field">GitHub repository URL
                <input type="url" bind:value={repo} placeholder="https://github.com/org/repo" required />
              </label>
              <button class="primary" type="submit" disabled={busy || !settings.repositoryEnabled || !repo}>Connect repository</button>
            </form>
            {#if connections.length > 0}
              <ul class="wire-list">
                {#each connections as connection (connection.id)}
                  <li class="wire-row">
                    <div class="wire-top">
                      <div class="connection-name">
                        <strong>{connection.name}</strong>
                        <span class="status" data-family={connection.state === 'connected' ? 'ready' : 'action'}>{connection.state}</span>
                      </div>
                      <div class="controls">
                        <button type="button" disabled={busy || !settings.repositoryEnabled}
                          onclick={() => start({ intent: 'reconnect', connectionId: connection.id })}>{`Reconnect ${connection.name}`}</button>
                        <button class="danger-action" type="button" disabled={busy} onclick={() => void perform(() => trackAction('ui.action.settings.disconnect_repo', { 'ui.component': 'Management', 'connection.id': connection.id }, async (ctx) => {
                          await mutate(`/api/connections/${encodeURIComponent(connection.id)}/authorization`, 'DELETE', undefined, ctx);
                          await load(ctx);
                          shell.refreshSession?.();
                        }))}>{`Disconnect ${connection.name}`}</button>
                      </div>
                    </div>
                    {#if connection.provider === 'github'}
                      {@const branch = connection.artifactBranch}
                      {@const reason = artifactBranchReason(branch)}
                      <div class="artifact-branch">
                        <div class="wire-rail">
                          <span class="rail-origin">{connection.name}</span>
                          <span class="wire-track" class:ready={branch?.state === 'ready'} aria-hidden="true"></span>
                          <span class="rail-label muted">Artifact branch</span>
                          {#if branch?.branchName}<code>{branch.branchName}</code>{/if}
                          <span class="status" data-family={artifactBranchFamily(branch)}>{artifactBranchStateLabel(branch)}</span>
                          {#if (branch?.pendingMetadataCount ?? 0) > 0}
                            <span class="status" data-family="waiting" data-numeric>
                              {`${branch!.pendingMetadataCount} metadata ${branch!.pendingMetadataCount === 1 ? 'update' : 'updates'} pending`}
                            </span>
                          {/if}
                          {#if canInitializeArtifactBranch(branch) || canAcknowledgeArtifactBranchDrift(branch) || canRecheckArtifactBranch(branch)}
                            <div class="rail-actions">
                              {#if canInitializeArtifactBranch(branch)}
                                <button type="button" disabled={busy} aria-label={`Initialize artifact branch for ${connection.name}`}
                                  onclick={() => runArtifactBranchAction(connection.id, 'initialize')}>Initialize</button>
                              {/if}
                              {#if canAcknowledgeArtifactBranchDrift(branch)}
                                <button type="button" disabled={busy} aria-label={`Acknowledge drift for ${connection.name}`}
                                  onclick={() => runArtifactBranchAction(connection.id, 'acknowledge-drift')}>Acknowledge drift</button>
                              {/if}
                              {#if canRecheckArtifactBranch(branch)}
                                <button type="button" disabled={busy} aria-label={`Recheck artifact branch for ${connection.name}`}
                                  onclick={() => runArtifactBranchAction(connection.id, 'recheck')}>Recheck</button>
                              {/if}
                            </div>
                          {/if}
                        </div>
                        {#if reason}<p class="muted artifact-branch-reason">{reason}</p>{/if}
                      </div>
                    {/if}
                  </li>
                {/each}
              </ul>
            {:else}
              <p class="muted empty-note">No repositories connected yet. Paste a GitHub repository URL above to start authorization.</p>
            {/if}
          </div>

          <div class="band">
            <div class="band-head">
              <div>
                <h2>Copilot access</h2>
                {#if settings.copilotEnabled}
                  <p class="muted desc">Link your GitHub Copilot account separately to check models and account quota. This check does not start a task.</p>
                {/if}
              </div>
              {#if settings.copilotEnabled}
                <button type="button" disabled={busy} onclick={() => start({ intent: 'link_copilot', hostId: 'github.com' })}>Link GitHub Copilot</button>
              {/if}
            </div>
            {#if settings.copilotEnabled}
              {#if copilotAccounts.length > 0}
                <div class="copilot-list">
                  {#each copilotAccounts as account (account.id)}
                    <div class="copilot-account">
                      <div class="account-row">
                        <span class="account-identity">
                          <strong>{account.accountLabel}</strong>
                          {#if account.id === defaultCopilotAccount}
                            <span class="status" data-family="ready">Default for new tasks</span>
                          {/if}
                          {#if account.state === 'needs_auth'}
                            <span class="status" data-family="action">Needs reconnect</span>
                          {/if}
                        </span>
                        <div class="controls">
                          {#if account.state === 'needs_auth'}
                            <button type="button" disabled={busy}
                              onclick={() => start({ intent: 'reconnect_copilot', copilotAccountId: account.id })}>{`Reconnect Copilot for ${account.accountLabel}`}</button>
                          {:else}
                            <button type="button" disabled={busy}
                              onclick={() => checkCatalog(account.id)}>{`Check Copilot catalog for ${account.accountLabel}`}</button>
                            {#if account.id !== defaultCopilotAccount}
                              <button type="button" disabled={busy}
                                onclick={() => setDefaultCopilotAccount(account.id)}>{`Use ${account.accountLabel} as default`}</button>
                            {/if}
                          {/if}
                          {#if account.id === defaultCopilotAccount}
                            <button type="button" disabled={busy} onclick={() => setDefaultCopilotAccount(null)}>Clear default</button>
                          {/if}
                        </div>
                      </div>
                      {#if catalog?.accountId === account.id}
                        <div class="catalog-box" aria-live="polite">
                          <div class="catalog-section">
                            <h3>Account quota</h3>
                            {#if catalog.data.quota?.length}
                              <ul class="quota-grid">
                                {#each catalog.data.quota as quota (quota.kind)}
                                  {@const pct = quotaPercent(quota.used, quota.limit, quota.unlimited)}
                                  <li class="quota-cell">
                                    <div class="quota-top">
                                      <strong>{quotaLabels.get(quota.kind)}</strong>
                                      {#if quota.unlimited}
                                        <span class="status" data-family="ready">Unlimited</span>
                                      {:else if quota.limit !== null}
                                        <span class="mono-num" data-numeric>{pct}%</span>
                                      {/if}
                                    </div>
                                    <div class="quota-bar" aria-hidden="true">
                                      <span class="quota-fill" class:unlimited={quota.unlimited} style={`inline-size: ${pct}%`}></span>
                                    </div>
                                    <div class="quota-foot">
                                      <span data-numeric>{quota.limit === null ? `${quota.used.toLocaleString('en-US')} requests used` : `${quota.used.toLocaleString('en-US')} / ${quota.limit.toLocaleString('en-US')} requests used`}</span>
                                      {#if quota.resetsAt}<span class="muted">Resets <When at={quota.resetsAt} now={catalog.checkedAt} ago /></span>{/if}
                                    </div>
                                  </li>
                                {/each}
                              </ul>
                            {:else}
                              <p class="muted">{catalog.data.quota ? 'No quota reported for this account.' : 'Account quota could not be read.'}</p>
                            {/if}
                          </div>

                          <div class="catalog-section">
                            <h3>Models</h3>
                            {#if catalog.data.models?.length}
                              <div class="model-table-wrap">
                                <div class="model-head" aria-hidden="true">
                                  <span>Model</span>
                                  <span>Reasoning</span>
                                  <span>Token pricing</span>
                                  <span></span>
                                </div>
                                <ul class="model-table">
                                  {#each catalog.data.models as model}
                                    <li class="model-row">
                                      <div class="model-name">
                                        <strong>{model.name}</strong>
                                        <span class="status" data-family={model.policy === 'enabled' ? 'ready' : 'waiting'}>{model.policy}</span>
                                      </div>
                                      <span class="muted model-reasoning">{model.reasoning.join(', ')}</span>
                                      {#if model.tokenPricing}
                                        {@const price = model.tokenPricing}
                                        <span class="muted model-pricing" data-numeric>{`Input ${price.inputPrice ?? 'not reported'}, output ${price.outputPrice ?? 'not reported'} ${price.unit === 'ai_credits' ? 'AI credits' : 'nano-AI units'} per ${price.batchSize} tokens`}</span>
                                      {:else}
                                        <span class="muted model-pricing"></span>
                                      {/if}
                                      {#if runDefaultsStatus === 'ready' && model.policy === 'enabled'}
                                        <button type="button" class="quick-assign" disabled={busy} onclick={() => assignCatalogModelToCrew(model)}>Use for crew</button>
                                      {/if}
                                    </li>
                                  {/each}
                                </ul>
                              </div>
                            {:else}
                              <p class="muted">{catalog.data.models ? 'No models reported for this account.' : 'Models could not be read.'}</p>
                            {/if}
                          </div>
                        </div>
                      {/if}
                    </div>
                  {/each}
                </div>
              {:else}
                <p class="muted empty-note">No Copilot account linked yet. Link an account to inspect quota and list models for runs.</p>
              {/if}
            {:else}
              <p class="desc">Not verified in this portal. GitHub sign-in does not verify Copilot access or a Copilot plan.</p>
              <a href="https://github.com/arolariu/software-factory#check-copilot-access">Read about the operator access check</a>
            {/if}
          </div>
        </div>

        <!-- Tab 2: Crew & Loadouts -->
        <div
          id="panel-crew"
          class="panel"
          role="tabpanel"
          aria-labelledby="settings-tab-crew"
          hidden={activeTab !== 'crew'}
        >
          {#if settings.copilotEnabled && runDefaultsStatus !== 'hidden'}
            <div class="band run-defaults">
              {#if runDefaultsStatus === 'failed'}
                <h2 id="run-defaults-heading">Run defaults</h2>
                <p role="alert">Run defaults could not be read. Reload this page to try again.</p>
              {:else}
                <form class="crew-form" aria-labelledby="run-defaults-heading" onsubmit={(event) => { event.preventDefault(); saveRunDefaults(); }}>
                  <div class="band-head">
                    <div class="crew-head-left">
                      <h2 id="run-defaults-heading">Run defaults</h2>
                      <label class="inline-select" for="run-work-mode">
                        <span>Work mode</span>
                        <select id="run-work-mode" bind:value={runWorkMode}>
                          <option value="">No default</option>
                          <option value="github_managed">{workModeLabel.github_managed}</option>
                          <option value="factory_managed">{workModeLabel.factory_managed}</option>
                          <option value="byoc">{workModeLabel.byoc}</option>
                        </select>
                      </label>
                      {#if runDefaultsDirty}<span class="status" data-family="action">Unsaved changes</span>{/if}
                    </div>
                    <div class="controls">
                      {#if canMatchAllModels}
                        <button type="button" disabled={busy} onclick={applyPlannerModelToAll}>Match all to Planner</button>
                      {/if}
                      <button class="primary" type="submit" disabled={busy}>Save</button>
                    </div>
                  </div>
                  {#if stagedModelNote}<p class="notice staged-note" role="status">{stagedModelNote}</p>{/if}
                  {#if runModelsNote}<p class="muted model-note" id="run-models-note" role="status">{runModelsNote}</p>{/if}

                  <div class="crew-strip">
                    {@render byocStation('planner', '1. Planner', 'Planner model', 'run-planner-model', plannerModel, (v) => { plannerModel = v; })}
                    {@render byocStation('implementer', '2. Implementer', 'Implementer model', 'run-implementer-model', implementerModel, (v) => { implementerModel = v; })}
                    {@render byocStation('reviewer', '3. Reviewer', 'Reviewer model', 'run-reviewer-model', reviewerModel, (v) => { reviewerModel = v; })}

                    <div class="station station-model-only">
                      <div class="station-head">
                        <span class="station-title">4. Merger</span>
                        <span class="status" data-family="waiting">Model only</span>
                      </div>
                      <label for="run-merger-model">Merger model</label>
                      <select id="run-merger-model" bind:value={mergerModel} aria-describedby={runModelsNote ? 'run-models-note' : undefined}>
                        {@render runModelOptions(mergerModel)}
                      </select>
                      <span class="station-meta">No BYOC loadout</span>
                    </div>
                  </div>
                </form>
              {/if}
            </div>
          {/if}

          <div class="band">
            <DefaultLoadouts
              bind:activeRole={activeCrewRole}
              showRoleSwitcher={!(settings.copilotEnabled && runDefaultsStatus === 'ready')}
              onSummary={(summary) => { loadoutsSummary = summary; }}
            />
          </div>

          <div class="band directory-band">
            <div class="band-head">
              <div>
                <h2>Agent capabilities</h2>
                <p class="muted desc">Manage versioned skills, plugins, and MCP servers for BYOC role loadouts. Every save keeps a version, and built-ins stay read-only.</p>
              </div>
              <div class="controls">
                <a class="control-link" href="/settings/skills">Skills{#if loadoutsSummary}<span class="count-tag" data-numeric>{loadoutsSummary.skillCount}</span>{/if}</a>
                <a class="control-link" href="/settings/mcp-servers">MCP servers{#if loadoutsSummary}<span class="count-tag" data-numeric>{loadoutsSummary.serverCount}</span>{/if}</a>
              </div>
            </div>
          </div>
        </div>

        <!-- Tab 3: Compute & Runs -->
        <div
          id="panel-compute"
          class="panel"
          role="tabpanel"
          aria-labelledby="settings-tab-compute"
          hidden={activeTab !== 'compute'}
        >
          <div class="band">
            <form class="team-runs" onsubmit={(event) => { event.preventDefault(); saveTeamRuns(currentSettings); }}>
              <div class="band-head">
                <div>
                  <h2>Team runs</h2>
                  <p class="muted desc">Choose which run modes to allow for issues in connected GitHub repositories.</p>
                </div>
                <button class="primary" type="submit" disabled={busy}>Save team runs</button>
              </div>

              <div class="device-row">
                <label class="field-pair" for="device-label">
                  <span>Device name</span>
                  <input id="device-label" type="text" bind:value={deviceLabel} maxlength="64" required />
                </label>
                <label class="field-pair" for="factory-max-concurrent">
                  <span>Max concurrent local sessions (1–8)</span>
                  <input
                    id="factory-max-concurrent"
                    type="number"
                    min="1"
                    max="8"
                    step="1"
                    bind:value={factoryManagedMaxConcurrent}
                    aria-describedby="factory-max-concurrent-hint"
                    required
                  />
                </label>
              </div>
              <p class="hint" id="factory-max-concurrent-hint">
                Instance-wide limit for parallel Factory-managed Copilot SDK sessions on this host (each run uses at most 1 active session; extra turns wait in a FIFO queue).
              </p>

              <fieldset class="lanes-group">
                <legend>Team runs</legend>
                <div class="lanes">
                  {#each runtimeLanes as lane (lane.value)}
                    <label class="lane" class:selected={teamRunsMode === lane.value}>
                      <span class="lane-head">
                        <span class="lane-title">
                          <input type="radio" name="team-runs-mode" value={lane.value} bind:group={teamRunsMode} />
                          <strong>{lane.title}</strong>
                        </span>
                        <span class="status" data-family={teamRunsMode === lane.value ? lane.family : 'waiting'}>
                          {teamRunsMode === lane.value ? 'Selected' : lane.badge}
                        </span>
                      </span>
                      <span class="lane-desc">{lane.summary}</span>
                      <span class="lane-tracks" aria-hidden="true">
                        <span class="track-pill" class:lit={lane.github}>GitHub cloud</span>
                        <span class="track-pill" class:lit={lane.factory}>Factory host</span>
                        <span class="track-pill" class:lit={lane.byoc}>BYOC runner</span>
                      </span>
                    </label>
                  {/each}
                </div>
              </fieldset>

              <div class="evidence-row" class:enabled={visualEvidenceEnabled}>
                <div class="evidence-control">
                  <label class="checkbox">
                    <input type="checkbox" bind:checked={visualEvidenceEnabled} aria-describedby="visual-evidence-hint" />
                    <span>Require before/after visual evidence for frontend runs</span>
                  </label>
                  <p class="hint" id="visual-evidence-hint">
                    When off, the factory skips screenshot checks and requests, including screenshot prompts in issue drafts.
                  </p>
                </div>
                <div class="filmstrip" aria-hidden="true">
                  <span class="frame" class:active={visualEvidenceEnabled}>Before</span>
                  <svg class="arrow-icon" viewBox="0 0 24 24"><path d="M5 12h14m-5-5 5 5-5 5" /></svg>
                  <span class="frame after" class:active={visualEvidenceEnabled}>After</span>
                  <span class="status" data-family={visualEvidenceEnabled ? 'ready' : 'waiting'}>
                    {visualEvidenceEnabled ? 'Required' : 'Skipped'}
                  </span>
                </div>
              </div>
            </form>
          </div>

          <div class="band">
            <div class="band-head">
              <div>
                <h2>BYOC runners</h2>
                <p class="muted desc">Pair compute you control over iroh QUIC to run isolated BYOC container sessions with pinned skills, plugins, and remote HTTPS MCP tools.</p>
              </div>
              <a class="control-link" href="/settings/runners">Manage runners</a>
            </div>
            <div class="runner-ledger">
              <div class="runner-head">
                <div class="runner-head-meta">
                  <strong>iroh QUIC gateway</strong>
                  {#if runnersData}
                    <span class="status" data-family={gatewayFamilies[runnersData.gateway.state]}>
                      {runnersData.gateway.state}
                    </span>
                    <span class="muted" data-numeric>
                      {`${plural(runnersData.runners.length, 'runner')} paired · session limit ${runnersData.settings.accountSessionLimit}`}
                    </span>
                  {:else}
                    <span class="muted">Runner status unavailable</span>
                  {/if}
                </div>
              </div>
              {#if runnersData && runnersData.runners.length > 0}
                <ul class="runner-list">
                  {#each runnersData.runners as runner (runner.id)}
                    <li class="runner-item">
                      <span class="runner-name">
                        <strong>{runner.name}</strong>
                        {#if runner.isDefault}<span class="chip">Default</span>{/if}
                        <span class="muted provenance">{`${runner.platform}/${runner.arch}`}</span>
                      </span>
                      <span class="runner-state">
                        <span class="muted" data-numeric>{`${runner.runningSessions}/${runner.capacity} sessions`}</span>
                        <span class="status" data-family={runner.online ? 'ready' : runner.state === 'needs_copilot' ? 'action' : 'waiting'}>
                          {runner.online ? 'Online' : runner.state === 'needs_copilot' ? 'Needs Copilot' : 'Offline'}
                        </span>
                      </span>
                    </li>
                  {/each}
                </ul>
              {:else}
                <div class="runner-empty">
                  <span class="muted">No runners paired yet. Pair a Rust runner on your machine or VM from the Runners page to start BYOC runs.</span>
                </div>
              {/if}
            </div>
          </div>

          <div class="band directory-band">
            <div class="band-head">
              <span class="muted dir-label">Factory capabilities &amp; compute</span>
              <div class="controls">
                <a class="control-link" href="/settings/skills">Skills{#if loadoutsSummary}<span class="count-tag" data-numeric>{loadoutsSummary.skillCount}</span>{/if}</a>
                <a class="control-link" href="/settings/mcp-servers">MCP servers{#if loadoutsSummary}<span class="count-tag" data-numeric>{loadoutsSummary.serverCount}</span>{/if}</a>
                <a class="control-link" href="/settings/runners">Runners{#if runnersData}<span class="count-tag" data-numeric>{runnersData.runners.length}</span>{/if}</a>
              </div>
            </div>
          </div>
        </div>

        <!-- Tab 4: Preferences -->
        <div
          id="panel-preferences"
          class="panel"
          role="tabpanel"
          aria-labelledby="settings-tab-preferences"
          hidden={activeTab !== 'preferences'}
        >
          <div class="band" id="keyboard-shortcuts">
            <ShortcutSetting />
          </div>
        </div>
      </div>
  {:else if setup}
    <div class="sheet">
      <div class="band approval">
        {#if setup.state === 'unclaimed' && !paired}
          <h2>Pair this browser</h2>
          <p>Generate a setup code in the host terminal, then enter it here.</p>
          <label class="pair-field">Host pairing code <input type="password" bind:value={code} autocomplete="off" /></label>
          <button class="primary" type="button" onclick={pair} disabled={busy || !code}>Pair this browser</button>
        {:else if setup.signInAvailable}
          <h2>Sign in</h2>
          <p>Use your own GitHub account. You’ll approve a device code in a separate tab.</p>
          <button class="primary" type="button" disabled={busy} onclick={() => start({ intent: 'sign_in', hostId: 'github.com' })}>Sign in with GitHub</button>
        {:else}
          <p>Public GitHub sign-in is not configured on this instance.</p>
        {/if}
      </div>
      <div class="band" id="keyboard-shortcuts">
        <ShortcutSetting />
      </div>
    </div>
  {:else if busy}
    <div class="sheet">
      <p class="notice" role="status">Loading Factory settings...</p>
      <div class="band" id="keyboard-shortcuts">
        <ShortcutSetting />
      </div>
    </div>
  {:else}
    <div class="sheet">
      <div class="band" id="keyboard-shortcuts">
        <ShortcutSetting />
      </div>
    </div>
  {/if}
  </section>
</div>

<style>
  .settings-wrap { max-inline-size: 70rem; min-inline-size: 0; overflow-wrap: anywhere; }
  .settings { min-inline-size: 0; }
  .banner-notice { margin-block-end: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); }
  .instance-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-label);
  }
  .instance-pill code { font-family: var(--mono); color: var(--ink); font-weight: 600; }

  /* Flush Folder Blueprint Tabs */
  .folder-tabs {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 4px;
    position: relative;
    z-index: 2;
  }
  .ftab {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 3px;
    min-height: 0;
    padding: 8px 10px 9px;
    border: 1px solid var(--line);
    border-bottom: 0;
    border-radius: var(--radius) var(--radius) 0 0;
    background: var(--chrome);
    color: var(--muted);
    text-align: start;
    font-weight: 600;
    transition: background-color var(--motion), color var(--motion), border-color var(--motion);
  }
  .ftab:hover:not(.active) { background: var(--rail); color: var(--ink); }
  .ftab.active {
    background: var(--surface);
    color: var(--ink);
    border-color: var(--line);
    border-top: 2px solid var(--action);
    margin-bottom: -1px;
    padding-top: 7px;
    padding-bottom: 10px;
  }
  .ftab-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .ftab-label { display: inline-flex; align-items: center; gap: 5px; font-size: var(--text-body); font-weight: 700; min-inline-size: 0; white-space: nowrap; }
  .ftab .status { flex: none; white-space: nowrap; }
  .tab-icon { inline-size: 14px; block-size: 14px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; flex: none; }
  .ftab.active .tab-icon { color: var(--action); }
  .ftab-meta { font-family: var(--mono); font-size: var(--text-label); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* Single-column flush ruled ledger */
  .ledger {
    position: relative;
    z-index: 1;
    border: 1px solid var(--line);
    border-radius: 0 0 var(--radius) var(--radius);
    background: var(--surface);
  }
  .panel[hidden] { display: none; }
  .band { display: grid; gap: var(--space-3); padding: 12px 14px; border-top: 1px solid var(--line); }
  .band:first-child { border-top: 0; }
  .band-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-4); }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.35; }
  h3 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.35; }
  .desc { margin: 2px 0 0; font-size: var(--text-label); max-inline-size: 72ch; }
  .empty-note { margin: 0; font-size: var(--text-label); }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .provenance { font-family: var(--mono); font-size: var(--text-label); }
  .mono-num { font-family: var(--mono); font-size: var(--text-label); color: var(--muted); }

  /* Owner account strip */
  .owner-strip { display: flex; align-items: center; gap: 10px; }
  .avatar {
    display: grid;
    place-items: center;
    inline-size: 28px;
    block-size: 28px;
    border-radius: 99px;
    background: var(--selection);
    color: var(--action);
    font-size: var(--text-label);
    font-weight: 700;
    flex: none;
  }
  .owner-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; }
  .owner-name { margin: 0; font-weight: 600; }
  .owner-meta .provenance { margin: 0; }

  /* Repository connections & artifact branch wiring rails */
  .connect-form { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-2); }
  .connect-field { flex: 1 1 18rem; display: grid; gap: 3px; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .connect-field input { inline-size: 100%; }
  .wire-list { display: grid; margin: 0; padding: 0; list-style: none; border-top: 1px solid var(--line); }
  .wire-row {
    display: grid;
    gap: 8px;
    padding: 10px 2px;
    border-top: 1px solid var(--line);
  }
  .wire-row:first-child { border-top: 0; }
  .wire-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .connection-name { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .artifact-branch { display: grid; gap: 4px; padding: 7px 10px; border-radius: var(--radius); background: var(--canvas); }
  .wire-rail { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-size: var(--text-label); }
  .rail-origin { font-family: var(--mono); color: var(--muted); }
  .wire-track {
    flex: 1 1 2rem;
    min-inline-size: 18px;
    block-size: 2px;
    background: repeating-linear-gradient(90deg, var(--stroke) 0 5px, transparent 5px 9px);
  }
  .wire-track.ready { background: repeating-linear-gradient(90deg, var(--action) 0 5px, transparent 5px 9px); }
  .wire-rail code { font-family: var(--mono); color: var(--ink); font-weight: 600; overflow-wrap: anywhere; }
  .rail-actions { display: inline-flex; flex-wrap: wrap; gap: 6px; margin-inline-start: auto; }
  .artifact-branch-reason { margin: 0; font-size: var(--text-label); }

  /* Copilot access, quota meters, and ruled model table */
  .copilot-list { display: grid; border-top: 1px solid var(--line); }
  .copilot-account {
    display: grid;
    gap: var(--space-3);
    padding: 10px 0 2px;
    border-top: 1px solid var(--line);
  }
  .copilot-account:first-child { border-top: 0; }
  .account-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .account-identity { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .catalog-box { display: grid; gap: var(--space-3); padding-top: var(--space-3); border-top: 1px solid var(--line); }
  .catalog-section { display: grid; gap: var(--space-2); }
  .catalog-section > p { margin: 0; font-size: var(--text-label); }
  .quota-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    overflow: hidden;
  }
  .quota-cell {
    display: grid;
    gap: 5px;
    padding: 8px 10px;
    border-inline-start: 1px solid var(--line);
  }
  .quota-cell:first-child { border-inline-start: 0; }
  .quota-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: var(--text-label); }
  .quota-bar { block-size: 6px; border-radius: 99px; background: var(--quiet); overflow: hidden; }
  .quota-fill { display: block; block-size: 100%; background: var(--action); border-radius: 99px; transition: inline-size var(--motion); }
  .quota-fill.unlimited { background: var(--green-mark); }
  .quota-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; font-size: var(--text-label); }
  .model-table-wrap {
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }
  .model-head, .model-row {
    display: grid;
    grid-template-columns: minmax(150px, 1.15fr) minmax(90px, .65fr) minmax(160px, 1.45fr) auto;
    align-items: center;
    gap: 6px 12px;
    padding: 6px 8px;
    font-size: var(--text-label);
  }
  .model-head {
    background: var(--quiet);
    color: var(--muted);
    font-weight: 700;
    border-bottom: 1px solid var(--line);
  }
  .model-table {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .model-row { border-top: 1px solid var(--line); }
  .model-row:first-child { border-top: 0; }
  .model-name { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .model-name strong { font-size: var(--text-body); }
  .model-reasoning, .model-pricing { font-size: var(--text-label); }
  .quick-assign { min-height: 24px; padding: 1px 8px; font-size: var(--text-label); justify-self: end; }

  /* Tab 2: Run defaults & 4-station Crew Pipeline */
  .crew-form { display: grid; gap: var(--space-3); }
  .crew-head-left { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  .inline-select { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .staged-note { border: 1px solid var(--line); border-radius: var(--radius); font-size: var(--text-label); }
  .model-note { margin: 0; font-size: var(--text-label); }
  .crew-strip {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    overflow: hidden;
  }
  .station {
    display: grid;
    gap: 5px;
    align-content: start;
    padding: 9px 10px;
    border-inline-start: 1px solid var(--line);
    transition: background-color var(--motion);
  }
  .station:first-child { border-inline-start: 0; }
  .station.selected { background: var(--selection); box-shadow: inset 0 2px 0 var(--action); }
  .station-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .station-pick {
    min-height: 24px;
    padding: 0 2px;
    border: 0;
    background: transparent;
    color: var(--ink);
    font-size: var(--text-body);
    font-weight: 700;
    text-align: start;
  }
  .station-pick:hover { background: transparent; color: var(--action); }
  .station-title { font-size: var(--text-body); font-weight: 700; color: var(--ink); }
  .station label { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .station select { inline-size: 100%; font-size: var(--text-label); }
  .station-meta { font-size: var(--text-label); color: var(--muted); }

  /* Tab 3: Team runs lanes, Visual evidence preview, BYOC runners */
  .team-runs { display: grid; gap: var(--space-3); }
  .device-row { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-3); }
  .field-pair { display: grid; gap: 3px; flex: 0 1 18rem; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .field-pair input { inline-size: 100%; }
  .lanes-group { display: grid; gap: var(--space-2); margin: 0; padding: 0; border: 0; min-inline-size: 0; }
  .lanes-group > legend { padding: 0; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .lanes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-2); }
  .lane {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 5px;
    min-height: 0;
    padding: 9px 11px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    color: var(--ink);
    text-align: start;
    font-weight: 400;
    cursor: pointer;
    transition: border-color var(--motion), background-color var(--motion);
  }
  .lane:hover { border-color: var(--stroke); background: var(--quiet); }
  .lane.selected { border-color: var(--action); background: var(--selection); }
  .lane-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; }
  .lane-title { display: inline-flex; align-items: flex-start; gap: 6px; }
  .lane-title input { flex: none; inline-size: 15px; block-size: 15px; min-height: auto; margin: 2px 0 0; accent-color: var(--action); }
  .lane-head strong { line-height: 1.3; }
  .lane-head .status { flex: none; white-space: nowrap; }
  .lane-desc { font-size: var(--text-label); color: var(--muted); padding-inline-start: 21px; }
  .lane-tracks { display: flex; flex-wrap: wrap; gap: 5px; margin-top: auto; padding-top: 2px; padding-inline-start: 21px; }
  .track-pill {
    padding: 1px 6px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--muted);
    font: var(--text-label)/1.3 var(--mono);
  }
  .track-pill.lit { border-color: var(--action); background: var(--action); color: var(--surface); }

  .evidence-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: 9px 11px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    transition: border-color var(--motion), background-color var(--motion);
  }
  .evidence-row.enabled { border-color: color-mix(in srgb, var(--action) 55%, var(--line)); background: var(--surface); }
  .evidence-control { display: grid; gap: 3px; flex: 1 1 20rem; }
  .checkbox { display: inline-flex; align-items: center; gap: 8px; color: var(--ink); font-weight: 600; cursor: pointer; }
  .checkbox input { inline-size: 15px; block-size: 15px; min-height: auto; margin: 0; accent-color: var(--action); }
  .hint { margin: 0; padding-inline-start: 23px; font-size: var(--text-label); color: var(--muted); }
  .filmstrip { display: inline-flex; align-items: center; gap: 6px; }
  .frame {
    display: grid;
    place-items: center;
    inline-size: 56px;
    block-size: 34px;
    border: 1px dashed var(--stroke);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--muted);
    font: var(--text-label)/1 var(--mono);
  }
  .frame.active { border-style: solid; border-color: var(--stroke); color: var(--ink); }
  .frame.after.active { border-color: var(--action); background: var(--selection); color: var(--action-hover); font-weight: 700; }
  .arrow-icon { inline-size: 14px; block-size: 14px; fill: none; stroke: var(--muted); stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }

  .runner-ledger { border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; background: var(--surface); }
  .runner-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 11px; background: var(--quiet); border-bottom: 1px solid var(--line); font-size: var(--text-label); }
  .runner-head-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .runner-list { margin: 0; padding: 0; list-style: none; }
  .runner-item { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 11px; border-top: 1px solid var(--line); font-size: var(--text-label); }
  .runner-item:first-child { border-top: 0; }
  .runner-name, .runner-state { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .runner-empty { padding: 9px 11px; font-size: var(--text-label); }

  /* Directory footer bands */
  .directory-band { background: var(--canvas); }
  .dir-label { font-size: var(--text-label); font-weight: 600; }
  .count-tag {
    display: inline-flex;
    align-items: center;
    padding: 0 5px;
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--muted);
    font-family: var(--mono);
    font-size: var(--text-label);
  }

  /* Signed-out / Device approval flows */
  .approval { min-block-size: 9rem; justify-items: start; }
  .approval p { margin: 0; max-inline-size: 68ch; }
  .pair-field { display: grid; gap: 4px; max-inline-size: 21rem; inline-size: 100%; color: var(--muted); font-weight: 600; }
  .device-code-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  .device-code {
    display: inline-block;
    font: var(--text-figure)/1.2 var(--mono);
    font-weight: 650;
    letter-spacing: .05em;
    background: var(--quiet);
    color: var(--ink);
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    padding: .35rem .7rem;
    user-select: all;
  }
  .device-code::selection { background: var(--action); color: var(--surface); }

  @media (max-width: 1020px) {
    .folder-tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .ftab { border-bottom: 1px solid var(--line); border-radius: var(--radius); }
    .ftab.active { margin-bottom: 0; padding-bottom: 9px; border-bottom-color: var(--action); }
    .ledger { border-radius: var(--radius); margin-top: 6px; }
  }
  @media (max-width: 860px) {
    .crew-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .station { border-inline-start: 0; border-top: 1px solid var(--line); }
    .station:nth-child(even) { border-inline-start: 1px solid var(--line); }
    .station:nth-child(-n+2) { border-top: 0; }
    .lanes { grid-template-columns: 1fr; }
    .quota-cell { border-inline-start: 0; border-top: 1px solid var(--line); }
    .quota-cell:first-child { border-top: 0; }
    .model-head { display: none; }
    .model-row { grid-template-columns: 1fr; gap: 4px; }
    .quick-assign { justify-self: start; }
  }
  @media (max-width: 560px) {
    .folder-tabs { grid-template-columns: 1fr; }
    .crew-strip { grid-template-columns: 1fr; }
    .station:nth-child(even) { border-inline-start: 0; }
    .station:nth-child(2) { border-top: 1px solid var(--line); }
    .field-pair { flex: 1 1 100%; }
    .band { padding: 10px 11px; }
    .rail-actions { margin-inline-start: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ftab, .quota-fill, .station, .lane, .evidence-row { transition: none; }
  }
</style>

