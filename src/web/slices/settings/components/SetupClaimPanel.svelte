<script lang="ts">
  import { GITHUB_DEVICE_VERIFICATION_URL } from '../../../../shared/slices/settings/constants.js';
  import type { FlowStatus, SetupStatus } from '../../../../shared/slices/settings/schemas.js';
  import { DEVICE_FLOW_RECOVERY_TEXT } from '../constants.js';
  import type { DeviceApprovalFlow } from '../types.js';

  let {
    flow,
    flowState,
    copiedCode = $bindable(),
    code = $bindable(),
    setup,
    paired,
    busy,
    onPair,
    onStartSignIn,
    onCheckFlow,
    onCancelFlow,
  }: {
    flow: DeviceApprovalFlow | undefined;
    flowState: FlowStatus['state'];
    copiedCode: boolean;
    code: string;
    setup: SetupStatus | undefined;
    paired: boolean;
    busy: boolean;
    onPair: () => void;
    onStartSignIn: () => void;
    onCheckFlow: (current: DeviceApprovalFlow) => void;
    onCancelFlow: (current: DeviceApprovalFlow) => void;
  } = $props();

  const recovery = $derived(DEVICE_FLOW_RECOVERY_TEXT[flowState]);

  async function copyDeviceCode(userCode: string) {
    try {
      await navigator.clipboard.writeText(userCode);
      copiedCode = true;
    } catch {
      copiedCode = false;
    }
  }
</script>

{#if flow}
  {@const current = flow}
  <div class="sheet">
    <div class="band approval">
      <h2>Approve in GitHub</h2>
      {#if recovery}
        <p role="status">{recovery}</p>
      {:else}
        <p>Open <a href={GITHUB_DEVICE_VERIFICATION_URL} target="_blank" rel="noreferrer">GitHub device approval</a> and enter this code. Then return here to check approval.</p>
        <div class="device-code-row">
          <code class="device-code">{flow.browserInstructions.userCode}</code>
          <button type="button" onclick={() => void copyDeviceCode(current.browserInstructions.userCode)}>
            {copiedCode ? 'Copied' : 'Copy code'}
          </button>
        </div>
      {/if}
      <p class="muted" aria-live="polite">{`Authorization: ${flowState}`}</p>
      <div class="controls">
        <button class="primary" type="button" onclick={() => onCheckFlow(current)} disabled={busy || !!recovery}>Check approval</button>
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
