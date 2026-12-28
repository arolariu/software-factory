<script module lang="ts">
  import type { ConnectionItemDto, ConnectionsDto } from '../../../../shared/slices/repositories/schemas.js';
  import type { ConfirmRequest } from '../../../shell/feedback/confirm.svelte.js';

  export function disconnectBinding(connection: ConnectionItemDto | undefined) {
    if (!connection) return;
    const { id, repoId, name, provider, host, repositoryUrl, accountLabel, state, access } = connection;
    return JSON.stringify([id, repoId, connection.generation, name, provider, host, repositoryUrl, accountLabel, state, access,
      'repositoryId' in connection && connection.repositoryId, 'targetBranch' in connection && connection.targetBranch]);
  }

  export function disconnectRequest(connection: ConnectionItemDto): ConfirmRequest {
    const detail = connection.provider === 'local_git'
      ? ['Classic Git', 'targetBranch' in connection && connection.targetBranch, 'repositoryId' in connection && connection.repositoryId]
        .filter(Boolean).join(' · ')
      : `${connection.accountLabel} · ${connection.repositoryUrl}`;
    return {
      title: 'Disconnect repository?',
      message: `The factory will lose access to ${connection.name}. You may lose unsaved drafts for this repository.`,
      detail, cancelLabel: 'Keep connected', confirmLabel: 'Disconnect', tone: 'danger',
    };
  }
</script>

<script lang="ts">
  import type { ArtifactBranchStatus } from '../../../../shared/slices/artifacts/schemas.js';
  import type {
    AuthorizationIntent,
    CatalogModelDto,
    CopilotAccountsDto,
    MeDto,
  } from '../../../../shared/slices/identity/schemas.js';
  import type { ArtifactBranchReasonCode, ArtifactBranchState } from '../../../../shared/slices/artifacts/manifest.js';
  import type { InstanceSettings } from '../../../../shared/slices/settings/schemas.js';
  import When from '../../../shell/ui/When.svelte';
  import LocalGitConnect from '../../repo-connectors/LocalGitConnect.svelte';
  import GitHubCache from '../../repo-connectors/GitHubCache.svelte';
  import RepositoryIndex from '../../repository-information/RepositoryIndex.svelte';
  import {
    ARTIFACT_BRANCH_FAMILIES,
    ARTIFACT_BRANCH_REASON_TEXT,
    ARTIFACT_BRANCH_STATE_LABELS,
    QUOTA_LABELS,
  } from '../constants.js';
  import type {
    ArtifactBranchAction,
    CopilotCatalogInspection,
    StatusFamily,
  } from '../types.js';

  let {
    active,
    me,
    settings,
    connections,
    copilotAccounts,
    defaultCopilotAccount,
    catalog,
    runDefaultsReady,
    busy,
    repo = $bindable(),
    onToggleRepositoryAuth,
    onSignOut,
    onStartFlow,
    onDisconnectConnection,
    confirm,
    onLocalConnected,
    onRunArtifactBranchAction,
    onCheckCatalog,
    onSetDefaultCopilotAccount,
    onAssignCatalogModelToPhases,
  }: {
    active: boolean;
    me: MeDto;
    settings: InstanceSettings;
    connections: ConnectionsDto['items'] | undefined;
    copilotAccounts: CopilotAccountsDto['items'] | undefined;
    defaultCopilotAccount: string | null;
    catalog: CopilotCatalogInspection | undefined;
    runDefaultsReady: boolean;
    busy: boolean;
    repo: string;
    onToggleRepositoryAuth: () => void;
    onSignOut: () => void;
    onStartFlow: (intent: AuthorizationIntent) => void;
    onDisconnectConnection: (connectionId: string) => void;
    confirm: ((request: ConfirmRequest) => Promise<boolean>) | undefined;
    onLocalConnected: () => Promise<void>;
    onRunArtifactBranchAction: (connectionId: string, action: ArtifactBranchAction) => void;
    onCheckCatalog: (accountId: string) => void;
    onSetDefaultCopilotAccount: (accountId: string | null) => void;
    onAssignCatalogModelToPhases: (model: CatalogModelDto) => void;
  } = $props();
  let localGit: ReturnType<typeof LocalGitConnect>;
  let repositoryHeading: HTMLHeadingElement;
  let selectedIndex = $state<string>();

  export function returnDisconnectFocus(trigger: Element | null) {
    if (!active || document.activeElement !== document.body) return;
    if (trigger instanceof HTMLButtonElement && trigger.isConnected && !trigger.disabled) trigger.focus();
    else repositoryHeading.focus();
  }

  function ownerInitials(name: string): string {
    const parts = name.trim().split(/[\s-]+/).filter(Boolean);
    return parts.length > 1
      ? `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase()
      : name.trim().slice(0, 2).toUpperCase();
  }

  function artifactBranchFamily(branch: ArtifactBranchStatus | null | undefined): StatusFamily {
    return branch ? ARTIFACT_BRANCH_FAMILIES[branch.state as ArtifactBranchState] : 'waiting';
  }

  function artifactBranchStateLabel(branch: ArtifactBranchStatus | null | undefined): string {
    return branch ? ARTIFACT_BRANCH_STATE_LABELS[branch.state as ArtifactBranchState] : 'Not initialized';
  }

  function artifactBranchReason(branch: ArtifactBranchStatus | null | undefined): string | null {
    if (!branch) return 'Artifact branch has not been initialized yet.';
    return branch.reasonCode ? ARTIFACT_BRANCH_REASON_TEXT[branch.reasonCode as ArtifactBranchReasonCode] : null;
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

  function canReviewArtifactBranchDrift(branch: ArtifactBranchStatus | null | undefined): boolean {
    return branch?.state === 'drifted' && branch.reasonCode === 'EXTERNAL_COMMITS_DETECTED';
  }

  function quotaPercent(used: number, limit: number | null, unlimited: boolean): number {
    if (unlimited) return 100;
    return limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  }
</script>

<div
  id="panel-connections"
  class="panel"
  role="tabpanel"
  aria-labelledby="settings-tab-connections"
  hidden={!active}
>
  <div class="band">
    <div class="band-head">
      <h2>Account</h2>
      <div class="controls">
        <button class="policy" type="button" disabled={busy}
          onclick={onToggleRepositoryAuth}>{settings.repositoryEnabled ? 'Disable repository authorization' : 'Enable repository authorization'}</button>
        <button type="button" disabled={busy} onclick={onSignOut}>Sign out</button>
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
        <h2 tabindex="-1" bind:this={repositoryHeading}>Repository connections</h2>
        <p class="muted desc">Install the GitHub App first. Connecting saves the default branch’s full history and any index locally.</p>
      </div>
    </div>
    <form class="connect-form" onsubmit={(event) => { event.preventDefault(); onStartFlow({ intent: 'connect', repositoryUrl: repo }); }}>
      <label class="connect-field">GitHub repository URL
        <input type="url" bind:value={repo} placeholder="https://github.com/org/repo" required />
      </label>
      <button class="primary" type="submit" disabled={busy || !settings.repositoryEnabled || !repo}>Connect repository</button>
    </form>
    <LocalGitConnect bind:this={localGit} disabled={busy} onConnected={onLocalConnected} />
    {#if !connections}
      <p class="muted empty-note">Repository connections unavailable.</p>
    {:else if connections.length > 0}
      <ul class="wire-list">
        {#each connections as connection (connection.id)}
          {@const binding = disconnectBinding(connection)}
          {@const indexAvailable = (connection.provider === 'github' || connection.provider === 'local_git') &&
            connection.state === 'connected' && connection.access !== 'denied'}
          <li class="wire-row">
            <div class="wire-top">
              <div class="connection-name">
                <strong>{connection.name}</strong>
                <span class="status" data-family={connection.state === 'connected' ? 'ready' : 'action'}>{connection.state}</span>
              </div>
              <div class="controls">
                {#if indexAvailable}
                  <button type="button" aria-expanded={selectedIndex === binding}
                    aria-label={`Repository index for ${connection.name}`}
                    onclick={() => selectedIndex = selectedIndex === binding ? undefined : binding}>Repository index</button>
                {/if}
                <button type="button" disabled={busy || (connection.provider !== 'local_git' && !settings.repositoryEnabled)}
                  onclick={() => connection.provider === 'local_git' ? void localGit.show(connection)
                    : onStartFlow({ intent: 'reconnect', connectionId: connection.id })}>{`Reconnect ${connection.name}`}</button>
                <button class="danger-action" type="button" aria-haspopup="dialog"
                  disabled={busy || connection.state !== 'connected' || connection.access === 'denied'}
                  onclick={() => onDisconnectConnection(connection.id)}>{`Disconnect ${connection.name}`}</button>
              </div>
            </div>
            {#if connection.provider === 'github' || connection.provider === 'local_git'}
              {@const local = connection.provider === 'local_git'}
              {@const branch = connection.artifactBranch}
              {@const reason = artifactBranchReason(branch)}
              <div class="artifact-branch">
                <div class="wire-rail">
                  <span class="rail-origin">{local ? ('targetBranch' in connection ? `Classic Git · ${connection.targetBranch}` : 'Classic Git') : connection.name}</span>
                  <span class="wire-track" class:ready={branch?.state === 'ready'} aria-hidden="true"></span>
                  <span class="rail-label muted">Artifact branch</span>
                  {#if branch?.branchName}<code>{branch.branchName}</code>{/if}
                  <span class="status" data-family={artifactBranchFamily(branch)}>{artifactBranchStateLabel(branch)}</span>
                  {#if (branch?.pendingMetadataCount ?? 0) > 0}
                    <span class="status" data-family="waiting" data-numeric>
                      {`${branch!.pendingMetadataCount} metadata ${branch!.pendingMetadataCount === 1 ? 'update' : 'updates'} pending`}
                    </span>
                  {/if}
                  {#if !local && (canInitializeArtifactBranch(branch) || canRecheckArtifactBranch(branch))}
                    <div class="rail-actions">
                      {#if canInitializeArtifactBranch(branch)}
                        <button type="button" disabled={busy} aria-label={`Initialize artifact branch for ${connection.name}`}
                          onclick={() => onRunArtifactBranchAction(connection.id, 'initialize')}>Initialize</button>
                      {/if}
                      {#if canReviewArtifactBranchDrift(branch)}
                        <a class="control-link" href="/jobs" aria-label={`Review drift for ${connection.name} in Jobs`}>Review drift</a>
                      {/if}
                      {#if canRecheckArtifactBranch(branch)}
                        <button type="button" disabled={busy} aria-label={`Recheck artifact branch for ${connection.name}`}
                          onclick={() => onRunArtifactBranchAction(connection.id, 'recheck')}>Recheck</button>
                      {/if}
                    </div>
                  {/if}
                </div>
                {#if reason}<p class="muted artifact-branch-reason">{reason}</p>{/if}
              </div>
              {#if active && indexAvailable && selectedIndex === binding}
                {#key binding}
                  {#if !local && connection.host === 'github.com' && connection.generation}
                    <GitHubCache id={connection.id} generation={connection.generation} {busy} />
                  {/if}
                  <RepositoryIndex {connection} {confirm} {busy} />
                {/key}
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="muted empty-note">No repositories connected yet.</p>
    {/if}
  </div>

  <div class="band">
    <div class="band-head">
      <div>
        <h2>Copilot access</h2>
        {#if settings.copilotEnabled}
          <p class="muted desc">Link your GitHub Copilot account separately to check models and account quota. This check does not start a run.</p>
        {/if}
      </div>
      {#if settings.copilotEnabled}
        <button type="button" disabled={busy} onclick={() => onStartFlow({ intent: 'link_copilot', hostId: 'github.com' })}>Link GitHub Copilot</button>
      {/if}
    </div>
    {#if settings.copilotEnabled}
      {#if !copilotAccounts}
        <p class="muted empty-note">Copilot accounts unavailable.</p>
      {:else if copilotAccounts.length > 0}
        <div class="copilot-list">
          {#each copilotAccounts as account (account.id)}
            <div class="copilot-account">
              <div class="account-row">
                <span class="account-identity">
                  <strong>{account.accountLabel}</strong>
                  {#if account.id === defaultCopilotAccount}
                    <span class="status" data-family="ready">Default account</span>
                  {/if}
                  {#if account.state === 'needs_auth'}
                    <span class="status" data-family="action">Needs reconnect</span>
                  {/if}
                </span>
                <div class="controls">
                  {#if account.state === 'needs_auth'}
                    <button type="button" disabled={busy}
                      onclick={() => onStartFlow({ intent: 'reconnect_copilot', copilotAccountId: account.id })}>{`Reconnect Copilot for ${account.accountLabel}`}</button>
                  {:else}
                    <button type="button" disabled={busy}
                      onclick={() => onCheckCatalog(account.id)}>{`Check Copilot catalog for ${account.accountLabel}`}</button>
                    {#if account.id !== defaultCopilotAccount}
                      <button type="button" disabled={busy}
                        onclick={() => onSetDefaultCopilotAccount(account.id)}>{`Use ${account.accountLabel} as default`}</button>
                    {/if}
                  {/if}
                  {#if account.id === defaultCopilotAccount}
                    <button type="button" disabled={busy} onclick={() => onSetDefaultCopilotAccount(null)}>Clear default</button>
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
                              <strong>{QUOTA_LABELS.get(quota.kind)}</strong>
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
                              {#if runDefaultsReady && model.policy === 'enabled'}
                                <button type="button" class="quick-assign" disabled={busy} onclick={() => onAssignCatalogModelToPhases(model)}>Use for all phases</button>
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
      <a href="https://github.com/arolariu/software-factory/blob/main/docs/live-proofs.md#check-copilot-access">Read about the operator access check</a>
    {/if}
  </div>
</div>

<style>
  .panel[hidden] { display: none; }
  .band { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); padding: 12px 14px; border-top: 1px solid var(--line); }
  .band:first-child { border-top: 0; }
  .band-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-4); }
  h2, h3 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.35; }
  h2:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  .desc { margin: 2px 0 0; font-size: var(--text-label); max-inline-size: 72ch; }
  .empty-note { margin: 0; font-size: var(--text-label); }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .provenance { font-family: var(--mono); font-size: var(--text-label); }
  .mono-num { font-family: var(--mono); font-size: var(--text-label); color: var(--muted); }
  .owner-strip { display: flex; align-items: center; gap: 10px; }
  .avatar {
    display: grid; place-items: center; inline-size: 28px; block-size: 28px; border-radius: 99px;
    background: var(--selection); color: var(--action); font-size: var(--text-label); font-weight: 700; flex: none;
  }
  .owner-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; }
  .owner-name { margin: 0; font-weight: 600; }
  .owner-meta .provenance { margin: 0; }
  .connect-form { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-2); }
  .connect-field { flex: 1 1 18rem; display: grid; gap: 3px; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .connect-field input { inline-size: 100%; }
  .wire-list { display: grid; margin: 0; padding: 0; list-style: none; border-top: 1px solid var(--line); }
  .wire-row { display: grid; gap: 8px; padding: 10px 2px; border-top: 1px solid var(--line); }
  .wire-row:first-child { border-top: 0; }
  .wire-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .connection-name { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .artifact-branch { display: grid; gap: 4px; padding: 7px 10px; border-radius: var(--radius); background: var(--canvas); }
  .wire-rail { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-size: var(--text-label); }
  .rail-origin { font-family: var(--mono); color: var(--muted); }
  .wire-track {
    flex: 1 1 2rem; min-inline-size: 18px; block-size: 2px;
    background: repeating-linear-gradient(90deg, var(--stroke) 0 5px, transparent 5px 9px);
  }
  .wire-track.ready { background: repeating-linear-gradient(90deg, var(--action) 0 5px, transparent 5px 9px); }
  .wire-rail code { font-family: var(--mono); color: var(--ink); font-weight: 600; overflow-wrap: anywhere; }
  .rail-actions { display: inline-flex; flex-wrap: wrap; gap: 6px; margin-inline-start: auto; }
  .artifact-branch-reason { margin: 0; font-size: var(--text-label); }
  .copilot-list { display: grid; border-top: 1px solid var(--line); }
  .copilot-account { display: grid; gap: var(--space-3); padding: 10px 0 2px; border-top: 1px solid var(--line); }
  .copilot-account:first-child { border-top: 0; }
  .account-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .account-identity { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .catalog-box { display: grid; gap: var(--space-3); padding-top: var(--space-3); border-top: 1px solid var(--line); }
  .catalog-section { display: grid; gap: var(--space-2); }
  .catalog-section > p { margin: 0; font-size: var(--text-label); }
  .quota-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); margin: 0; padding: 0;
    list-style: none; border: 1px solid var(--line); border-radius: var(--radius); background: var(--canvas); overflow: hidden;
  }
  .quota-cell { display: grid; gap: 5px; padding: 8px 10px; border-inline-start: 1px solid var(--line); }
  .quota-cell:first-child { border-inline-start: 0; }
  .quota-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: var(--text-label); }
  .quota-bar { block-size: 6px; border-radius: 99px; background: var(--quiet); overflow: hidden; }
  .quota-fill { display: block; block-size: 100%; background: var(--action); border-radius: 99px; transition: inline-size var(--motion); }
  .quota-fill.unlimited { background: var(--green-mark); }
  .quota-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; font-size: var(--text-label); }
  .model-table-wrap { border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); background: var(--surface); }
  .model-head, .model-row {
    display: grid; grid-template-columns: minmax(150px, 1.15fr) minmax(90px, .65fr) minmax(160px, 1.45fr) auto;
    align-items: center; gap: 6px 12px; padding: 6px 8px; font-size: var(--text-label);
  }
  .model-head { background: var(--quiet); color: var(--muted); font-weight: 700; border-bottom: 1px solid var(--line); }
  .model-table { margin: 0; padding: 0; list-style: none; }
  .model-row { border-top: 1px solid var(--line); }
  .model-row:first-child { border-top: 0; }
  .model-name { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .model-name strong { font-size: var(--text-body); }
  .model-reasoning, .model-pricing { font-size: var(--text-label); }
  .quick-assign { min-height: 24px; padding: 1px 8px; font-size: var(--text-label); justify-self: end; }
  @media (max-width: 860px) {
    .quota-cell { border-inline-start: 0; border-top: 1px solid var(--line); }
    .quota-cell:first-child { border-top: 0; }
    .model-head { display: none; }
    .model-row { grid-template-columns: 1fr; gap: 4px; }
    .quick-assign { justify-self: start; }
  }
  @media (max-width: 560px) {
    .band { padding: 10px 11px; }
    .rail-actions { margin-inline-start: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .quota-fill { transition: none; }
  }
</style>
