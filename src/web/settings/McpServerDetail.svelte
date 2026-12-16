<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type {
    McpServerDetail, McpServerRow, McpServerSaved, McpServerVersion, ToolDto, ToolListing,
  } from '../../shared/api/capability-schemas.js';
  import { problemCode, problemFields } from '../shell/http/client.js';
  import { trackAction } from '../shell/telemetry/actions.js';
  import { fieldMessage, hiddenCharactersLabel, listingMessage, readStore, sendStore } from './capability-client.js';
  import { lineDiff, type DiffLine } from './line-diff.js';
  import { rolePips } from './mcp-infographic.js';
  import { tabKeys } from '../shell/ui/keys.js';
  import { useShell } from '../shell/context.js';
  import McpServerEditor from './McpServerEditor.svelte';

  const {
    id,
    onback,
    onsync,
  }: {
    id: string;
    onback: () => void;
    onsync?: (server: McpServerRow) => void;
  } = $props();

  interface Explanation { alert: string; fields: string[] }

  const problems: Record<string, string> = {
    INVALID_SERVER: 'The server wasn\'t saved. Fix these problems, then try again.',
    SERVER_CHANGED: 'A newer version was saved. Cancel to load it, then edit again.',
    SERVER_IN_USE: 'Remove it from your default loadouts first.',
    LISTING_SUPERSEDED: 'A newer listing replaced this one. Review it, then accept it.',
    BUILT_IN_READ_ONLY: 'The built-in server is read-only.',
  };
  const secretProblems = { ...problems, INVALID_SERVER: 'The secret wasn\'t set. Fix this, then enter the value again.' };
  const listingProblems = {
    ...problems,
    SERVER_CHANGED: 'The server changed while its tools were being listed. List them again.',
    CAPABILITY_UNAVAILABLE: 'This server\'s tools can\'t be listed.',
  };
  const fallback = 'That action could not be completed. Check your session or try again.';
  const stateLabels = { set: 'set', unset: 'not set', unconfirmed: 'unconfirmed' } as const;
  const lifetime = new AbortController();
  const uid = $props.id();
  const path = $derived(`/api/settings/mcp-servers/${encodeURIComponent(id)}`);
  let detail = $state<McpServerDetail>();
  const shell = useShell();
  const tabs = ['Tools', 'Secrets', 'Settings', 'Versions'] as const;
  let tab = $state<typeof tabs[number]>('Tools');
  const roles = ['planner', 'implementer', 'reviewer'] as const;
  let role = $state<typeof roles[number] | null>(null);

  function selectTab(next: typeof tab) {
    if (next !== 'Secrets') closeSecret();
    tab = next;
  }
  let editing = $state<{ baseVersion: number; initial: McpServerVersion }>();
  let confirmingDelete = $state(false);
  let deleteButton = $state<HTMLButtonElement>();
  let settingSecret = $state<string>();
  let secretValue = $state('');
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);

  const unsaved = () => !!editing || !!secretValue;

  export function allowClose() {
    return !unsaved() || window.confirm('Discard unsaved changes to this MCP server?');
  }

  function explain(error: unknown, sentences: Record<string, string> = problems): Explanation {
    return {
      alert: sentences[problemCode(error) ?? ''] ?? fallback,
      fields: problemFields(error).map((field) => fieldMessage(field)),
    };
  }

  // A listing's problem names the reason it failed, or the secrets it needs, instead of definition fields. A failed listing always
  // carries its reason.
  function explainListing(error: unknown): Explanation {
    const reasons = problemFields(error);
    switch (problemCode(error)) {
      case 'SECRET_NOT_READY':
        return { alert: `Set or confirm these secrets first: ${reasons.map(({ field }) => field).join(', ')}.`, fields: [] };
      case 'PROVIDER_ERROR':
      case 'TEMPORARILY_UNAVAILABLE':
        return { alert: listingMessage(reasons[0]!.code), fields: [] };
      // A listing refuses only the header values its secrets fill in, so each field is a header whose secret can't be sent.
      case 'INVALID_SERVER':
        return {
          alert: reasons.map(({ field }) => `A secret used in header ${field.replace(/^headers\./, '')} can't be sent: set it again ` +
            'without line breaks or characters outside Latin-1.').join(' '),
          fields: [],
        };
      default:
        return explain(error, listingProblems);
    }
  }

  // A refused value is about what the owner typed, and a header takes only one line of Latin-1.
  function explainSecret(error: unknown): Explanation {
    return {
      alert: explain(error, secretProblems).alert,
      fields: problemFields(error).map((field) => field.field === 'value' && field.code === 'HEADER_INVALID'
        ? 'This secret is used in a header, so it can\'t contain line breaks or characters outside Latin-1.' : fieldMessage(field)),
    };
  }

  async function perform(action: () => Promise<void>, describe: (error: unknown) => Explanation = explain) {
    busy = true;
    status = '';
    alert = '';
    fields = [];
    try {
      await action();
    } catch (error) {
      const explained = describe(error);
      alert = explained.alert;
      fields = explained.fields;
    } finally {
      busy = false;
    }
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

  // Reloads the server when the problem means the page shows an outdated one, then reports the problem.
  async function reloadingOn<T>(code: string, request: () => Promise<T>, traceContext?: Context): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (problemCode(error) === code) await load(traceContext);
      throw error;
    }
  }

  function closeSecret() {
    settingSecret = undefined;
    secretValue = '';
  }

  // An edit starts from the latest version and names it as the base of the save.
  function edit(baseVersion: number, initial: McpServerVersion) {
    confirmingDelete = false;
    closeSecret();
    editing = { baseVersion, initial };
  }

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

  // Reloads, so that a version saved elsewhere meanwhile shows up.
  function cancelEdit() {
    editing = undefined;
    void perform(load);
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

  // Delete stays in place while the confirmation shows, so focus returns to it.
  function cancelDelete() {
    confirmingDelete = false;
    deleteButton!.focus();
  }

  function openSecret(name: string) {
    settingSecret = name;
    secretValue = '';
  }

  function saveSecret(event: SubmitEvent, name: string) {
    event.preventDefault();
    const value = secretValue;
    // A value leaves the page as soon as it's sent, whether or not the server takes it.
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

  function removeSecret(name: string) {
    void perform(() => trackAction('ui.action.capability.mcp_delete_secret', {
      'ui.component': 'McpServerDetail', 'capability.kind': 'mcp', 'capability.action': 'delete_secret', 'mcp.id': id,
    }, async (ctx) => {
      await sendStore(`${path}/secrets/${encodeURIComponent(name)}`, 'DELETE', undefined, lifetime.signal, ctx);
      await load(ctx);
      status = `Removed ${name}.`;
    }));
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
      applyDetail((await reloadingOn('LISTING_SUPERSEDED', () => sendStore<McpServerDetail>(url, 'POST', undefined, lifetime.signal, ctx), ctx))!);
      status = 'Accepted the listing. Loadouts can use these tools now.';
    }));
  }

  // A schema comes from the server, so it only ever shows as text.
  const schemaText = (schema: unknown) => JSON.stringify(schema, null, 2);

  // The setting lines that reference a secret, as `headers.Authorization: Bearer ${TOKEN}`, `env.API_KEY: ${API_KEY}` or
  // `args[3]: --key=${API_KEY}`. Arguments are listed, environment values and headers are keyed, and a command or URL holds none.
  function referencingLines(settings: McpServerVersion['settings'], name: string): string[] {
    const reference = `\${${name}}`;
    return Object.entries(settings).flatMap(([key, value]) => {
      const entries: [string, string][] = Array.isArray(value) ? value.map((item, index) => [`${key}[${index}]`, item])
        : typeof value === 'object' ? Object.entries(value).map(([field, item]) => [`${key}.${field}`, item]) : [];
      return entries.filter(([, item]) => item.includes(reference)).map(([place, item]) => `${place}: ${item}`);
    });
  }

  // What the model sees of a tool, and the hint a client may act on without asking, as lines to compare.
  function definitionText({ description, readOnly, inputSchema }: ToolDto): string {
    const hint = readOnly === null ? 'not given' : readOnly ? 'yes' : 'no';
    return `Description: ${description}\nRead-only hint: ${hint}\nInput schema: ${schemaText(inputSchema)}`;
  }

  // How each tool the pending listing changes differs from its accepted definition.
  function definitionChanges(pending: ToolListing, accepted: ToolListing | null): { name: string; lines: DiffLine[] | null }[] {
    const before = new Map(accepted?.tools.map((tool) => [tool.name, tool] as const));
    return pending.tools.flatMap((tool) => {
      const old = before.get(tool.name);
      return old && pending.changes.changed.includes(tool.name)
        ? [{ name: tool.name, lines: lineDiff(definitionText(old), definitionText(tool)) }] : [];
    });
  }
</script>

{#snippet toolTable(tools: ToolDto[], changes?: ToolListing['changes'])}
  <div class="table-wrap">
    <table class="tools">
      <thead><tr><th scope="col">Tool</th><th scope="col">Description</th><th scope="col">Input schema</th></tr></thead>
      <tbody>
        {#each tools as tool (tool.name)}
          {@const isAdded = changes?.added.includes(tool.name) ?? false}
          {@const isChanged = changes?.changed.includes(tool.name) ?? false}
          <tr class:row-changed={isAdded || isChanged}>
            <td data-col="Tool">
              <div class="tool-cell">
                <code>{tool.name}</code>
                {#if tool.readOnly}<span class="chip">read-only</span>{/if}
                {#if tool.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(tool.hiddenCharacters)}</span>{/if}
                {#if isAdded}<span class="diff-tag">+ added</span>{/if}
                {#if isChanged}<span class="diff-tag">changed</span>{/if}
              </div>
            </td>
            <td data-col="Description">{tool.description}</td>
            <td data-col="Input schema"><pre class="schema">{schemaText(tool.inputSchema)}</pre></td>
          </tr>
        {:else}
          <tr><td colspan="3" class="muted">No tools.</td></tr>
        {/each}
      </tbody>
    </table>
  </div>
{/snippet}

<div class="detail-workbench" class:editing-mode={editing !== undefined}>
  <section class="sheet server-main" aria-labelledby="server-heading">
    <div class="server-head">
      <button type="button" class="quiet-action" onclick={() => { if (allowClose()) onback(); }}>Back to MCP servers</button>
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
            <span>
              {`Pending tool review: +${pendingBanner.changes.added.length} added · ${pendingBanner.changes.removed.length} removed · ${pendingBanner.changes.changed.length} changed`}
            </span>
          </div>
        {/if}

        <div class="proof-tabs" role="tablist" aria-label="Server configuration" use:tabKeys={(index) => selectTab(tabs[index]!)}>
          {#each tabs as name}
            <button type="button" role="tab" aria-selected={tab === name} tabindex={tab === name ? 0 : -1}
              aria-controls={`${uid}-${name}`} onclick={() => selectTab(name)}>{name}</button>
          {/each}
        </div>

        <div class="group" hidden={tab !== 'Tools'} id={`${uid}-Tools`} role="tabpanel" aria-label="Tools">
          <h3>Tools</h3>
          {#if server.transport === 'http'}
            {#if server.listingNeeded}
              <p class="moved-banner">This server moved to a new address. List its tools again and accept them.</p>
            {/if}
            <p class="muted">Listing contacts this HTTPS server with its configured headers. Review the result before accepting it.</p>
            <button type="button" disabled={busy} onclick={listTools}>List tools</button>
          {:else}
            <p class="muted">Tools are declared, not listed.</p>
          {/if}

          {#if detail.pendingListing}
            {@const pending = detail.pendingListing}
            <div class="listing review-listing">
              <h4>Listing to review</h4>
              <p class="muted">Listed <time datetime={pending.listedAt}>{new Date(pending.listedAt).toLocaleString()}</time></p>
              <dl class="changes">
                <dt>Added</dt><dd>{pending.changes.added.join(', ') || 'None'}</dd>
                <dt>Removed</dt><dd>{pending.changes.removed.join(', ') || 'None'}</dd>
                <dt>Changed</dt><dd>{pending.changes.changed.join(', ') || 'None'}</dd>
              </dl>
              {#each definitionChanges(pending, detail.acceptedListing) as change (change.name)}
                <div class="change">
                  <h5>{`Changes to ${change.name}`}</h5>
                  {#if change.lines === null}
                    <p class="muted">Too large to compare.</p>
                  {:else}
                    <div class="diff">
                      {#each change.lines as line, index (index)}
                        {#if line.kind === 'added'}<ins>{line.text}</ins>{:else if line.kind === 'removed'}<del>{line.text}</del>{:else}<span>{line.text}</span>{/if}
                      {/each}
                    </div>
                  {/if}
                </div>
              {/each}
              {@render toolTable(pending.tools, pending.changes)}
              <button class="primary" type="button" disabled={busy} onclick={() => accept(pending.id)}>Accept listing</button>
            </div>
          {/if}

          {#if detail.acceptedListing}
            {@const accepted = detail.acceptedListing}
            <div class="listing">
              <h4>Accepted listing</h4>
              <p class="muted">Listed <time datetime={accepted.listedAt}>{new Date(accepted.listedAt).toLocaleString()}</time></p>
              {@render toolTable(accepted.tools)}
            </div>
          {/if}

          {#if latest.declaredTools.length > 0}
            <div class="listing">
              <h4>Declared tools</h4>
              {#if latest.declaredTools.some((tool) => tool.roles?.length)}
                <div class="role-filter" role="group" aria-label="Declared tool role">
                  <button type="button" aria-pressed={role === null} onclick={() => { role = null; }}>All roles</button>
                  {#each roles as name}
                    <button type="button" aria-pressed={role === name} onclick={() => { role = name; }}>{rolePips([name])[0]!.label}</button>
                  {/each}
                </div>
              {/if}
              <ul class="declared">
                {#each latest.declaredTools.filter((item) => !role || item.roles === undefined || item.roles.includes(role)) as tool (tool.name)}
                  {@const pips = rolePips(tool.roles)}
                  <li class="declared-specimen">
                    <div class="specimen-top">
                      <code>{tool.name}</code>
                      {#if pips.length > 0}
                        <span class="role-pips" aria-hidden="true">
                          {#each pips as pip (pip.code)}
                            <span class="role-pip" title={pip.label}>{pip.code}</span>
                          {/each}
                        </span>
                      {/if}
                    </div>
                    {#if tool.description}<p class="specimen-desc">{tool.description}</p>{/if}
                    {#if tool.roles}<span class="muted specimen-roles">{`for ${tool.roles.join(', ')}`}</span>{/if}
                  </li>
                {:else}
                  <li class="muted">No tools declared for this role.</li>
                {/each}
              </ul>
            </div>
          {/if}
        </div>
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
        <h3>Secrets</h3>
        <ul class="secrets">
          {#each detail.secrets as secret (secret.name)}
            {@const refs = referencingLines(latest.settings, secret.name)}
            <li class="cartridge" class:cartridge-unconfirmed={secret.state === 'unconfirmed'} class:cartridge-unset={secret.state === 'unset'}>
              <div class="row-head">
                <code>{secret.name}</code>
                <span class="chip">{stateLabels[secret.state]}</span>
                {#if !secret.referenced}<span class="chip">not referenced</span>{/if}
              </div>
              {#if secret.changedAt}
                <span class="muted secret-time">Changed <time datetime={secret.changedAt}>{new Date(secret.changedAt).toLocaleString()}</time></span>
              {/if}
              {#if refs.length > 0 && settingSecret !== secret.name}
                <div class="ref-lines">
                  {#each refs as line, index (index)}
                    <code>{line}</code>
                  {/each}
                </div>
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
                    onclick={() => removeSecret(secret.name)}>Remove</button>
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
  .detail-workbench {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-2);
    align-items: start;
    min-inline-size: 0;
  }
  .detail-workbench.editing-mode {
    grid-template-columns: minmax(0, 1fr);
  }
  .server-main,
  .server-spine {
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }
  .server-spine { background: var(--surface); }
  .role-filter { display: flex; flex-wrap: wrap; gap: var(--space-1); margin-bottom: var(--space-3); }
  .role-filter button { min-height: var(--target); font-size: var(--text-label); border-color: var(--line); }
  .role-filter [aria-pressed='true'] { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
  .server-head {
    display: grid;
    justify-items: start;
    gap: .35rem;
    padding: .75rem 1.15rem .9rem;
    background: var(--chrome);
    border-radius: var(--radius) var(--radius) 0 0;
  }
  .server-head .quiet-action { padding-inline: 0; }
  .title { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .title h2 { margin: 0; font: var(--text-title)/1.2 var(--mono); font-weight: 700; letter-spacing: -.02em; }
  .spine-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: 8px 12px;
    background: var(--chrome);
  }
  .spine-title { font-size: var(--text-label); font-weight: 700; color: var(--ink); }
  .spine-badge {
    padding: 1px 6px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 650;
  }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .group { padding: .85rem 1.15rem; border-top: 1px solid var(--line); }
  .server-spine .group { padding: .8rem .9rem; }
  h3 { margin: 0 0 .55rem; font-size: var(--text-section); font-weight: 700; }
  h4 { margin: .85rem 0 .35rem; font-size: var(--text-roomy); font-weight: 700; }
  .group > p { margin: 0 0 .5rem; max-inline-size: 66ch; }
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .toolbar > p { flex-basis: 100%; margin: 0; color: var(--muted); }
  .toolbar-meta { margin-inline-start: auto; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .wayfind-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: .5rem;
    padding: .55rem 1.15rem;
    border-top: 1px solid color-mix(in srgb, var(--amber-mark) 40%, transparent);
    background: var(--amber-fill);
    color: var(--amber-ink);
    font-size: var(--text-label);
    font-weight: 650;
  }
  .moved-banner {
    padding: .5rem .7rem;
    border: 1px solid color-mix(in srgb, var(--amber-mark) 45%, transparent);
    border-radius: var(--radius);
    background: var(--amber-fill);
    color: var(--amber-ink);
    font-size: var(--text-label);
    font-weight: 600;
  }
  .confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: .5rem;
    flex-basis: 100%;
    padding: .6rem .8rem;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    background: var(--danger-surface);
  }
  .confirm p { margin: 0; color: var(--danger); font-weight: 600; }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .35rem .85rem; margin: 0; }
  dt { color: var(--muted); font-weight: 600; font-size: var(--text-label); }
  dd { display: flex; flex-wrap: wrap; gap: .25rem .5rem; margin: 0; font-size: var(--text-label); }
  code { font-family: var(--mono); }
  .secrets, .declared, .history { margin: 0; padding: 0; list-style: none; }
  .secrets { display: grid; gap: 8px; }
  .cartridge {
    display: grid;
    gap: 5px;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .cartridge-unconfirmed {
    border-color: color-mix(in srgb, var(--amber-mark) 55%, transparent);
    background: color-mix(in srgb, var(--amber-fill) 45%, var(--surface));
  }
  .cartridge-unset {
    border-color: color-mix(in srgb, var(--red-ink) 35%, transparent);
  }
  .cartridge p { margin: 0; font-size: var(--text-label); }
  .unconfirmed-note { color: var(--amber-ink); font-weight: 600; }
  .secret-time { font-size: var(--text-label); }
  .ref-lines {
    display: grid;
    gap: 2px;
    padding-inline-start: 8px;
    border-inline-start: 1px solid var(--action);
    font-size: var(--text-label);
    color: var(--muted);
  }
  .row-head, .controls { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .45rem; }
  .row-head > code { font-weight: 700; font-size: var(--text-label); }
  .secret-form {
    display: grid;
    gap: .35rem;
    padding: .6rem .75rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
  }
  .secret-form label { color: var(--muted); font-weight: 600; font-size: var(--text-label); }
  .secret-form p { font-size: var(--text-label); }
  .secret-hint { display: grid; gap: .2rem; font-size: var(--text-label); }
  .secret-hint ul { margin: 0; padding-inline-start: 1.2rem; }
  .flag { border-color: var(--amber-mark); color: var(--amber-ink); background: var(--amber-fill); }
  .listing { margin-block-start: .55rem; }
  .review-listing {
    padding: .75rem .9rem;
    border: 1px solid color-mix(in srgb, var(--amber-mark) 45%, transparent);
    border-radius: var(--radius);
    background: color-mix(in srgb, var(--amber-fill) 28%, var(--surface));
  }
  .review-listing h4 { margin-top: 0; }
  .listing > p { margin: 0 0 .45rem; }
  .changes { margin-block-end: .65rem; }
  .table-wrap { overflow-x: auto; }
  .tools {
    inline-size: 100%;
    table-layout: fixed;
    margin-block-end: .65rem;
    border-collapse: collapse;
    background: var(--surface);
  }
  .tools th, .tools td { padding: .45rem .6rem; border-top: 1px solid var(--line); text-align: start; vertical-align: top; }
  .tools th { color: var(--muted); font-size: var(--text-label); background: var(--quiet); }
  .tools th:nth-child(1) { inline-size: 27%; }
  .tools th:nth-child(2) { inline-size: 31%; }
  .tools th:nth-child(3) { inline-size: 42%; }
  .tools tr.row-changed { background: color-mix(in srgb, var(--amber-fill) 32%, var(--surface)); }
  .tool-cell { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
  .tool-cell code { font-weight: 700; overflow-wrap: anywhere; }
  .diff-tag {
    display: inline-flex;
    align-items: center;
    padding: 0 5px;
    border: 1px solid var(--amber-mark);
    border-radius: var(--radius);
    background: var(--amber-fill);
    color: var(--amber-ink);
    font-size: var(--text-label);
    font-weight: 650;
    line-height: 1.4;
  }
  .schema { margin: 0; font: var(--text-label)/1.45 var(--mono); white-space: pre-wrap; overflow-wrap: break-word; }
  .diff { margin: 0; font: var(--text-label)/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
  h5 { margin: .65rem 0 .3rem; font: var(--text-body)/1.4 var(--mono); font-weight: 650; }
  .change { margin-block-end: .65rem; }
  .change > p { margin: 0; }
  .diff { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
  .diff > * { display: block; min-block-size: 1.5em; padding-inline: .6rem; }
  .diff ins { background: var(--selection); text-decoration: none; color: var(--action); font-weight: 600; }
  .diff del { background: var(--danger-surface); color: var(--danger); text-decoration: none; }

  .declared {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 8px;
  }
  .declared-specimen {
    display: grid;
    align-content: start;
    gap: 5px;
    padding: 9px 11px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: #fafbfe;
  }
  .specimen-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .specimen-top code {
    font-weight: 700;
    color: var(--action);
    font-size: var(--text-body);
  }
  .role-pips { display: inline-flex; gap: 3px; }
  .role-pip {
    display: grid;
    place-items: center;
    inline-size: 18px;
    block-size: 18px;
    border-radius: var(--radius);
    background: var(--selection);
    color: var(--action);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .specimen-desc { margin: 0; font-size: var(--text-label); color: var(--ink); line-height: 1.4; }
  .specimen-roles { font-size: var(--text-label); }

  .history {
    position: relative;
    display: grid;
    gap: 8px;
    margin-inline-start: 6px;
    padding-inline-start: 14px;
    border-inline-start: 2px solid var(--line);
  }
  .history li {
    position: relative;
    display: grid;
    gap: 3px;
    padding: 7px 9px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-label);
  }
  .history li::before {
    content: '';
    position: absolute;
    inset-inline-start: -20px;
    inset-block-start: 10px;
    inline-size: 9px;
    block-size: 9px;
    border: 2px solid var(--stroke);
    border-radius: 99px;
    background: var(--surface);
  }
  .history li.latest-version {
    border-color: color-mix(in srgb, var(--action) 55%, transparent);
    background: var(--selection);
  }
  .history li.latest-version::before {
    border-color: var(--action);
    background: var(--action);
  }
  .version-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
  }
  .history time { color: var(--muted); font-size: var(--text-label); }
  .version-target { font-size: var(--text-label); color: var(--muted); }
  .version-note { font-size: var(--text-label); color: var(--ink); }

  @media (max-width: 1120px) {
    .detail-workbench {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 720px) {
    .tools, .tools tbody { display: block; inline-size: 100%; }
    .tools thead {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
    .tools tbody tr {
      display: grid;
      gap: 6px;
      padding: 10px 8px;
      border-top: 1px solid var(--line);
    }
    .tools tbody td {
      display: block;
      padding: 0;
      border-top: 0;
    }
    .tools tbody td[data-col='Input schema']::before {
      content: 'Input schema';
      display: block;
      margin-block-end: 2px;
      color: var(--muted);
      font-size: var(--text-label);
      font-weight: 600;
    }
  }
  @media (max-width: 480px) {
    .server-head, .group { padding-inline: .85rem; }
  }
</style>

