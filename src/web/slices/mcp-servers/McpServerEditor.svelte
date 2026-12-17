<script lang="ts">
  import { untrack } from 'svelte';
  import { studioSave } from '../../shell/ui/keys.js';
  import type {
    CreateServer,
    DeclaredToolDto,
    McpServerVersion,
  } from '../../../shared/slices/mcp-servers/schemas.js';
  import { DEFAULT_MCP_TIMEOUT_SECONDS } from './constants.js';

  type ServerBody = Omit<CreateServer, 'name'> & { name?: string };

  const {
    initial,
    defaultTransport,
    saving,
    onsave,
    oncancel,
  }: {
    initial?: McpServerVersion;
    defaultTransport?: CreateServer['transport'] | undefined;
    saving: boolean;
    onsave: (body: ServerBody) => void;
    oncancel: () => void;
  } = $props();

  const id = $props.id();
  // svelte-ignore state_referenced_locally
  const opened = initial;
  const local = opened && 'command' in opened.settings ? opened.settings : undefined;
  const remote = opened && 'url' in opened.settings ? opened.settings : undefined;
  let name = $state('');
  // svelte-ignore state_referenced_locally
  let transport = $state((opened?.transport ?? defaultTransport ?? 'local') as CreateServer['transport']);
  let command = $state(local?.command ?? '');
  let args = $state(local?.args.join('\n') ?? '');
  let env = $state(Object.entries(local?.env ?? {}).map(([key, value]) => `${key}=${value}`).join('\n'));
  let url = $state(remote?.url ?? '');
  let headers = $state(Object.entries(remote?.headers ?? {}).map(([key, value]) => `${key}: ${value}`).join('\n'));
  let timeout = $state(opened ? opened.timeoutMs / 1000 : DEFAULT_MCP_TIMEOUT_SECONDS);
  let tools = $state(
    opened?.declaredTools
      .map((tool) => (tool.description ? `${tool.name} — ${tool.description}` : tool.name))
      .join('\n') ?? '',
  );
  let note = $state('');
  const fields = () => [name, transport, command, args, env, url, headers, timeout, tools, note];
  const original = untrack(fields);
  const dirty = $derived(fields().some((value, index) => value !== original[index]));

  const lines = (text: string) => text.split('\n').filter((line) => line.trim() !== '');

  function pairs(text: string, separator: '=' | ':'): Record<string, string> {
    return Object.fromEntries(
      lines(text).map((line) => {
        const [key, ...rest] = line.split(separator) as [string, ...string[]];
        const value = rest.join(separator);
        return [key.trim(), separator === ':' ? value.trim() : value];
      }),
    );
  }

  function declaredTool(line: string): DeclaredToolDto {
    const separator = / [—–-] /.exec(line);
    const toolName = (separator ? line.slice(0, separator.index) : line).trim();
    const description = separator ? line.slice(separator.index + separator[0].length).trim() : '';
    return description ? { name: toolName, description } : { name: toolName };
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    onsave({
      ...(opened ? {} : { name }),
      transport,
      settings:
        transport === 'local'
          ? { command, args: lines(args), env: pairs(env, '=') }
          : { url, headers: pairs(headers, ':') },
      timeoutMs: Math.round(timeout * 1000),
      declaredTools: lines(tools).map(declaredTool),
      ...(note ? { note } : {}),
    });
  }
</script>

<form class="editor" onsubmit={submit} use:studioSave>
  {#if dirty}<span class="dirty muted">Unsaved server changes</span>{/if}
  {#if !opened}
    <label for={`${id}-name`}>Name</label>
    <input id={`${id}-name`} bind:value={name} required maxlength="64" autocomplete="off" spellcheck="false" />
  {/if}
  <label class="transport">Transport
    <select bind:value={transport}>
      <option value="local">local</option>
      <option value="http">http</option>
      <option value="sse">sse</option>
    </select>
  </label>
  {#if transport === 'local'}
    <label for={`${id}-command`}>Command</label>
    <input id={`${id}-command`} bind:value={command} required autocomplete="off" spellcheck="false" />
    <label for={`${id}-args`}>Arguments</label>
    <p class="hint" id={`${id}-args-hint`}>One per line.</p>
    <textarea id={`${id}-args`} bind:value={args} rows="3" spellcheck="false" aria-describedby={`${id}-args-hint`}></textarea>
    <label for={`${id}-env`}>Environment</label>
    <p class="hint" id={`${id}-env-hint`}>One KEY=value per line.</p>
    <textarea id={`${id}-env`} bind:value={env} rows="3" spellcheck="false" aria-describedby={`${id}-env-hint`}></textarea>
  {:else}
    <label for={`${id}-url`}>URL</label>
    <input id={`${id}-url`} type="url" bind:value={url} required placeholder="https://" autocomplete="off" spellcheck="false" />
    <label for={`${id}-headers`}>Headers</label>
    <p class="hint" id={`${id}-headers-hint`}>One Name: value per line.</p>
    <textarea id={`${id}-headers`} bind:value={headers} rows="3" spellcheck="false" aria-describedby={`${id}-headers-hint`}></textarea>
  {/if}
  <p class="secrets">{'Write a secret as ${NAME}. Its value is set separately and never shown again.'}</p>
  <label for={`${id}-timeout`}>Timeout in seconds</label>
  <input id={`${id}-timeout`} type="number" bind:value={timeout} required min="1" max="600" step="any" />
  <label for={`${id}-tools`}>Declared tools</label>
  <p class="hint" id={`${id}-tools-hint`}>One name per line, with an optional “ — description”. Declare the tools of a server the factory can't list.</p>
  <textarea id={`${id}-tools`} bind:value={tools} rows="4" spellcheck="false" aria-describedby={`${id}-tools-hint`}></textarea>
  <label for={`${id}-note`}>Note</label>
  <input id={`${id}-note`} bind:value={note} maxlength="500" autocomplete="off" />
  <div class="controls">
    <button class="primary" type="submit" data-save={dirty ? '' : undefined} disabled={saving}>Save</button>
    <button type="button" onclick={oncancel}>Cancel</button>
  </div>
</form>

<style>
  .editor { display: grid; gap: .45rem; max-inline-size: 46rem; }
  label { color: var(--muted); font-weight: 600; }
  label:not(:first-child) { margin-block-start: .35rem; }
  .transport { display: grid; gap: .25rem; justify-items: start; }
  .hint { margin: 0; color: var(--muted); font-size: var(--text-label); }
  .secrets {
    margin: .4rem 0 0;
    padding: .5rem .7rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--ink);
    font-size: var(--text-label);
  }
  input:not([type=number]) { inline-size: 100%; }
  input[type=number] { inline-size: 8rem; font-variant-numeric: tabular-nums; }
  textarea {
    inline-size: 100%;
    padding: .45rem .65rem;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    font: var(--text-body)/1.5 var(--mono);
    resize: vertical;
  }
  textarea:focus-visible { outline: 2px solid var(--link); outline-offset: 3px; }
  .controls { display: flex; flex-wrap: wrap; gap: .5rem; margin-block-start: .5rem; }
</style>
