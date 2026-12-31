<script lang="ts">
  import type {
    AuthorizationIntent,
    CatalogModelDto,
    CopilotAccountsDto,
    MeDto,
  } from '../../../../shared/slices/identity/schemas.js';
  import type { InstanceSettings } from '../../../../shared/slices/settings/schemas.js';
  import When from '../../../shell/ui/When.svelte';
  import { QUOTA_LABELS } from '../constants.js';
  import type { CopilotCatalogInspection } from '../types.js';

  let {
    active,
    me,
    settings,
    copilotAccounts,
    defaultCopilotAccount,
    catalog,
    runDefaultsReady,
    busy,
    onToggleRepositoryAuth,
    onSignOut,
    onStartFlow,
    onCheckCatalog,
    onSetDefaultCopilotAccount,
    onAssignCatalogModelToPhases,
  }: {
    active: boolean;
    me: MeDto;
    settings: InstanceSettings;
    copilotAccounts: CopilotAccountsDto['items'] | undefined;
    defaultCopilotAccount: string | null;
    catalog: CopilotCatalogInspection | undefined;
    runDefaultsReady: boolean;
    busy: boolean;
    onToggleRepositoryAuth: () => void;
    onSignOut: () => void;
    onStartFlow: ((intent: AuthorizationIntent) => void) | undefined;
    onCheckCatalog: (accountId: string) => void;
    onSetDefaultCopilotAccount: (accountId: string | null) => void;
    onAssignCatalogModelToPhases: (model: CatalogModelDto) => void;
  } = $props();

  function ownerInitials(name: string): string {
    const parts = name.trim().split(/[\s-]+/).filter(Boolean);
    return parts.length > 1
      ? `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase()
      : name.trim().slice(0, 2).toUpperCase();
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
        <a class="control-link" href="/repositories">Manage repositories</a>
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
        <h2>Copilot access</h2>
        {#if settings.copilotEnabled}
          <p class="muted desc">Link your GitHub Copilot account separately to check models and account quota. This check does not start a run.</p>
        {/if}
      </div>
      {#if settings.copilotEnabled}
        <button type="button" disabled={busy || !onStartFlow} onclick={() => onStartFlow?.({ intent: 'link_copilot', hostId: 'github.com' })}>Link GitHub Copilot</button>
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
                    <button type="button" disabled={busy || !onStartFlow}
                      onclick={() => onStartFlow?.({ intent: 'reconnect_copilot', copilotAccountId: account.id })}>{`Reconnect Copilot for ${account.accountLabel}`}</button>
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
  }
  @media (prefers-reduced-motion: reduce) {
    .quota-fill { transition: none; }
  }
</style>
