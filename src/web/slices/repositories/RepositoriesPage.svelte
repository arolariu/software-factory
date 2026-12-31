<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { repositoryLabel } from '../../../shared/core/repository-label.js';
  import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
  import { useShell } from '../../shell/context.js';
  import type { Pending } from '../../shell/http/pending.js';
  import { bindRouteRead } from '../../shell/http/route-read.svelte.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { canCheckAccess, connectionBinding, currentAccessTarget } from '../../shell/routing/access.js';
  import { pageTitles } from '../../shell/routing/routes.js';
  import { tabKeys } from '../../shell/ui/keys.js';
  import NoticeBanner from '../../shell/ui/NoticeBanner.svelte';
  import GitHubCache from '../repo-connectors/GitHubCache.svelte';
  import LocalGitConnect from '../repo-connectors/LocalGitConnect.svelte';
  import InformationSettings from '../repository-information/InformationSettings.svelte';
  import SetupClaimPanel from '../settings/components/SetupClaimPanel.svelte';
  import { ARTIFACT_POLL_INTERVAL_MS, MAX_ARTIFACT_POLL_ATTEMPTS, SETTINGS_ACTION_ERROR_MESSAGE } from '../settings/constants.js';
  import { createDeviceFlow } from '../settings/device-flow.svelte.js';
  import type { SettingsSnapshot } from '../settings/types.js';
  import { disconnectRepositoryAction, fetchConnections, runArtifactBranchLifecycleAction } from './api.js';
  import ArtifactBranch from './ArtifactBranch.svelte';
  import { connectionStatus, disconnectRequest, repositoryTabs } from './model.js';
  import type { ArtifactBranchAction } from './types.js';

  const { read }: { read: Pending<SettingsSnapshot> } = $props();
  const shell = useShell();
  let owner = $state<string | null>();
  let enabled = $state(false);
  let connections = $state.raw<readonly ConnectionItemDto[]>();
  let unavailable = $state<readonly string[]>([]);
  let message = $state('');
  let acting = $state(false);
  let postConnectPoll = $state(false);
  let attempts = $state(0);
  let repo = $state('');
  let connectButton = $state<HTMLButtonElement>();
  let input = $state<HTMLInputElement>();
  let picker = $state<HTMLSelectElement>();
  let reconnect = $state<HTMLButtonElement>();
  let defaultsButton = $state<HTMLButtonElement>();
  let information = $state<ReturnType<typeof InformationSettings>>();
  const transfer = $derived(information?.downloading() ? {
    title: 'Leave during a download?',
    message: 'The pack download may continue on the factory. Leaving hides progress and removes your ability to cancel it.',
    confirmLabel: 'Leave anyway', cancelLabel: 'Stay here', signal: getAbortSignal(),
  } : undefined);
  const guarded = $derived(!!transfer || information?.unsaved());
  let returnTo = 'connection';
  let address = $state.raw(shell.url);
  const requested = $derived(address.searchParams.get('connection'));
  let implicit = $state<string>();
  const selected = $derived(connections?.find(item => item.id === (requested ?? implicit)) ??
    (requested === null ? connections?.[0] : undefined));
  // Pin only the ID: a refresh can reorder rows, but the live binding must still retire a stale editor.
  $effect.pre(() => { implicit = requested === null ? selected?.id : undefined; });
  const binding = $derived(connectionBinding(selected));
  const tabs = $derived(repositoryTabs(selected));
  const active = $derived(tabs.find(tab => `#${tab.id}` === address.hash)?.id ?? 'connection');
  const defaults = $derived(address.hash === '#defaults');
  const connecting = $derived(address.hash === '#connect' || connections?.length === 0);
  let accessAtRead = shell.accessVersion;
  let connectionsRead = false;
  const lifetime = bindRouteRead('factory:repositories', () => {
    accessAtRead = untrack(() => shell.accessVersion);
    return read;
  }, (outcome) => {
    connectionsRead = outcome.ok && !!outcome.value.owner && !!outcome.value.connections;
    if (!outcome.ok) { unavailable = ['repositories']; return; }
    apply(outcome.value);
  });
  const busy = $derived(acting || lifetime.pending);
  const approval = createDeviceFlow(lifetime.signal, perform, complete);
  const target = $derived(approval.flow?.target);
  const approving = $derived(!defaults && target?.purpose === 'repository' && ('reconnect' in target
    ? address.hash !== '#connect' && active === 'connection' && (selected?.id ?? requested) === target.reconnect.id
    : connecting));
  const changed = $derived.by(() => {
    if (target?.purpose !== 'repository') return false;
    const reviewed = 'reconnect' in target ? target.reconnect : 'existing' in target ? target.existing : undefined;
    return approval.flow?.browserInstructions === null || (!!reviewed && !connections?.some(item =>
      item.id === reviewed.id && item.provider === 'github' && item.generation === reviewed.generation));
  });

  function apply(next: SettingsSnapshot) {
    message = '';
    unavailable = next.unavailable;
    if (next.owner === undefined) {
      if (next.refreshSession) void shell.refreshSession?.();
      return;
    }
    if (owner && owner !== next.owner?.user.id) {
      repo = '';
      connections = undefined;
    }
    owner = next.owner && next.owner.user.id;
    approval.resume(next.owner ? next.flow : undefined);
    enabled = !!next.owner && next.settings.repositoryEnabled;
    if (!next.owner || next.connections) connections = currentConnections(next);
    if (next.owner === null && next.expired) shell.sessionExpired?.();
  }

  function currentConnections(next: SettingsSnapshot) {
    if (!next.owner || !next.connections) return;
    // The layout may already have revoked a connection while setup was loading.
    if (next.bootstrapConnections || accessAtRead !== shell.accessVersion) return shell.connections ?? next.connections;
    return next.connections;
  }

  async function perform(work: () => Promise<void>) {
    if (busy || lifetime.signal.aborted) return;
    acting = true;
    message = '';
    try { await work(); }
    catch { if (!lifetime.signal.aborted) message = SETTINGS_ACTION_ERROR_MESSAGE; }
    finally { acting = false; }
  }

  async function refresh() {
    if (lifetime.signal.aborted) return;
    if (shell.invalidate) await shell.refreshSession?.();
    else await lifetime.refresh();
    await tick();
    if (shell.invalidate && !lifetime.signal.aborted) await read.result;
  }

  $effect(() => { address = shell.url; });
  $effect(() => {
    const request = transfer;
    return request && shell.guardLeave?.(() => request.message, undefined, mayLeave);
  });
  onMount(() => {
    // Kit handles native hash links and their shallow history without beforeNavigate.
    window.addEventListener('click', followFragment, { capture: true, signal: lifetime.signal });
    return shell.guardLeave?.(() => information?.unsaved() ? 'unsaved Information settings' :
      repo.trim() ? 'an unsaved repository URL' : false, () => {
      repo = '';
      information?.discard();
    });
  });

  function fragmentLink(target: EventTarget | null) {
    const link = target instanceof Element && target.closest('a[href]');
    if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
    return link.origin === address.origin && link.pathname === address.pathname && link.search === address.search &&
      link.href.includes('#') ? link : undefined;
  }

  function followFragment(event: MouseEvent) {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = fragmentLink(event.target);
    if (!link) return;
    const anchor = document.getElementById(link.hash.slice(1));
    event.preventDefault();
    if (anchor) {
      // A skip link moves focus, not the repository section encoded in the address.
      anchor.focus();
      anchor.scrollIntoView();
    } else if (link.hash !== address.hash) shell.navigate(link.href);
  }

  async function mayLeave() {
    const editor = information;
    const current = address;
    const accepted = await shell.confirm?.(transfer ?? { title: 'Discard changes?', message: 'You have unsaved Information settings.',
      confirmLabel: 'Discard changes', cancelLabel: 'Keep editing' });
    return !!accepted && editor === information && current === address && !lifetime.signal.aborted;
  }

  async function changeTab(id: string, tab: string) {
    if (tab === active && id === selected?.id) return;
    const switching = selected?.id !== id;
    if (guarded) {
      if (switching && picker) picker.value = selected!.id;
      if (!await mayLeave()) {
        if (switching) picker?.focus();
        else document.getElementById(`repo-tab-${active}`)?.focus();
        return;
      }
    }
    choose(id, tab);
  }

  async function toggleDefaults() {
    if (guarded && !await mayLeave()) return;
    if (!defaults) returnTo = connecting ? 'connect' : active;
    choose(requested, defaults ? returnTo : 'defaults');
    await tick();
    defaultsButton?.focus();
  }

  function choose(id: string | null, tab: string) {
    const url = new URL(address);
    if (id === null) url.searchParams.delete('connection');
    else url.searchParams.set('connection', id);
    url.hash = tab === 'connection' ? '' : tab;
    address = url;
    message = '';
    shell.replaceView(url.href);
  }

  function switchRepository(id: string) {
    const next = connections?.find(item => item.id === id);
    void changeTab(id, repositoryTabs(next).some(tab => tab.id === active) ? active : 'connection');
  }

  async function toggleConnect(open: boolean) {
    if (guarded && !await mayLeave()) return;
    repo = '';
    choose(requested, open ? 'connect' : 'connection');
    await tick();
    if (open) input?.focus();
    else connectButton?.focus();
  }

  async function complete(connectionId?: string) {
    const connectingNew = connecting;
    repo = '';
    postConnectPoll = true;
    attempts = 0;
    await refresh();
    if (lifetime.signal.aborted || !connectingNew) return;
    if (connectionId) choose(connectionId, 'connection');
    else {
      choose(requested, 'connect');
      message = 'Could not identify the connected repository. Close the form and choose the repository to check access.';
    }
  }

  async function finishApproval(cancel: boolean) {
    const flow = approval.flow;
    if (!flow || !approving || (changed && !cancel)) return;
    if (cancel) await approval.cancel(flow);
    else await approval.check(flow, () => approving && !changed);
    await tick();
    if (lifetime.signal.aborted || approval.flow) return;
    if (connecting) input?.focus();
    else (cancel ? reconnect ?? picker : picker)?.focus();
  }

  async function localConnected(id: string) {
    disconnectReview = undefined;
    const adding = connecting;
    connectionsRead = false;
    await refresh();
    if (lifetime.signal.aborted) return;
    if (!connectionsRead || !connections) throw new Error('Repository connections unavailable');
    if (adding && connections.some(item => item.id === id)) {
      repo = '';
      choose(id, 'connection');
    }
    // A new generation replaces the control that opened the host picker.
    await tick();
    if (selected?.id === id) (adding ? picker : reconnect)?.focus();
  }

  async function checkAccess(reviewed: ConnectionItemDto) {
    const user = owner;
    const current = () => currentAccessTarget(reviewed, shell.connections ?? []);
    // A fresh management read can report expiry before the layout knows about it.
    if (!canCheckAccess(current())) await refresh();
    if (lifetime.signal.aborted) return;
    const live = current();
    if (!live || owner !== user || !selected || !currentAccessTarget(reviewed, [selected])) {
      message = 'The connection changed. Review the repository before choosing Check access again.';
      return;
    }
    if (canCheckAccess(live)) await shell.checkAccess(live.id);
  }

  // Access checks run independently of the route read. A revoked or rebound row
  // must retire its active editor even if a polling response is still in flight.
  let lastAccess = shell.accessVersion;
  $effect(() => {
    if (lastAccess === shell.accessVersion) return;
    lastAccess = shell.accessVersion;
    if (owner) connections = shell.connections ?? undefined;
  });

  async function pollConnections(signal: AbortSignal) {
    const next = await fetchConnections(signal).catch(() => undefined);
    if (signal.aborted) return;
    // Updating connections retires this effect. Count the attempt in the same turn.
    attempts++;
    if (next) connections = next.items;
  }

  $effect(() => {
    if (busy || approving) return;
    const poll = connections?.some(c => c.provider === 'github' && c.state === 'connected' && c.access !== 'denied' &&
      (c.artifactBranch?.state === 'provisioning' || (postConnectPoll && (!c.artifactBranch || c.artifactBranch.state === 'pending'))));
    if (!poll) { postConnectPoll = false; attempts = 0; return; }
    if (attempts >= MAX_ARTIFACT_POLL_ATTEMPTS) return;
    const controller = new AbortController();
    const timer = setTimeout(() => void pollConnections(controller.signal), ARTIFACT_POLL_INTERVAL_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  });

  let disconnectReview = $state.raw<() => boolean>();
  // A later poll can restore the same values, but not the earlier consent.
  $effect(() => {
    if (disconnectReview && !disconnectReview()) disconnectReview = undefined;
  });

  async function reviewDisconnect(target: ConnectionItemDto) {
    if (!owner || busy || disconnectReview || target !== selected) return;
    const { id } = target;
    const drafts = shell.drafts, store = drafts.forConnection(id), user = owner;
    const reviewed = binding, access = shell.accessVersion, trigger = document.activeElement;
    const current = () => active === 'connection' && !connecting && !approving && owner === user &&
      shell.drafts === drafts && drafts.forConnection(id) === store && shell.accessVersion === access && binding === reviewed;
    disconnectReview = current;
    const confirmed = await shell.confirm?.(disconnectRequest(target));
    if (lifetime.signal.aborted) return;
    const valid = () => disconnectReview === current && current();
    const changed = async () => {
      if (shell.invalidate) await refresh();
      if (!lifetime.signal.aborted) message = 'Repository access or the connection changed. Review the connection before disconnecting.';
    };
    if (confirmed && (busy || !valid())) await changed();
    else if (confirmed) await perform(async () => {
      const revoked = await disconnectRepositoryAction(id, lifetime.signal, {
        ownerId: user, isCurrent: valid, onConnections: items => { connections = items; },
        async afterDisconnect() {
          if (shell.drafts === drafts && drafts.forConnection(id) === store) drafts.retireConnection(id);
          await refresh();
          if (!lifetime.signal.aborted && !selected && requested === id) choose(null, 'connection');
        },
      });
      if (!revoked && !lifetime.signal.aborted) await changed();
    });
    if (disconnectReview === current) disconnectReview = undefined;
    await restoreAfterDisconnect(trigger);
  }

  async function restoreAfterDisconnect(trigger: Element | null) {
    await tick();
    if (lifetime.signal.aborted || document.activeElement !== document.body) return;
    if (trigger instanceof HTMLButtonElement && trigger.isConnected && !trigger.disabled) trigger.focus();
    else (picker ?? input)?.focus();
  }

  function runArtifactBranchAction(id: string, action: ArtifactBranchAction) {
    attempts = 0;
    const reviewed = binding;
    void perform(() => runArtifactBranchLifecycleAction(id, action, lifetime.signal, items => {
      if (binding === reviewed && !lifetime.signal.aborted) connections = items;
    }));
  }
</script>

<PageHeader title={pageTitles.repositories}>
  {#snippet actions()}
    {#if owner && !approving && connections}
      <button type="button" bind:this={defaultsButton} disabled={busy} aria-expanded={defaults}
        onclick={toggleDefaults}>{defaults ? 'Back to repositories' : 'Factory defaults'}</button>
    {/if}
    {#if owner && !approving && !defaults && connections?.length}
      <button type="button" bind:this={connectButton} disabled={busy} aria-expanded={connecting}
        onclick={() => toggleConnect(!connecting)}>{connecting ? 'Close' : 'Connect repository'}</button>
    {/if}
  {/snippet}
</PageHeader>

{#if message}<NoticeBanner variant="alert" {message} />{/if}
{#if unavailable.length}
  <NoticeBanner variant="alert" message={`Could not load ${unavailable.join(', ')}.`}
    actionLabel={busy ? '' : 'Retry repositories'} onAction={() => void refresh()} />
{/if}
{#if owner === null}
  <SignedOutPanel heading="Sign in to manage repositories" detail="Finish setup or sign in with GitHub in Settings." />
{:else if approval.flow}
  <SetupClaimPanel flow={approval.flow} flowState={approval.state} {busy} {changed} resumeOnly={!approving}
    onCheckFlow={() => finishApproval(false)} onCancelFlow={() => finishApproval(true)} />
{/if}
{#if owner && !approving && (connections || connecting)}
  <section class="sheet repositories" aria-label="Repository management">
    {#if defaults && connections}
      <div class="content">
        {#key shell.drafts}
          <InformationSettings bind:this={information} {connections} confirm={shell.confirm} {busy} />
        {/key}
      </div>
    {:else if connecting}
      <div class="content">
        <h2>Connect repository</h2>
        {#if connections?.length === 0}<p class="muted">No repositories connected yet.</p>{/if}
        {#if enabled}
          <p>Install the GitHub App first. Connecting saves the default branch’s full history and any index locally.</p>
        {:else}
          <p>Enable repository authorization in <a href="/settings#connections">Settings</a> to connect GitHub repositories.</p>
        {/if}
        <form onsubmit={event => { event.preventDefault(); void approval.start({ intent: 'connect', repositoryUrl: repo }); }}>
          <label class="field">GitHub repository URL
            <input type="url" bind:this={input} bind:value={repo} disabled={busy} placeholder="https://github.com/org/repo" required />
          </label>
          <button class="primary" type="submit" disabled={busy || !!approval.flow || !enabled || !repo}>Connect GitHub</button>
        </form>
        <LocalGitConnect disabled={busy} onConnected={localConnected} />
      </div>
    {:else}
      <div class="identity">
        <label for="managed-repository">Repository</label>
        <select id="managed-repository" bind:this={picker} value={selected?.id ?? ''} disabled={busy}
          onchange={event => switchRepository(event.currentTarget.value)}>
          {#if !selected}<option disabled value="">Choose repository</option>{/if}
          {#each connections ?? [] as item (item.id)}
            <option value={item.id}>{repositoryLabel(item)}</option>
          {/each}
        </select>
        {#if selected}
          <span class="status" data-family={connectionStatus(selected) === 'Connected' ? 'ready' : 'action'} role="status">
            {connectionStatus(selected)}
          </span>
          <span class="muted">{selected.provider === 'local_git' ? 'Classic Git' : selected.provider === 'github' ? 'GitHub' : selected.host}</span>
          {#if 'targetBranch' in selected && selected.targetBranch}<code>{selected.targetBranch}</code>{/if}
        {/if}
      </div>
      {#if selected}
        {@const connection = selected}
        <div class="proof-tabs" role="tablist" aria-label="Repository sections" use:tabKeys={i => void changeTab(connection.id, tabs[i]!.id)}>
          {#each tabs as tab (tab.id)}
            <button type="button" role="tab" id={`repo-tab-${tab.id}`} aria-selected={active === tab.id}
              aria-controls={`repo-panel-${tab.id}`} tabindex={active === tab.id ? 0 : -1}
              onclick={() => changeTab(connection.id, tab.id)}>{tab.label}</button>
          {/each}
        </div>
        {#key active === 'information' ? JSON.stringify([connection.id, connection.repoId, connection.generation,
          connection.provider, connection.host, 'repositoryId' in connection && connection.repositoryId,
          'targetBranch' in connection && connection.targetBranch]) : binding}
          {#each tabs as tab (tab.id)}
            <div class="content" role="tabpanel" id={`repo-panel-${tab.id}`} aria-labelledby={`repo-tab-${tab.id}`} hidden={active !== tab.id}>
              {#if active === tab.id}
                {#if active === 'connection'}
                  <h2>{connection.name}</h2>
                  {#if connection.provider !== 'local_git'}
                    <p>{connection.accountLabel} · {connection.repositoryUrl}</p>
                    {#if !enabled}
                      <p>Enable repository authorization in <a href="/settings#connections">Settings</a> before reconnecting.</p>
                    {/if}
                  {:else if 'repositoryId' in connection && connection.repositoryId}
                    <p>Repository ID: <code>{connection.repositoryId}</code></p>
                  {/if}
                  {#if connection.state !== 'connected' || connection.access === 'denied'}
                    <p>Reconnect this repository to restore access.</p>
                  {:else if connection.access === 'unchecked'}
                    <p>Check access before working with this repository.</p>
                  {:else}
                    <p class="muted">Repository access verified.</p>
                  {/if}
                  <div class="controls">
                    {#if connection.state === 'connected' && connection.access === 'unchecked'}
                      <button type="button" disabled={busy} onclick={() => perform(() => checkAccess(connection))}>Check access</button>
                    {/if}
                    {#if connection.provider === 'local_git'}
                      <LocalGitConnect disabled={busy} onConnected={localConnected} reconnect={connection} bind:trigger={reconnect} />
                    {:else}
                      <button type="button" bind:this={reconnect} disabled={busy || !!approval.flow || !enabled}
                        onclick={() => approval.start({ intent: 'reconnect', connectionId: connection.id })}>{`Reconnect ${connection.name}`}</button>
                    {/if}
                    <button class="danger-action" type="button" aria-haspopup="dialog"
                      disabled={busy || connection.state !== 'connected' || connection.access === 'denied'}
                      onclick={() => reviewDisconnect(connection)}>{`Disconnect ${connection.name}`}</button>
                  </div>
                {:else if active === 'artifact-branch'}
                  <ArtifactBranch {connection} {busy} run={action => runArtifactBranchAction(connection.id, action)} />
                {:else if active === 'local-copy' && connection.generation}
                  <GitHubCache id={connection.id} generation={connection.generation} {busy} />
                {:else if active === 'information'}
                  {#key shell.drafts}
                    <InformationSettings bind:this={information} {connection} connections={connections!} confirm={shell.confirm} {busy} />
                  {/key}
                {/if}
              {/if}
            </div>
          {/each}
        {/key}
      {:else}
        <p class="content" role="status">That connection is no longer available. Choose another repository.</p>
      {/if}
    {/if}
  </section>
{:else if busy && !approval.flow}
  <p role="status">Loading repositories…</p>
{/if}

<style>
  .repositories { min-inline-size: 0; overflow-wrap: anywhere; }
  .identity, .controls, form { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  .identity { padding: var(--space-4); border-block-end: 1px solid var(--line); background: var(--quiet); }
  .identity label, select { font-weight: 600; }
  select { min-inline-size: 0; max-inline-size: min(100%, 34rem); }
  .identity code { margin-inline-start: auto; }
  code { font-family: var(--mono); font-size: var(--text-label); }
  .identity .muted { font-size: var(--text-label); }
  .proof-tabs { padding-inline: var(--space-2); }
  .content { padding: var(--space-5); margin: 0; min-inline-size: 0; }
  h2 { font-size: var(--text-section); margin: 0; }
  p { margin: var(--space-3) 0; max-inline-size: 72ch; }
  form, .controls { margin-block-start: var(--space-4); }
  form { align-items: end; }
  .field { display: grid; gap: var(--space-1); flex: 1 1 18rem; min-inline-size: 0; max-inline-size: 36rem; font-weight: 600; }
  input { inline-size: 100%; min-inline-size: 0; font-weight: 400; }
  .controls > :global(*) { min-inline-size: 0; max-inline-size: 100%; }
  @media (max-width: 560px) {
    select { inline-size: 100%; }
    .content { padding: var(--space-4); }
  }
</style>
