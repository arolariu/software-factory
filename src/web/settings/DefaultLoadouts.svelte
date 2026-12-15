<script module lang="ts">
  import type { DefaultLoadouts } from '../../shared/api/capability-schemas.js';

  export type LoadoutRole = keyof DefaultLoadouts['roles'];

  export interface RoleLoadoutSummary {
    skills: number;
    tools: number;
    ready: boolean;
  }

  export interface LoadoutsSummary {
    ready: boolean;
    blockedCount: number;
    skillCount: number;
    serverCount: number;
    totalTools: number;
    roles: Record<LoadoutRole, RoleLoadoutSummary>;
  }
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import type {
    LoadoutPreview, McpServerDetail, McpServerRow, RoleLoadout, RolePreview, SkillRow,
  } from '../../shared/api/capability-schemas.js';
  import type { PluginRow } from '../../shared/api/plugin-schemas.js';
  import { toolWarningThreshold } from '../../shared/loadout-limits.js';
  import { problemCode, problemFields } from '../portal-read.js';
  import { useShell } from '../shell/context.js';
  import { trackAction } from '../telemetry/actions.js';
  import { logUiEvent } from '../telemetry/logger.js';
  import { fieldMessage, hiddenCharactersLabel, type LoadoutNames, readStore, sendStore } from './capability-client.js';

  let {
    activeRole = $bindable<LoadoutRole>('planner'),
    showRoleSwitcher = true,
    onSummary,
  }: {
    activeRole?: LoadoutRole;
    showRoleSwitcher?: boolean;
    onSummary?: (summary: LoadoutsSummary) => void;
  } = $props();

  type Role = LoadoutRole;
  type Tool = RoleLoadout['tools'][number];
  type Problem = RolePreview['problems'][number];
  type Source = RolePreview['tools'][number]['source'];
  type Subject = 'skill' | 'plugin' | 'server' | 'tool' | 'secret';
  interface Offer { name: string; source: 'listed' | 'declared'; hiddenCharacters: number; roles: readonly Role[] | undefined }
  // An active server's tools, with the reason none of them can be added now, if there is one, and the tools its pending listing
  // changes or removes.
  interface Server { id: string; name: string; reason: string | undefined; underReview: readonly string[]; offers: Offer[] }
  interface SkillChoice { id: string; name: string; version: number | null; builtIn: boolean; hidden: number; note: string }
  interface PluginChoice { id: string; name: string; version: number | null; hidden: number; note: string }
  interface ToolChoice { name: string; source: Source; hidden: number; required: boolean; disabled: boolean; note: string }
  interface ToolGroup { id: string; name: string; choices: ToolChoice[] }

  const roles: readonly { role: Role; label: string }[] = [
    { role: 'planner', label: 'Planner' }, { role: 'implementer', label: 'Implementer' }, { role: 'reviewer', label: 'Reviewer' },
  ];
  const meterSegments = Array.from({ length: toolWarningThreshold }, (_, index) => index);
  const loadoutsUrl = '/api/copilot/default-loadouts';
  const previewUrl = `${loadoutsUrl}/preview`;
  // Each problem is about a skill or a server by its name, a tool as server.tool, or a secret as server.NAME.
  const problemTexts: Record<Problem['code'], { about: Subject; sentence: (subject: string) => string }> = {
    SKILL_ARCHIVED: { about: 'skill', sentence: (skill) => `Skill ${skill} is archived.` },
    SKILL_MISSING: { about: 'skill', sentence: (skill) => `Skill ${skill} no longer exists.` },
    PLUGIN_ARCHIVED: { about: 'plugin', sentence: (plugin) => `Plugin ${plugin} is archived.` },
    PLUGIN_MISSING: { about: 'plugin', sentence: (plugin) => `Plugin ${plugin} no longer exists.` },
    SERVER_ARCHIVED: { about: 'server', sentence: (server) => `Server ${server} is archived.` },
    SECRET_UNSET: { about: 'secret', sentence: (secret) => `Secret ${secret} isn't set.` },
    SECRET_UNCONFIRMED: { about: 'secret', sentence: (secret) => `Secret ${secret} must be confirmed for the server's new address.` },
    TOOL_MISSING: { about: 'tool', sentence: (tool) => `Tool ${tool} is no longer offered.` },
    LISTING_NEEDED: { about: 'server', sentence: (server) => `Server ${server} needs its tools listed and accepted.` },
    LOCAL_MCP_UNSUPPORTED: { about: 'server', sentence: (server) => `Local MCP server ${server} is not supported on BYOC.` },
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
  let plugins = $state<PluginRow[]>([]);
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

  $effect(() => {
    if (!chosen || !preview || !onSummary) return;
    const roleSummary = (role: Role): RoleLoadoutSummary => ({
      skills: chosen![role].skills.length,
      tools: chosen![role].tools.length,
      ready: preview!.roles[role].ready,
    });
    const planner = roleSummary('planner');
    const implementer = roleSummary('implementer');
    const reviewer = roleSummary('reviewer');
    const blockedCount = [planner, implementer, reviewer].filter((entry) => !entry.ready).length;
    onSummary({
      ready: blockedCount === 0,
      blockedCount,
      skillCount: skills.length,
      serverCount: servers.length,
      totalTools: planner.tools + implementer.tools + reviewer.tools,
      roles: { planner, implementer, reviewer },
    });
  });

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

  // Every active plugin, then each plugin the role holds that isn't active anymore, as the preview resolved it.
  function pluginChoices(resolved: RolePreview): PluginChoice[] {
    const active = plugins.map((plugin): PluginChoice => ({
      id: plugin.id, name: plugin.name, version: plugin.latestVersion, hidden: plugin.hiddenCharacters, note: '',
    }));
    const kept = (resolved.plugins ?? [])
      .filter((plugin) => !plugins.some((entry) => entry.id === plugin.pluginId))
      .map((plugin): PluginChoice => ({
        id: plugin.pluginId, name: plugin.name, version: plugin.version, hidden: plugin.hiddenCharacters,
        note: problemsWith(resolved, { plugin: plugin.name }),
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
        const isHeld = held.some((entry) => sameTool(entry, tool));
        const blocked = reason !== '' && !isHeld;
        const heldProblem = isHeld ? problemsWith(resolved, { server: server.name, tool: `${server.name}.${offer.name}` }) : '';
        return {
          name: offer.name, source: offer.source, hidden: offer.hiddenCharacters, required, disabled: required || blocked,
          note: blocked ? reason : heldProblem,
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
      const pluginNames = new Map(pluginChoices(resolved).map((choice): [string, string] => [choice.id, choice.name]));
      const toolNames = new Map(toolGroups(role, held[role].tools, resolved).flatMap((group) => group.choices.map(
        (choice): [string, string] => [toolKey({ serverId: group.id, name: choice.name }), `${group.name}.${choice.name}`])));
      return [role, {
        skills: saving[role].skills.map((id) => skillNames.get(id)),
        plugins: (saving[role].plugins ?? []).map((id) => pluginNames.get(id)),
        tools: saving[role].tools.map((tool) => toolNames.get(toolKey(tool))),
      }];
    }));
  }

  function normalizeRoles(raw: DefaultLoadouts['roles']): DefaultLoadouts['roles'] {
    return {
      planner: { skills: [...raw.planner.skills], plugins: [...(raw.planner.plugins ?? [])], tools: structuredClone(raw.planner.tools) },
      implementer: { skills: [...raw.implementer.skills], plugins: [...(raw.implementer.plugins ?? [])], tools: structuredClone(raw.implementer.tools) },
      reviewer: { skills: [...raw.reviewer.skills], plugins: [...(raw.reviewer.plugins ?? [])], tools: structuredClone(raw.reviewer.tools) },
    };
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

  // The stored defaults, what they resolve to, and the skills, plugins, and servers to choose from. Only active ones are listed.
  async function load() {
    const [loadouts, resolution, skillRows, pluginRows, details] = await Promise.all([
      readStore<DefaultLoadouts>(loadoutsUrl, lifetime.signal),
      readStore<LoadoutPreview>(previewUrl, lifetime.signal),
      readAll<SkillRow>('/api/settings/skills'),
      readAll<PluginRow>('/api/settings/plugins'),
      readAll<McpServerRow>('/api/settings/mcp-servers').then((rows) => Promise.all(rows.map((row) =>
        readStore<McpServerDetail>(`/api/settings/mcp-servers/${encodeURIComponent(row.id)}`, lifetime.signal)))),
    ]);
    if (!loadouts?.roles?.planner || !resolution?.roles?.planner) {
      throw new Error('Invalid default loadouts response.');
    }
    skills = skillRows;
    plugins = pluginRows;
    servers = details.map(serverOf);
    preview = resolution;
    stored = loadouts;
    chosen = normalizeRoles(loadouts.roles);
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
        logUiEvent('error', 'UI_SETTINGS_SAVE_FAILED', { 'ui.component': 'DefaultLoadouts' }, error);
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

  function setPlugin(role: Role, id: string, on: boolean) {
    const others = (chosen![role].plugins ?? []).filter((entry) => entry !== id);
    chosen![role].plugins = on ? [...others, id] : others;
  }

  function setTool(role: Role, tool: Tool, on: boolean) {
    const others = chosen![role].tools.filter((entry) => !sameTool(entry, tool));
    chosen![role].tools = on ? [...others, tool] : others;
  }

  function save(event: SubmitEvent) {
    event.preventDefault();
    const body: DefaultLoadouts = { version: stored!.version, roles: $state.snapshot(chosen!) };
    sent = namesOf(body.roles, stored!.roles, preview!);
    void perform(() => trackAction('ui.action.capability.loadouts_save', {
      'ui.component': 'DefaultLoadouts', 'capability.kind': 'loadout', 'capability.action': 'save',
    }, async (ctx) => {
      let saved: DefaultLoadouts;
      try {
        saved = (await sendStore<DefaultLoadouts>(loadoutsUrl, 'PUT', body, lifetime.signal, ctx))!;
      } catch (error) {
        // Defaults saved elsewhere replace the ones on the page, for the requester to review before saving again.
        if (problemCode(error) === 'SETTINGS_CHANGED') {
          try { await load(); }
          catch (recoveryError) { logUiEvent('error', 'UI_LOADOUTS_RELOAD_FAILED', { 'ui.component': 'DefaultLoadouts' }, recoveryError); }
        }
        throw error;
      }
      stored = saved;
      chosen = normalizeRoles(saved.roles);
      status = 'Saved your default loadouts.';
      shell.notifyToast({ kind: 'success', message: 'Settings saved.' });
      try {
        preview = await readStore<LoadoutPreview>(previewUrl, lifetime.signal, ctx);
      } catch (error) {
        logUiEvent('error', 'UI_LOADOUTS_PREVIEW_REFRESH_FAILED', { 'ui.component': 'DefaultLoadouts' }, error);
      }
    }), true);
  }

  function showPreview() {
    void perform(() => trackAction('ui.action.capability.loadouts_preview', {
      'ui.component': 'DefaultLoadouts', 'capability.kind': 'loadout', 'capability.action': 'preview',
    }, async () => {
      preview = await readStore<LoadoutPreview>(previewUrl, lifetime.signal);
      previewing = true;
    }));
  }
</script>

<section class="loadouts" aria-labelledby={`${uid}-heading`}>
  <div class="section-head">
    <div>
      <h2 id={`${uid}-heading`}>Default loadouts</h2>
      <p class="muted intro">The skills, plugins, and tools each role starts with in a BYOC run.</p>
    </div>
    {#if showRoleSwitcher && stored && preview && chosen}
      <div class="role-tabs" role="group" aria-label="BYOC role loadouts">
        {#each roles as { role, label } (role)}
          {@const count = chosen[role].tools.length}
          {@const ready = preview.roles[role].ready}
          <button
            type="button"
            class="role-tab"
            class:selected={activeRole === role}
            aria-pressed={activeRole === role}
            onclick={() => { activeRole = role; }}
          >
            <span class="role-dot" class:blocked={!ready} aria-hidden="true"></span>
            <span>{label}</span>
            <span class="role-count" data-numeric>{count}/{toolWarningThreshold}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>

  {#if failed}
    <div class="notice" role="alert"><p>Default loadouts couldn't be loaded. Check your session, then try again.</p></div>
    <div class="controls"><button type="button" onclick={() => void open()}>Retry</button></div>
  {:else if stored && preview && chosen}
    {@const held = stored.roles}
    {@const resolution = preview}
    {@const selection = chosen}
    {@const blockedRoles = roles.filter(({ role }) => !resolution.roles[role].ready).length}
    {@const unsetSecrets = roles.reduce((sum, { role }) =>
      sum + (resolution.roles[role].secrets ?? []).filter((secret) => secret.state !== 'set').length, 0)}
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
        {@const overBudget = count > toolWarningThreshold}
        {@const skillOptions = skillChoices(resolved)}
        {@const pluginOptions = pluginChoices(resolved)}
        <fieldset class="role" disabled={busy} hidden={activeRole !== role}>
          <legend>{label}</legend>

          <div class="meter" class:over={overBudget}>
            <span class="meter-label">Tool count</span>
            <div class="segments" aria-hidden="true">
              {#each meterSegments as segment (segment)}
                <span class="segment" class:filled={segment < count} class:over={overBudget && segment < count}></span>
              {/each}
            </div>
            <p class="count" data-numeric>{count === 1 ? '1 tool' : `${count} tools`}</p>
            <span class="threshold muted" data-numeric>Warn above {toolWarningThreshold}</span>
          </div>

          {#if overBudget}
            <p class="warning">Consider reducing this role to {toolWarningThreshold} tools or fewer, including required tools.</p>
          {/if}

          <div class="matrix">
            <fieldset class="part matrix-row">
              <legend>Skills</legend>
              <div class="rack">
                {#each skillOptions as choice, index (choice.id)}
                  {@const noteId = `${uid}-${role}-skill-${index}`}
                  {@const checked = selection[role].skills.includes(choice.id)}
                  <div class="choice">
                    <label class="cartridge" class:checked class:flagged={choice.hidden > 0 || !!choice.note}>
                      <input type="checkbox" {checked} aria-describedby={choice.note ? noteId : undefined}
                        onchange={(event) => setSkill(role, choice.id, event.currentTarget.checked)} />
                      <span class="name">{choice.name}</span>
                      {#if choice.version !== null}<span class="chip">{`v${choice.version}`}</span>{/if}
                      {#if choice.builtIn}<span class="chip">built-in</span>{/if}
                      {#if choice.hidden > 0}<span class="chip flag">{hiddenCharactersLabel(choice.hidden)}</span>{/if}
                    </label>
                    {#if choice.note}<span class="note" id={noteId}>{choice.note}</span>{/if}
                  </div>
                {:else}
                  <p class="muted empty">No skills to choose from.</p>
                {/each}
              </div>
            </fieldset>

            <fieldset class="part matrix-row">
              <legend>Plugins</legend>
              <div class="rack">
                {#each pluginOptions as choice, index (choice.id)}
                  {@const noteId = `${uid}-${role}-plugin-${index}`}
                  {@const checked = (selection[role].plugins ?? []).includes(choice.id)}
                  <div class="choice">
                    <label class="cartridge" class:checked class:flagged={choice.hidden > 0 || !!choice.note}>
                      <input type="checkbox" {checked} aria-describedby={choice.note ? noteId : undefined}
                        onchange={(event) => setPlugin(role, choice.id, event.currentTarget.checked)} />
                      <span class="name">{choice.name}</span>
                      {#if choice.version !== null}<span class="chip">{`v${choice.version}`}</span>{/if}
                      {#if choice.hidden > 0}<span class="chip flag">{hiddenCharactersLabel(choice.hidden)}</span>{/if}
                    </label>
                    {#if choice.note}<span class="note" id={noteId}>{choice.note}</span>{/if}
                  </div>
                {:else}
                  <p class="muted empty">No plugins to choose from.</p>
                {/each}
              </div>
            </fieldset>

            <fieldset class="part tools-part">
              <legend>Tools</legend>
              <div class="server-list">
                {#each toolGroups(role, held[role].tools, resolved) as group, g (group.id)}
                  <fieldset class="server matrix-row">
                    <legend>{group.name}</legend>
                    <div class="rack">
                      {#each group.choices as choice, c (choice.name)}
                        {@const tool = { serverId: group.id, name: choice.name }}
                        {@const noteId = `${uid}-${role}-tool-${g}-${c}`}
                        {@const checked = selection[role].tools.some((entry) => sameTool(entry, tool))}
                        <div class="choice">
                          <label class="cartridge" class:checked class:required={choice.required} class:locked={choice.disabled && !choice.required}
                            class:flagged={choice.hidden > 0 || !!choice.note}>
                            <input type="checkbox" {checked} disabled={choice.disabled}
                              aria-describedby={choice.note ? noteId : undefined}
                              onchange={(event) => setTool(role, tool, event.currentTarget.checked)} />
                            {#if choice.required}
                              <svg class="lock-icon" viewBox="0 0 24 24" aria-hidden="true">
                                <rect x="5" y="11" width="14" height="10" rx="2" />
                                <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                              </svg>
                            {/if}
                            <code>{choice.name}</code>
                            <span class="chip">{choice.source}</span>
                            {#if choice.required}<span class="chip">Required</span>{/if}
                            {#if choice.hidden > 0}<span class="chip flag">{hiddenCharactersLabel(choice.hidden)}</span>{/if}
                          </label>
                          {#if choice.note}<span class="note" id={noteId}>{choice.note}</span>{/if}
                        </div>
                      {/each}
                    </div>
                  </fieldset>
                {:else}
                  <p class="muted empty">No tools to choose from.</p>
                {/each}
              </div>
            </fieldset>
          </div>
        </fieldset>
      {/each}

      <div class="action-bar">
        <div class="controls">
          <button class="primary" type="submit" disabled={busy}>Save default loadouts</button>
          <button type="button" disabled={busy} onclick={showPreview}>Preview resolved loadouts</button>
        </div>
        <div class="readiness-strip">
          {#each roles as { role, label } (role)}
            {@const ready = resolution.roles[role].ready}
            <span class="ready-summary">
              <span>{label}</span>
              <span class="status" data-family={ready ? 'ready' : 'action'}>{ready ? 'Ready' : 'Blocked'}</span>
            </span>
          {/each}
          <span class="muted summary-meta" data-numeric>
            {blockedRoles === 0 && unsetSecrets === 0
              ? 'All roles ready'
              : `${blockedRoles} blocked · ${unsetSecrets} secrets need attention`}
          </span>
        </div>
      </div>
    </form>

    {#if previewing}
      <section class="preview" aria-labelledby={`${uid}-preview`}>
        <div class="preview-head">
          <h3 id={`${uid}-preview`}>Resolved loadouts</h3>
          <p class="muted">What a BYOC run starting now receives from your saved defaults (pinned versions, remote HTTPS MCP tools, and secret status; local stdio MCP stays blocked pending OS-sandbox proof).</p>
        </div>
        <div class="resolved-list">
          {#each roles as { role, label } (role)}
            {@const resolved = resolution.roles[role]}
            <div class="resolved">
              <div class="row-head">
                <h4>{label}</h4>
                <span class="status" data-family={resolved.ready ? 'ready' : 'action'}>{resolved.ready ? 'Ready' : 'Blocked'}</span>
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
                <dt>Plugins</dt>
                <dd>
                  {#each resolved.plugins ?? [] as plugin (plugin.pluginId)}
                    <span>
                      <code>{plugin.name}</code>
                      {#if plugin.version !== null}{`v${plugin.version}`}{/if}
                      {#if plugin.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(plugin.hiddenCharacters)}</span>{/if}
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
        </div>
      </section>
    {/if}
  {:else}
    <p class="muted" role="status">Loading default loadouts…</p>
  {/if}
</section>

<style>
  .loadouts { display: grid; gap: var(--space-3); min-inline-size: 0; }
  .section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-4); }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.35; }
  .intro { margin: 2px 0 0; font-size: var(--text-label); }
  .role-tabs { display: flex; flex-wrap: wrap; gap: var(--space-1); }
  .role-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
    padding: 2px 9px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 600;
    transition: border-color var(--motion), background-color var(--motion);
  }
  .role-tab:hover { border-color: var(--stroke); background: var(--quiet); }
  .role-tab.selected { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .role-dot { inline-size: 7px; block-size: 7px; border-radius: 99px; background: var(--green-mark); flex: none; }
  .role-dot.blocked { background: var(--stroke); }
  .role-count { font-family: var(--mono); font-size: var(--text-label); color: var(--muted); }
  .notice { margin: 0; border: 1px solid var(--line); border-radius: var(--radius); }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  form { display: grid; gap: var(--space-3); min-inline-size: 0; }
  fieldset { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
  legend { padding: 0; }
  .role {
    display: grid;
    gap: var(--space-2);
    padding: 0;
    border: 0;
    background: transparent;
  }
  .role[hidden] { display: none; }
  .role > legend {
    display: block;
    inline-size: 100%;
    padding: 6px 0 4px;
    border-top: 1px solid var(--line);
    font-size: var(--text-body);
    font-weight: 700;
    color: var(--ink);
  }
  .meter {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-3);
    padding: 6px 10px;
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    background: var(--canvas);
  }
  .meter.over { border-color: var(--danger); background: var(--danger-surface); }
  .meter-label { font-size: var(--text-label); font-weight: 700; color: var(--ink); }
  .segments {
    flex: 1 1 12rem;
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
    gap: 2px;
    block-size: 8px;
    border-radius: var(--radius);
    overflow: hidden;
  }
  .segment { background: var(--quiet); border: 1px solid color-mix(in srgb, var(--line) 75%, transparent); }
  .segment.filled { background: var(--action); border-color: var(--action); }
  .segment.over { background: var(--danger); border-color: var(--danger); }
  .count { margin: 0; font-family: var(--mono); font-size: var(--text-label); font-weight: 700; color: var(--ink); }
  .threshold { font-family: var(--mono); font-size: var(--text-label); }
  .warning {
    margin: 0;
    padding: 6px 10px;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    color: var(--danger);
    background: var(--danger-surface);
    font-size: var(--text-label);
    font-weight: 600;
  }
  .matrix {
    display: grid;
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }
  .matrix-row {
    display: grid;
    grid-template-columns: minmax(110px, 148px) minmax(0, 1fr);
    align-items: start;
    gap: var(--space-2) var(--space-4);
    padding: var(--space-3) 2px;
    border-top: 1px solid var(--line);
  }
  .matrix > .matrix-row:first-child { border-top: 0; }
  .part > legend {
    float: left;
    font-size: var(--text-label);
    font-weight: 700;
    color: var(--ink);
  }
  .tools-part { display: block; border-top: 1px solid var(--line); }
  .tools-part > legend {
    float: none;
    display: block;
    inline-size: 100%;
    padding: 5px 8px;
    background: var(--quiet);
    border-bottom: 1px solid var(--line);
    font-size: var(--text-label);
    font-weight: 700;
    color: var(--muted);
  }
  .server-list { display: grid; }
  .server-list > .matrix-row:first-child { border-top: 0; }
  .server > legend {
    float: left;
    font: var(--text-label)/1.4 var(--mono);
    font-weight: 700;
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  .rack { display: flex; flex-wrap: wrap; gap: 6px; min-inline-size: 0; }
  .choice { display: inline-flex; flex-direction: column; gap: 2px; max-inline-size: 100%; }
  .cartridge {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    padding: 4px 8px;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    font-size: var(--text-label);
    transition: border-color var(--motion), background-color var(--motion);
  }
  .cartridge:has(input:enabled) { cursor: pointer; }
  .cartridge:has(input:enabled):hover { border-color: var(--action); background: var(--quiet); }
  .cartridge.checked { border-color: var(--action); background: var(--selection); }
  .cartridge.required { border-style: dashed; border-color: var(--line); background: var(--quiet); color: var(--muted); }
  .cartridge.locked { opacity: .65; border-style: dashed; background: var(--quiet); }
  .cartridge.flagged { border-color: var(--danger); }
  .cartridge input { inline-size: 14px; block-size: 14px; min-height: auto; margin: 0; accent-color: var(--action); }
  .lock-icon { inline-size: 12px; block-size: 12px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: none; }
  .name, code { font-family: var(--mono); font-size: var(--text-label); }
  .note { color: var(--danger); font-size: var(--text-label); padding-inline-start: 2px; }
  .empty { margin: 0; font-size: var(--text-label); }
  .flag { border-color: var(--danger); color: var(--danger); background: var(--danger-surface); }
  .action-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .controls { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .readiness-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3);
    font-size: var(--text-label);
  }
  .ready-summary {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--ink);
    font-weight: 600;
  }
  .summary-meta { font-size: var(--text-label); }
  .preview {
    display: grid;
    gap: var(--space-2);
    padding-block-start: var(--space-3);
    border-top: 1px solid var(--line);
  }
  .preview-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-2); }
  h3 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .preview-head p { margin: 0; font-size: var(--text-label); }
  .resolved-list { border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); background: var(--surface); }
  .resolved { padding: var(--space-3) 2px; border-top: 1px solid var(--line); }
  .resolved:first-child { border-top: 0; }
  .row-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  h4 { margin: 0; font-size: var(--text-body); font-weight: 700; }
  .problems { margin: .35rem 0 0; padding-inline-start: 1.2rem; color: var(--danger); font-size: var(--text-label); }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .25rem 1rem; margin: .4rem 0 0; font-size: var(--text-label); }
  dt { color: var(--muted); font-weight: 600; }
  dd { display: flex; flex-wrap: wrap; gap: 4px 10px; margin: 0; }
  @media (max-width: 640px) {
    .matrix-row { grid-template-columns: 1fr; }
    .part > legend, .server > legend { float: none; }
    dl { grid-template-columns: 1fr; gap: 2px; }
    dt { margin-top: 4px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .role-tab, .cartridge { transition: none; }
  }
</style>

