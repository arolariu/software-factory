<script lang="ts">
  import { lineDiff, type DiffLine } from '../../../../shared/core/line-diff.js';
  import type {
    DeclaredToolDto,
    McpServerRow,
    ToolDto,
    ToolListing,
  } from '../../../../shared/slices/mcp-servers/schemas.js';
  import { hiddenCharactersLabel } from '../../../shell/ui/units.js';
  import { MCP_DECLARED_ROLES } from '../constants.js';
  import { rolePips } from '../infographic.js';

  const {
    panelId,
    hidden,
    transport,
    listingNeeded,
    busy,
    pendingListing,
    acceptedListing,
    declaredTools,
    onlisttools,
    onaccept,
  }: {
    panelId: string;
    hidden: boolean;
    transport: McpServerRow['transport'];
    listingNeeded: boolean;
    busy: boolean;
    pendingListing: ToolListing | null;
    acceptedListing: ToolListing | null;
    declaredTools: readonly DeclaredToolDto[];
    onlisttools: () => void;
    onaccept: (listingId: string) => void;
  } = $props();

  let role = $state<(typeof MCP_DECLARED_ROLES)[number] | null>(null);
  let changesFor = $state<string>();
  const filtered = $derived(!!pendingListing && changesFor === pendingListing.id);
  const kinds = ['added', 'removed', 'changed'] as const;

  function reviewRows(pending: ToolListing, accepted: ToolListing | null) {
    const before = new Map(accepted?.tools.map((tool) => [tool.name, tool]));
    const after = new Map(pending.tools.map((tool) => [tool.name, tool]));
    return kinds.flatMap((kind) => pending.changes[kind].map((name, index) => ({
      name, kind, id: `${panelId}-${kind}-${index}`, tool: (kind === 'removed' ? before : after).get(name),
    })));
  }

  const rows = $derived(pendingListing ? reviewRows(pendingListing, acceptedListing) : []);
  const byName = $derived(new Map(rows.map((row) => [row.name, row])));

  const schemaText = (schema: unknown) => JSON.stringify(schema, null, 2);

  function definitionText({ description, readOnly, inputSchema }: ToolDto): string {
    const hint = readOnly === null ? 'not given' : readOnly ? 'yes' : 'no';
    return `Description: ${description}\nRead-only hint: ${hint}\nInput schema: ${schemaText(inputSchema)}`;
  }

  function definitionChanges(
    pending: ToolListing,
    accepted: ToolListing | null,
  ): { name: string; lines: DiffLine[] | null }[] {
    const before = new Map(accepted?.tools.map((tool) => [tool.name, tool] as const));
    return pending.tools.flatMap((tool) => {
      const old = before.get(tool.name);
      return old && pending.changes.changed.includes(tool.name)
        ? [{ name: tool.name, lines: lineDiff(definitionText(old), definitionText(tool)) }]
        : [];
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
          {@const target = changes && byName.get(tool.name)}
          <tr class:row-changed={isAdded || isChanged} data-change={target?.kind} id={target?.id} tabindex={target ? -1 : undefined}>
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

<div class="group" {hidden} id={panelId} role="tabpanel" aria-label="Tools">
  <h3>Tools</h3>
  {#if transport === 'http'}
    {#if listingNeeded}
      <p class="moved-banner">This server moved to a new address. List its tools again and accept them.</p>
    {/if}
    <p class="muted">Listing contacts this HTTPS server with its configured headers. Review the result before accepting it.</p>
    <button type="button" disabled={busy} onclick={onlisttools}>List tools</button>
  {:else}
    <p class="muted">Tools are declared, not listed.</p>
  {/if}

  {#if pendingListing}
    {@const pending = pendingListing}
    <div class="listing review-listing">
      <h4>Listing to review</h4>
      <p class="muted">Listed <time datetime={pending.listedAt}>{new Date(pending.listedAt).toLocaleString()}</time></p>
      <label><input type="checkbox" checked={filtered}
        onchange={(event) => changesFor = event.currentTarget.checked ? pending.id : undefined} /> Changes only</label>
      <dl class="changes">
        {#each kinds as kind}
          <dt>{kind[0]!.toUpperCase() + kind.slice(1)}</dt>
          <dd>{#each rows.filter((row) => row.kind === kind) as row, index (row.id)}{index ? ', ' : ''}<button
            type="button" class="quiet-action" aria-label={`Review ${kind} tool ${row.name}`}
            onclick={() => document.getElementById(row.id)?.focus()}>{row.name}</button>{:else}None{/each}</dd>
        {/each}
      </dl>
      {#each definitionChanges(pending, acceptedListing) as change (change.name)}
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
      {@render toolTable(filtered ? pending.tools.filter((tool) => byName.has(tool.name)) : pending.tools, pending.changes)}
      {#each rows.filter((row) => row.kind === 'removed' || !row.tool) as row (row.id)}
        <div class="change" data-change={row.kind} id={row.id} tabindex="-1">
          <strong>{row.name} · {row.kind}</strong>
          {#if row.tool}
            <p>Previously accepted definition</p>
            {#if row.tool.hiddenCharacters}<span class="chip flag">{hiddenCharactersLabel(row.tool.hiddenCharacters)}</span>{/if}
            <pre class="schema">{definitionText(row.tool)}</pre>
          {:else}
            <p class="muted">Definition unavailable.</p>
          {/if}
        </div>
      {/each}
      <button class="primary" type="button" disabled={busy} onclick={() => onaccept(pending.id)}>
        {filtered ? 'Accept entire listing' : 'Accept listing'}
      </button>
    </div>
  {/if}

  {#if acceptedListing}
    {@const accepted = acceptedListing}
    <div class="listing">
      <h4>Accepted listing</h4>
      <p class="muted">Listed <time datetime={accepted.listedAt}>{new Date(accepted.listedAt).toLocaleString()}</time></p>
      {@render toolTable(accepted.tools)}
    </div>
  {/if}

  {#if declaredTools.length > 0}
    <div class="listing">
      <h4>Declared tools</h4>
      {#if declaredTools.some((tool) => tool.roles?.length)}
        <div class="role-filter" role="group" aria-label="Declared tool role">
          <button type="button" aria-pressed={role === null} onclick={() => { role = null; }}>All roles</button>
          {#each MCP_DECLARED_ROLES as name}
            <button type="button" aria-pressed={role === name} onclick={() => { role = name; }}>{rolePips([name])[0]!.label}</button>
          {/each}
        </div>
      {/if}
      <ul class="declared">
        {#each declaredTools.filter((item) => !role || item.roles === undefined || item.roles.includes(role)) as tool (tool.name)}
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

<style>
  .group { padding: .85rem 1.15rem; border-top: 1px solid var(--line); }
  h3 { margin: 0 0 .55rem; font-size: var(--text-section); font-weight: 700; }
  h4 { margin: .85rem 0 .35rem; font-size: var(--text-roomy); font-weight: 700; }
  h5 { margin: .65rem 0 .3rem; font: var(--text-body)/1.4 var(--mono); font-weight: 650; }
  .group > p { margin: 0 0 .5rem; max-inline-size: 66ch; }
  .moved-banner {
    padding: .5rem .7rem;
    border: 1px solid color-mix(in srgb, var(--amber-mark) 45%, transparent);
    border-radius: var(--radius);
    background: var(--amber-fill);
    color: var(--amber-ink);
    font-size: var(--text-label);
    font-weight: 600;
  }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .35rem .85rem; margin: 0; }
  dt { color: var(--muted); font-weight: 600; font-size: var(--text-label); }
  dd { display: flex; flex-wrap: wrap; gap: .25rem .5rem; margin: 0; font-size: var(--text-label); }
  code { font-family: var(--mono); }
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
  .changes button { white-space: normal; overflow-wrap: anywhere; padding: 0; }
  [data-change]:focus { outline: 2px solid var(--link); outline-offset: -2px; }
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
  .change { margin-block-end: .65rem; }
  .change > p { margin: 0; }
  .diff {
    margin: 0;
    overflow-x: auto;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font: var(--text-label)/1.5 var(--mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .diff > * { display: block; min-block-size: 1.5em; padding-inline: .6rem; }
  .diff ins { background: var(--selection); text-decoration: none; color: var(--action); font-weight: 600; }
  .diff del { background: var(--danger-surface); color: var(--danger); text-decoration: none; }

  .role-filter { display: flex; flex-wrap: wrap; gap: var(--space-1); margin-bottom: var(--space-3); }
  .role-filter button { min-height: var(--target); font-size: var(--text-label); border-color: var(--line); }
  .role-filter [aria-pressed='true'] { background: var(--selection); color: var(--action-hover); border-color: var(--action); }

  .declared {
    margin: 0;
    padding: 0;
    list-style: none;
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
    .group { padding-inline: .85rem; }
  }
</style>
