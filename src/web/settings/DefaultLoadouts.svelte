<script lang="ts">
  import { onMount } from 'svelte';
  import type {
    DefaultLoadouts, LoadoutPreview, McpServerDetail, McpServerRow, RoleLoadout, RolePreview, SkillRow,
  } from '../../shared/api/capability-schemas.js';
  import { problemCode, problemFields } from '../portal-read.js';
  import { useShell } from '../shell/context.js';
  import { fieldMessage, hiddenCharactersLabel, type LoadoutNames, readStore, sendStore } from './capability-client.js';

  type Role = keyof DefaultLoadouts['roles'];
  type Tool = RoleLoadout['tools'][number];
  type Problem = RolePreview['problems'][number];
  type Source = RolePreview['tools'][number]['source'];
  type Subject = 'skill' | 'server' | 'tool' | 'secret';
  interface Offer { name: string; source: 'listed' | 'declared'; hiddenCharacters: number; roles: readonly Role[] | undefined }
  // An active server's tools, with the reason none of them can be added now, if there is one, and the tools its pending listing
  // changes or removes.
  interface Server { id: string; name: string; reason: string | undefined; underReview: readonly string[]; offers: Offer[] }
  interface SkillChoice { id: string; name: string; version: number | null; builtIn: boolean; hidden: number; note: string }
  interface ToolChoice { name: string; source: Source; hidden: number; required: boolean; disabled: boolean; note: string }
  interface ToolGroup { id: string; name: string; choices: ToolChoice[] }

  const roles: readonly { role: Role; label: string }[] = [
    { role: 'planner', label: 'Planner' }, { role: 'implementer', label: 'Implementer' }, { role: 'reviewer', label: 'Reviewer' },
  ];
  // Agents choose worse among many tools, so a role with more than this many, the required ones included, gets a warning.
  const toolWarningThreshold = 25;
  const loadoutsUrl = '/api/copilot/default-loadouts';
  const previewUrl = `${loadoutsUrl}/preview`;
  // Each problem is about a skill or a server by its name, a tool as server.tool, or a secret as server.NAME.
  const problemTexts: Record<Problem['code'], { about: Subject; sentence: (subject: string) => string }> = {
    SKILL_ARCHIVED: { about: 'skill', sentence: (skill) => `Skill ${skill} is archived.` },
    SKILL_MISSING: { about: 'skill', sentence: (skill) => `Skill ${skill} no longer exists.` },
    SERVER_ARCHIVED: { about: 'server', sentence: (server) => `Server ${server} is archived.` },
    SECRET_UNSET: { about: 'secret', sentence: (secret) => `Secret ${secret} isn't set.` },
    SECRET_UNCONFIRMED: { about: 'secret', sentence: (secret) => `Secret ${secret} must be confirmed for the server's new address.` },
    TOOL_MISSING: { about: 'tool', sentence: (tool) => `Tool ${tool} is no longer offered.` },
    LISTING_NEEDED: { about: 'server', sentence: (server) => `Server ${server} needs its tools listed and accepted.` },
  };
  const sourceLabels: Record<Source, string> = { listed: 'listed', declared: 'declared, not verified', missing: 'missing' };
  const secretLabels = { set: 'set', unset: 'not set', unconfirmed: 'unconfirmed' } as const;
  const refused = 'The default loadouts weren\'t saved. Fix these problems, then try again.';
  const explanations: Record<string, string> = {
    SETTINGS_CHANGED: 'These defaults changed elsewhere. Review them and save again.',
    INVALID_LOADOUT: refused,
    REQUIRED_TOOL: refused,
  };
  const fallback = 'That action could not be completed. Check your session or try again.';
  const lifetime = new AbortController();
  const shell = useShell();
  const uid = $props.id();
  let stored = $state<DefaultLoadouts>();
  let chosen = $state<DefaultLoadouts['roles']>();
  let preview = $state<LoadoutPreview>();
  let skills = $state<SkillRow[]>([]);
  let servers = $state<Server[]>([]);
  let failed = $state(false);
  let previewing = $state(false);
  let busy = $state(false);
  let status = $state('');
  let alert = $state('');
  let fields = $state<string[]>([]);
  // The names of the entries the latest save sent: a field problem points into them by index.
  let sent: LoadoutNames = {};

  const sameTool = (a: Tool, b: Tool) => a.serverId === b.serverId && a.name === b.name;
  const toolKey = ({ serverId, name }: Tool) => JSON.stringify([serverId, name]);
  const sentence = ({ code, subject }: Problem) => problemTexts[code].sentence(subject);

  // The problems the preview found with one entry a role holds: a skill by its name, or a tool by its server's name and as
  // server.tool.
  function problemsWith({ problems }: RolePreview, subjects: Partial<Record<Subject, string>>): string {
    return problems.filter(({ code, subject }) => subjects[problemTexts[code].about] === subject).map(sentence).join(' ');
  }

  // A server offers the tools of its accepted listing and the tools its latest version declares, the way a save checks them: none
  // can be added while a secret it needs isn't ready, or while the server reports that it moved and needs its tools listed again.
  function serverOf({ server, versions, acceptedListing, pendingListing }: McpServerDetail): Server {
    const listed = acceptedListing?.tools ?? [];
    const declared = versions[0]!.declaredTools;
    return {
      id: server.id, name: server.name,
      reason: server.incomplete ? 'Set its secrets first' : server.listingNeeded ? 'List its tools again first' : undefined,
      underReview: [...pendingListing?.changes.changed ?? [], ...pendingListing?.changes.removed ?? []],
      offers: [...new Set([...listed, ...declared].map((tool) => tool.name))].sort().map((name) => {
        const listing = listed.find((tool) => tool.name === name);
        return {
          name, source: listing ? 'listed' : 'declared', hiddenCharacters: listing?.hiddenCharacters ?? 0,
          roles: declared.find((tool) => tool.name === name)?.roles,
        };
      }),
    };
  }

  // Every active skill, then each skill the role holds that isn't active anymore, as the preview resolved it.
  function skillChoices(resolved: RolePreview): SkillChoice[] {
    const active = skills.map((skill): SkillChoice => ({
      id: skill.id, name: skill.name, version: skill.latestVersion, builtIn: skill.origin === 'builtin',
      hidden: skill.hiddenCharacters, note: '',
    }));
    const kept = resolved.skills.filter((skill) => !skills.some((entry) => entry.id === skill.skillId)).map((skill): SkillChoice => ({
      id: skill.skillId, name: skill.name, version: skill.version, builtIn: false, hidden: skill.hiddenCharacters,
      note: problemsWith(resolved, { skill: skill.name }),
    }));
    return [...active, ...kept];
  }

  // The tools each active server offers the role, then each tool the role holds that no server offers it anymore, as the preview
  // resolved it. A tool the role doesn't hold yet can't be added while its server or its pending listing holds it back.
  function toolGroups(role: Role, held: readonly Tool[], resolved: RolePreview): ToolGroup[] {
    const groups = servers.map((server): ToolGroup => ({
      id: server.id, name: server.name,
      choices: server.offers.filter((offer) => offer.roles?.includes(role) ?? true).map((offer): ToolChoice => {
        const tool = { serverId: server.id, name: offer.name };
        const reason = server.reason ?? (server.underReview.includes(offer.name) ? 'Changed: accept the new listing first' : '');
        const required = resolved.tools.some((entry) => entry.required && sameTool(entry, tool));
        const blocked = reason !== '' && !held.some((entry) => sameTool(entry, tool));
        return {
          name: offer.name, source: offer.source, hidden: offer.hiddenCharacters, required, disabled: required || blocked,
          note: blocked ? reason : '',
        };
      }),
    }));
    for (const tool of resolved.tools) {
      const group = groups.find((entry) => entry.id === tool.serverId);
      if (group?.choices.some((choice) => choice.name === tool.name)) continue;
      const kept: ToolChoice = {
        name: tool.name, source: tool.source, hidden: 0, required: tool.required, disabled: tool.required,
        note: problemsWith(resolved, { server: tool.serverName, tool: `${tool.serverName}.${tool.name}` }),
      };
      if (group) group.choices.push(kept);
      else groups.push({ id: tool.serverId, name: tool.serverName, choices: [kept] });
    }
    return groups.filter((group) => group.choices.length > 0);
  }

  // The name each entry of a save shows with on the page, so that its field problems can name it.
  function namesOf(saving: DefaultLoadouts['roles'], held: DefaultLoadouts['roles'], resolution: LoadoutPreview): LoadoutNames {
    return Object.fromEntries(roles.map(({ role }) => {
      const resolved = resolution.roles[role];
      const skillNames = new Map(skillChoices(resolved).map((choice): [string, string] => [choice.id, choice.name]));
      const toolNames = new Map(toolGroups(role, held[role].tools, resolved).flatMap((group) => group.choices.map(
        (choice): [string, string] => [toolKey({ serverId: group.id, name: choice.name }), `${group.name}.${choice.name}`])));
      return [role, {
        skills: saving[role].skills.map((id) => skillNames.get(id)),
        tools: saving[role].tools.map((tool) => toolNames.get(toolKey(tool))),
      }];
    }));
  }

  // Reads every page of a store's list.
  async function readAll<T>(url: string): Promise<T[]> {
    const items: T[] = [];
    let next = url;
    while (next) {
      const page = await readStore<{ items: T[]; nextCursor: string | null }>(next, lifetime.signal);
      items.push(...page.items);
      next = page.nextCursor === null ? '' : `${url}?${new URLSearchParams({ cursor: page.nextCursor })}`;
    }
    return items;
  }

  // The stored defaults, what they resolve to, and the skills and servers to choose from. Only active ones are listed.
  async function load() {
    const [loadouts, resolution, skillRows, details] = await Promise.all([
      readStore<DefaultLoadouts>(loadoutsUrl, lifetime.signal),
      readStore<LoadoutPreview>(previewUrl, lifetime.signal),
      readAll<SkillRow>('/api/settings/skills'),
      readAll<McpServerRow>('/api/settings/mcp-servers').then((rows) => Promise.all(rows.map((row) =>
        readStore<McpServerDetail>(`/api/settings/mcp-servers/${encodeURIComponent(row.id)}`, lifetime.signal)))),
    ]);
    skills = skillRows;
    servers = details.map(serverOf);
    preview = resolution;
    stored = loadouts;
    chosen = structuredClone(loadouts.roles);
  }

  // A failed read stays inside this section, so the rest of the settings keep working.
  async function open() {
    busy = true;
    failed = false;
    try {
      await load();
    } catch {
      failed = true;
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void open();
    return () => lifetime.abort();
  });

  async function perform(action: () => Promise<void>, saving = false) {
    if (busy) return;
    busy = true;
    status = '';
    alert = '';
    fields = [];
    try {
      await action();
    } catch (error) {
      if (lifetime.signal.aborted) return;
      const message = explanations[problemCode(error) ?? ''] ?? fallback;
      alert = message;
      fields = problemFields(error).map((field) => fieldMessage(field, { roles: sent }));
      if (saving) {
        console.error('Settings save failed', error);
        shell.notifyToast({ kind: 'error', message });
      }
    } finally {
      busy = false;
    }
  }

  function setSkill(role: Role, id: string, on: boolean) {
    const others = chosen![role].skills.filter((entry) => entry !== id);
    chosen![role].skills = on ? [...others, id] : others;
  }

  function setTool(role: Role, tool: Tool, on: boolean) {
    const others = chosen![role].tools.filter((entry) => !sameTool(entry, tool));
    chosen![role].tools = on ? [...others, tool] : others;
  }

  function save(event: SubmitEvent) {
    event.preventDefault();
    const body: DefaultLoadouts = { version: stored!.version, roles: $state.snapshot(chosen!) };
    sent = namesOf(body.roles, stored!.roles, preview!);
    void perform(async () => {
      let saved: DefaultLoadouts;
      try {
        saved = (await sendStore<DefaultLoadouts>(loadoutsUrl, 'PUT', body, lifetime.signal))!;
      } catch (error) {
        // Defaults saved elsewhere replace the ones on the page, for the requester to review before saving again.
        if (problemCode(error) === 'SETTINGS_CHANGED') {
          try { await load(); }
          catch (recoveryError) { console.error('Could not reload changed default loadouts', recoveryError); }
        }
        throw error;
      }
      stored = saved;
      chosen = structuredClone(saved.roles);
      status = 'Saved your default loadouts.';
      shell.notifyToast({ kind: 'success', message: 'Settings saved.' });
      try {
        preview = await readStore<LoadoutPreview>(previewUrl, lifetime.signal);
      } catch (error) {
        console.error('Could not refresh saved default loadouts preview', error);
      }
    }, true);
  }

  function showPreview() {
    void perform(async () => {
      preview = await readStore<LoadoutPreview>(previewUrl, lifetime.signal);
      previewing = true;
    });
  }
</script>

<section class="loadouts" aria-labelledby={`${uid}-heading`}>
  <h2 id={`${uid}-heading`}>Default loadouts</h2>
  <p>The skills and tools each role starts with in a BYOC run.</p>
  {#if failed}
    <div class="notice" role="alert"><p>Default loadouts couldn't be loaded. Check your session, then try again.</p></div>
    <div class="controls"><button type="button" onclick={() => void open()}>Retry</button></div>
  {:else if stored && preview && chosen}
    {@const held = stored.roles}
    {@const resolution = preview}
    {@const selection = chosen}
    {#if status}<p class="notice" role="status">{status}</p>{/if}
    {#if alert}
      <div class="notice" role="alert">
        <p>{alert}</p>
        {#if fields.length}<ul>{#each fields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
      </div>
    {/if}
    <form onsubmit={save}>
      {#each roles as { role, label } (role)}
        {@const resolved = resolution.roles[role]}
        {@const count = selection[role].tools.length}
        <fieldset class="role" disabled={busy}>
          <legend>{label}</legend>
          <fieldset class="part">
            <legend>Skills</legend>
            {#each skillChoices(resolved) as choice, index (choice.id)}
              {@const noteId = `${uid}-${role}-skill-${index}`}
              <div class="choice">
                <label>
                  <input type="checkbox" checked={selection[role].skills.includes(choice.id)} aria-describedby={choice.note ? noteId : undefined}
                    onchange={(event) => setSkill(role, choice.id, event.currentTarget.checked)} />
                  <span class="name">{choice.name}</span>
                  {#if choice.version !== null}<span class="chip">{`v${choice.version}`}</span>{/if}
                  {#if choice.builtIn}<span class="chip">built-in</span>{/if}
                  {#if choice.hidden > 0}<span class="chip flag">{hiddenCharactersLabel(choice.hidden)}</span>{/if}
                </label>
                {#if choice.note}<span class="note" id={noteId}>{choice.note}</span>{/if}
              </div>
            {:else}
              <p class="muted">No skills to choose from.</p>
            {/each}
          </fieldset>
          <fieldset class="part">
            <legend>Tools</legend>
            <p class="count">{count === 1 ? '1 tool' : `${count} tools`}</p>
            {#if count > toolWarningThreshold}
              <p class="warning">Agents choose worse among many tools. Keep each role under 25.</p>
            {/if}
            {#each toolGroups(role, held[role].tools, resolved) as group, g (group.id)}
              <fieldset class="server">
                <legend>{group.name}</legend>
                {#each group.choices as choice, c (choice.name)}
                  {@const tool = { serverId: group.id, name: choice.name }}
                  {@const noteId = `${uid}-${role}-tool-${g}-${c}`}
                  <div class="choice">
                    <label>
                      <input type="checkbox" checked={selection[role].tools.some((entry) => sameTool(entry, tool))} disabled={choice.disabled}
                        aria-describedby={choice.note ? noteId : undefined}
                        onchange={(event) => setTool(role, tool, event.currentTarget.checked)} />
                      <code>{choice.name}</code>
                      <span class="chip">{choice.source}</span>
                      {#if choice.required}<span class="chip">Required</span>{/if}
                      {#if choice.hidden > 0}<span class="chip flag">{hiddenCharactersLabel(choice.hidden)}</span>{/if}
                    </label>
                    {#if choice.note}<span class="note" id={noteId}>{choice.note}</span>{/if}
                  </div>
                {/each}
              </fieldset>
            {:else}
              <p class="muted">No tools to choose from.</p>
            {/each}
          </fieldset>
        </fieldset>
      {/each}
      <div class="controls">
        <button class="primary" type="submit" disabled={busy}>Save default loadouts</button>
        <button type="button" disabled={busy} onclick={showPreview}>Preview resolved loadouts</button>
      </div>
    </form>
    {#if previewing}
      <section class="preview" aria-labelledby={`${uid}-preview`}>
        <h3 id={`${uid}-preview`}>Resolved loadouts</h3>
        <p class="muted">What a BYOC run starting now would get from your saved defaults.</p>
        {#each roles as { role, label } (role)}
          {@const resolved = resolution.roles[role]}
          <div class="resolved">
            <div class="row-head">
              <h4>{label}</h4>
              <span class="chip" class:flag={!resolved.ready}>{resolved.ready ? 'Ready' : 'Blocked'}</span>
            </div>
            {#if resolved.problems.length > 0}
              <ul class="problems">{#each resolved.problems as problem, index (index)}<li>{sentence(problem)}</li>{/each}</ul>
            {/if}
            <dl>
              <dt>Skills</dt>
              <dd>
                {#each resolved.skills as skill (skill.skillId)}
                  <span>
                    <code>{skill.name}</code>
                    {#if skill.version !== null}{`v${skill.version}`}{/if}
                    {#if skill.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(skill.hiddenCharacters)}</span>{/if}
                  </span>
                {:else}None{/each}
              </dd>
              <dt>Tools</dt>
              <dd>
                {#each resolved.tools as tool, index (index)}
                  {@const server = tool.serverVersion === null ? tool.serverName : `${tool.serverName} v${tool.serverVersion}`}
                  <span>{`${server} · `}<code>{tool.name}</code>{` · ${sourceLabels[tool.source]}`}</span>
                {:else}None{/each}
              </dd>
              <dt>Secrets</dt>
              <dd>
                {#each resolved.secrets as secret, index (index)}
                  <span><code>{`${secret.serverName}.${secret.name}`}</code>{` ${secretLabels[secret.state]}`}</span>
                {:else}None{/each}
              </dd>
            </dl>
          </div>
        {/each}
      </section>
    {/if}
  {:else}
    <p class="muted" role="status">Loading default loadouts…</p>
  {/if}
</section>

<style>
  .loadouts { padding: 1rem 1.25rem; border-top: 1px solid var(--line); }
  h2 { margin: 0 0 .4rem; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .loadouts > p { margin: .25rem 0 .65rem; max-inline-size: 68ch; }
  .notice { margin-block-end: .65rem; border: 1px solid var(--line); border-radius: var(--radius); }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  form { display: grid; gap: .75rem; }
  fieldset { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
  legend { padding: 0; }
  .role { padding: .55rem .9rem .8rem; border: 1px solid var(--line); border-radius: var(--radius); }
  .role > legend { padding-inline: .35rem; font-weight: 700; }
  .part { display: grid; gap: .25rem; margin-block-start: .5rem; }
  .part > legend { margin-block-end: .2rem; color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .server { display: grid; gap: .1rem; margin-block-start: .2rem; }
  .server > legend { font: var(--text-body)/1.5 var(--mono); font-weight: 650; }
  .choice { display: flex; flex-wrap: wrap; align-items: center; gap: .15rem .6rem; }
  .choice label { display: inline-flex; flex-wrap: wrap; align-items: center; gap: .35rem; }
  .choice label:has(input:enabled) { cursor: pointer; }
  .choice input { min-height: auto; margin: 0; }
  .name, code { font-family: var(--mono); }
  .note { color: var(--question); font-size: var(--text-label); }
  .count { margin: 0; color: var(--muted); font-size: var(--text-label); }
  .warning { margin: 0; padding: .35rem .6rem; border: 1px solid var(--question); border-radius: var(--radius); color: var(--question); background: var(--question-surface); }
  .flag { border-color: var(--question); color: var(--question); background: var(--question-surface); }
  .controls { display: flex; flex-wrap: wrap; gap: .5rem; }
  .preview { margin-block-start: 1rem; padding-block-start: .75rem; border-top: 1px solid var(--line); }
  h3 { margin: 0; font-size: var(--text-roomy); }
  .preview > p { margin: .2rem 0 .5rem; }
  .resolved { padding-block: .55rem; border-top: 1px solid var(--line); }
  .row-head { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  h4 { margin: 0; font-size: var(--text-body); }
  .problems { margin: .35rem 0 0; padding-inline-start: 1.2rem; color: var(--danger); }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .25rem 1rem; margin: .4rem 0 0; }
  dt { color: var(--muted); font-weight: 600; }
  dd { display: grid; justify-items: start; gap: .15rem; margin: 0; }
  @media (max-width: 480px) { .loadouts { padding-inline: .85rem; } .role { padding-inline: .6rem; } }
</style>
