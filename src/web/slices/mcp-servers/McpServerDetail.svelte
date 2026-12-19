<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount, tick } from 'svelte';
  import type {
    McpServerDetail, McpServerRow, McpServerSaved, McpServerVersion, ToolListing,
  } from '../../../shared/slices/mcp-servers/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { problemCode, problemFields } from '../../shell/http/client.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { tabKeys } from '../../shell/ui/keys.js';
  import { deleteServerSecret, fieldMessage, listingMessage, readStore, sendStore } from './api.js';
  import McpToolCatalogPanel from './components/McpToolCatalogPanel.svelte';
  import {
    MCP_ACTION_FALLBACK_MESSAGE, MCP_DETAIL_PROBLEMS, MCP_DETAIL_TABS, MCP_LISTING_PROBLEMS,
    MCP_SECRET_PROBLEMS, MCP_SECRET_STATE_LABELS, MCP_SERVERS_API_PATH,
  } from './constants.js';
  import McpServerEditor from './McpServerEditor.svelte';
  import { confirmSecretRemoval, REVIEW_SERVER, secretRemovalGuard } from './secret-removal.js';

  const { id, onback, onsync }: {
    id: string;
    onback: () => void;
    onsync?: (server: McpServerRow) => void;
  } = $props();

  interface Explanation { alert: string; fields: string[] }

  const lifetime = new AbortController();
  const uid = $props.id();
  const path = $derived(`${MCP_SERVERS_API_PATH}/${encodeURIComponent(id)}`);
  let detail = $state<McpServerDetail>();
  const shell = useShell();
  let tab = $state<(typeof MCP_DETAIL_TABS)[number]>('Tools');

  function selectTab(next: typeof tab) {
    if (next !== 'Secrets') closeSecret();
    tab = next;
  }

  let editing = $state<{ baseVersion: number; initial: McpServerVersion }>();
  let confirmingDelete = $state(false);
  let deleteButton = $state<HTMLButtonElement>();
  let settingSecret = $state<string>();
  let secretsHeading = $state<HTMLHeadingElement>();
  let reviewingSecret = false;
  let secretValue = $state('');
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);

  const unsaved = () => !!editing || !!secretValue;
  export function allowClose() {
    return !unsaved() || shell.confirm?.({
      title: 'Discard MCP server changes?', message: `Unsaved changes to ${detail?.server.name ?? 'this server'} will be lost.`,
      tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Discard changes',
    });
  }

  function explain(error: unknown, sentences: Readonly<Record<string, string>> = MCP_DETAIL_PROBLEMS): Explanation {
    return {
      alert: sentences[problemCode(error) ?? ''] ?? MCP_ACTION_FALLBACK_MESSAGE,
      fields: problemFields(error).map((field) => fieldMessage(field)),
    };
  }

  function explainListing(error: unknown): Explanation {
    const reasons = problemFields(error);
    switch (problemCode(error)) {
      case 'SECRET_NOT_READY':
        return { alert: `Set or confirm these secrets first: ${reasons.map(({ field }) => field).join(', ')}.`, fields: [] };
      case 'PROVIDER_ERROR':
      case 'TEMPORARILY_UNAVAILABLE':
        return { alert: listingMessage(reasons[0]!.code), fields: [] };
      case 'INVALID_SERVER':
        return {
          alert: reasons.map(({ field }) => `A secret used in header ${field.replace(/^headers\./, '')} can't be sent: set it again ` +
            'without line breaks or characters outside Latin-1.').join(' '),
          fields: [],
        };
      default:
        return explain(error, MCP_LISTING_PROBLEMS);
    }
  }

  function explainSecret(error: unknown): Explanation {
    return {
      alert: explain(error, MCP_SECRET_PROBLEMS).alert,
      fields: problemFields(error).map((field) => field.field === 'value' && field.code === 'HEADER_INVALID'
        ? "This secret is used in a header, so it can't contain line breaks or characters outside Latin-1."
        : fieldMessage(field)),
    };
  }

  async function perform(action: () => Promise<void>, describe: (error: unknown) => Explanation = explain) {
    busy = true; status = ''; alert = ''; fields = [];
    try { await action(); }
    catch (error) { const explained = describe(error); alert = explained.alert; fields = explained.fields; }
    finally { busy = false; }
  }

  function applyDetail(next: McpServerDetail) {
    detail = next;
    onsync?.(next.server);
  }

  async function load(traceContext?: Context) {
    applyDetail(await readStore<McpServerDetail>(path, lifetime.signal, traceContext));
  }

  onMount(() => {
    void perform(() => load());
    const release = shell.guardLeave?.(unsaved);
    return () => { release?.(); lifetime.abort(); };
  });

  async function reloadingOn<T>(code: string, request: () => Promise<T>, traceContext?: Context): Promise<T> {
    try { return await request(); }
    catch (error) { if (problemCode(error) === code) await load(traceContext); throw error; }
  }

  function closeSecret() { settingSecret = undefined; secretValue = ''; }
  function edit(baseVersion: number, initial: McpServerVersion) { confirmingDelete = false; closeSecret(); editing = { baseVersion, initial }; }
  function cancelEdit() { editing = undefined; void perform(load); }
  function cancelDelete() { confirmingDelete = false; deleteButton!.focus(); }
  function openSecret(name: string) { settingSecret = name; secretValue = ''; }

  function save(baseVersion: number, body: object) {
    void perform(() => trackAction('ui.action.capability.mcp_edit', {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': 'edit', 'mcp.id': id,
    }, async () => {
      const saved = (await sendStore<McpServerSaved>(`${path}/versions`, 'POST', { baseVersion, ...body }, lifetime.signal))!;
      const { name } = saved.detail.server;
      editing = undefined;
      applyDetail(saved.detail);
      status = saved.created ? `Saved ${name} v${saved.version}.`
        : `Nothing changed: ${name} v${saved.version} already has these settings.`;
    }));
  }

  function setArchived(action: 'archive' | 'restore') {
    void perform(() => trackAction(`ui.action.capability.mcp_${action}`, {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': action, 'mcp.id': id,
    }, async () => {
      applyDetail((await sendStore<McpServerDetail>(`${path}/${action}`, 'POST', undefined, lifetime.signal))!);
    }));
  }

  function remove() {
    confirmingDelete = false;
    void perform(() => trackAction('ui.action.capability.mcp_delete', {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': 'delete', 'mcp.id': id,
    }, async () => {
      await sendStore(path, 'DELETE', undefined, lifetime.signal);
      onback();
    }));
  }

  function saveSecret(event: SubmitEvent, name: string) {
    event.preventDefault();
    const value = secretValue;
    secretValue = '';
    void perform(() => trackAction('ui.action.capability.mcp_save_secret', {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': 'save_secret', 'mcp.id': id,
    }, async (ctx) => {
      await sendStore(`${path}/secrets/${encodeURIComponent(name)}`, 'PUT', { value }, lifetime.signal, ctx);
      settingSecret = undefined;
      await load(ctx);
      status = `Saved ${name}. Its value won't be shown again.`;
    }), explainSecret);
  }

  function confirmSecret(name: string, target: string) {
    void perform(() => trackAction('ui.action.capability.mcp_confirm_secret', {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': 'confirm_secret', 'mcp.id': id,
    }, async (ctx) => {
      await sendStore(`${path}/secrets/${encodeURIComponent(name)}/confirm`, 'POST', undefined, lifetime.signal, ctx);
      await load(ctx);
      status = `Confirmed ${name} for ${target}.`;
    }));
  }

  async function removeSecret(name: string, trigger: HTMLButtonElement) {
    if (busy || reviewingSecret) return;
    const current = () => tab === 'Secrets' && !editing && detail?.server.id === id ? detail : undefined;
    const valid = secretRemovalGuard(shell, current, name, lifetime.signal)?.valid;
    reviewingSecret = true;
    const decision = await confirmSecretRemoval(shell, current, name, lifetime.signal);
    reviewingSecret = false;
    if (lifetime.signal.aborted || decision === 'cancel') return;
    if (decision === 'changed' || busy || !valid?.()) { alert = REVIEW_SERVER; return; }
    await perform(() => trackAction('ui.action.capability.mcp_delete_secret', {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': 'delete_secret', 'mcp.id': id,
    }, async (ctx) => {
      const removed = await deleteServerSecret(id, name, lifetime.signal, valid, ctx);
      if (lifetime.signal.aborted) return;
      if (!removed) { alert = REVIEW_SERVER; return; }
      await load(ctx);
      status = `Removed ${name}.`;
    }));
    await tick();
    if (!lifetime.signal.aborted && tab === 'Secrets' && document.activeElement === document.body) {
      (trigger.isConnected ? trigger : secretsHeading)?.focus();
    }
  }

  function listTools() {
    void perform(() => trackAction('ui.action.capability.mcp_list_tools', {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': 'list_tools', 'mcp.id': id,
    }, async (ctx) => {
      const listing = (await reloadingOn('SERVER_CHANGED',
        () => sendStore<ToolListing>(`${path}/tool-listing`, 'POST', undefined, lifetime.signal, ctx), ctx))!;
      await load(ctx);
      status = listing.acceptedAt === null ? 'Review the listed tools, then accept them.' : 'The tools match the accepted listing.';
    }), explainListing);
  }

  function accept(listingId: string) {
    void perform(() => trackAction('ui.action.capability.mcp_accept_listing', {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': 'accept_listing', 'mcp.id': id,
    }, async (ctx) => {
      const url = `${path}/tool-listings/${encodeURIComponent(listingId)}/accept`;
      applyDetail((await reloadingOn('LISTING_SUPERSEDED',
        () => sendStore<McpServerDetail>(url, 'POST', undefined, lifetime.signal, ctx), ctx))!);
      status = 'Accepted the listing. Loadouts can use these tools now.';
    }));
  }

  function referencingLines(settings: McpServerVersion['settings'], name: string): string[] {
    const reference = `\${${name}}`;
    return Object.entries(settings).flatMap(([key, value]) => {
      const entries: [string, string][] = Array.isArray(value) ? value.map((item, index) => [`${key}[${index}]`, item])
        : typeof value === 'object' ? Object.entries(value).map(([field, item]) => [`${key}.${field}`, item]) : [];
      return entries.filter(([, item]) => item.includes(reference)).map(([place, item]) => `${place}: ${item}`);
    });
  }
</script>

<div class="detail-workbench" class:editing-mode={editing !== undefined}>
  <section class="sheet server-main" aria-labelledby="server-heading">
    <div class="server-head">
      <button type="button" class="quiet-action" onclick={async () => { if (await allowClose()) onback(); }}>Back to MCP servers</button>
      <div class="title">
        <h2 class="sheet-title" id="server-heading">{detail?.server.name ?? 'MCP server'}</h2>
        {#if detail}
          <span class="chip">{detail.server.transport === 'builtin' ? 'built-in' : detail.server.transport}</span>
          {#if detail.server.archived}<span class="chip">archived</span>{/if}
        {/if}
      </div>
    </div>

    {#if status}<p class="notice" role="status">{status}</p>{/if}
    {#if alert}
      <div class="notice" role="alert">
        <p>{alert}</p>
        {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
      </div>
    {/if}

    {#if detail}
      {@const server = detail.server}
      {@const latest = detail.versions[0]!}
      {#if editing}
        {@const base = editing.baseVersion}
        <div class="group">
          <h3>{`Edit ${server.name}`}</h3>
          <McpServerEditor initial={editing.initial} saving={busy} onsave={(body) => save(base, body)} oncancel={cancelEdit} />
        </div>
      {:else}
        <div class="group toolbar">
          {#if server.origin === 'owner'}
            <button class="primary" type="button" disabled={busy} onclick={() => edit(server.latestVersion, latest)}>Edit</button>
            {#if server.archived}
              <button type="button" disabled={busy} onclick={() => setArchived('restore')}>Restore</button>
            {:else}
              <button type="button" disabled={busy} onclick={() => setArchived('archive')}>Archive</button>
            {/if}
            {#if detail.references.defaultLoadouts > 0}
              <p>It's in a default loadout. Remove it there before deleting.</p>
            {:else}
              <button class="danger-action" type="button" disabled={busy} aria-expanded={confirmingDelete} bind:this={deleteButton}
                onclick={() => (confirmingDelete = !confirmingDelete)}>Delete</button>
              {#if confirmingDelete}
                <div class="confirm" role="group" aria-labelledby={`${uid}-delete`}>
                  <p id={`${uid}-delete`}>{`Delete ${server.name} with its versions and secrets? This can't be undone.`}</p>
                  <button class="danger-action" type="button" disabled={busy} onclick={remove}>Delete permanently</button>
                  <button type="button" onclick={cancelDelete}>Cancel</button>
                </div>
              {/if}
            {/if}
          {:else}
            <p>The built-in server is read-only. The BYOC runner serves its tools to each session.</p>
          {/if}
          <span class="toolbar-meta" data-numeric>{`v${server.latestVersion} · ${latest.timeoutMs / 1000} s timeout`}</span>
        </div>

        {#if detail.pendingListing}
          {@const pendingBanner = detail.pendingListing}
          <div class="wayfind-banner" data-numeric>
            <span>{`Pending tool review: +${pendingBanner.changes.added.length} added · ${pendingBanner.changes.removed.length} removed · ${pendingBanner.changes.changed.length} changed`}</span>
          </div>
        {/if}

        <div class="proof-tabs" role="tablist" aria-label="Server configuration" use:tabKeys={(index) => selectTab(MCP_DETAIL_TABS[index]!)}>
          {#each MCP_DETAIL_TABS as name}
            <button type="button" role="tab" aria-selected={tab === name} tabindex={tab === name ? 0 : -1}
              aria-controls={`${uid}-${name}`} onclick={() => selectTab(name)}>{name}</button>
          {/each}
        </div>

        <McpToolCatalogPanel panelId={`${uid}-Tools`} hidden={tab !== 'Tools'} transport={server.transport}
          listingNeeded={server.listingNeeded} {busy} pendingListing={detail.pendingListing}
          acceptedListing={detail.acceptedListing} declaredTools={latest.declaredTools}
          onlisttools={listTools} onaccept={accept} />
      {/if}
    {/if}
  </section>

  {#if detail && !editing}
    {@const server = detail.server}
    {@const latest = detail.versions[0]!}
    <aside class="sheet server-spine" hidden={tab === 'Tools'} aria-label="Configuration details">
      <div class="spine-head">
        <span class="spine-title">{server.target}</span>
        <span class="spine-badge" data-numeric>
          {detail.secrets.length === 0 ? 'No secrets' : `${server.secrets.ready}/${server.secrets.total} set`}
        </span>
      </div>

      <div class="group" hidden={tab !== 'Secrets'} id={`${uid}-Secrets`} role="tabpanel" aria-label="Secrets">
        <h3 tabindex="-1" bind:this={secretsHeading}>Secrets</h3>
        <ul class="secrets">
          {#each detail.secrets as secret (secret.name)}
            {@const refs = referencingLines(latest.settings, secret.name)}
            <li class="cartridge" class:cartridge-unconfirmed={secret.state === 'unconfirmed'} class:cartridge-unset={secret.state === 'unset'}>
              <div class="row-head">
                <code>{secret.name}</code>
                <span class="chip">{MCP_SECRET_STATE_LABELS[secret.state]}</span>
                {#if !secret.referenced}<span class="chip">not referenced</span>{/if}
              </div>
              {#if secret.changedAt}
                <span class="muted secret-time">Changed <time datetime={secret.changedAt}>{new Date(secret.changedAt).toLocaleString()}</time></span>
              {/if}
              {#if refs.length > 0 && settingSecret !== secret.name}
                <div class="ref-lines">{#each refs as line, index (index)}<code>{line}</code>{/each}</div>
              {/if}
              {#if secret.state === 'unconfirmed'}
                <p class="unconfirmed-note">{`Confirmed for ${secret.confirmedTarget}. Confirm it for the new address, or set a new value.`}</p>
              {/if}
              <div class="controls">
                {#if secret.referenced}
                  <button type="button" disabled={busy} aria-label={`Set ${secret.name}…`} aria-expanded={settingSecret === secret.name}
                    onclick={() => openSecret(secret.name)}>Set…</button>
                {/if}
                {#if secret.state === 'unconfirmed'}
                  <button type="button" disabled={busy} aria-label={`Confirm ${secret.name} for ${server.target}`}
                    onclick={() => confirmSecret(secret.name, server.target)}>{`Confirm for ${server.target}`}</button>
                {/if}
                {#if secret.state !== 'unset'}
                  <button class="danger-action" type="button" disabled={busy} aria-label={`Remove ${secret.name}`}
                    onclick={(event) => removeSecret(secret.name, event.currentTarget)}>Remove</button>
                {/if}
              </div>
              {#if settingSecret === secret.name}
                <form class="secret-form" onsubmit={(event) => saveSecret(event, secret.name)}>
                  <label for={`${uid}-secret`}>{`Value for ${secret.name}`}</label>
                  <input id={`${uid}-secret`} type="password" bind:value={secretValue} required maxlength="16384" autocomplete="new-password"
                    spellcheck="false" data-1p-ignore data-lpignore="true" data-bwignore aria-describedby={`${uid}-secret-hint`} />
                  <div class="muted secret-hint" id={`${uid}-secret-hint`}>
                    <p>Used in the latest version:</p>
                    <ul>{#each refs as line, index (index)}<li><code>{line}</code></li>{/each}</ul>
                    <p>{`The value replaces \${${secret.name}} exactly.`}</p>
                  </div>
                  <div class="controls">
                    <button class="primary" type="submit" disabled={busy}>Save secret</button>
                    <button type="button" onclick={closeSecret}>Cancel</button>
                  </div>
                </form>
              {/if}
            </li>
          {:else}
            <li class="muted">Its settings reference no secrets.</li>
          {/each}
        </ul>
      </div>

      <div class="group" hidden={tab !== 'Settings'} id={`${uid}-Settings`} role="tabpanel" aria-label="Settings">
        <h3>Settings</h3>
        <dl class="settings">
          <dt>Target</dt><dd><code>{server.target}</code></dd>
          {#if 'command' in latest.settings}
            <dt>Command</dt><dd><code>{latest.settings.command}</code></dd>
            <dt>Arguments</dt>
            <dd>{#each latest.settings.args as arg, index (index)}<code>{arg}</code>{:else}None{/each}</dd>
            <dt>Environment</dt>
            <dd>{#each Object.entries(latest.settings.env) as [key, value] (key)}<code>{`${key}=${value}`}</code>{:else}None{/each}</dd>
          {:else if 'url' in latest.settings}
            <dt>URL</dt><dd><code>{latest.settings.url}</code></dd>
            <dt>Headers</dt>
            <dd>{#each Object.entries(latest.settings.headers) as [key, value] (key)}<code>{`${key}: ${value}`}</code>{:else}None{/each}</dd>
          {/if}
          <dt>Timeout</dt><dd data-numeric>{`${latest.timeoutMs / 1000} seconds`}</dd>
        </dl>
      </div>

      <div class="group" hidden={tab !== 'Versions'} id={`${uid}-Versions`} role="tabpanel" aria-label="Versions">
        <h3>Versions</h3>
        <ol class="history">
          {#each detail.versions as entry, index (entry.version)}
            <li class:latest-version={index === 0}>
              <div class="version-head">
                <strong data-numeric>{`v${entry.version}`}</strong>
                <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
                {#if entry.sourceRelease}<span class="chip">{`release ${entry.sourceRelease}`}</span>{/if}
              </div>
              <code class="version-target">{entry.target}</code>
              {#if entry.note}<span class="version-note">{`“${entry.note}”`}</span>{/if}
            </li>
          {/each}
        </ol>
      </div>
    </aside>
  {/if}
</div>

<style>
  .detail-workbench { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); align-items: start; min-inline-size: 0; }
  .detail-workbench.editing-mode { grid-template-columns: minmax(0, 1fr); }
  .server-main, .server-spine { min-inline-size: 0; overflow-wrap: anywhere; }
  .server-spine { background: var(--surface); }
  .server-head { display: grid; justify-items: start; gap: .35rem; padding: .75rem 1.15rem .9rem; background: var(--chrome); border-radius: var(--radius) var(--radius) 0 0; }
  .server-head .quiet-action { padding-inline: 0; }
  .title { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .title h2 { margin: 0; font: var(--text-title)/1.2 var(--mono); font-weight: 700; letter-spacing: -.02em; }
  .spine-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: 8px 12px; background: var(--chrome); }
  .spine-title { font-size: var(--text-label); font-weight: 700; color: var(--ink); }
  .spine-badge { padding: 1px 6px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .group { padding: .85rem 1.15rem; border-top: 1px solid var(--line); }
  .server-spine .group { padding: .8rem .9rem; }
  h3 { margin: 0 0 .55rem; font-size: var(--text-section); font-weight: 700; }
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .toolbar > p { flex-basis: 100%; margin: 0; color: var(--muted); }
  .toolbar-meta { margin-inline-start: auto; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .wayfind-banner {
    display: flex; align-items: center; justify-content: space-between; gap: .5rem; padding: .55rem 1.15rem;
    border-top: 1px solid color-mix(in srgb, var(--amber-mark) 40%, transparent); background: var(--amber-fill);
    color: var(--amber-ink); font-size: var(--text-label); font-weight: 650;
  }
  .confirm {
    display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; flex-basis: 100%; padding: .6rem .8rem;
    border: 1px solid var(--danger); border-radius: var(--radius); background: var(--danger-surface);
  }
  .confirm p { margin: 0; color: var(--danger); font-weight: 600; }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .35rem .85rem; margin: 0; }
  dt { color: var(--muted); font-weight: 600; font-size: var(--text-label); }
  dd { display: flex; flex-wrap: wrap; gap: .25rem .5rem; margin: 0; font-size: var(--text-label); }
  code { font-family: var(--mono); }
  .secrets, .history { margin: 0; padding: 0; list-style: none; }
  .secrets { display: grid; gap: 8px; }
  .cartridge { display: grid; gap: 5px; padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
  .cartridge-unconfirmed { border-color: color-mix(in srgb, var(--amber-mark) 55%, transparent); background: color-mix(in srgb, var(--amber-fill) 45%, var(--surface)); }
  .cartridge-unset { border-color: color-mix(in srgb, var(--red-ink) 35%, transparent); }
  .cartridge p { margin: 0; font-size: var(--text-label); }
  .unconfirmed-note { color: var(--amber-ink); font-weight: 600; }
  .secret-time { font-size: var(--text-label); }
  .ref-lines { display: grid; gap: 2px; padding-inline-start: 8px; border-inline-start: 1px solid var(--action); font-size: var(--text-label); color: var(--muted); }
  .row-head, .controls { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .45rem; }
  .row-head > code { font-weight: 700; font-size: var(--text-label); }
  .secret-form { display: grid; gap: .35rem; padding: .6rem .75rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .secret-form label { color: var(--muted); font-weight: 600; font-size: var(--text-label); }
  .secret-form p { font-size: var(--text-label); }
  .secret-hint { display: grid; gap: .2rem; font-size: var(--text-label); }
  .secret-hint ul { margin: 0; padding-inline-start: 1.2rem; }
  .history { position: relative; display: grid; gap: 8px; margin-inline-start: 6px; padding-inline-start: 14px; border-inline-start: 2px solid var(--line); }
  .history li { position: relative; display: grid; gap: 3px; padding: 7px 9px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); font-size: var(--text-label); }
  .history li::before {
    content: ''; position: absolute; inset-inline-start: -20px; inset-block-start: 10px;
    inline-size: 9px; block-size: 9px; border: 2px solid var(--stroke); border-radius: 99px; background: var(--surface);
  }
  .history li.latest-version { border-color: color-mix(in srgb, var(--action) 55%, transparent); background: var(--selection); }
  .history li.latest-version::before { border-color: var(--action); background: var(--action); }
  .version-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
  .history time { color: var(--muted); font-size: var(--text-label); }
  .version-target { font-size: var(--text-label); color: var(--muted); }
  .version-note { font-size: var(--text-label); color: var(--ink); }
  @media (max-width: 1120px) { .detail-workbench { grid-template-columns: minmax(0, 1fr); } }
  @media (max-width: 480px) { .server-head, .group { padding-inline: .85rem; } }
</style>
