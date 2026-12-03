<script lang="ts">
  import { onMount } from 'svelte';
  import type { McpServerDetail, McpServerSaved, McpServerVersion, ToolDto, ToolListing } from '../../shared/api/capability-schemas.js';
  import { problemCode, problemFields } from '../portal-read.js';
  import { fieldMessage, hiddenCharactersLabel, listingMessage, readStore, sendStore } from './capability-client.js';
  import { lineDiff, type DiffLine } from './line-diff.js';
  import McpServerEditor from './McpServerEditor.svelte';

  const { id, onback }: { id: string; onback: () => void } = $props();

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
  let editing = $state<{ baseVersion: number; initial: McpServerVersion }>();
  let confirmingDelete = $state(false);
  let deleteButton = $state<HTMLButtonElement>();
  let settingSecret = $state<string>();
  let secretValue = $state('');
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);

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

  async function load() {
    detail = await readStore<McpServerDetail>(path, lifetime.signal);
  }

  onMount(() => {
    void perform(load);
    return () => lifetime.abort();
  });

  // Reloads the server when the problem means the page shows an outdated one, then reports the problem.
  async function reloadingOn<T>(code: string, request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (problemCode(error) === code) await load();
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
    void perform(async () => {
      const saved = (await sendStore<McpServerSaved>(`${path}/versions`, 'POST', { baseVersion, ...body }, lifetime.signal))!;
      const { name } = saved.detail.server;
      editing = undefined;
      detail = saved.detail;
      status = saved.created ? `Saved ${name} v${saved.version}.`
        : `Nothing changed: ${name} v${saved.version} already has these settings.`;
    });
  }

  // Reloads, so that a version saved elsewhere meanwhile shows up.
  function cancelEdit() {
    editing = undefined;
    void perform(load);
  }

  function setArchived(action: 'archive' | 'restore') {
    void perform(async () => {
      detail = (await sendStore<McpServerDetail>(`${path}/${action}`, 'POST', undefined, lifetime.signal))!;
    });
  }

  function remove() {
    confirmingDelete = false;
    void perform(async () => {
      await sendStore(path, 'DELETE', undefined, lifetime.signal);
      onback();
    });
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
    void perform(async () => {
      await sendStore(`${path}/secrets/${encodeURIComponent(name)}`, 'PUT', { value }, lifetime.signal);
      settingSecret = undefined;
      await load();
      status = `Saved ${name}. Its value won't be shown again.`;
    }, explainSecret);
  }

  function confirmSecret(name: string, target: string) {
    void perform(async () => {
      await sendStore(`${path}/secrets/${encodeURIComponent(name)}/confirm`, 'POST', undefined, lifetime.signal);
      await load();
      status = `Confirmed ${name} for ${target}.`;
    });
  }

  function removeSecret(name: string) {
    void perform(async () => {
      await sendStore(`${path}/secrets/${encodeURIComponent(name)}`, 'DELETE', undefined, lifetime.signal);
      await load();
      status = `Removed ${name}.`;
    });
  }

  function listTools() {
    void perform(async () => {
      const listing = (await reloadingOn('SERVER_CHANGED',
        () => sendStore<ToolListing>(`${path}/tool-listing`, 'POST', undefined, lifetime.signal)))!;
      await load();
      status = listing.acceptedAt === null ? 'Review the listed tools, then accept them.' : 'The tools match the accepted listing.';
    }, explainListing);
  }

  function accept(listingId: string) {
    void perform(async () => {
      const url = `${path}/tool-listings/${encodeURIComponent(listingId)}/accept`;
      detail = (await reloadingOn('LISTING_SUPERSEDED', () => sendStore<McpServerDetail>(url, 'POST', undefined, lifetime.signal)))!;
      status = 'Accepted the listing. Loadouts can use these tools now.';
    });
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

{#snippet toolTable(tools: ToolDto[])}
  <table class="tools">
    <thead><tr><th scope="col">Tool</th><th scope="col">Description</th><th scope="col">Input schema</th></tr></thead>
    <tbody>
      {#each tools as tool (tool.name)}
        <tr>
          <td>
            <code>{tool.name}</code>
            {#if tool.readOnly}<span class="chip">read-only</span>{/if}
            {#if tool.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(tool.hiddenCharacters)}</span>{/if}
          </td>
          <td>{tool.description}</td>
          <td><pre class="schema">{schemaText(tool.inputSchema)}</pre></td>
        </tr>
      {:else}
        <tr><td colspan="3" class="muted">No tools.</td></tr>
      {/each}
    </tbody>
  </table>
{/snippet}

<section class="sheet server" aria-labelledby="server-heading">
  <div class="server-head">
    <button type="button" class="quiet-action" onclick={onback}>Back to MCP servers</button>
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
          <p>The built-in server is read-only. The runner serves its tools to each session.</p>
        {/if}
      </div>
      <div class="group">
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
          <dt>Timeout</dt><dd>{`${latest.timeoutMs / 1000} seconds`}</dd>
        </dl>
      </div>
      <div class="group">
        <h3>Secrets</h3>
        <ul class="secrets">
          {#each detail.secrets as secret (secret.name)}
            <li>
              <div class="row-head">
                <code>{secret.name}</code>
                <span class="chip">{stateLabels[secret.state]}</span>
                {#if !secret.referenced}<span class="chip">not referenced</span>{/if}
                {#if secret.changedAt}
                  <span class="muted">Changed <time datetime={secret.changedAt}>{new Date(secret.changedAt).toLocaleString()}</time></span>
                {/if}
              </div>
              {#if secret.state === 'unconfirmed'}
                <p>{`Confirmed for ${secret.confirmedTarget}. Confirm it for the new address, or set a new value.`}</p>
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
                    <ul>{#each referencingLines(latest.settings, secret.name) as line, index (index)}<li><code>{line}</code></li>{/each}</ul>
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
      <div class="group">
        <h3>Tools</h3>
        {#if server.transport === 'http'}
          {#if server.listingNeeded}
            <p>This server moved to a new address. List its tools again and accept them.</p>
          {/if}
          <button type="button" disabled={busy} onclick={listTools}>List tools</button>
        {:else}
          <p class="muted">Tools are declared, not listed.</p>
        {/if}
        {#if detail.pendingListing}
          {@const pending = detail.pendingListing}
          <div class="listing">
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
            {@render toolTable(pending.tools)}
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
            <ul class="declared">
              {#each latest.declaredTools as tool (tool.name)}
                <li>
                  <code>{tool.name}</code>
                  {#if tool.description}<span>{tool.description}</span>{/if}
                  {#if tool.roles}<span class="muted">{`for ${tool.roles.join(', ')}`}</span>{/if}
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      </div>
      <div class="group">
        <h3>Versions</h3>
        <ol class="history">
          {#each detail.versions as entry (entry.version)}
            <li>
              <strong>{`v${entry.version}`}</strong>
              <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
              <code>{entry.target}</code>
              {#if entry.sourceRelease}<span class="chip">{`release ${entry.sourceRelease}`}</span>{/if}
              {#if entry.note}<span>{`“${entry.note}”`}</span>{/if}
            </li>
          {/each}
        </ol>
      </div>
    {/if}
  {/if}
</section>

<style>
  .server { max-inline-size: 60rem; overflow-wrap: anywhere; }
  .server-head { display: grid; justify-items: start; gap: .35rem; padding: .8rem 1.25rem 1rem; background: var(--quiet); border-radius: var(--radius) var(--radius) 0 0; }
  .server-head .quiet-action { padding-inline: 0; }
  .title { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .title h2 { margin: 0; font: var(--text-section)/1.4 var(--mono); font-weight: 700; }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .group { padding: .8rem 1.25rem; border-top: 1px solid var(--line); }
  h3 { margin: 0 0 .5rem; font-size: var(--text-section); }
  h4 { margin: .9rem 0 .3rem; font-size: var(--text-roomy); }
  .group > p { margin: 0 0 .5rem; max-inline-size: 66ch; }
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .toolbar > p { flex-basis: 100%; margin: 0; color: var(--muted); }
  .confirm { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; flex-basis: 100%; padding: .6rem .8rem; border: 1px solid var(--danger); border-radius: var(--radius); background: var(--danger-surface); }
  .confirm p { margin: 0; color: var(--danger); font-weight: 600; }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .3rem 1rem; margin: 0; }
  dt { color: var(--muted); font-weight: 600; }
  dd { display: flex; flex-wrap: wrap; gap: .25rem .6rem; margin: 0; }
  code { font-family: var(--mono); }
  .secrets, .declared, .history { margin: 0; padding: 0; list-style: none; }
  .secrets > li { display: grid; gap: .4rem; padding-block: .55rem; border-top: 1px solid var(--line); }
  .secrets > li:first-child { border-top: 0; }
  .secrets p { margin: 0; }
  .row-head, .controls { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .5rem; }
  .row-head > code { font-weight: 650; }
  .secret-form { display: grid; gap: .35rem; max-inline-size: 30rem; padding: .6rem .8rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .secret-form label { color: var(--muted); font-weight: 600; }
  .secret-form p { font-size: var(--text-label); }
  .secret-hint { display: grid; gap: .2rem; font-size: var(--text-label); }
  .secret-hint ul { margin: 0; padding-inline-start: 1.2rem; }
  .flag { border-color: var(--question); color: var(--question); background: var(--question-surface); }
  .listing { margin-block-start: .4rem; }
  .listing > p { margin: 0 0 .4rem; }
  .changes { margin-block-end: .6rem; }
  .tools { inline-size: 100%; margin-block-end: .6rem; border-collapse: collapse; }
  .tools th, .tools td { padding: .35rem .5rem; border-top: 1px solid var(--line); text-align: start; vertical-align: top; }
  .tools th { color: var(--muted); font-size: var(--text-label); }
  .tools td:first-child { white-space: nowrap; }
  .tools td:first-child .chip { margin-inline-start: .4rem; }
  .schema, .diff { margin: 0; font: var(--text-label)/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
  h5 { margin: .6rem 0 .3rem; font: var(--text-body)/1.4 var(--mono); font-weight: 650; }
  .change { margin-block-end: .6rem; }
  .change > p { margin: 0; }
  .diff { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); }
  .diff > * { display: block; min-block-size: 1.5em; padding-inline: .6rem; }
  .diff ins { background: var(--selection); }
  .diff del { background: var(--danger-surface); color: var(--danger); }
  .declared li { display: flex; flex-wrap: wrap; gap: .25rem .6rem; padding-block: .3rem; border-top: 1px solid var(--line); }
  .history li { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .6rem; padding-block: .35rem; border-top: 1px solid var(--line); }
  .history time { color: var(--muted); font-size: var(--text-label); }
  @media (max-width: 480px) { .server-head, .group { padding-inline: .85rem; } }
</style>
