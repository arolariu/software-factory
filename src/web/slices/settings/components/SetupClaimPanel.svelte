<script lang="ts">
  import type { CopilotAccountsDto } from '../../../../shared/slices/identity/schemas.js';
  import { GITHUB_DEVICE_VERIFICATION_URL } from '../../../../shared/slices/settings/constants.js';
  import type { FlowStart, FlowStatus, SetupStatus } from '../../../../shared/slices/settings/schemas.js';
  import { repositoryHref } from '../../../shell/routing/routes.js';
  import CopyButton from '../../../shell/ui/CopyButton.svelte';
  import { DEVICE_FLOW_RECOVERY_TEXT } from '../constants.js';

  let {
    flow,
    flowState,
    resumeOnly = false,
    changed = false,
    accounts,
    code = $bindable(''),
    setup,
    paired,
    busy,
    onPair,
    onStartSignIn,
    onCheckFlow,
    onCancelFlow,
  }: {
    flow: FlowStart | undefined;
    flowState: FlowStatus['state'];
    resumeOnly?: boolean;
    changed?: boolean;
    accounts?: CopilotAccountsDto['items'] | undefined;
    code?: string;
    setup?: SetupStatus | undefined;
    paired?: boolean;
    busy: boolean;
    onPair?: () => void;
    onStartSignIn?: () => void;
    onCheckFlow: (current: FlowStart) => void;
    onCancelFlow: (current: FlowStart) => void;
  } = $props();

  const recovery = $derived(DEVICE_FLOW_RECOVERY_TEXT[flowState]);

  function destination(target: FlowStart['target']) {
    if (target.purpose === 'repository') return 'reconnect' in target
      ? { label: `Reconnect ${target.repository}`, href: repositoryHref(target.reconnect.id) }
      : { label: `Connect ${target.repository}`, href: '/repositories#connect' };
    if (target.purpose === 'portal') return { label: 'Sign in with GitHub', href: '/settings' };
    const account = accounts?.find(item => item.id === target.accountId);
    const label = account ? `Reconnect Copilot for ${account.accountLabel}` : target.accountId ? 'Reconnect GitHub Copilot' : 'Link GitHub Copilot';
    return { label, href: '/settings#connections' };
  }
</script>

{#if flow && resumeOnly}
  {@const action = destination(flow.target)}
  <p class="notice" role="status">Pending GitHub approval: <a href={action.href}>{action.label}</a>. Finish or cancel it there before starting another.</p>
{:else if flow}
  {@const current = flow}
  <div class="sheet">
    <div class="band approval">
      <h2>{destination(flow.target).label}</h2>
      {#if changed || !current.browserInstructions}
        <p role="alert">The connection changed. Cancel this authorization and review the repository before reconnecting.</p>
      {:else if recovery}
        <p role="status">{recovery}</p>
      {:else}
        <p>Open <a href={GITHUB_DEVICE_VERIFICATION_URL} target="_blank" rel="noreferrer">GitHub device approval</a> and enter this code. Then return here to check approval.</p>
        <div class="device-code-row">
          <code class="device-code">{current.browserInstructions.userCode}</code>
          {#key current.flowId}
            <CopyButton text={current.browserInstructions.userCode} label="Copy code" />
          {/key}
        </div>
      {/if}
      <p class="muted" aria-live="polite">{`Authorization: ${flowState}`}</p>
      <div class="controls">
        {#if !changed && current.browserInstructions}
          <button class="primary" type="button" onclick={() => onCheckFlow(current)} disabled={busy || !!recovery}>Check approval</button>
        {/if}
        <button type="button" onclick={() => onCancelFlow(current)} disabled={busy}>Cancel authorization</button>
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
        <button class="primary" type="button" onclick={onPair} disabled={busy || !code}>Pair this browser</button>
      {:else if setup.signInAvailable}
        <h2>Sign in</h2>
        <p>Use your own GitHub account. You’ll approve a device code in a separate tab.</p>
        <button class="primary" type="button" disabled={busy} onclick={onStartSignIn}>Sign in with GitHub</button>
      {:else}
        <p>Public GitHub sign-in is not configured on this instance.</p>
      {/if}
    </div>
  </div>
{:else if busy}
  <div class="sheet">
    <p class="notice" role="status">Loading Factory settings...</p>
  </div>
{/if}

<style>
  .band { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); padding: 12px 14px; }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.35; }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .approval { min-block-size: 9rem; justify-items: start; }
  .approval, .notice { overflow-wrap: anywhere; }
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
  @media (max-width: 560px) {
    .band { padding: 10px 11px; }
  }
</style>
