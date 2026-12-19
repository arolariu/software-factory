<script lang="ts">
  import { context, type Context } from '@opentelemetry/api';
  import { onMount, tick } from 'svelte';
  import type { RunnersResponseDto } from '../../../shared/slices/runners/schemas.js';
  import type { AuthorizationIntent, CopilotAccountsDto, MeDto } from '../../../shared/slices/identity/schemas.js';
  import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
  import { DEFAULT_FACTORY_MANAGED_CONCURRENT } from '../../../shared/slices/settings/constants.js';
  import type { FlowStatus, InstanceSettings, SetupStatus } from '../../../shared/slices/settings/schemas.js';
  import type { LoadoutsSummary } from '../loadouts/DefaultLoadouts.svelte';
  import { readRunners, RunnerApiError } from '../runners/api.js';
  import { useShell } from '../../shell/context.js';
  import { readCopilotCatalog, readOwner, requestVersion } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import { pageTitles, settingsSection, type SettingsTab } from '../../shell/routing/routes.js';
  import { logUiEvent } from '../../shell/telemetry/logger.js';
  import { icons } from '../../shell/ui/icons.js';
  import { tabKeys } from '../../shell/ui/keys.js';
  import {
    cancelDeviceFlowAction, checkDeviceFlowAction, disconnectRepositoryAction, fetchActiveDeviceFlow, fetchConnections,
    fetchCopilotAccounts, fetchInstanceSettings, fetchRunDefaults, fetchSetupStatus, inspectCatalogAction,
    pairBrowserAction, runArtifactBranchLifecycleAction, saveRunDefaultsAction, saveTeamRunsAction,
    setDefaultCopilotAction, startDeviceFlowAction, toggleRepositoryPolicyAction,
  } from './api.js';
  import AgenticSettingsTab from './components/AgenticSettingsTab.svelte';
  import ConnectionsSettingsTab, { disconnectBinding, disconnectRequest } from './components/ConnectionsSettingsTab.svelte';
  import RuntimesSettingsTab from './components/RuntimesSettingsTab.svelte';
  import SetupClaimPanel from './components/SetupClaimPanel.svelte';
  import {
    ARTIFACT_POLL_INTERVAL_MS, COMPUTE_BADGES, DEFAULT_PHASE_PANE_WIDTH_PX, MANAGEMENT_TELEMETRY_COMPONENT,
    MAX_ARTIFACT_POLL_ATTEMPTS, SETTINGS_ACTION_ERROR_MESSAGE, SETTINGS_SAVED_TOAST_MESSAGE,
  } from './constants.js';
  import type {
    ArtifactBranchAction, CatalogModel, CopilotCatalogInspection, DeviceApprovalFlow,
    PhaseTab, RunDefaults, RunModelsState, RuntimeTab, StatusBadge,
  } from './types.js';

  const shell = useShell();
  const { initialHash = location.hash, onSignOut }: { initialHash?: string; onSignOut: () => Promise<void> } = $props();

  let activeTab = $state<SettingsTab>('connections');
  let repo = $state('');
  let phase = $state<PhaseTab>('planner');
  let phaseWidth = $state(DEFAULT_PHASE_PANE_WIDTH_PX);
  let runtime = $state<RuntimeTab>('github');
  let width = $state(0);
  let loadoutsSummary = $state<LoadoutsSummary | null>();
  let runnersData = $state<RunnersResponseDto | null>();
  let relaySettings = $state<RunnersResponseDto['settings']>();
  const runnerReads = requestVersion();

  let setup = $state<SetupStatus>();
  let settings = $state<InstanceSettings>();
  let me = $state<MeDto>();
  let connections = $state<ConnectionsDto['items']>([]);
  let copilotAccounts = $state<CopilotAccountsDto['items']>([]);
  let defaultCopilotAccount = $state<string | null>(null);
  let catalog = $state<CopilotCatalogInspection>();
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
  const runModelLoads = requestVersion();
  const runModelsAccount = $derived(
    copilotAccounts.find((account) => account.id === defaultCopilotAccount)
      ?? copilotAccounts.find((account) => account.state !== 'needs_auth')
      ?? copilotAccounts[0],
  );

  let postConnectPoll = $state(false);
  let artifactPollAttempts = $state(0);
  let flow = $state<DeviceApprovalFlow>();
  let flowState = $state<FlowStatus['state']>('pending');
  let code = $state('');
  let teamRunsMode = $state<InstanceSettings['teamRuns']>('all');
  let visualEvidenceEnabled = $state(false);
  let factoryManagedMaxConcurrent = $state(DEFAULT_FACTORY_MANAGED_CONCURRENT);
  let deviceLabel = $state('');
  let paired = $state(false);
  let busy = $state(false);
  let message = $state('');
  const lifetime = new AbortController();

  const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;
  const modelNameFor = (id: string) => runModels.find((model) => model.id === id)?.name ?? id;

  const runDefaultsDirty = $derived(savedRunDefaults !== null && (
    (runWorkMode || null) !== (savedRunDefaults.workMode ?? null)
    || (plannerModel || null) !== (savedRunDefaults.plannerModel ?? null)
    || (implementerModel || null) !== (savedRunDefaults.implementerModel ?? null)
    || (reviewerModel || null) !== (savedRunDefaults.reviewerModel ?? null)
    || (mergerModel || null) !== (savedRunDefaults.mergerModel ?? null)
  ));

  const connectionsTabBadge = $derived.by((): StatusBadge => {
    const branchAttention = connections.some((c) => c.provider === 'github' && (c.artifactBranch?.state === 'drifted' || c.artifactBranch?.state === 'needs_recovery'));
    if (branchAttention || copilotAccounts.some((a) => a.state === 'needs_auth')) return { text: 'Action needed', family: 'action' };
    const pendingMeta = connections.reduce((sum, conn) => sum + (conn.artifactBranch?.pendingMetadataCount ?? 0), 0);
    if (pendingMeta > 0) return { text: `${pendingMeta} pending`, family: 'waiting' };
    return connections.length > 0 ? { text: 'Ready', family: 'ready' } : { text: 'Setup', family: 'waiting' };
  });

  const crewTabBadge = $derived.by((): StatusBadge => {
    if (runDefaultsDirty || loadoutsSummary?.unsaved) return { text: 'Unsaved', family: 'action' };
    if (loadoutsSummary === null || runDefaultsStatus === 'failed') return { text: 'Unavailable', family: 'action' };
    if (loadoutsSummary && !loadoutsSummary.ready) return { text: `${loadoutsSummary.blockedCount} blocked`, family: 'action' };
    return loadoutsSummary ? { text: 'Ready', family: 'ready' } : { text: 'Loading', family: 'waiting' };
  });

  const tabItems = $derived([
    {
      id: 'connections' as const, label: 'Connections', icon: icons['pull-requests'], badge: connectionsTabBadge,
      meta: `${plural(connections.length, 'repo')} · ${!settings?.copilotEnabled ? 'Copilot off' : copilotAccounts.length > 0 ? `${copilotAccounts.length} Copilot` : 'Copilot unlinked'}`,
    },
    {
      id: 'agentic' as const, label: 'Agentic Runs', icon: icons.skills, badge: crewTabBadge,
      meta: `${runDefaultsStatus === 'ready' ? (plannerModel ? modelNameFor(plannerModel) : 'No default model') : 'BYOC loadouts'} · ${loadoutsSummary ? plural(loadoutsSummary.totalTools, 'tool') : '4 phases'}`,
    },
    {
      id: 'runtimes' as const, label: 'Managed Runtimes', icon: icons.runners, badge: COMPUTE_BADGES[teamRunsMode],
      meta: `${settings?.deviceLabel || 'This host'} · ${runnersData ? plural(runnersData.runners.length, 'runner') : 'BYOC runners'}`,
    },
  ]);

  function followHash(hash: string) {
    const next = settingsSection(hash);
    if (next && next !== 'shortcuts') activeTab = next;
    if (hash.toLowerCase() === '#runners') runtime = 'byoc';
    if (['#compute', '#team-runs'].includes(hash.toLowerCase())) runtime = 'github';
  }

  function selectTab(tab: SettingsTab) {
    activeTab = tab;
    if (location.pathname === '/settings' || location.pathname === '/setup') {
      history.replaceState(history.state, '', `${location.pathname}${location.search}#${tab}`);
      shell.locationChanged();
    }
  }

  function assignCatalogModelToPhases(model: CatalogModel) {
    plannerModel = model.id;
    implementerModel = model.id;
    reviewerModel = model.id;
    mergerModel = model.id;
    stagedModelNote = `Staged ${model.name} for all roles — click Save to apply.`;
    selectTab('agentic');
  }

  async function perform(action: () => Promise<void>, saving = false) {
    if (busy) return;
    busy = true;
    message = '';
    try { await action(); }
    catch (error) {
      if (lifetime.signal.aborted) return;
      message = SETTINGS_ACTION_ERROR_MESSAGE;
      if (saving) {
        logUiEvent('error', 'UI_SETTINGS_SAVE_FAILED', { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT }, error);
        shell.notifyToast({ kind: 'error', message });
      }
    } finally { busy = false; }
  }

  async function loadSetup(traceContext?: Context) {
    setup = await fetchSetupStatus(lifetime.signal, traceContext);
    paired = setup.paired;
    return setup;
  }

  function applyRelaySettings(next: RunnersResponseDto['settings']) {
    if (!relaySettings || next.version >= relaySettings.version) relaySettings = next;
  }

  async function loadRunnersSummary(traceContext?: Context) {
    const ticket = runnerReads.next();
    runnersData = undefined;
    try {
      const body = await readRunners(lifetime.signal, traceContext);
      if (!runnerReads.current(ticket) || lifetime.signal.aborted) return;
      runnersData = Array.isArray(body.runners) && body.gateway && body.settings ? body : null;
      if (runnersData) applyRelaySettings(runnersData.settings);
    } catch (error) {
      if (!runnerReads.current(ticket) || lifetime.signal.aborted) return;
      runnersData = null;
      if (error instanceof RunnerApiError && (error.status === 401 || error.status === 403)) relaySettings = undefined;
    }
  }

  function showTeamRuns(current: InstanceSettings) {
    teamRunsMode = current.teamRuns;
    visualEvidenceEnabled = current.visualEvidenceEnabled;
    factoryManagedMaxConcurrent = current.factoryManagedMaxConcurrent ?? DEFAULT_FACTORY_MANAGED_CONCURRENT;
    deviceLabel = current.deviceLabel;
    shell.reportDeviceLabel?.(current.deviceLabel);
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

  async function loadRunDefaults(traceContext?: Context) {
    try {
      const loaded = await fetchRunDefaults(lifetime.signal, traceContext);
      if (loaded !== 'unsupported') showRunDefaults(loaded);
    } catch { runDefaultsStatus = 'failed'; }
  }

  async function load(traceContext?: Context) {
    const parentCtx = traceContext ?? context.active();
    catalog = undefined;
    copilotAccounts = [];
    defaultCopilotAccount = null;
    runDefaultsStatus = 'hidden';
    if ((await loadSetup(parentCtx)).signInAvailable) {
      const active = await fetchActiveDeviceFlow(lifetime.signal, parentCtx);
      flow = active.flow ?? undefined;
    }
    const owner = await readOwner(lifetime.signal, parentCtx);
    if (!owner || me?.user.id !== owner.user.id) {
      runnerReads.next();
      runnersData = undefined;
      relaySettings = undefined;
    }
    me = owner ?? undefined;
    if (!me) return;
    settings = await fetchInstanceSettings(lifetime.signal, parentCtx);
    showTeamRuns(settings);
    connections = (await fetchConnections(lifetime.signal, parentCtx)).items;
    void loadRunnersSummary(parentCtx);
    if (settings.copilotEnabled) {
      const { items, defaultAccountId } = await fetchCopilotAccounts(lifetime.signal, parentCtx);
      copilotAccounts = items;
      defaultCopilotAccount = defaultAccountId;
      await loadRunDefaults(parentCtx);
    }
  }

  onMount(() => {
    followHash(initialHash);
    const onHash = () => followHash(location.hash);
    const release = shell.guardLeave?.(() => {
      if (runDefaultsDirty || loadoutsSummary?.unsaved) return 'unsaved Agentic Runs settings';
      return !!settings && (
        teamRunsMode !== settings.teamRuns || visualEvidenceEnabled !== settings.visualEvidenceEnabled ||
        factoryManagedMaxConcurrent !== (settings.factoryManagedMaxConcurrent ?? DEFAULT_FACTORY_MANAGED_CONCURRENT) ||
        deviceLabel !== settings.deviceLabel
      );
    });
    window.addEventListener('hashchange', onHash);
    void perform(load);
    return () => {
      window.removeEventListener('hashchange', onHash);
      release?.();
      lifetime.abort();
    };
  });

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
      void fetchConnections(lifetime.signal)
        .then((next) => { if (!cancelled && !lifetime.signal.aborted) connections = next.items; })
        .catch(() => {})
        .finally(() => { if (!cancelled && !lifetime.signal.aborted) artifactPollAttempts += 1; });
    }, ARTIFACT_POLL_INTERVAL_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  });

  async function loadRunModels(account: CopilotAccountsDto['items'][number] | undefined) {
    const ticket = runModelLoads.next();
    runModels = [];
    runModelsState = !account ? 'unlinked' : account.state === 'needs_auth' ? 'reauth' : 'loading';
    if (!account || account.state === 'needs_auth') return;
    const models = await readCopilotCatalog(account.id, lifetime.signal).then((data) => data.models, () => null);
    if (!runModelLoads.current(ticket)) return;
    runModels = models?.filter((model) => model.policy === 'enabled') ?? [];
    runModelsState = models ? 'ready' : 'failed';
  }

  $effect(() => {
    if (runDefaultsStatus === 'ready') void loadRunModels(runModelsAccount);
  });

  const pair = () => void perform(async () => {
    const submitted = code.trim();
    code = '';
    await pairBrowserAction(submitted, lifetime.signal);
    paired = true;
  });

  const start = (intent: AuthorizationIntent) => {
    void perform(async () => { flow = await startDeviceFlowAction(intent, lifetime.signal); flowState = 'pending'; });
  };

  const check = (current: DeviceApprovalFlow) => void perform(async () => {
    await checkDeviceFlowAction(current.flowId, lifetime.signal, async (ctx) => {
      flow = undefined; postConnectPoll = true; artifactPollAttempts = 0;
      await load(ctx); shell.refreshSession?.();
    }, (next) => { flowState = next; });
  });

  const cancel = (current: DeviceApprovalFlow) => void perform(() =>
    cancelDeviceFlowAction(current.flowId, lifetime.signal, async (ctx) => { flow = undefined; if (!me) await loadSetup(ctx); }));

  const toggle = (previous: InstanceSettings) => void perform(async () => {
    settings = await toggleRepositoryPolicyAction(previous, lifetime.signal);
  });

  const saveTeamRuns = (previous: InstanceSettings) => void perform(async () => {
    settings = await saveTeamRunsAction(previous, {
      teamRuns: teamRunsMode, visualEvidenceEnabled, factoryManagedMaxConcurrent, deviceLabel,
    }, lifetime.signal);
    showTeamRuns(settings);
    shell.notifyToast({ kind: 'success', message: SETTINGS_SAVED_TOAST_MESSAGE });
  }, true);

  const checkCatalog = (accountId: string) => void perform(async () => {
    catalog = undefined;
    catalog = { accountId, data: await inspectCatalogAction(accountId, lifetime.signal), checkedAt: Date.now() };
  });

  const setDefaultCopilotAccount = (accountId: string | null) => void perform(async () => {
    await setDefaultCopilotAction(accountId, lifetime.signal);
    defaultCopilotAccount = accountId;
    shell.refreshSession?.();
  });

  const saveRunDefaults = () => void perform(async () => {
    showRunDefaults(await saveRunDefaultsAction({
      workMode: runWorkMode, plannerModel, implementerModel, reviewerModel, mergerModel,
    }, lifetime.signal));
    shell.notifyToast({ kind: 'success', message: SETTINGS_SAVED_TOAST_MESSAGE });
  }, true);

  let connectionsTab = $state<ReturnType<typeof ConnectionsSettingsTab>>();
  let disconnectReview = $state.raw<() => boolean>();

  // A later poll can restore the same values, but not the earlier consent.
  $effect(() => {
    if (disconnectReview && !disconnectReview()) disconnectReview = undefined;
  });

  async function reviewDisconnect(id: string): Promise<void> {
    const connection = () => connections.find((item) => item.id === id);
    const target = connection();
    if (!target || !me || busy || disconnectReview) return;
    const owner = shell.drafts, store = owner.forConnection(id), user = me.user.id;
    const reviewed = disconnectBinding(target), access = shell.accessVersion, trigger = document.activeElement;
    const current = () => activeTab === 'connections' && !flow && me?.user.id === user && shell.drafts === owner
      && owner.forConnection(id) === store && shell.accessVersion === access && disconnectBinding(connection()) === reviewed;
    disconnectReview = current;
    const confirmed = await shell.confirm?.(disconnectRequest(target));
    if (lifetime.signal.aborted) return;
    const valid = () => disconnectReview === current && current();
    const changed = () => {
      message = 'Repository access or the connection changed. Review the connection before disconnecting.';
      shell.refreshSession?.();
    };
    if (confirmed && (busy || !valid())) changed();
    else if (confirmed) await perform(async () => {
      const session = await readOwner(lifetime.signal);
      if (lifetime.signal.aborted) return;
      if (session?.user.id !== user || !valid()) return changed();
      const { items } = await fetchConnections(lifetime.signal);
      if (lifetime.signal.aborted) return;
      if (!valid()) return changed();
      if (!Array.isArray(items)) throw new Error('Invalid repository list');
      connections = items;
      if (!current()) return changed();
      const revoked = await disconnectRepositoryAction(id, lifetime.signal, valid, async (ctx) => {
        if (shell.drafts === owner && owner.forConnection(id) === store) owner.retireConnection(id);
        await load(ctx);
        shell.refreshSession?.();
      });
      if (!revoked && !lifetime.signal.aborted) changed();
    });
    if (disconnectReview === current) disconnectReview = undefined;
    await tick();
    if (!lifetime.signal.aborted) connectionsTab?.returnDisconnectFocus(trigger);
  }

  const runArtifactBranchAction = (connectionId: string, action: ArtifactBranchAction) => {
    artifactPollAttempts = 0;
    void perform(() => runArtifactBranchLifecycleAction(connectionId, action, lifetime.signal, (items) => { connections = items; }));
  };
</script>

<div class="settings-wrap">
  <PageHeader title={pageTitles.settings} context="Accounts, repositories and run configuration">
    {#snippet actions()}
      {#if me && settings}
        <span class="instance-pill"><span class="status" data-family="ready">Claimed</span><code>{settings.deviceLabel}</code></span>
      {/if}
    {/snippet}
  </PageHeader>

  <section class="settings" aria-label="Settings workspace">
    {#if message}<p class="notice banner-notice" role="alert">{message}</p>{/if}

    {#if flow || !(me && settings)}
      <SetupClaimPanel {flow} {flowState} bind:code {setup} {paired} {busy}
        onPair={pair} onStartSignIn={() => start({ intent: 'sign_in', hostId: 'github.com' })} onCheckFlow={check} onCancelFlow={cancel} />
    {:else}
      {@const currentSettings = settings}
      <div class="folder-tabs" bind:clientWidth={width} role="tablist" aria-label="Settings sections" use:tabKeys={(index) => selectTab(tabItems[index]!.id)}>
        {#each tabItems as tab (tab.id)}
          <button type="button" role="tab" id={`settings-tab-${tab.id}`} class="ftab" class:active={activeTab === tab.id}
            aria-label={tab.label} aria-describedby={`tab-meta-${tab.id}`} aria-selected={activeTab === tab.id}
            aria-controls={`panel-${tab.id}`} tabindex={activeTab === tab.id ? 0 : -1} onclick={() => selectTab(tab.id)}>
            <span class="ftab-row">
              <span class="ftab-label"><svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={tab.icon} /></svg> {tab.label}</span>
              <span class="status" data-family={tab.badge.family}>{tab.badge.text}</span>
            </span>
            <span class="ftab-meta" id={`tab-meta-${tab.id}`} data-numeric>{tab.meta}</span>
          </button>
        {/each}
      </div>

      <div class="ledger">
        <ConnectionsSettingsTab bind:this={connectionsTab} active={activeTab === 'connections'} {me} settings={currentSettings} {connections} {copilotAccounts}
          {defaultCopilotAccount} {catalog} runDefaultsReady={runDefaultsStatus === 'ready'} {busy} bind:repo
          onToggleRepositoryAuth={() => toggle(currentSettings)} onSignOut={() => void perform(onSignOut)}
          onStartFlow={start} onDisconnectConnection={reviewDisconnect} onRunArtifactBranchAction={runArtifactBranchAction}
          onLocalConnected={async () => {
            disconnectReview = undefined;
            connections = (await fetchConnections(lifetime.signal)).items;
            shell.refreshSession?.();
          }}
          onCheckCatalog={checkCatalog} onSetDefaultCopilotAccount={setDefaultCopilotAccount}
          onAssignCatalogModelToPhases={assignCatalogModelToPhases} />
        <AgenticSettingsTab active={activeTab === 'agentic'} {width} settings={currentSettings} {busy} {runDefaultsStatus}
          {runDefaultsDirty} {savedRunDefaults} bind:phase bind:phaseWidth bind:runWorkMode bind:plannerModel bind:implementerModel
          bind:reviewerModel bind:mergerModel {stagedModelNote} {runModels} {runModelsState} {loadoutsSummary}
          onSaveRunDefaults={saveRunDefaults} onResetRunDefaults={() => { if (savedRunDefaults) showRunDefaults(savedRunDefaults); }}
          onLoadoutsSummary={(summary) => { loadoutsSummary = summary; }} />
        <RuntimesSettingsTab active={activeTab === 'runtimes'} bind:runtime bind:teamRunsMode bind:visualEvidenceEnabled
          bind:factoryManagedMaxConcurrent bind:deviceLabel {busy} {runnersData} {relaySettings} {loadoutsSummary}
          onSelectConnectionsTab={() => selectTab('connections')} onSaveTeamRuns={() => saveTeamRuns(currentSettings)}
          onRelaySaved={applyRelaySettings} onRetryRunners={() => void loadRunnersSummary()} />
      </div>
    {/if}
  </section>
</div>

<style>
  .settings-wrap, .settings { min-inline-size: 0; overflow-wrap: anywhere; }
  .banner-notice { margin-block-end: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); }
  .instance-pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); font-size: var(--text-label); }
  .instance-pill code { font-family: var(--mono); color: var(--ink); font-weight: 600; }
  .folder-tabs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; position: relative; z-index: 2; }
  .ftab { display: flex; flex-direction: column; align-items: stretch; gap: 3px; min-height: 0; padding: 8px 10px 9px; border: 1px solid var(--line); border-bottom: 0; border-radius: var(--radius) var(--radius) 0 0; background: var(--chrome); color: var(--muted); text-align: start; font-weight: 600; transition: background-color var(--motion), color var(--motion), border-color var(--motion); }
  .ftab:hover:not(.active) { background: var(--rail); color: var(--ink); }
  .ftab.active { background: var(--surface); color: var(--ink); border-color: var(--line); border-top: 2px solid var(--action); margin-bottom: -1px; padding-top: 7px; padding-bottom: 10px; }
  .ftab-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; }
  .ftab-label { display: inline-flex; align-items: center; gap: 5px; font-size: var(--text-body); font-weight: 700; }
  .ftab .status { flex: none; white-space: nowrap; }
  .tab-icon { inline-size: 14px; block-size: 14px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; flex: none; }
  .ftab.active .tab-icon { color: var(--action); }
  .ftab-meta { font-size: var(--text-label); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ledger { position: relative; z-index: 1; border: 1px solid var(--line); border-radius: 0 0 var(--radius) var(--radius); background: var(--surface); }
  @media (max-width: 1020px) {
    .ftab .status { display: none; }
    .ftab { border-bottom: 1px solid var(--line); border-radius: var(--radius); }
    .ftab.active { margin-bottom: 0; padding-bottom: 9px; border-bottom-color: var(--action); }
    .ledger { border-radius: var(--radius); margin-top: 6px; }
  }
  @media (max-width: 560px) {
    .folder-tabs { grid-template-columns: 1fr; }
    .ftab .status { display: inline-flex; }
    .ftab-meta { display: none; }
  }
  @media (prefers-reduced-motion: reduce) { .ftab { transition: none; } }
</style>
