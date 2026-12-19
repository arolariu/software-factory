<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import { TOOL_WARNING_THRESHOLD } from '../../../shared/slices/loadouts/constants.js';
  import type {
    CreateServer,
    ImportResult,
    McpServerPage,
    McpServerRow,
    McpServerSaved,
  } from '../../../shared/slices/mcp-servers/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { problemCode, problemFields } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import PaneDivider from '../../shell/layout/PaneDivider.svelte';
  import { pageTitles } from '../../shell/routing/routes.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { fileDrop } from '../../shell/ui/file-drop.js';
  import NoticeBanner from '../../shell/ui/NoticeBanner.svelte';
  import { diagnoseJsonSyntax } from './json-diagnostics.js';
  import { fieldMessage, readStore, sendStore } from './api.js';
  import {
    DEFAULT_SERVER_REGISTER_WIDTH_PX,
    MAX_SERVER_REGISTER_WIDTH_PX,
    MCP_ACTION_FALLBACK_MESSAGE,
    MCP_IMPORT_PROBLEMS,
    MCP_SERVER_PROBLEMS,
    MCP_SERVERS_API_PATH,
    MCP_SERVERS_IMPORT_API_PATH,
    MCP_SPLIT_MIN_WIDTH_PX,
    MIN_SERVER_REGISTER_WIDTH_PX,
    SERVER_REGISTER_REMAINDER_PX,
  } from './constants.js';
  import { activeLifecycleStep, summarizeMcpFleet } from './infographic.js';
  import McpServerDetail from './McpServerDetail.svelte';
  import McpServerEditor from './McpServerEditor.svelte';
  import McpTelemetryRibbon from './McpTelemetryRibbon.svelte';

  type Literal = ImportResult['servers'][number]['literalSecrets'][number];
  interface KeptPlain {
    server: string;
    kind: Literal['kind'];
    key: string;
  }

  const lifetime = new AbortController();
  const shell = useShell();
  let width = $state(0);
  let registerWidth = $state(DEFAULT_SERVER_REGISTER_WIDTH_PX);
  let search = $state('');
  let archived = $state(false);
  let servers = $state<McpServerRow[]>([]);
  let loaded = $state(false);
  let nextCursor = $state<string | null>(null);
  let selected = $state<string>();
  let inspector = $state<ReturnType<typeof McpServerDetail>>();
  let panel = $state<'create' | 'import'>();
  let createTransport = $state<CreateServer['transport']>();
  let importJson = $state('');
  let syntax = $state('');
  let preview = $state<ImportResult['servers']>();
  let kept = $state<KeptPlain[]>([]);
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);

  const activeServer = $derived(servers.find((server) => server.id === selected));
  const visible = $derived(
    servers.filter((server) =>
      `${server.name} ${server.transport} ${server.target}`.toLowerCase().includes(search.toLowerCase().trim()),
    ),
  );
  const lifecycleStep = $derived(activeLifecycleStep(summarizeMcpFleet(servers)));

  async function openImport() {
    if (inspector && !await inspector.allowClose()) return;
    selected = undefined;
    createTransport = undefined;
    panel = 'import';
  }

  async function openCreate(transport?: CreateServer['transport']) {
    if (inspector && !await inspector.allowClose()) return;
    selected = undefined;
    createTransport = transport;
    panel = 'create';
  }

  async function perform(
    action: () => Promise<void>,
    sentences: Readonly<Record<string, string>> = MCP_SERVER_PROBLEMS,
  ) {
    busy = true;
    status = '';
    alert = '';
    fields = [];
    try {
      await action();
    } catch (error) {
      alert = sentences[problemCode(error) ?? ''] ?? MCP_ACTION_FALLBACK_MESSAGE;
      fields = problemFields(error).map((field) => fieldMessage(field));
    } finally {
      busy = false;
    }
  }

  async function load(cursor?: string, traceContext?: Context) {
    if (!cursor) loaded = false;
    const query = new URLSearchParams({ archived: String(archived) });
    if (cursor) query.set('cursor', cursor);
    const result = await readStore<McpServerPage>(
      `${MCP_SERVERS_API_PATH}?${query}`,
      lifetime.signal,
      traceContext,
    );
    servers = cursor ? [...servers, ...result.items] : result.items;
    nextCursor = result.nextCursor;
    loaded = true;
  }

  onMount(() => {
    void perform(() => load());
    const release = shell.guardLeave?.(() => !!panel);
    return () => {
      release?.();
      lifetime.abort();
    };
  });

  const toolCount = ({ count, source }: McpServerRow['tools']) =>
    source === 'none' ? 'No tools' : `${count} ${count === 1 ? 'tool' : 'tools'} · ${source}`;

  function create(body: object) {
    void perform(() =>
      trackAction(
        'ui.action.capability.mcp_create',
        { 'ui.component': 'McpServersPage', 'capability.kind': 'mcp', 'capability.action': 'create' },
        async (ctx) => {
          const { detail, version } = (await sendStore<McpServerSaved>(
            MCP_SERVERS_API_PATH,
            'POST',
            body,
            lifetime.signal,
            ctx,
          ))!;
          panel = undefined;
          status = `Saved ${detail.server.name} v${version}.`;
          await load(undefined, ctx);
        },
      ),
    );
  }

  function closePanel() {
    panel = undefined;
    importJson = '';
    changed();
  }

  function changed() {
    syntax = '';
    preview = undefined;
    kept = [];
  }

  async function dryRun(json: string, traceContext?: Context) {
    const result = diagnoseJsonSyntax(json);
    if (!result.valid) {
      syntax = `Line ${result.line}, column ${result.column}: ${result.message}`;
      return;
    }
    preview = (await sendStore<ImportResult>(
      MCP_SERVERS_IMPORT_API_PATH,
      'POST',
      { json, dryRun: true },
      lifetime.signal,
      traceContext,
    ))!.servers;
  }

  function choose(file: File) {
    changed();
    void perform(async () => {
      importJson = await file.text();
      await dryRun(importJson);
    }, MCP_IMPORT_PROBLEMS);
  }

  function importServers() {
    const json = importJson;
    const keepPlain = kept;
    void perform(
      () =>
        trackAction(
          'ui.action.capability.mcp_import',
          { 'ui.component': 'McpServersPage', 'capability.kind': 'mcp', 'capability.action': 'import' },
          async (ctx) => {
            let result: ImportResult;
            try {
              result = (await sendStore<ImportResult>(
                MCP_SERVERS_IMPORT_API_PATH,
                'POST',
                { json, dryRun: false, keepPlain },
                lifetime.signal,
                ctx,
              ))!;
            } catch (error) {
              if (problemCode(error) === 'SERVER_NAME_TAKEN') await dryRun(json, ctx);
              throw error;
            }
            closePanel();
            status = `Imported ${result.servers.map(({ name }) => name).join(', ')}.`;
            await load(undefined, ctx);
          },
        ),
      MCP_IMPORT_PROBLEMS,
    );
  }

  const isKept = (server: string, key: string) =>
    kept.some((entry) => entry.server === server && entry.key === key);

  function keep(entry: KeptPlain, plain: boolean) {
    kept = plain
      ? [...kept, entry]
      : kept.filter((other) => other.server !== entry.server || other.key !== entry.key);
  }

  function syncServerRow(updated: McpServerRow) {
    servers = servers.map((entry) => (entry.id === updated.id ? updated : entry));
  }

  function back() {
    selected = undefined;
    void perform(() => load());
  }
</script>

<div class="mcp-page">
  <PageHeader title={pageTitles['mcp-servers']} context="Manage MCP servers for BYOC runs. Remote HTTPS tools execute through the Factory MCP gateway with write-only vault secrets; local stdio servers await OS-sandbox proof.">
    {#snippet actions()}
      {#if !panel}
        {#if selected}
          <button type="button" onclick={async () => { if (!inspector || await inspector.allowClose()) back(); }}>Setup guide</button>
        {/if}
        <button type="button" disabled={busy} onclick={openImport}>Import JSON…</button>
        <button class="primary" type="button" disabled={busy} onclick={() => openCreate()}>New server</button>
      {/if}
    {/snippet}
  </PageHeader>

  <McpTelemetryRibbon {servers} {activeServer} {archived} />

  {#if !selected && (status || alert)}
    <div class="sheet page-notices">
      {#if status}<p class="notice" role="status">{status}</p>{/if}
      {#if alert}
        <div class="notice" role="alert">
          <p>{alert}</p>
          {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
        </div>
      {/if}
    </div>
  {/if}

  {#if panel === 'create' || panel === 'import'}
    <div class="panel-layout">
      <section class="sheet panel-main roomy">
        {#if panel === 'create'}
          <div class="group">
            <h3>New server</h3>
            <McpServerEditor defaultTransport={createTransport} saving={busy} onsave={create} oncancel={() => { panel = undefined; createTransport = undefined; }} />
          </div>
        {:else}
          <div class="group import" {@attach fileDrop({ extension: '.json', disabled: busy, onFile: choose,
            onReject: (message) => { changed(); syntax = message; } })}>
            <h3>Import JSON</h3>
            <p class="muted">Drop a .json file here, choose it, or paste the mcpServers or servers object from Copilot CLI or VS Code. Each literal value in env or headers becomes a secret unless you keep it as plain text. Nothing is saved until you import.</p>
            <label for="import-json">Configuration JSON</label>
            <textarea id="import-json" bind:value={importJson} oninput={changed} rows="10" spellcheck="false" disabled={busy} aria-invalid={!!syntax}></textarea>
            {#if syntax}<NoticeBanner variant="alert" message={syntax} />{/if}
            <div class="controls">
              <label class="control-link upload">Choose file…<input type="file" accept=".json,application/json" disabled={busy}
                onchange={({ currentTarget }) => { const file = currentTarget.files?.[0]; currentTarget.value = ''; if (file) choose(file); }} /></label>
              <button type="button" disabled={busy || importJson.trim() === ''}
                onclick={() => void perform(() => dryRun(importJson), MCP_IMPORT_PROBLEMS)}>Preview</button>
              <button type="button" disabled={busy} onclick={closePanel}>Cancel</button>
            </div>
            {#if preview}
              <div class="preview">
                <table>
                  <caption>Import preview</caption>
                  <thead>
                    <tr>
                      <th scope="col">Server</th><th scope="col">Target</th><th scope="col">Secret references</th>
                      <th scope="col">Values that become secrets</th><th scope="col">Declared tools</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each preview as server (server.name)}
                      <tr>
                        <th scope="row">
                          <code>{server.name}</code>
                          {#if server.conflict}<span class="chip flag">name taken</span>{/if}
                        </th>
                        <td><span class="chip">{server.transport}</span> <code>{server.target}</code></td>
                        <td>{server.references.join(', ') || 'None'}</td>
                        <td>
                          {#each server.literalSecrets as literal (literal.key)}
                            <div class="literal">
                              <code>{literal.secretName}</code>
                              <span class="muted">{`from ${literal.kind} ${literal.key}`}</span>
                              <label class="toggle"><input type="checkbox" checked={isKept(server.name, literal.key)} disabled={busy}
                                aria-label={`Keep as plain text: ${server.name} ${literal.kind} ${literal.key}`}
                                onchange={(event) => keep({ server: server.name, kind: literal.kind, key: literal.key }, event.currentTarget.checked)} />
                                Keep as plain text</label>
                              <span class="status" data-family={isKept(server.name, literal.key) ? 'action' : 'ready'}>
                                {isKept(server.name, literal.key) ? 'Kept as plain config value' : 'Stored encrypted in Factory Vault'}
                              </span>
                            </div>
                          {:else}
                            None
                          {/each}
                        </td>
                        <td>{server.declaredTools.join(', ') || 'None'}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
              <div class="controls">
                <button class="primary" type="button" disabled={busy} onclick={importServers}>Import</button>
              </div>
            {/if}
          </div>
        {/if}
      </section>

      <aside class="sheet envelope-pane" aria-label="Vault and transport guide">
        <div class="pane-head">
          <span class="pane-title">Security &amp; transport guide</span>
          <span class="badge-ready">Vault-backed</span>
        </div>
        <div class="guide-body">
          <div class="guide-block">
            <strong>Write-only secret placeholders</strong>
            <p>{'Reference vault secrets as ${NAME} in headers, arguments, or env. Values stay inside the Factory vault and never travel to a BYOC runner.'}</p>
          </div>
          <div class="guide-block">
            <strong>Target-pinned confirmation</strong>
            <p>Changing a server URL or command marks existing secrets unconfirmed until you explicitly approve the new destination.</p>
          </div>
          <div class="guide-block">
            <strong>Supported transports</strong>
            <div class="spec-rows">
              <div class="spec-row"><code>http</code><span>Public HTTPS · live BYOC gateway, tool listing &amp; SHA-256 hash pin</span></div>
              <div class="spec-row"><code>local</code><span>Stdio definition · SANDBOX_UNAVAILABLE pending OS-sandbox proof</span></div>
              <div class="spec-row"><code>sse</code><span>Remote event stream · declared tools</span></div>
            </div>
          </div>
        </div>
      </aside>
    </div>
  {:else}
    <div class="workbench" class:has-selection={selected !== undefined} bind:clientWidth={width}
      style:grid-template-columns={selected && width >= MCP_SPLIT_MIN_WIDTH_PX ? `${registerWidth}px 8px minmax(0, 1fr)` : undefined}>
      <section class="sheet server-rail" aria-label="Server index">
        <div class="pane-head">
          <span class="pane-title" data-numeric>{`Servers (${servers.length}${nextCursor ? '+' : ''})`}</span>
          <label class="toggle"><input type="checkbox" checked={archived} disabled={busy} onchange={async (event) => {
            const next = event.currentTarget.checked;
            event.currentTarget.checked = archived;
            if (inspector && !await inspector.allowClose()) return;
            archived = next;
            servers = []; nextCursor = null;
            selected = undefined;
            void perform(() => load());
          }} /> Archived</label>
        </div>

        <input type="search" aria-label="Filter MCP servers" placeholder="Name, transport or target" class="search" bind:value={search} />
        <ul class="server-list">
          {#each visible as server (server.id)}
            <li class:selected-row={selected === server.id} class:review-row={server.reviewPending || server.listingNeeded}>
              <div class="row-head">
                <button
                  type="button"
                  class="server-name"
                  aria-pressed={selected === server.id}
                  onclick={async () => { if (server.id !== selected && (!inspector || await inspector.allowClose())) selected = server.id; }}
                >{server.name}</button>
                {#if server.transport === 'builtin'}
                  <span class="chip">built-in</span>
                {:else}
                  <span class="chip">{server.transport}</span>
                {/if}
              </div>
              <p class="row-target">
                {#if server.transport === 'builtin'}
                  <span class="muted">served by the runner</span>
                {:else}
                  <code class="target">{server.target}</code>
                {/if}
              </p>
              <p class="facts" data-numeric>
                <span>{toolCount(server.tools)}</span>
                {#if server.secrets.total > 0}<span>{`secrets ${server.secrets.ready} of ${server.secrets.total} set`}</span>{/if}
                {#if server.reviewPending}
                  <span class="chip flag"><svg class="flag-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5L14 13H2L8 2.5Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /><path d="M8 6.5v3M8 11.2h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>review</span>
                {/if}
                {#if server.incomplete}
                  <span class="chip incomplete-flag"><svg class="flag-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5L14 13H2L8 2.5Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /><path d="M8 6.5v3M8 11.2h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>incomplete</span>
                {/if}
              </p>
            </li>
          {:else}
            {#if loaded && !nextCursor}<li class="muted empty-row">{search ? 'No servers match this filter.' : archived ? 'No archived MCP servers.' : 'No MCP servers yet.'}</li>{/if}
          {/each}
        </ul>

        {#if nextCursor}
          {@const cursor = nextCursor}
          <div class="rail-footer">
            <span class="muted" data-numeric>{visible.length} {visible.length === 1 ? 'match' : 'matches'} in loaded items</span>
            <button type="button" disabled={busy} onclick={() => void perform(() => load(cursor))}>Show more servers</button>
          </div>
        {/if}
      </section>

      {#if selected}
        {#if width >= MCP_SPLIT_MIN_WIDTH_PX}
          <PaneDivider storageKey="mcp.register" label="Server index width" axis="x" min={MIN_SERVER_REGISTER_WIDTH_PX}
            max={Math.min(width - SERVER_REGISTER_REMAINDER_PX, MAX_SERVER_REGISTER_WIDTH_PX)} value={registerWidth}
            initial={DEFAULT_SERVER_REGISTER_WIDTH_PX} onResize={(n) => { registerWidth = n; }} />
        {/if}
        {#key selected}
          <McpServerDetail bind:this={inspector} id={selected} onback={back} onsync={syncServerRow} />
        {/key}
      {:else}
        <section class="sheet overview-pane roomy" aria-label="MCP fleet overview">
          <div class="pane-head">
            <span class="pane-title">Fleet anatomy &amp; quick start</span>
            <span class="muted" data-numeric>{servers.length} {servers.length === 1 ? 'server' : 'servers'} in view</span>
          </div>

          <div class="overview-body">
            {#if servers.length > 0}
              <div class="overview-section">
                <h3>Configured servers</h3>
                <p class="section-lead">Select a server to inspect its tools, pending schema changes, secret status and version history.</p>
                <div class="deck">
                  {#each servers as server (server.id)}
                    <div class="deck-row" class:deck-review={server.reviewPending || server.listingNeeded}>
                      <div class="deck-icon" data-transport={server.transport} aria-hidden="true">
                        {#if server.transport === 'builtin'}
                          <svg viewBox="0 0 20 20"><rect x="3" y="3" width="14" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="1.6" /><path d="M7 10h6M10 7v6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
                        {:else if server.transport === 'local'}
                          <svg viewBox="0 0 20 20"><rect x="3" y="4" width="14" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.6" /><path d="M6.5 8.5L9 10.5l-2.5 2M10.5 12.5h3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                        {:else}
                          <svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.5" fill="none" stroke="currentColor" stroke-width="1.6" /><path d="M3.5 10h13M10 3.5c2 2 2 11 0 13M10 3.5c-2 2-2 11 0 13" fill="none" stroke="currentColor" stroke-width="1.4" /></svg>
                        {/if}
                      </div>
                      <div class="deck-info">
                        <div class="deck-top">
                          <code>{server.name}</code>
                          <span class="meta-tag">{server.transport === 'builtin' ? 'built-in' : server.transport}</span>
                          <span class="meta-tag" data-numeric>v{server.latestVersion}</span>
                          {#if server.reviewPending || server.listingNeeded}
                            <span class="meta-tag meta-decision">review owed</span>
                          {:else if server.incomplete}
                            <span class="meta-tag meta-danger">secret needed</span>
                          {:else}
                            <span class="meta-tag meta-ready">ready</span>
                          {/if}
                        </div>
                        <p class="deck-sub" data-numeric>
                          {toolCount(server.tools)}
                          {#if server.secrets.total > 0}
                            {` · ${server.secrets.ready} of ${server.secrets.total} secrets set`}
                          {:else if server.transport === 'builtin'}
                            {' · included in the initial role loadouts'}
                          {/if}
                        </p>
                      </div>
                      <button type="button" class="quiet-action" onclick={() => (selected = server.id)}>
                        Inspect {server.name}
                      </button>
                    </div>
                  {/each}
                </div>
              </div>
            {/if}

            <div class="overview-section">
              <h3>Connect more tools</h3>
              <ul class="paths-list">
                <li class="path-row">
                  <svg class="path-svg" viewBox="0 0 28 28" aria-hidden="true">
                    <rect x="3" y="3" width="22" height="22" rx="5" fill="#e9e7fb" />
                    <path d="M9 11h10M9 15h7M9 19h5" stroke="#413a9d" stroke-width="1.8" stroke-linecap="round" />
                  </svg>
                  <div class="path-copy">
                    <strong>Import Copilot or VS Code JSON</strong>
                    <p>Preview the <code>mcpServers</code> or <code>servers</code> block before importing. Literal environment and header values become write-only secrets by default. Keep only non-sensitive values as plain text.</p>
                  </div>
                  <button type="button" disabled={busy} onclick={openImport}>Open importer</button>
                </li>
                <li class="path-row">
                  <svg class="path-svg" viewBox="0 0 28 28" aria-hidden="true">
                    <rect x="3" y="3" width="22" height="22" rx="5" fill="#e8eefa" />
                    <circle cx="14" cy="14" r="6" fill="none" stroke="#2f5fa7" stroke-width="1.8" />
                    <path d="M8 14h12" stroke="#2f5fa7" stroke-width="1.6" />
                  </svg>
                  <div class="path-copy">
                    <strong>Add a guarded HTTPS server</strong>
                    <p>List remote tools directly, scan descriptions for hidden characters, and pin each schema by SHA-256 hash.</p>
                  </div>
                  <button type="button" disabled={busy} onclick={() => openCreate('http')}>Add HTTPS server</button>
                </li>
                <li class="path-row">
                  <svg class="path-svg" viewBox="0 0 28 28" aria-hidden="true">
                    <rect x="3" y="3" width="22" height="22" rx="5" fill="#e3f1e7" />
                    <rect x="8" y="9" width="12" height="10" rx="2" fill="none" stroke="#2f7d4a" stroke-width="1.8" />
                    <path d="M11 13l2 1.5-2 1.5M14.5 16h2.5" fill="none" stroke="#2f7d4a" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                  <div class="path-copy">
                    <strong>Declare a local stdio server</strong>
                    <p>Save a command, arguments, environment references, and declared tools. Blocked on BYOC runs (<code>SANDBOX_UNAVAILABLE</code>) until OS-sandbox proof lands.</p>
                  </div>
                  <button type="button" disabled={busy} onclick={() => openCreate('local')}>Add local server</button>
                </li>
              </ul>
            </div>
          </div>
        </section>

        <aside class="sheet envelope-pane" aria-label="Gateway envelope and lifecycle">
          <div class="pane-head">
            <span class="pane-title">Gateway envelope</span>
            <span class="badge-ready">BYOC live</span>
          </div>

          <div class="guide-body">
            <div class="guide-block">
              <strong>How a server reaches a BYOC run</strong>
              <ol class="lifecycle-spine">
                <li class="spine-step" class:spine-active={lifecycleStep === 1}>
                  <strong>Define or import</strong>
                  <span>Every edit writes an immutable version (v1, v2…).</span>
                </li>
                <li class="spine-step" class:spine-active={lifecycleStep === 2}>
                  <strong>Lock secrets in Vault</strong>
                  <span>Write-only values pinned to the server's exact target.</span>
                </li>
                <li class="spine-step" class:spine-active={lifecycleStep === 3}>
                  <strong>Verify &amp; accept tools</strong>
                  <span>Review new or changed schemas before BYOC runs pin them.</span>
                </li>
                <li class="spine-step" class:spine-active={lifecycleStep === 4}>
                  <strong>Assign to role loadouts</strong>
                  <span>Settings warns above {TOOL_WARNING_THRESHOLD} tools per role, including required tools.</span>
                </li>
              </ol>
            </div>

            <div class="guide-block">
              <strong>Runtime guardrails</strong>
              <div class="spec-rows" data-numeric>
                <div class="spec-row"><span>Secrets</span><strong>Host Vault only</strong></div>
                <div class="spec-row"><span>Call budget</span><strong>60 s · 1 MiB max</strong></div>
                <div class="spec-row"><span>Concurrency</span><strong>4 / session</strong></div>
                <div class="spec-row"><span>Audit trail</span><strong>Metadata only</strong></div>
              </div>
            </div>
          </div>
        </aside>
      {/if}
    </div>
  {/if}
</div>

<style>
  .mcp-page {
    display: grid;
    gap: var(--space-4);
    overflow-wrap: anywhere;
  }
  .workbench {
    display: grid;
    grid-template-columns: 268px minmax(0, 1fr) 304px;
    gap: var(--space-4);
    align-items: start;
  }
  .workbench.has-selection {
    grid-template-columns: minmax(0, 1fr);
    column-gap: 0;
  }
  .search { margin: var(--space-3); inline-size: calc(100% - 16px); }
  .server-rail { max-block-size: 76vh; overflow-y: auto; }
  .panel-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 304px;
    gap: var(--space-4);
    align-items: start;
  }
  .pane-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: 8px 12px;
    border-block-end: 1px solid var(--line);
    background: var(--chrome);
  }
  .pane-title {
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .badge-ready {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border: 1px solid color-mix(in srgb, var(--green-mark) 35%, transparent);
    border-radius: var(--radius);
    background: var(--green-fill);
    color: var(--green-ink);
    font-size: var(--text-label);
    font-weight: 650;
  }
  .controls { display: flex; flex-wrap: wrap; gap: .5rem; }
  .upload { position: relative; cursor: pointer; }
  .upload:focus-within { outline: 2px solid var(--link); outline-offset: 3px; }
  .upload input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; pointer-events: none; }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .group { padding: .85rem 1.25rem; }
  .group:not(:first-child) { border-top: 1px solid var(--line); }
  h3 { margin: 0 0 .55rem; font-size: var(--text-section); font-weight: 700; }
  .import { display: grid; gap: .5rem; }
  .import > p, .import > h3 { margin: 0; max-inline-size: 70ch; }
  .import > label { color: var(--muted); font-weight: 600; }
  textarea {
    inline-size: 100%;
    padding: .55rem .65rem;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    font: var(--text-body)/1.5 var(--mono);
    resize: vertical;
  }
  textarea:focus-visible { outline: 2px solid var(--link); outline-offset: 3px; }
  .preview { overflow-x: auto; }
  table { inline-size: 100%; border-collapse: collapse; }
  caption { padding-block-end: .4rem; color: var(--muted); font-weight: 600; text-align: start; }
  th, td { padding: .4rem .5rem; border-top: 1px solid var(--line); text-align: start; vertical-align: top; }
  thead th { color: var(--muted); font-size: var(--text-label); }
  tbody th { font-weight: 600; }
  tbody th .chip { margin-inline-start: .35rem; }
  .literal { display: flex; flex-wrap: wrap; align-items: center; gap: .2rem .5rem; padding-block: .15rem; }
  .toggle { display: inline-flex; align-items: center; gap: .35rem; font-size: var(--text-label); font-weight: 650; color: var(--muted); }
  .toggle input { min-height: auto; }
  .server-list { margin: 0; padding: 0; list-style: none; }
  .server-list li {
    padding: 10px 12px;
    border-top: 1px solid var(--line);
    transition: background-color var(--motion);
  }
  .server-list li:first-child { border-top: 0; }
  .server-list li.review-row { background: color-mix(in srgb, var(--amber-fill) 42%, var(--surface)); }
  .server-list li.selected-row {
    background: var(--selection);
    outline: 1px solid var(--action);
    outline-offset: -1px;
  }
  .empty-row { padding: 14px 12px; }
  .row-head, .facts { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem .5rem; }
  .row-head { justify-content: space-between; }
  .row-target { margin: 3px 0 0; font-size: var(--text-label); }
  .facts { margin: 4px 0 0; color: var(--muted); font-size: var(--text-label); }
  .server-name {
    padding: 0;
    min-height: auto;
    border: 0;
    background: none;
    color: var(--link);
    font: var(--text-roomy)/1.3 var(--mono);
    font-weight: 650;
    text-align: start;
    text-decoration: underline;
    text-underline-offset: .18em;
  }
  .server-name:hover { text-decoration-thickness: 2px; }
  .selected-row .server-name { color: var(--action); }
  .target { font-size: var(--text-label); color: var(--muted); font-family: var(--mono); }
  .flag { border-color: var(--amber-mark); color: var(--amber-ink); background: var(--amber-fill); }
  .incomplete-flag { border-color: color-mix(in srgb, var(--red-ink) 40%, transparent); color: var(--red-ink); background: var(--red-fill); }
  .flag-icon { inline-size: 12px; block-size: 12px; flex-shrink: 0; }
  .rail-footer { padding: 10px 12px; border-top: 1px solid var(--line); background: var(--quiet); }
  .rail-footer button { inline-size: 100%; }

  .overview-body {
    display: grid;
    gap: 18px;
    padding: 14px 16px;
  }
  .overview-section {
    display: grid;
    gap: 10px;
  }
  .section-lead {
    margin: 0;
    color: var(--muted);
    font-size: var(--text-body);
  }
  .deck {
    display: grid;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .deck-row {
    display: grid;
    grid-template-columns: 34px minmax(0, 1fr) auto;
    align-items: center;
    gap: 12px;
    padding: 10px 12px;
    background: var(--surface);
  }
  .deck-row:not(:first-child) {
    border-top: 1px solid var(--line);
  }
  .deck-row.deck-review {
    background: color-mix(in srgb, var(--amber-fill) 35%, var(--surface));
  }
  .deck-icon {
    display: grid;
    place-items: center;
    inline-size: 34px;
    block-size: 34px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--ink);
  }
  .deck-icon[data-transport='builtin'] {
    border-color: color-mix(in srgb, var(--action) 30%, transparent);
    background: var(--selection);
    color: var(--action);
  }
  .deck-icon[data-transport='http'],
  .deck-icon[data-transport='sse'] {
    border-color: color-mix(in srgb, var(--blue-mark) 35%, transparent);
    background: var(--blue-fill);
    color: var(--blue-ink);
  }
  .deck-icon svg { inline-size: 18px; block-size: 18px; }
  .deck-info { min-inline-size: 0; }
  .deck-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .deck-top code {
    font: var(--text-roomy)/1.3 var(--mono);
    font-weight: 700;
    color: var(--ink);
  }
  .deck-sub {
    margin: 3px 0 0;
    color: var(--muted);
    font-size: var(--text-label);
  }
  .meta-tag {
    display: inline-flex;
    align-items: center;
    padding: 0 5px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 600;
  }
  .meta-ready {
    border-color: color-mix(in srgb, var(--green-mark) 35%, transparent);
    background: var(--green-fill);
    color: var(--green-ink);
  }
  .meta-decision {
    border-color: color-mix(in srgb, var(--amber-mark) 45%, transparent);
    background: var(--amber-fill);
    color: var(--amber-ink);
  }
  .meta-danger {
    border-color: color-mix(in srgb, var(--red-ink) 35%, transparent);
    background: var(--red-fill);
    color: var(--red-ink);
  }
  .paths-list {
    margin: 0;
    padding: 0;
    list-style: none;
    border-top: 1px solid var(--line);
  }
  .path-row {
    display: grid;
    grid-template-columns: 28px minmax(0, 1fr) auto;
    gap: 10px 12px;
    align-items: center;
    padding: 10px 2px;
    border-bottom: 1px solid var(--line);
  }
  .path-svg { inline-size: 28px; block-size: 28px; }
  .path-copy { min-inline-size: 0; }
  .path-copy strong { display: block; font-size: var(--text-body); color: var(--ink); }
  .path-copy p { margin: 2px 0 0; font-size: var(--text-label); color: var(--muted); }
  .path-copy code { font-family: var(--mono); }

  .envelope-pane { background: #fafbfe; }
  .guide-body {
    display: grid;
    gap: 14px;
    padding: 12px;
  }
  .guide-block {
    display: grid;
    gap: 6px;
  }
  .guide-block > strong {
    font-size: var(--text-label);
    color: var(--ink);
  }
  .guide-block > p {
    margin: 0;
    color: var(--muted);
    font-size: var(--text-label);
    line-height: 1.45;
  }
  .lifecycle-spine {
    position: relative;
    display: grid;
    gap: 8px;
    margin: 2px 0 0 6px;
    padding: 0 0 0 14px;
    border-inline-start: 2px solid var(--line);
    list-style: none;
  }
  .spine-step {
    position: relative;
    display: grid;
    gap: 2px;
    padding: 6px 8px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-label);
  }
  .spine-step::before {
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
  .spine-step.spine-active {
    border-color: color-mix(in srgb, var(--action) 55%, transparent);
    background: var(--selection);
  }
  .spine-step.spine-active::before {
    border-color: var(--action);
    background: var(--action);
  }
  .spine-step strong { color: var(--ink); font-size: var(--text-label); }
  .spine-step span { color: var(--muted); font-size: var(--text-label); line-height: 1.35; }
  .spec-rows {
    display: grid;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    overflow: hidden;
  }
  .spec-row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    padding: 6px 9px;
    font-size: var(--text-label);
  }
  .spec-row:not(:first-child) { border-top: 1px solid var(--line); }
  .spec-row span { color: var(--muted); }
  .spec-row strong { color: var(--ink); font-weight: 650; }
  .spec-row code { font-family: var(--mono); font-weight: 700; color: var(--action); }

  @media (max-width: 1180px) {
    .workbench {
      grid-template-columns: 256px minmax(0, 1fr);
    }
    .workbench > .envelope-pane {
      grid-column: 1 / -1;
    }
    .panel-layout {
      grid-template-columns: 1fr;
    }
  }
  @media (max-width: 820px) {
    .workbench,
    .workbench.has-selection {
      grid-template-columns: 1fr;
    }
    .deck-row,
    .path-row {
      grid-template-columns: 34px minmax(0, 1fr);
    }
    .deck-row button,
    .path-row button {
      grid-column: 1 / -1;
      justify-self: start;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .server-list li { transition: none; }
  }
</style>
