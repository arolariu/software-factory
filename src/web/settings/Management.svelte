<script lang="ts">
  import { onMount } from 'svelte';
  import type { ApiDto, ArtifactBranchStatus, AuthorizationIntent } from '../../shared/api/schemas.js';
  import type { ArtifactBranchReasonCode, ArtifactBranchState } from '../../shared/artifacts.js';
  import type { InstanceSettings, SetupStatus, FlowStatus } from '../../shared/api/management-schemas.js';
  import When from '../format/When.svelte';
  import { readCopilotCatalog, requestVersion } from '../portal-read.js';
  import { workModeLabel } from '../runs/labels.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import ShortcutSetting from '../shell/ShortcutSetting.svelte';
  import { useShell } from '../shell/context.js';
  import { pageTitles } from '../shell/routes.js';
  import DefaultLoadouts from './DefaultLoadouts.svelte';

  const shell = useShell();

  type Flow = { flowId: string; browserInstructions: { userCode: string } };
  type RunDefaults = ApiDto<'runDefaults'>;
  type CatalogModel = NonNullable<ApiDto<'copilotCatalog'>['models']>[number];
  type RunModelsState = 'loading' | 'unlinked' | 'reauth' | 'failed' | 'ready';
  let setup = $state<SetupStatus>();
  let settings = $state<InstanceSettings>();
  let me = $state<ApiDto<'me'>>();
  let connections = $state<ApiDto<'connections'>['items']>([]);
  let copilotAccounts = $state<ApiDto<'copilotAccounts'>['items']>([]);
  let defaultCopilotAccount = $state<string | null>(null);
  let catalog = $state<{ accountId: string; data: ApiDto<'copilotCatalog'>; checkedAt: number }>();
  let runDefaultsStatus = $state<'hidden' | 'failed' | 'ready'>('hidden');
  let runWorkMode = $state('');
  let plannerModel = $state('');
  let implementerModel = $state('');
  let reviewerModel = $state('');
  let mergerModel = $state('');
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

  const MAX_ARTIFACT_POLL_ATTEMPTS = 10;
  let postConnectPoll = $state(false);
  let artifactPollAttempts = $state(0);

  function runArtifactBranchAction(connectionId: string, action: 'initialize' | 'recheck' | 'acknowledge-drift') {
    artifactPollAttempts = 0;
    void perform(async () => {
      try {
        await mutate(`/api/connections/${encodeURIComponent(connectionId)}/artifacts/branch/${action}`, 'POST');
      } finally {
        try {
          connections = (await read<ApiDto<'connections'>>('/api/connections')).items;
        } catch {
          // Keep the original action error surfaced by perform().
        }
      }
    });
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
  let deviceLabel = $state('');
  let paired = $state(false);
  let busy = $state(false);
  let message = $state('');
  const lifetime = new AbortController();

  async function read<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, { ...init, signal: lifetime.signal });
    if (!response.ok) throw new Error(`Factory request failed (${response.status}).`);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }

  async function mutate<T>(path: string, method: string, payload?: object) {
    const { csrfToken } = await read<{ csrfToken: string }>('/api/auth/csrf');
    return read<T>(path, {
      method, headers: { 'X-CSRF-Token': csrfToken, ...(payload && { 'Content-Type': 'application/json' }) },
      ...(payload && { body: JSON.stringify(payload) }),
    });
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
        console.error('Settings save failed', error);
        shell.notifyToast({ kind: 'error', message });
      }
    }
    finally { busy = false; }
  }

  async function loadSetup() {
    setup = await read<SetupStatus>('/api/setup/status');
    paired = setup.paired;
    return setup;
  }

  async function load() {
    catalog = undefined;
    copilotAccounts = [];
    defaultCopilotAccount = null;
    runDefaultsStatus = 'hidden';
    if ((await loadSetup()).signInAvailable) {
      const active = await read<{ flow: Flow | null }>('/api/authorization/flows');
      flow = active.flow ?? undefined;
    }
    const identity = await fetch('/api/me', { signal: lifetime.signal });
    if (identity.status === 401) { me = undefined; return; }
    if (!identity.ok) throw new Error('Could not load identity.');
    me = await identity.json() as ApiDto<'me'>;
    settings = await read<InstanceSettings>('/api/settings/instance');
    showTeamRuns(settings);
    connections = (await read<ApiDto<'connections'>>('/api/connections')).items;
    if (settings.copilotEnabled) {
      const { items, defaultAccountId } = await read<ApiDto<'copilotAccounts'>>('/api/copilot/accounts');
      copilotAccounts = items;
      defaultCopilotAccount = defaultAccountId;
      await loadRunDefaults();
    }
  }
  onMount(() => {
    void perform(load);
    return () => lifetime.abort();
  });

  function pair() {
    void perform(async () => {
      const submitted = code.trim();
      code = '';
      await mutate('/api/setup/pair', 'POST', { code: submitted });
      paired = true;
    });
  }

  function start(intent: AuthorizationIntent) {
    copiedCode = false;
    void perform(async () => {
      flow = await mutate<Flow>('/api/authorization/flows', 'POST', intent);
      flowState = 'pending';
    });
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
    void perform(async () => {
      const path = `/api/authorization/flows/${current.flowId}`;
      const { state } = await read<FlowStatus>(path);
      flowState = state;
      if (state === 'ready') {
        await mutate(`${path}/complete`, 'POST');
        flow = undefined;
        postConnectPoll = true;
        artifactPollAttempts = 0;
        await load();
        shell.refreshSession?.();
      }
    });
  }

  function cancel(current: Flow) {
    void perform(async () => {
      await mutate(`/api/authorization/flows/${current.flowId}`, 'DELETE');
      flow = undefined;
      if (!me) await loadSetup();
    });
  }

  function toggle(previous: InstanceSettings) {
    void perform(async () => {
      settings = await mutate<InstanceSettings>('/api/settings/instance', 'PUT', {
        version: previous.version, repositoryEnabled: !previous.repositoryEnabled,
      });
    });
  }

  function showTeamRuns(current: InstanceSettings) {
    teamRunsMode = current.teamRuns;
    visualEvidenceEnabled = current.visualEvidenceEnabled;
    deviceLabel = current.deviceLabel;
  }

  function saveTeamRuns(previous: InstanceSettings) {
    void perform(async () => {
      const trimmedDeviceLabel = deviceLabel.trim();
      settings = await mutate<InstanceSettings>('/api/settings/instance', 'PUT', {
        version: previous.version, repositoryEnabled: previous.repositoryEnabled, teamRuns: teamRunsMode,
        visualEvidenceEnabled,
        ...(trimmedDeviceLabel && trimmedDeviceLabel !== previous.deviceLabel
          ? { deviceLabel: trimmedDeviceLabel }
          : {}),
      });
      showTeamRuns(settings);
      shell.notifyToast({ kind: 'success', message: 'Settings saved.' });
    }, true);
  }

  function checkCatalog(accountId: string) {
    void perform(async () => {
      catalog = undefined;
      const data = await mutate<ApiDto<'copilotCatalog'>>(`/api/copilot/accounts/${encodeURIComponent(accountId)}/catalog`, 'POST');
      catalog = { accountId, data, checkedAt: Date.now() };
    });
  }

  function setDefaultCopilotAccount(accountId: string | null) {
    void perform(async () => {
      await mutate('/api/copilot/accounts/default', 'PUT', { accountId });
      defaultCopilotAccount = accountId;
      shell.refreshSession?.();
    });
  }

  async function loadRunDefaults() {
    try {
      const response = await fetch('/api/copilot/run-defaults', { signal: lifetime.signal });
      // 409 means this Factory doesn't offer team runs, so there are no run defaults to set.
      if (response.status === 409) return;
      if (!response.ok) throw new Error(`Factory request failed (${response.status}).`);
      showRunDefaults(await response.json() as RunDefaults);
    } catch {
      runDefaultsStatus = 'failed';
    }
  }

  function showRunDefaults(defaults: RunDefaults) {
    runWorkMode = defaults.workMode ?? '';
    plannerModel = defaults.plannerModel ?? '';
    implementerModel = defaults.implementerModel ?? '';
    reviewerModel = defaults.reviewerModel ?? '';
    mergerModel = defaults.mergerModel ?? '';
    runDefaultsStatus = 'ready';
  }

  function saveRunDefaults() {
    void perform(async () => {
      showRunDefaults(await mutate<RunDefaults>('/api/copilot/run-defaults', 'PUT', {
        workMode: runWorkMode || null, plannerModel: plannerModel || null, implementerModel: implementerModel || null,
        reviewerModel: reviewerModel || null, mergerModel: mergerModel || null,
      }));
      shell.notifyToast({ kind: 'success', message: 'Settings saved.' });
    }, true);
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

<PageHeader title={pageTitles.settings} context="Sign-in, repository connections, Copilot and team runs" />
<section class="sheet settings roomy">
  {#if message}<p class="notice" role="alert">{message}</p>{/if}
  {#if flow}
    {@const current = flow}
    <div class="group approval">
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
  {:else if me && settings}
    {@const currentSettings = settings}
    <div class="group">
      <h2>Account</h2>
      <div class="account">
      <div>
        <p>{`Signed in as ${me.user.displayName}`}</p>
        <p class="muted">{`GitHub App Client ID: ${settings.githubClientId}.`}</p>
      </div>
      <button type="button" disabled={busy} onclick={() => void perform(async () => {
        await mutate('/api/auth/logout', 'POST');
        await load();
        shell.refreshSession?.();
      })}>Sign out</button>
      </div>
    </div>
    <div class="group">
      <h2>Repository connections</h2>
      <p>Install the GitHub App on the repositories you want to read. Connecting a repository will ask for approval.</p>
      <button class="policy" type="button" disabled={busy}
        onclick={() => toggle(currentSettings)}>{settings.repositoryEnabled ? 'Disable repository authorization' : 'Enable repository authorization'}</button>
      <form onsubmit={(event) => { event.preventDefault(); start({ intent: 'connect', repositoryUrl: repo }); }}>
        <label>GitHub repository URL <input type="url" bind:value={repo} placeholder="https://github.com/org/repo" required /></label>
        <button class="primary" type="submit" disabled={busy || !settings.repositoryEnabled || !repo}>Connect repository</button>
      </form>
      <ul>
        {#each connections as connection (connection.id)}
          <li>
            <div class="connection-name"><strong>{connection.name}</strong> <span class="chip">{connection.state}</span></div>
            <button type="button" disabled={busy || !settings.repositoryEnabled} onclick={() => start({ intent: 'reconnect', connectionId: connection.id })}>{`Reconnect ${connection.name}`}</button>
            <button class="danger-action" type="button" disabled={busy} onclick={() => void perform(async () => {
              await mutate(`/api/connections/${encodeURIComponent(connection.id)}/authorization`, 'DELETE');
              await load();
              shell.refreshSession?.();
            })}>{`Disconnect ${connection.name}`}</button>
            {#if connection.provider === 'github'}
              {@const branch = connection.artifactBranch}
              {@const reason = artifactBranchReason(branch)}
              <div class="artifact-branch">
                <div class="artifact-branch-meta">
                  <span class="muted">Artifact branch</span>
                  {#if branch?.branchName}<code>{branch.branchName}</code>{/if}
                  <span class="chip">{artifactBranchStateLabel(branch)}</span>
                  {#if (branch?.pendingMetadataCount ?? 0) > 0}
                    <span class="chip">{`${branch!.pendingMetadataCount} metadata ${branch!.pendingMetadataCount === 1 ? 'update' : 'updates'} pending`}</span>
                  {/if}
                </div>
                {#if reason}<p class="muted artifact-branch-reason">{reason}</p>{/if}
                {#if canInitializeArtifactBranch(branch) || canAcknowledgeArtifactBranchDrift(branch) || canRecheckArtifactBranch(branch)}
                  <div class="controls">
                    {#if canInitializeArtifactBranch(branch)}
                      <button type="button" disabled={busy} aria-label={`Initialize artifact branch for ${connection.name}`} onclick={() => runArtifactBranchAction(connection.id, 'initialize')}>Initialize</button>
                    {/if}
                    {#if canAcknowledgeArtifactBranchDrift(branch)}
                      <button type="button" disabled={busy} aria-label={`Acknowledge drift for ${connection.name}`} onclick={() => runArtifactBranchAction(connection.id, 'acknowledge-drift')}>Acknowledge drift</button>
                    {/if}
                    {#if canRecheckArtifactBranch(branch)}
                      <button type="button" disabled={busy} aria-label={`Recheck artifact branch for ${connection.name}`} onclick={() => runArtifactBranchAction(connection.id, 'recheck')}>Recheck</button>
                    {/if}
                  </div>
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
    <div class="group">
      <h2>Copilot access</h2>
      {#if settings.copilotEnabled}
        <p>Link your GitHub Copilot account separately to check models and account quota. This check does not start a task.</p>
        <button type="button" disabled={busy} onclick={() => start({ intent: 'link_copilot', hostId: 'github.com' })}>Link GitHub Copilot</button>
        {#each copilotAccounts as account (account.id)}
          <div class="copilot-account">
            <div class="account">
              <span><strong>{account.accountLabel}</strong>{#if account.id === defaultCopilotAccount} <span class="chip">Default for new tasks</span>{/if}</span>
              <div class="controls">
                {#if account.state === 'needs_auth'}
                  <button type="button" disabled={busy} onclick={() => start({ intent: 'reconnect_copilot', copilotAccountId: account.id })}>{`Reconnect Copilot for ${account.accountLabel}`}</button>
                {:else}
                  <button type="button" disabled={busy} onclick={() => checkCatalog(account.id)}>{`Check Copilot catalog for ${account.accountLabel}`}</button>
                  {#if account.id !== defaultCopilotAccount}
                    <button type="button" disabled={busy} onclick={() => setDefaultCopilotAccount(account.id)}>{`Use ${account.accountLabel} as default`}</button>
                  {/if}
                {/if}
                {#if account.id === defaultCopilotAccount}
                  <button type="button" disabled={busy} onclick={() => setDefaultCopilotAccount(null)}>Clear default</button>
                {/if}
              </div>
            </div>
            {#if catalog?.accountId === account.id}
              <div aria-live="polite">
                <h3>Models</h3>
                {#if catalog.data.models?.length}
                  <ul>
                    {#each catalog.data.models as model}
                      <li>
                        <strong>{model.name}</strong> <span class="chip">{model.policy}</span> <span class="muted">{model.reasoning.join(', ')}</span>
                        {#if model.tokenPricing}
                          {@const price = model.tokenPricing}
                          <span class="muted">{`Input ${price.inputPrice ?? 'not reported'}, output ${price.outputPrice ?? 'not reported'} ${price.unit === 'ai_credits' ? 'AI credits' : 'nano-AI units'} per ${price.batchSize} tokens`}</span>
                        {/if}
                      </li>
                    {/each}
                  </ul>
                {:else}
                  <p>{catalog.data.models ? 'No models reported for this account.' : 'Models could not be read.'}</p>
                {/if}
                <h3>Account quota</h3>
                {#if catalog.data.quota?.length}
                  <ul>
                    {#each catalog.data.quota as quota (quota.kind)}
                      <li>
                        <strong>{quotaLabels.get(quota.kind)}</strong>
                        <span>{quota.limit === null ? `${quota.used} requests used` : `${quota.used} / ${quota.limit} requests used`}</span>
                        {#if quota.unlimited}<span class="chip">Unlimited</span>{/if}
                        {#if quota.resetsAt}<span class="muted">Resets <When at={quota.resetsAt} now={catalog.checkedAt} ago /></span>{/if}
                      </li>
                    {/each}
                  </ul>
                {:else}
                  <p>{catalog.data.quota ? 'No quota reported for this account.' : 'Account quota could not be read.'}</p>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
        {#if runDefaultsStatus !== 'hidden'}
          <div class="run-defaults">
            <h3 id="run-defaults-heading">Run defaults</h3>
            {#if runDefaultsStatus === 'failed'}
              <p role="alert">Run defaults could not be read. Reload this page to try again.</p>
            {:else}
              <form aria-labelledby="run-defaults-heading" onsubmit={(event) => { event.preventDefault(); saveRunDefaults(); }}>
                <label for="run-work-mode">Work mode</label>
                <select id="run-work-mode" bind:value={runWorkMode}>
                  <option value="">No default</option>
                  <option value="github_managed">{workModeLabel.github_managed}</option>
                  <option value="factory_managed">{workModeLabel.factory_managed}</option>
                </select>
                {#if runModelsNote}<p class="muted" id="run-models-note" role="status">{runModelsNote}</p>{/if}
                <label for="run-planner-model">Planner model</label>
                <select id="run-planner-model" bind:value={plannerModel} aria-describedby={runModelsNote ? 'run-models-note' : undefined}>
                  {@render runModelOptions(plannerModel)}
                </select>
                <label for="run-implementer-model">Implementer model</label>
                <select id="run-implementer-model" bind:value={implementerModel} aria-describedby={runModelsNote ? 'run-models-note' : undefined}>
                  {@render runModelOptions(implementerModel)}
                </select>
                <label for="run-reviewer-model">Reviewer model</label>
                <select id="run-reviewer-model" bind:value={reviewerModel} aria-describedby={runModelsNote ? 'run-models-note' : undefined}>
                  {@render runModelOptions(reviewerModel)}
                </select>
                <label for="run-merger-model">Merger model</label>
                <select id="run-merger-model" bind:value={mergerModel} aria-describedby={runModelsNote ? 'run-models-note' : undefined}>
                  {@render runModelOptions(mergerModel)}
                </select>
                <button class="primary" type="submit" disabled={busy}>Save</button>
              </form>
            {/if}
          </div>
        {/if}
      {:else}
        <p>Not verified in this portal. GitHub sign-in does not verify Copilot access or a Copilot plan.</p>
        <a href="https://github.com/arolariu/software-factory#check-copilot-access">Read about the operator access check</a>
      {/if}
    </div>
    <DefaultLoadouts />
    <div class="group">
      <h2>Agent capabilities</h2>
      <p>Manage the skills and MCP servers agents can use. Every save keeps a version, and built-ins stay read-only.</p>
      <div class="controls">
        <a href="/settings/skills">Skills</a>
        <a href="/settings/mcp-servers">MCP servers</a>
      </div>
    </div>
    <div class="group">
      <h2>BYOC runners</h2>
      <p>Pair compute you control over iroh QUIC to run sessions with your skills and MCP servers.</p>
      <div class="controls">
        <a href="/settings/runners">Manage runners</a>
      </div>
    </div>
    <div class="group">
      <h2>Team runs</h2>
      <p>Choose whether teams of Copilot cloud agents can work on issues in the connected GitHub repositories.</p>
      <form class="team-runs" onsubmit={(event) => { event.preventDefault(); saveTeamRuns(currentSettings); }}>
        <label for="device-label">Device name</label>
        <input id="device-label" type="text" bind:value={deviceLabel} maxlength="64" required />
        <label for="team-runs-mode">Team runs</label>
        <select id="team-runs-mode" bind:value={teamRunsMode}>
          <option value="off">Off</option>
          <option value="factory_managed">Factory-managed only (no runs until GitHub allows cloud sessions)</option>
          <option value="all">GitHub-managed and factory-managed</option>
        </select>
        <label class="checkbox">
          <input type="checkbox" bind:checked={visualEvidenceEnabled} aria-describedby="visual-evidence-hint" />
          Require before/after visual evidence for frontend runs
        </label>
        <p class="hint" id="visual-evidence-hint">
          When off, Factory skips before/after screenshot checks, automated screenshot requests, and work-item draft prompts.
        </p>
        <button class="primary" type="submit" disabled={busy}>Save team runs</button>
      </form>
    </div>
  {:else if setup}
    <div class="group approval">
    {#if setup.state === 'unclaimed' && !paired}
      <h2>Pair this browser</h2>
      <p>Generate a setup code in the host terminal, then enter it here.</p>
      <label>Host pairing code <input type="password" bind:value={code} autocomplete="off" /></label>
      <button class="primary" type="button" onclick={pair} disabled={busy || !code}>Pair this browser</button>
    {:else if setup.signInAvailable}
      <h2>Sign in</h2>
      <p>Use your own GitHub account. You’ll approve a device code in a separate tab.</p>
      <button class="primary" type="button" disabled={busy} onclick={() => start({ intent: 'sign_in', hostId: 'github.com' })}>Sign in with GitHub</button>
    {:else}
      <p>Public GitHub sign-in is not configured on this instance.</p>
    {/if}
    </div>
  {:else if busy}
    <p class="notice" role="status">Loading Factory settings...</p>
  {/if}
  <div class="group" id="keyboard-shortcuts">
    <ShortcutSetting />
  </div>
</section>

<style>
  .settings { max-inline-size: 52rem; overflow-wrap: anywhere; }
  h2 { margin: 0 0 .4rem; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  p:not(.notice) { margin: .25rem 0 .65rem; max-inline-size: 68ch; }
  .group { padding: 1rem 1.25rem; }
  .group + .group { border-top: 1px solid var(--line); }
  .account { display: flex; align-items: center; justify-content: space-between; gap: .6rem 1rem; flex-wrap: wrap; }
  .account p:last-child { margin-bottom: 0; }
  .controls, form, li { display: flex; flex-wrap: wrap; gap: .5rem; }
  .approval { min-block-size: 9rem; }
  .device-code-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); margin-block: var(--space-2); }
  .device-code { display: inline-block; font: var(--text-figure)/1.2 var(--mono); font-weight: 650; letter-spacing: .05em; background: var(--quiet); color: var(--ink); border: 1px solid var(--stroke); border-radius: var(--radius); padding: .35rem .7rem; user-select: all; }
  .device-code::selection { background: var(--action); color: var(--surface); }
  .policy { margin-block: .2rem .7rem; }
  form { align-items: end; }
  label { display: grid; gap: .25rem; max-inline-size: 100%; color: var(--muted); font-weight: 600; }
  form label { flex: 1 1 18rem; }
  input { inline-size: 100%; }
  .approval label { max-inline-size: 21rem; margin-block-end: .55rem; }
  ul { margin: .8rem 0 0; padding: 0; list-style: none; }
  /* Ruled rows span the group; the roomy measure is for running text. */
  li { align-items: center; border-top: 1px solid var(--line); padding-block: .55rem; max-inline-size: none; }
  .connection-name { flex: 1 1 10rem; }
  .connection-name strong { margin-inline-end: .35rem; }
  .artifact-branch { flex: 1 0 100%; display: grid; gap: .35rem; padding-block-start: .25rem; }
  .artifact-branch-meta { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem; font-size: var(--text-label); }
  .artifact-branch-meta code { font-family: var(--mono); overflow-wrap: anywhere; }
  .artifact-branch-reason { margin: 0; font-size: var(--text-label); }
  .copilot-account { border-top: 1px solid var(--line); margin-block-start: .7rem; padding-block-start: .7rem; }
  .run-defaults { border-top: 1px solid var(--line); margin-block-start: .7rem; }
  h3 { margin: .75rem 0 .25rem; font-size: var(--text-roomy); }
  .team-runs, .run-defaults form { display: grid; gap: .35rem; max-inline-size: 34rem; }
  .team-runs select, .team-runs button, .run-defaults select, .run-defaults button { justify-self: start; }
  .team-runs .checkbox { display: flex; align-items: center; gap: .5rem; margin-block-start: .4rem; color: var(--ink); font-weight: 500; }
  .team-runs .checkbox input { inline-size: auto; margin: 0; }
  .team-runs .hint { margin: 0; font-size: var(--text-label); color: var(--muted); }
  .run-defaults form p { margin: 0; }
  .team-runs button, .run-defaults button { margin-block-start: .35rem; }
  @media (max-width: 480px) { .group { padding-inline: .85rem; } }
</style>
