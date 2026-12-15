<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type {
    ByocSettingsDto,
    FlowStart,
    GatewayStatusDto,
    RelayMode,
    RunnersResponseDto,
    RunnerSummaryDto,
  } from '../../shared/api/byoc-schemas.js';
  import When from '../format/When.svelte';
  import { useShell } from '../shell/context.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import { pageTitles } from '../shell/routes.js';
  import type { Status } from '../status/families.js';
  import StatusChip from '../status/StatusChip.svelte';
  import { trackAction } from '../telemetry/actions.js';
  import {
    cancelRunnerCopilotGrant,
    cancelRunnerPairing,
    completeRunnerCopilotGrant,
    createRunnerPairing,
    readRunnerCopilotGrant,
    readRunnerPairing,
    readRunners,
    RunnerApiError,
    startRunnerCopilotGrant,
    unpairRunner,
    updateByocSettings,
    updateRunner,
  } from './runners-client.js';

  interface ActivePairing {
    pairingId: string;
    ticket: string;
    expiresAt: number;
    expired: boolean;
  }

  const platformLabels: Readonly<Record<RunnerSummaryDto['platform'], string>> = {
    windows: 'Windows',
    macos: 'macOS',
    linux: 'Linux',
  };

  const problemMessages: Readonly<Record<string, string>> = {
    AUTH_REQUIRED: 'Sign in from Settings to manage runners.',
    ACCESS_DENIED: 'Only the instance owner can manage runners.',
    SETTINGS_CHANGED: 'Settings changed elsewhere. Reload and try again.',
    CAPABILITY_UNAVAILABLE: 'The BYOC gateway is unavailable right now.',
  };

  function shortEndpointId(id: string): string {
    return id.length <= 12 ? id : `${id.slice(0, 4)}…${id.slice(-4)}`;
  }

  function formatCountdown(msRemaining: number): string {
    const totalSeconds = Math.ceil(Math.max(0, msRemaining) / 1000);
    const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
    const seconds = String(totalSeconds % 60).padStart(2, '0');
    return `${minutes}:${seconds}`;
  }

  function gatewayChip(current: GatewayStatusDto): Status {
    if (current.state === 'ready') return { family: 'ready', label: 'Ready' };
    if (current.state === 'starting') return { family: 'working', label: 'Starting' };
    return { family: 'action', label: 'Unavailable' };
  }

  function runnerChip(runner: RunnerSummaryDto): Status {
    if (runner.state === 'needs_copilot') return { family: 'decision', label: 'Needs Copilot' };
    if (runner.online) {
      return { family: 'ready', label: runner.linkPath === 'relay' ? 'Online · relay' : 'Online · direct' };
    }
    return { family: 'waiting', label: 'Offline' };
  }

  function engineChip(runner: RunnerSummaryDto): Status {
    return runner.engineAvailable
      ? { family: 'ready', label: 'Engine ready' }
      : { family: 'action', label: 'Engine unavailable' };
  }

  function messageFor(error: unknown, fallback: string): string {
    if (error instanceof RunnerApiError) {
      return problemMessages[error.code] ?? error.title;
    }
    return fallback;
  }

  const shell = useShell();
  const lifetime = new AbortController();

  let loadError = $state('');
  let gateway = $state<GatewayStatusDto | null>(null);
  let settings = $state<ByocSettingsDto | null>(null);
  let runners = $state<RunnerSummaryDto[]>([]);

  let relayMode = $state<RelayMode>('none');
  let relayUrl = $state('');
  let accountSessionLimit = $state(3);
  let draftSettingsVersion = $state(0);
  let settingsDirty = $state(false);
  let savingSettings = $state(false);
  let settingsError = $state('');

  let pairingBusy = $state(false);
  let pairingError = $state('');
  let activePairing = $state<ActivePairing | null>(null);
  const hasActivePairing = $derived(activePairing !== null && !activePairing.expired);
  let nowMs = $state(Date.now());
  let copied = $state<'ticket' | 'command' | null>(null);

  let copilotFlows = $state<Record<string, FlowStart>>({});
  let copilotErrors = $state<Record<string, string>>({});

  let runnerBusy = $state<string | null>(null);
  let runnerError = $state('');
  let renamingId = $state<string | null>(null);
  let renameDraft = $state('');
  let confirmingUnpairId = $state<string | null>(null);

  let listTimer: ReturnType<typeof setInterval> | undefined;
  let pairingTimer: ReturnType<typeof setInterval> | undefined;
  let countdownTimer: ReturnType<typeof setInterval> | undefined;
  let lastOnlineCount: number | null = null;
  const copilotTimers = new Map<string, { flowId: string; timer: ReturnType<typeof setInterval> }>();
  const pairingPollsInFlight = new Set<string>();
  const copilotPollsInFlight = new Set<string>();

  async function guarded(action: () => Promise<void>, onError?: (error: unknown) => void) {
    try {
      await action();
    } catch (error) {
      if (!lifetime.signal.aborted) onError?.(error);
    }
  }

  async function withRunner(runnerId: string, action: () => Promise<void>, onError: (error: unknown) => void) {
    runnerBusy = runnerId;
    try {
      await guarded(action, onError);
    } finally {
      runnerBusy = null;
    }
  }

  function stopPairingTimers() {
    clearInterval(pairingTimer);
    clearInterval(countdownTimer);
    pairingTimer = undefined;
    countdownTimer = undefined;
  }

  function clearCopilotTimer(runnerId: string) {
    const existing = copilotTimers.get(runnerId);
    if (!existing) return;
    clearInterval(existing.timer);
    copilotTimers.delete(runnerId);
  }

  function removeCopilotFlow(runnerId: string) {
    clearCopilotTimer(runnerId);
    const { [runnerId]: _removed, ...rest } = copilotFlows;
    copilotFlows = rest;
  }

  function setCopilotError(runnerId: string, message: string) {
    copilotErrors = { ...copilotErrors, [runnerId]: message };
  }

  function clearCopilotError(runnerId: string) {
    const { [runnerId]: _removed, ...rest } = copilotErrors;
    copilotErrors = rest;
  }

  function ensureCopilotPoll(runnerId: string, flowId: string) {
    const existing = copilotTimers.get(runnerId);
    if (existing?.flowId === flowId) return;
    clearCopilotTimer(runnerId);
    copilotTimers.set(runnerId, {
      flowId,
      timer: setInterval(() => {
        void pollCopilotFlow(runnerId, flowId);
      }, 2_000),
    });
  }

  function applyResponse(data: RunnersResponseDto) {
    gateway = data.gateway;
    settings = data.settings;
    if (!settingsDirty) {
      draftSettingsVersion = data.settings.version;
      relayMode = data.settings.relayMode;
      relayUrl = data.settings.relayUrl ?? '';
      accountSessionLimit = data.settings.accountSessionLimit;
    }
    runners = data.runners;
    loadError = '';

    const onlineCount = data.runners.filter((runner) => runner.online).length;
    const onlineCountChanged = lastOnlineCount !== null && lastOnlineCount !== onlineCount;
    lastOnlineCount = onlineCount;
    if (onlineCountChanged) shell.refreshSummary?.();

    const nextFlows = { ...copilotFlows };
    for (const runner of data.runners) {
      if (runner.activeCopilotFlow) {
        nextFlows[runner.id] = runner.activeCopilotFlow;
        ensureCopilotPoll(runner.id, runner.activeCopilotFlow.flowId);
      } else if (runner.state === 'paired' && runner.id in nextFlows) {
        clearCopilotTimer(runner.id);
        delete nextFlows[runner.id];
      }
    }
    copilotFlows = nextFlows;
  }

  async function refreshRunners(showErrors = false, traceContext?: Context) {
    await guarded(async () => {
      const data = await readRunners(lifetime.signal, traceContext);
      applyResponse(data);
    }, (error) => {
      if (showErrors) loadError = messageFor(error, 'Runners could not be loaded.');
    });
  }

  async function pollCopilotFlow(runnerId: string, flowId: string) {
    const pollKey = `${runnerId}:${flowId}`;
    if (document.hidden || copilotPollsInFlight.has(pollKey)) return;
    copilotPollsInFlight.add(pollKey);
    try {
      await guarded(async () => {
        const status = await readRunnerCopilotGrant(runnerId, flowId, lifetime.signal);
        if (copilotFlows[runnerId]?.flowId !== flowId) return;
        if (status.state === 'ready') {
          clearCopilotTimer(runnerId);
          await completeRunnerCopilotGrant(runnerId, flowId, lifetime.signal);
          removeCopilotFlow(runnerId);
          clearCopilotError(runnerId);
          await refreshRunners();
          shell.refreshSession?.();
          shell.showToast('Copilot approved for runner.');
        } else if (status.state === 'complete') {
          removeCopilotFlow(runnerId);
          await refreshRunners();
        } else if (status.state !== 'pending') {
          removeCopilotFlow(runnerId);
          setCopilotError(runnerId, `Copilot approval ${status.state}. Try again.`);
        }
      }, (error) => {
        if (copilotFlows[runnerId]?.flowId !== flowId) return;
        removeCopilotFlow(runnerId);
        setCopilotError(runnerId, messageFor(error, 'Copilot approval could not be completed.'));
      });
    } finally {
      copilotPollsInFlight.delete(pollKey);
    }
  }

  async function beginCopilotGrant(runnerId: string) {
    clearCopilotError(runnerId);
    await withRunner(runnerId, () => trackAction('ui.action.runner.grant_start', {
      'ui.component': 'RunnersPage', 'runner.id': runnerId,
    }, async () => {
      const flow = await startRunnerCopilotGrant(runnerId, lifetime.signal);
      copilotFlows = { ...copilotFlows, [runnerId]: flow };
      ensureCopilotPoll(runnerId, flow.flowId);
    }), (error) => {
      setCopilotError(runnerId, messageFor(error, 'Could not start Copilot approval.'));
    });
  }

  async function handleCancelCopilotGrant(runnerId: string, flowId: string) {
    clearCopilotTimer(runnerId);
    await withRunner(runnerId, () => trackAction('ui.action.runner.grant_cancel', {
      'ui.component': 'RunnersPage', 'runner.id': runnerId, 'flow.id': flowId,
    }, async (ctx) => {
      await cancelRunnerCopilotGrant(runnerId, flowId, lifetime.signal);
      removeCopilotFlow(runnerId);
      clearCopilotError(runnerId);
      await refreshRunners(false, ctx);
    }), (error) => {
      setCopilotError(runnerId, messageFor(error, 'Could not cancel Copilot approval.'));
    });
  }

  async function pollPairing(pairingId: string) {
    if (document.hidden || pairingPollsInFlight.has(pairingId)) return;
    pairingPollsInFlight.add(pairingId);
    try {
      await guarded(async () => {
        const status = await readRunnerPairing(pairingId, lifetime.signal);
        if (activePairing?.pairingId !== pairingId) return;
        pairingError = '';
        if (status.state === 'waiting') return;
        stopPairingTimers();
        if (status.state === 'expired') {
          activePairing = { ...activePairing, expired: true };
          return;
        }
        activePairing = null;
        await refreshRunners();
        if (status.state === 'needs_copilot' && status.runnerId) {
          await beginCopilotGrant(status.runnerId);
        } else {
          shell.refreshSession?.();
          shell.showToast('Runner paired.');
        }
      }, (error) => {
        if (activePairing?.pairingId !== pairingId) return;
        const terminal = error instanceof RunnerApiError && (error.status === 404 || error.status === 401);
        if (terminal) {
          stopPairingTimers();
          activePairing = null;
        }
        pairingError = messageFor(error, 'Pairing status could not be checked.');
      });
    } finally {
      pairingPollsInFlight.delete(pairingId);
    }
  }

  async function startPairing() {
    if (pairingBusy || gateway?.state !== 'ready' || hasActivePairing) return;
    pairingBusy = true;
    pairingError = '';
    copied = null;
    try {
      await guarded(() => trackAction('ui.action.runner.pair_start', {
        'ui.component': 'RunnersPage',
      }, async () => {
        const created = await createRunnerPairing(lifetime.signal);
        stopPairingTimers();
        nowMs = Date.now();
        activePairing = {
          pairingId: created.pairingId,
          ticket: created.ticket,
          expiresAt: created.expiresAt,
          expired: false,
        };
        countdownTimer = setInterval(() => {
          nowMs = Date.now();
        }, 1_000);
        pairingTimer = setInterval(() => {
          void pollPairing(created.pairingId);
        }, 2_000);
      }), (error) => {
        pairingError = messageFor(error, 'Could not create a pairing ticket.');
      });
    } finally {
      pairingBusy = false;
    }
  }

  async function handleCancelPairing(current: ActivePairing) {
    pairingBusy = true;
    pairingError = '';
    try {
      await guarded(() => trackAction('ui.action.runner.pair_cancel', {
        'ui.component': 'RunnersPage', 'pairing.id': current.pairingId,
      }, async () => {
        if (!current.expired) await cancelRunnerPairing(current.pairingId, lifetime.signal);
        stopPairingTimers();
        activePairing = null;
      }), (error) => {
        pairingError = messageFor(error, 'Could not cancel the pairing ticket.');
      });
    } finally {
      pairingBusy = false;
    }
  }

  async function copyText(text: string, kind: 'ticket' | 'command') {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
      pairingError = '';
      copied = kind;
    } catch {
      copied = null;
      pairingError = 'Could not copy to clipboard. Copy the text manually.';
    }
  }

  async function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    savingSettings = true;
    settingsError = '';
    try {
      await guarded(() => trackAction('ui.action.settings.save_byoc', {
        'ui.component': 'RunnersPage',
      }, async (ctx) => {
        const updated = await updateByocSettings({
          version: draftSettingsVersion,
          relayMode,
          relayUrl: relayMode === 'url' ? relayUrl.trim() : null,
          accountSessionLimit: Number(accountSessionLimit),
        }, lifetime.signal);
        settings = updated;
        draftSettingsVersion = updated.version;
        relayMode = updated.relayMode;
        relayUrl = updated.relayUrl ?? '';
        accountSessionLimit = updated.accountSessionLimit;
        settingsDirty = false;
        shell.showToast('BYOC settings saved.');
        await refreshRunners(false, ctx);
      }), (error) => {
        settingsError = messageFor(error, 'Could not save BYOC settings.');
      });
    } finally {
      savingSettings = false;
    }
  }

  function startRename(runner: RunnerSummaryDto) {
    renamingId = runner.id;
    renameDraft = runner.name;
    confirmingUnpairId = null;
    runnerError = '';
  }

  async function submitRename(runnerId: string) {
    runnerError = '';
    await withRunner(runnerId, () => trackAction('ui.action.runner.edit', {
      'ui.component': 'RunnersPage', 'runner.id': runnerId, 'operation.name': 'rename',
    }, async (ctx) => {
      await updateRunner(runnerId, { name: renameDraft.trim() }, lifetime.signal);
      renamingId = null;
      await refreshRunners(false, ctx);
    }), (error) => {
      runnerError = messageFor(error, 'Could not rename runner.');
    });
  }

  async function setDefaultRunner(runnerId: string) {
    runnerError = '';
    await withRunner(runnerId, () => trackAction('ui.action.runner.edit', {
      'ui.component': 'RunnersPage', 'runner.id': runnerId, 'operation.name': 'set_default',
    }, async (ctx) => {
      await updateRunner(runnerId, { isDefault: true }, lifetime.signal);
      await refreshRunners(false, ctx);
    }), (error) => {
      runnerError = messageFor(error, 'Could not set default runner.');
    });
  }

  async function confirmUnpair(runnerId: string) {
    runnerError = '';
    await withRunner(runnerId, () => trackAction('ui.action.runner.delete', {
      'ui.component': 'RunnersPage', 'runner.id': runnerId,
    }, async (ctx) => {
      await unpairRunner(runnerId, lifetime.signal);
      removeCopilotFlow(runnerId);
      confirmingUnpairId = null;
      await refreshRunners(false, ctx);
      shell.refreshSession?.();
      shell.showToast('Runner unpaired.');
    }), (error) => {
      runnerError = messageFor(error, 'Could not unpair runner.');
    });
  }

  onMount(() => {
    void refreshRunners(true);
    listTimer = setInterval(() => {
      if (!document.hidden) void refreshRunners();
    }, 10_000);
    return () => {
      lifetime.abort();
      clearInterval(listTimer);
      stopPairingTimers();
      for (const entry of copilotTimers.values()) clearInterval(entry.timer);
      copilotTimers.clear();
    };
  });
</script>

<PageHeader title={pageTitles.runners} context="Pair compute you control over an encrypted iroh QUIC link, authorize Copilot, and run isolated BYOC issue sessions with pinned skills, plugins, and remote HTTPS MCP tools.">
  {#snippet actions()}
    <button
      class="primary"
      type="button"
      disabled={gateway?.state !== 'ready' || pairingBusy || hasActivePairing}
      onclick={startPairing}
    >
      Add runner
    </button>
  {/snippet}
</PageHeader>

<section class="sheet runners roomy">
  {#if loadError}
    <p class="notice" role="alert">{loadError}</p>
    <div class="group">
      <button type="button" onclick={() => void refreshRunners(true)}>Retry</button>
    </div>
  {:else if !gateway || !settings}
    <p class="notice" role="status">Loading runners…</p>
  {:else}
    <div class="group">
      <h2>Gateway &amp; Relay</h2>
      <div class="gateway-row">
        <span class="label">Gateway</span>
        <StatusChip status={gatewayChip(gateway)} />
        {#if gateway.state === 'ready'}
          {#if gateway.endpointId}
            <span class="mono muted">Endpoint {shortEndpointId(gateway.endpointId)}</span>
          {/if}
          <span class="muted">
            {gateway.relayUrl ? `Relay ${gateway.relayUrl}` : 'Direct only'}
            {#if gateway.directAddresses.length > 0}
              {` (${gateway.directAddresses.join(', ')})`}
            {/if}
          </span>
        {:else if gateway.state === 'starting'}
          <span class="muted">Starting gateway…</span>
        {/if}
      </div>

      {#if gateway.state === 'unavailable'}
        <p class="precondition" role="status">
          Gateway unavailable — {gateway.reason ?? 'factory-gateway is not running on this host.'}
          Pairing and BYOC runs stay disabled until the gateway is ready.
        </p>
      {/if}

      <form class="relay-form" onsubmit={(event) => void saveSettings(event)}>
        <fieldset>
          <legend>Relay mode</legend>
          <label class="radio">
            <input
              type="radio"
              name="relayMode"
              value="none"
              checked={relayMode === 'none'}
              onchange={() => { relayMode = 'none'; settingsDirty = true; }}
            />
            Direct only (same host / LAN)
          </label>
          <label class="radio">
            <input
              type="radio"
              name="relayMode"
              value="n0"
              checked={relayMode === 'n0'}
              onchange={() => { relayMode = 'n0'; settingsDirty = true; }}
            />
            n0 public relay (development)
          </label>
          <label class="radio">
            <input
              type="radio"
              name="relayMode"
              value="url"
              checked={relayMode === 'url'}
              onchange={() => { relayMode = 'url'; settingsDirty = true; }}
            />
            Custom iroh-relay URL
          </label>
        </fieldset>

        {#if relayMode === 'none'}
          <p class="precondition" role="status">
            Direct-only mode binds the gateway to loopback (<code>127.0.0.1</code>) for same-machine runners.
            Switch to <strong>n0 public relay</strong> (development) or a <strong>Custom iroh-relay URL</strong> (self-hosted <code>iroh-relay</code>) before pairing a remote machine.
          </p>
        {/if}

        <div class="settings-fields">
          {#if relayMode === 'url'}
            <label class="field">
              Custom relay URL
              <input
                type="url"
                required
                placeholder="https://relay.example.com"
                bind:value={relayUrl}
                oninput={() => { settingsDirty = true; }}
              />
            </label>
          {/if}
          <label class="field limit-field">
            Account session limit
            <input
              type="number"
              min="1"
              max="64"
              required
              bind:value={accountSessionLimit}
              oninput={() => { settingsDirty = true; }}
            />
          </label>
          <button class="primary" type="submit" disabled={savingSettings}>Save</button>
        </div>

        {#if settingsError}
          <p class="notice inline-notice" role="alert">{settingsError}</p>
        {/if}
      </form>
    </div>

    {#if pairingError}
      <p class="notice" role="alert">{pairingError}</p>
    {/if}

    {#if activePairing}
      {@const pairing = activePairing}
      {@const command = `factory-runner pair ${pairing.ticket}`}
      <div class="group pairing-panel">
        <div class="panel-head">
          <h2>Pair a new runner</h2>
          <span class="chip" data-numeric>
            {pairing.expired ? 'Expired' : `expires in ${formatCountdown(pairing.expiresAt - nowMs)}`}
          </span>
          <button type="button" disabled={pairingBusy} onclick={() => void handleCancelPairing(pairing)}>Cancel</button>
        </div>
        <p class="muted">
          Shown once — paste this ticket into <code>factory-runner</code> on your compute host, or run the command below.
        </p>
        <div class="copy-row">
          <code class="ticket">{pairing.ticket}</code>
          <button type="button" onclick={() => void copyText(pairing.ticket, 'ticket')}>
            {copied === 'ticket' ? 'Copied ticket' : 'Copy ticket'}
          </button>
        </div>
        <div class="copy-row">
          <code class="ticket">{command}</code>
          <button type="button" onclick={() => void copyText(command, 'command')}>
            {copied === 'command' ? 'Copied command' : 'Copy command'}
          </button>
        </div>
        {#if pairing.expired}
          <p class="notice inline-notice" role="alert">
            This pairing ticket expired. Click Add runner to issue a new ticket.
          </p>
        {:else}
          <p class="muted" role="status">Waiting for runner to connect…</p>
        {/if}
      </div>
    {/if}

    <div class="group">
      <h2>Paired runners</h2>
      {#if runnerError}
        <p class="notice inline-notice" role="alert">{runnerError}</p>
      {/if}

      {#if runners.length === 0}
        <div class="empty-state">
          <p class="state-heading">No runners paired yet</p>
          <p class="muted">
            Install and run <code>factory-runner</code> on a machine you control, then click <strong>Add runner</strong> above to pair it over iroh QUIC.
          </p>
        </div>
      {:else}
        <ul class="runner-list">
          {#each runners as runner (runner.id)}
            {@const flow = copilotFlows[runner.id]}
            {@const flowError = copilotErrors[runner.id]}
            <li class="runner-row">
              <div class="row-head">
                <strong>{runner.name}</strong>
                {#if runner.isDefault}<span class="chip">Default</span>{/if}
                <StatusChip status={runnerChip(runner)} />
                {#if runner.engineAvailable !== undefined}
                  <StatusChip status={engineChip(runner)} />
                {/if}
              </div>

              <div class="row-meta muted">
                <span>{`${platformLabels[runner.platform]} ${runner.arch} · ${runner.version}`}</span>
                <span data-numeric>{`${runner.runningSessions} / ${runner.capacity} running · ${runner.parkedSessions} parked`}</span>
                {#if runner.lastHeartbeatAt !== null}
                  <span>Last seen <When at={new Date(runner.lastHeartbeatAt).toISOString()} ago /></span>
                {/if}
              </div>

              <div class="row-actions">
                {#if runner.state === 'needs_copilot' && !flow}
                  <button
                    class="primary"
                    type="button"
                    disabled={runnerBusy === runner.id}
                    onclick={() => void beginCopilotGrant(runner.id)}
                  >
                    Approve Copilot
                  </button>
                {/if}
                {#if !runner.isDefault}
                  <button
                    type="button"
                    data-action="set-default"
                    disabled={runnerBusy === runner.id}
                    onclick={() => void setDefaultRunner(runner.id)}
                  >
                    Set default
                  </button>
                {/if}
                <button
                  type="button"
                  data-action="rename"
                  disabled={runnerBusy === runner.id}
                  onclick={() => startRename(runner)}
                >
                  Rename
                </button>
                <button
                  type="button"
                  class="danger-action"
                  data-action="unpair"
                  disabled={runnerBusy === runner.id}
                  onclick={() => { confirmingUnpairId = runner.id; renamingId = null; }}
                >
                  Unpair
                </button>
              </div>

              {#if renamingId === runner.id}
                <form
                  class="inline-form"
                  onsubmit={(event) => { event.preventDefault(); void submitRename(runner.id); }}
                >
                  <label class="field">
                    New runner name
                    <input type="text" required maxlength="64" bind:value={renameDraft} />
                  </label>
                  <button class="primary" type="submit" disabled={runnerBusy === runner.id || !renameDraft.trim()}>
                    Save name
                  </button>
                  <button type="button" onclick={() => { renamingId = null; }}>Cancel</button>
                </form>
              {/if}

              {#if confirmingUnpairId === runner.id}
                <div class="confirm-box" role="alert">
                  <p>
                    Unpair <strong>{runner.name}</strong>? This runner's key will be permanently revoked and cannot reconnect without pairing again.
                  </p>
                  <div class="row-actions">
                    <button
                      type="button"
                      class="danger-action"
                      disabled={runnerBusy === runner.id}
                      onclick={() => void confirmUnpair(runner.id)}
                    >
                      Confirm unpair
                    </button>
                    <button type="button" onclick={() => { confirmingUnpairId = null; }}>Keep runner</button>
                  </div>
                </div>
              {/if}

              {#if flow}
                <div class="copilot-card">
                  <div class="panel-head">
                    <h3>{`Approve Copilot for ${runner.name}`}</h3>
                    <button
                      type="button"
                      disabled={runnerBusy === runner.id}
                      onclick={() => void handleCancelCopilotGrant(runner.id, flow.flowId)}
                    >
                      Cancel approval
                    </button>
                  </div>
                  <p class="muted">Enter this code on GitHub to authorize Copilot sessions for this runner.</p>
                  <div class="device-code-row">
                    <code class="device-code">{flow.browserInstructions.userCode}</code>
                    <a
                      class="control-link"
                      href={flow.browserInstructions.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open GitHub device login
                    </a>
                  </div>
                  <p class="muted" role="status">Waiting for GitHub approval…</p>
                </div>
              {/if}

              {#if flowError}
                <p class="notice inline-notice" role="alert">{flowError}</p>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</section>

<style>
  .runners { max-inline-size: 60rem; overflow-wrap: anywhere; }
  .group { padding: 1rem 1.25rem; }
  .group + .group { border-top: 1px solid var(--line); }
  h2 { margin: 0 0 .5rem; font-size: var(--text-section); font-weight: 700; }
  h3 { margin: 0; font-size: var(--text-roomy); font-weight: 650; }
  p { margin: .25rem 0 .6rem; }
  .label { font-weight: 650; }
  .mono { font-family: var(--mono); font-size: var(--text-label); }
  .gateway-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); margin-block-end: var(--space-3); }
  .precondition {
    margin: .5rem 0;
    padding: .65rem var(--space-4);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--ink);
  }
  .relay-form { display: grid; gap: var(--space-3); }
  fieldset { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-5); margin: 0; padding: 0; border: 0; }
  legend { margin-block-end: var(--space-2); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .radio { display: inline-flex; align-items: center; gap: var(--space-2); cursor: pointer; }
  .radio input { min-height: auto; margin: 0; }
  .settings-fields { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-3); }
  .field { display: grid; gap: var(--space-1); color: var(--muted); font-size: var(--text-label); font-weight: 650; flex: 1 1 16rem; }
  .limit-field { flex: 0 1 11rem; }
  .inline-notice { border: 1px solid var(--line); border-radius: var(--radius); margin-block: var(--space-2); }
  .pairing-panel { background: var(--quiet); }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); margin-block-end: var(--space-2); }
  .panel-head button { margin-inline-start: auto; }
  .copy-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-block-end: var(--space-2); }
  .ticket {
    flex: 1 1 20rem;
    padding: .35rem .6rem;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--surface);
    font-family: var(--mono);
    font-size: var(--text-label);
    user-select: all;
    overflow-wrap: anywhere;
  }
  .empty-state { padding-block: var(--space-3); }
  .runner-list { margin: 0; padding: 0; list-style: none; }
  .runner-row { display: grid; gap: var(--space-2); padding-block: var(--space-4); border-top: 1px solid var(--line); max-inline-size: none; }
  .runner-row:first-child { border-top: 0; padding-block-start: var(--space-2); }
  .row-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .row-meta { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-4); font-size: var(--text-label); }
  .row-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .inline-form { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-2); padding-block-start: var(--space-1); }
  .confirm-box {
    display: grid;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    border: 1px solid color-mix(in srgb, var(--red-ink) 35%, transparent);
    border-radius: var(--radius);
    background: var(--danger-surface);
    color: var(--danger);
  }
  .confirm-box p { margin: 0; }
  .copilot-card {
    display: grid;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
  }
  .device-code-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  .device-code {
    display: inline-block;
    padding: .35rem .7rem;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    font: var(--text-figure)/1.2 var(--mono);
    font-weight: 650;
    letter-spacing: .05em;
    user-select: all;
  }
  @media (max-width: 480px) { .group { padding-inline: .85rem; } }
</style>
