<script lang="ts">
  import { onMount } from 'svelte';
  import type { ImportResult, McpServerPage, McpServerRow, McpServerSaved } from '../../shared/api/capability-schemas.js';
  import { problemCode, problemFields } from '../portal-read.js';
  import { fieldMessage, readStore, sendStore } from './capability-client.js';
  import McpServerDetail from './McpServerDetail.svelte';
  import McpServerEditor from './McpServerEditor.svelte';

  type Literal = ImportResult['servers'][number]['literalSecrets'][number];
  interface KeptPlain { server: string; kind: Literal['kind']; key: string }

  const problems: Record<string, string> = {
    AUTH_REQUIRED: 'Signed out. Use Setup and settings to sign in.',
    ACCESS_DENIED: 'Only the instance owner can manage MCP servers.',
    INVALID_SERVER: 'The server wasn\'t saved. Fix these problems, then try again.',
    SERVER_NAME_TAKEN: 'A server with this name already exists. Choose another name.',
  };
  const importProblems = {
    ...problems,
    INVALID_REQUEST: 'The JSON couldn\'t be read. Check that it\'s valid and under 1 MiB.',
    INVALID_SERVER: 'Nothing was imported. Fix these problems in the JSON, then preview it again.',
    SERVER_NAME_TAKEN: 'Nothing was imported, because a server with one of these names already exists. Rename or leave out each ' +
      'server marked “name taken”, then import again.',
  };
  const importUrl = '/api/settings/mcp-servers/import';
  const lifetime = new AbortController();
  let archived = $state(false);
  let servers = $state<McpServerRow[]>([]);
  let loaded = $state(false);
  let nextCursor = $state<string | null>(null);
  let selected = $state<string>();
  let panel = $state<'create' | 'import'>();
  let importJson = $state('');
  let preview = $state<ImportResult['servers']>();
  let kept = $state<KeptPlain[]>([]);
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);

  async function perform(action: () => Promise<void>, sentences: Record<string, string> = problems) {
    busy = true;
    status = '';
    alert = '';
    fields = [];
    try {
      await action();
    } catch (error) {
      alert = sentences[problemCode(error) ?? ''] ?? 'That action could not be completed. Check your session or try again.';
      fields = problemFields(error).map((field) => fieldMessage(field));
    } finally {
      busy = false;
    }
  }

  async function load(cursor?: string) {
    const query = new URLSearchParams({ archived: String(archived) });
    if (cursor) query.set('cursor', cursor);
    const result = await readStore<McpServerPage>(`/api/settings/mcp-servers?${query}`, lifetime.signal);
    servers = cursor ? [...servers, ...result.items] : result.items;
    nextCursor = result.nextCursor;
    loaded = true;
  }

  onMount(() => {
    void perform(() => load());
    return () => lifetime.abort();
  });

  const toolCount = ({ count, source }: McpServerRow['tools']) =>
    source === 'none' ? 'No tools' : `${count} ${count === 1 ? 'tool' : 'tools'} · ${source}`;

  function create(body: object) {
    void perform(async () => {
      const { detail, version } = (await sendStore<McpServerSaved>('/api/settings/mcp-servers', 'POST', body, lifetime.signal))!;
      panel = undefined;
      status = `Saved ${detail.server.name} v${version}.`;
      await load();
    });
  }

  function closePanel() {
    panel = undefined;
    importJson = '';
    preview = undefined;
    kept = [];
  }

  // A preview belongs to the JSON it was made from, so a change to the JSON drops it, with the values kept as plain text.
  function changed() {
    preview = undefined;
    kept = [];
  }

  async function dryRun(json: string) {
    preview = (await sendStore<ImportResult>(importUrl, 'POST', { json, dryRun: true }, lifetime.signal))!.servers;
  }

  function choose(input: HTMLInputElement) {
    const [file] = input.files!;
    input.value = '';
    void perform(async () => {
      importJson = await file!.text();
      changed();
      await dryRun(importJson);
    }, importProblems);
  }

  function importServers() {
    const json = importJson;
    const keepPlain = kept;
    void perform(async () => {
      let result: ImportResult;
      try {
        result = (await sendStore<ImportResult>(importUrl, 'POST', { json, dryRun: false, keepPlain }, lifetime.signal))!;
      } catch (error) {
        // The server refuses the whole import when one name is taken. A new dry run marks each name that's taken now.
        if (problemCode(error) === 'SERVER_NAME_TAKEN') await dryRun(json);
        throw error;
      }
      closePanel();
      status = `Imported ${result.servers.map(({ name }) => name).join(', ')}.`;
      await load();
    }, importProblems);
  }

  const isKept = (server: string, key: string) => kept.some((entry) => entry.server === server && entry.key === key);

  function keep(entry: KeptPlain, plain: boolean) {
    kept = plain ? [...kept, entry] : kept.filter((other) => other.server !== entry.server || other.key !== entry.key);
  }

  function back() {
    selected = undefined;
    void perform(() => load());
  }
</script>

{#if selected}
  {#key selected}
    <McpServerDetail id={selected} onback={back} />
  {/key}
{:else}
  <section class="sheet servers" aria-labelledby="servers-heading">
    <div class="servers-head">
      <div>
        <h2 class="sheet-title" id="servers-heading">MCP servers</h2>
        <p class="muted">Servers whose tools agents can use. Every save adds a version, secret values are write-only, and the built-in server is read-only.</p>
      </div>
      {#if !panel}
        <div class="controls">
          <button type="button" disabled={busy} onclick={() => (panel = 'import')}>Import JSON…</button>
          <button class="primary" type="button" disabled={busy} onclick={() => (panel = 'create')}>New server</button>
        </div>
      {/if}
    </div>
    {#if status}<p class="notice" role="status">{status}</p>{/if}
    {#if alert}
      <div class="notice" role="alert">
        <p>{alert}</p>
        {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
      </div>
    {/if}
    {#if panel === 'create'}
      <div class="group">
        <h3>New server</h3>
        <McpServerEditor saving={busy} onsave={create} oncancel={() => (panel = undefined)} />
      </div>
    {:else if panel === 'import'}
      <div class="group import">
        <h3>Import JSON</h3>
        <p class="muted">Paste the mcpServers or servers object of a Copilot CLI or VS Code configuration, or choose its file. Each literal value in env or headers becomes a secret unless you keep it as plain text. Nothing is saved until you import.</p>
        <label for="import-json">Configuration JSON</label>
        <textarea id="import-json" bind:value={importJson} oninput={changed} rows="10" spellcheck="false" disabled={busy}></textarea>
        <div class="controls">
          <label class="control-link upload">Choose file…<input type="file" accept=".json,application/json" disabled={busy}
            onchange={(event) => choose(event.currentTarget)} /></label>
          <button type="button" disabled={busy || importJson.trim() === ''}
            onclick={() => void perform(() => dryRun(importJson), importProblems)}>Preview</button>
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
    {:else}
      <div class="group">
        <label class="toggle"><input type="checkbox" checked={archived} disabled={busy} onchange={(event) => {
          archived = event.currentTarget.checked;
          void perform(() => load());
        }} /> Archived</label>
      </div>
      <ul class="server-list">
        {#each servers as server (server.id)}
          <li>
            <div class="row-head">
              <button type="button" class="server-name" onclick={() => (selected = server.id)}>{server.name}</button>
              {#if server.transport === 'builtin'}
                <span class="chip">built-in</span>
                <span class="muted">served by the runner</span>
              {:else}
                <span class="chip">{server.transport}</span>
                <code class="target">{server.target}</code>
              {/if}
            </div>
            <p class="facts">
              <span>{toolCount(server.tools)}</span>
              {#if server.secrets.total > 0}<span>{`secrets ${server.secrets.ready} of ${server.secrets.total} set`}</span>{/if}
              {#if server.reviewPending}<span class="chip flag">⚠ review</span>{/if}
              {#if server.incomplete}<span class="chip flag">⚠ incomplete</span>{/if}
            </p>
          </li>
        {:else}
          {#if loaded}<li class="muted">{archived ? 'No archived MCP servers.' : 'No MCP servers yet.'}</li>{/if}
        {/each}
      </ul>
      {#if nextCursor}
        {@const cursor = nextCursor}
        <div class="group">
          <button type="button" disabled={busy} onclick={() => void perform(() => load(cursor))}>Show more servers</button>
        </div>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .servers { max-inline-size: 64rem; overflow-wrap: anywhere; }
  .servers-head { display: flex; flex-wrap: wrap; align-items: start; justify-content: space-between; gap: .75rem 1rem; padding: 1rem 1.25rem; background: var(--quiet); border-radius: var(--radius) var(--radius) 0 0; }
  .servers-head p { margin: .25rem 0 0; max-inline-size: 60ch; }
  .controls { display: flex; flex-wrap: wrap; gap: .5rem; }
  .upload { position: relative; cursor: pointer; }
  .upload:focus-within { outline: 2px solid var(--link); outline-offset: 3px; }
  .upload input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; pointer-events: none; }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .group { padding: .8rem 1.25rem; border-top: 1px solid var(--line); }
  h3 { margin: 0 0 .6rem; font-size: 1rem; }
  .import { display: grid; gap: .5rem; }
  .import > p, .import > h3 { margin: 0; max-inline-size: 70ch; }
  .import > label { color: var(--muted); font-weight: 600; }
  textarea {
    inline-size: 100%;
    padding: .55rem .65rem;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    font: .9rem/1.5 var(--mono);
    resize: vertical;
  }
  textarea:focus-visible { outline: 2px solid var(--link); outline-offset: 3px; }
  .preview { overflow-x: auto; }
  table { inline-size: 100%; border-collapse: collapse; }
  caption { padding-block-end: .4rem; color: var(--muted); font-weight: 600; text-align: start; }
  th, td { padding: .4rem .5rem; border-top: 1px solid var(--line); text-align: start; vertical-align: top; }
  thead th { color: var(--muted); font-size: .86rem; }
  tbody th { font-weight: 600; }
  tbody th .chip { margin-inline-start: .35rem; }
  .literal { display: flex; flex-wrap: wrap; align-items: center; gap: .2rem .5rem; padding-block: .15rem; }
  .toggle { display: inline-flex; align-items: center; gap: .4rem; font-weight: 600; }
  .toggle input { min-height: auto; }
  .server-list { margin: 0; padding: 0; list-style: none; }
  .server-list li { padding: .65rem 1.25rem; border-top: 1px solid var(--line); }
  .row-head, .facts { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .6rem; }
  .facts { margin: .25rem 0 0; color: var(--muted); }
  .server-name { padding: 0; min-height: auto; border: 0; background: none; color: var(--link); font: 650 1rem/1.4 var(--mono); text-decoration: underline; text-underline-offset: .18em; }
  .server-name:hover { text-decoration-thickness: 2px; }
  .target { font-size: .86rem; color: var(--muted); }
  .flag { border-color: var(--question); color: var(--question); background: var(--question-surface); }
  @media (max-width: 480px) { .servers-head, .group, .server-list li { padding-inline: .85rem; } }
</style>
