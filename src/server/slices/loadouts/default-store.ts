import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { TOOL_WARNING_THRESHOLD } from '../../../shared/slices/loadouts/constants.js';
import type {
  DefaultLoadouts,
  LoadoutPreview,
  RoleLoadout,
  RolePreview,
} from '../../../shared/slices/loadouts/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { CustomizationAuditSink } from '../../core/security/customization-audit.js';
import {
  builtInServer,
  requiredTools,
  type Role,
  type ServerSnapshot,
} from '../mcp-servers/module.js';
import type { LatestPluginVersion } from '../plugins/module.js';
import { createCustomizationAuditSink } from '../settings/module.js';
import type { LatestSkillVersion } from '../skills/module.js';
import { DEFAULT_ROLE_BUILT_IN_SKILLS, LOADOUT_ROLES } from './constants.js';

/** Narrow read-only port supplying latest standalone skill versions for loadout resolution. */
export interface LoadoutSkillsPort {
  latestVersions(): ReadonlyMap<string, LatestSkillVersion>;
  needsSkillRepair(selected: ReadonlyMap<string, number>): ReadonlySet<string>;
}

/** Narrow read-only port supplying latest Agent Plugins 1.0 versions for loadout resolution. */
export interface LoadoutPluginsPort {
  latestVersions(): ReadonlyMap<string, LatestPluginVersion>;
  needsSkillRepair(selected: ReadonlyMap<string, number>): ReadonlySet<string>;
}

/** Narrow read-only port supplying MCP server snapshots for loadout resolution. */
export interface LoadoutServersPort {
  snapshot(): readonly ServerSnapshot[];
}

/** Optional dependencies injected into {@link createLoadoutStore}. */
export interface LoadoutStoreDeps {
  /** Optional clock override returning epoch milliseconds. */
  readonly clock?: (() => number) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
}

type SkillVersions = ReadonlyMap<string, LatestSkillVersion>;
type PluginVersions = ReadonlyMap<string, LatestPluginVersion>;
type Roles = DefaultLoadouts['roles'];
type Repairs = { skills: ReadonlySet<string>; plugins: ReadonlySet<string> };
type ChosenTool = RoleLoadout['tools'][number];
type ResolvedTool = RolePreview['tools'][number];
type ResolvedPlugin = NonNullable<RolePreview['plugins']>[number];
type Problem = RolePreview['problems'][number];
type Report = (code: Problem['code'], subject: string) => void;
interface FieldError {
  field: string;
  code: string;
}

const perRole = <T>(make: (role: Role) => T): Record<Role, T> => ({
  planner: make('planner'),
  implementer: make('implementer'),
  reviewer: make('reviewer'),
});
const byName = (a: { name: string }, b: { name: string }) => Number(a.name > b.name) - Number(a.name < b.name);
const toolKey = ({ serverId, name }: ChosenTool) => JSON.stringify([serverId, name]);
const isFactory = (server: ServerSnapshot) =>
  server.origin === 'builtin' && server.name === builtInServer.name;
const refused = (field: string, code: string | undefined): FieldError[] =>
  code === undefined ? [] : [{ field, code }];

function initialRoles(skills: SkillVersions, servers: readonly ServerSnapshot[]): Roles {
  const factory = servers.find(isFactory);
  return perRole((role) => ({
    skills: [...skills.values()]
      .filter((skill) => skill.origin === 'builtin' && DEFAULT_ROLE_BUILT_IN_SKILLS[role].includes(skill.name as never))
      .sort(byName)
      .map((skill) => skill.id),
    plugins: [],
    tools:
      factory === undefined
        ? []
        : factory.declaredTools
            .filter((tool) => tool.roles?.includes(role))
            .sort(byName)
            .map(({ name }) => ({ serverId: factory.id, name })),
  }));
}

function selectedVersions(roles: Roles, key: 'skills' | 'plugins', catalog: SkillVersions | PluginVersions) {
  const selected = new Map<string, number>();
  for (const role of LOADOUT_ROLES) {
    for (const id of roles[role][key] ?? []) {
      const item = catalog.get(id);
      if (item) selected.set(id, item.version);
    }
  }
  return selected;
}

function skillRefusal(skills: SkillVersions, skillId: string, repairs: Repairs): string | undefined {
  const skill = skills.get(skillId);
  if (skill === undefined) return 'SKILL_UNKNOWN';
  if (skill.archived) return 'SKILL_ARCHIVED';
  return repairs.skills.has(skillId) ? 'SKILL_NEEDS_REPAIR' : undefined;
}

function pluginRefusal(plugins: PluginVersions, pluginId: string, repairs: Repairs): string | undefined {
  const plugin = plugins.get(pluginId);
  if (plugin === undefined) return 'PLUGIN_MISSING';
  if (plugin.archived) return 'PLUGIN_ARCHIVED';
  return repairs.plugins.has(pluginId) ? 'PLUGIN_SKILL_NEEDS_REPAIR' : undefined;
}

function toolRefusal(role: Role, server: ServerSnapshot | undefined, name: string): string | undefined {
  if (server === undefined) return 'SERVER_UNKNOWN';
  if (server.archived) return 'SERVER_ARCHIVED';
  if (server.incomplete) return 'SERVER_INCOMPLETE';
  if (server.listingNeeded) return 'LISTING_NEEDED';
  const declared = server.declaredTools.find((tool) => tool.name === name);
  if (declared === undefined && !server.acceptedTools?.some((tool) => tool.name === name)) {
    return 'TOOL_UNKNOWN';
  }
  if (declared?.roles !== undefined && !declared.roles.includes(role)) return 'TOOL_ROLE_MISMATCH';
  return server.toolsUnderReview.includes(name) ? 'TOOL_REVIEW_PENDING' : undefined;
}

function refusals(
  role: Role,
  input: RoleLoadout,
  stored: RoleLoadout,
  skills: SkillVersions,
  plugins: PluginVersions,
  servers: ReadonlyMap<string, ServerSnapshot>,
  repairs: Repairs,
): FieldError[] {
  const storedSkills = new Set(stored.skills);
  const storedPlugins = new Set(stored.plugins ?? []);
  const storedTools = new Set(stored.tools.map(toolKey));
  return [
    ...input.skills.flatMap((skillId, index) =>
      storedSkills.has(skillId)
        ? []
        : refused(`roles.${role}.skills[${index}]`, skillRefusal(skills, skillId, repairs)),
    ),
    ...(input.plugins ?? []).flatMap((pluginId, index) =>
      storedPlugins.has(pluginId)
        ? []
        : refused(`roles.${role}.plugins[${index}]`, pluginRefusal(plugins, pluginId, repairs)),
    ),
    ...input.tools.flatMap((tool, index) =>
      storedTools.has(toolKey(tool))
        ? []
        : refused(`roles.${role}.tools[${index}]`, toolRefusal(role, servers.get(tool.serverId), tool.name)),
    ),
  ];
}

function definitionOf(
  server: ServerSnapshot,
  name: string,
  report: Report,
): Pick<ResolvedTool, 'source' | 'definitionHash'> {
  const missing = { source: 'missing', definitionHash: null } as const;
  if (server.listingNeeded) {
    report('LISTING_NEEDED', server.name);
    return missing;
  }
  const listed = server.acceptedTools?.find((tool) => tool.name === name);
  if (listed !== undefined) return { source: 'listed', definitionHash: listed.definitionHash };
  if (server.declaredTools.some((tool) => tool.name === name)) {
    return { source: 'declared', definitionHash: null };
  }
  if (server.transport === 'http' && server.acceptedTools === null && server.declaredTools.length === 0) {
    report('LISTING_NEEDED', server.name);
  } else {
    report('TOOL_MISSING', `${server.name}.${name}`);
  }
  return missing;
}

/**
 * Resolves a role's selected skills, plugins, and MCP tools against current catalog snapshots,
 * failing closed with deduplicated blocking problem codes (`LOCAL_MCP_UNSUPPORTED`, `SECRET_UNSET`, etc.).
 */
export function resolveRole(
  role: Role,
  selection: RoleLoadout,
  skills: SkillVersions,
  servers: readonly ServerSnapshot[],
  plugins: PluginVersions = new Map(),
  repairs?: Repairs,
): RolePreview {
  const byId = new Map(servers.map((server) => [server.id, server]));
  const used = new Map<string, ServerSnapshot>();
  const problems = new Map<string, Problem>();
  const report: Report = (code, subject) => {
    problems.set(JSON.stringify([code, subject]), { code, subject });
  };

  const resolvedSkills = selection.skills.map((skillId): RolePreview['skills'][number] => {
    const skill = skills.get(skillId);
    if (skill === undefined) {
      report('SKILL_MISSING', skillId);
      return { skillId, name: skillId, version: null, contentHash: null, hiddenCharacters: 0 };
    }
    if (skill.archived) report('SKILL_ARCHIVED', skill.name);
    if (repairs?.skills.has(skillId)) report('SKILL_NEEDS_REPAIR', skill.name);
    return {
      skillId,
      name: skill.name,
      version: skill.version,
      contentHash: skill.contentHash,
      hiddenCharacters: skill.hiddenCharacters,
    };
  });

  const resolvedPlugins = (selection.plugins ?? []).map((pluginId): ResolvedPlugin => {
    const plugin = plugins.get(pluginId);
    if (plugin === undefined) {
      report('PLUGIN_MISSING', pluginId);
      return { pluginId, name: pluginId, version: null, treeHash: null, hiddenCharacters: 0 };
    }
    if (plugin.archived) report('PLUGIN_ARCHIVED', plugin.name);
    if (repairs?.plugins.has(pluginId)) report('PLUGIN_SKILL_NEEDS_REPAIR', plugin.name);
    return {
      pluginId,
      name: pluginId === plugin.id ? plugin.name : pluginId,
      version: plugin.version,
      treeHash: plugin.treeHash,
      hiddenCharacters: plugin.hiddenCharacters,
    };
  });

  const tools = selection.tools.map(({ serverId, name }): ResolvedTool => {
    const server = byId.get(serverId);
    if (server === undefined) {
      report('TOOL_MISSING', `${serverId}.${name}`);
      return {
        serverId,
        serverName: serverId,
        serverVersion: null,
        name,
        source: 'missing',
        definitionHash: null,
        required: false,
      };
    }
    used.set(serverId, server);
    if (server.archived) report('SERVER_ARCHIVED', server.name);
    if (server.transport === 'local') report('LOCAL_MCP_UNSUPPORTED', server.name);
    return {
      serverId,
      serverName: server.name,
      serverVersion: server.latestVersion,
      name,
      ...definitionOf(server, name, report),
      required: isFactory(server) && requiredTools[role].includes(name),
    };
  });

  const secrets = [...used.values()].flatMap((server) =>
    server.secrets.map(({ name, state }) => {
      if (state === 'unset') report('SECRET_UNSET', `${server.name}.${name}`);
      if (state === 'unconfirmed') report('SECRET_UNCONFIRMED', `${server.name}.${name}`);
      return { serverId: server.id, serverName: server.name, name, state };
    }),
  );

  return {
    ready: problems.size === 0,
    toolCount: tools.length,
    warnings: tools.length > TOOL_WARNING_THRESHOLD ? ['TOO_MANY_TOOLS'] : [],
    skills: resolvedSkills,
    plugins: resolvedPlugins,
    tools,
    secrets,
    problems: [...problems.values()],
  };
}

/**
 * Creates the per-requester `LoadoutStore` backing `default_loadout_settings`,
 * `default_loadout_skills`, `default_loadout_plugins`, and `default_loadout_tools`.
 */
export function createLoadoutStore(
  db: SQLite.Database,
  skills: LoadoutSkillsPort,
  servers: LoadoutServersPort,
  plugins: LoadoutPluginsPort,
  deps: LoadoutStoreDeps = {},
) {
  const { clock = Date.now } = deps;
  const audit = deps.audit ?? createCustomizationAuditSink(db);
  const settingsOf = db.prepare<[string], { version: number }>(
    'SELECT version FROM default_loadout_settings WHERE user_id = ?',
  );
  const skillRows = db.prepare<[string], { role: Role; skill_id: string }>(`SELECT d.role, d.skill_id FROM default_loadout_skills d
    JOIN skills s ON s.id = d.skill_id WHERE d.user_id = ? ORDER BY s.name`);
  const pluginRows = db.prepare<[string], { role: Role; plugin_id: string }>(`SELECT d.role, d.plugin_id FROM default_loadout_plugins d
    JOIN plugins p ON p.id = d.plugin_id WHERE d.user_id = ? ORDER BY p.name`);
  const toolRows = db.prepare<[string], { role: Role; server_id: string; tool: string }>(`SELECT d.role, d.server_id, d.tool
    FROM default_loadout_tools d JOIN mcp_servers s ON s.id = d.server_id WHERE d.user_id = ? ORDER BY s.name, d.tool`);
  const saveVersion = db.prepare<[string, number]>(`INSERT INTO default_loadout_settings (user_id, version) VALUES (?, ?)
    ON CONFLICT (user_id) DO UPDATE SET version = excluded.version`);
  const deleteSkills = db.prepare<[string]>('DELETE FROM default_loadout_skills WHERE user_id = ?');
  const deletePlugins = db.prepare<[string]>('DELETE FROM default_loadout_plugins WHERE user_id = ?');
  const deleteTools = db.prepare<[string]>('DELETE FROM default_loadout_tools WHERE user_id = ?');
  const insertSkill = db.prepare<[string, Role, string]>(
    'INSERT INTO default_loadout_skills (user_id, role, skill_id) VALUES (?, ?, ?)',
  );
  const insertPlugin = db.prepare<[string, Role, string]>(
    'INSERT INTO default_loadout_plugins (user_id, role, plugin_id) VALUES (?, ?, ?)',
  );
  const insertTool = db.prepare<[string, Role, string, string]>(
    'INSERT INTO default_loadout_tools (user_id, role, server_id, tool) VALUES (?, ?, ?, ?)',
  );

  function repairsFor(roles: Roles, versions: SkillVersions, pluginVersions: PluginVersions): Repairs {
    return {
      skills: skills.needsSkillRepair(selectedVersions(roles, 'skills', versions)),
      plugins: plugins.needsSkillRepair(selectedVersions(roles, 'plugins', pluginVersions)),
    };
  }

  function storedRoles(userId: string): Roles {
    const chosenSkills = skillRows.all(userId);
    const chosenPlugins = pluginRows.all(userId);
    const chosenTools = toolRows.all(userId);
    return perRole((role) => ({
      skills: chosenSkills.filter((row) => row.role === role).map((row) => row.skill_id),
      plugins: chosenPlugins.filter((row) => row.role === role).map((row) => row.plugin_id),
      tools: chosenTools
        .filter((row) => row.role === role)
        .map((row) => ({ serverId: row.server_id, name: row.tool })),
    }));
  }

  function loadoutsOf(userId: string, initial: () => Roles): DefaultLoadouts {
    const settings = settingsOf.get(userId);
    return settings === undefined
      ? { version: 0, roles: initial() }
      : { version: settings.version, roles: storedRoles(userId) };
  }

  return {
    read(requester: Requester): DefaultLoadouts {
      return loadoutsOf(requester.id, () => initialRoles(skills.latestVersions(), servers.snapshot()));
    },

    update(requester: Requester, input: DefaultLoadouts): DefaultLoadouts {
      return db
        .transaction(() => {
          const versions = skills.latestVersions();
          const pluginVersions = plugins.latestVersions();
          const snapshot = servers.snapshot();
          const current = loadoutsOf(requester.id, () => initialRoles(versions, snapshot));
          if (input.version !== current.version) throw new ApiFailure('SETTINGS_CHANGED');
          const repairs = repairsFor(input.roles, versions, pluginVersions);
          const byId = new Map(snapshot.map((server) => [server.id, server]));
          const invalid = LOADOUT_ROLES.flatMap((role) =>
            refusals(role, input.roles[role], current.roles[role], versions, pluginVersions, byId, repairs),
          );
          if (invalid.length > 0) throw new ApiFailure('INVALID_LOADOUT', undefined, invalid);
          const factory = snapshot.find(isFactory);
          const holds = (role: Role, name: string) =>
            input.roles[role].tools.some((tool) => tool.serverId === factory?.id && tool.name === name);
          const missing = LOADOUT_ROLES.flatMap((role) =>
            requiredTools[role]
              .filter((name) => !holds(role, name))
              .map((name) => ({ field: `roles.${role}.tools`, code: name.toUpperCase() })),
          );
          if (missing.length > 0) throw new ApiFailure('REQUIRED_TOOL', undefined, missing);

          const version = current.version + 1;
          saveVersion.run(requester.id, version);
          deleteSkills.run(requester.id);
          deletePlugins.run(requester.id);
          deleteTools.run(requester.id);
          for (const role of LOADOUT_ROLES) {
            for (const skillId of input.roles[role].skills) insertSkill.run(requester.id, role, skillId);
            for (const pluginId of input.roles[role].plugins ?? []) {
              insertPlugin.run(requester.id, role, pluginId);
            }
            for (const { serverId, name } of input.roles[role].tools) {
              insertTool.run(requester.id, role, serverId, name);
            }
          }
          audit(
            {
              actor: requester.id,
              action: 'DEFAULT_LOADOUTS_UPDATED',
              objectType: 'default_loadouts',
              objectId: requester.id,
              version,
            },
            clock(),
          );
          return { version, roles: storedRoles(requester.id) };
        })
        .immediate();
    },

    preview(requester: Requester): LoadoutPreview {
      const versions = skills.latestVersions();
      const pluginVersions = plugins.latestVersions();
      const snapshot = servers.snapshot();
      const { roles: chosen } = loadoutsOf(requester.id, () => initialRoles(versions, snapshot));
      const repairs = repairsFor(chosen, versions, pluginVersions);
      return {
        roles: perRole((role) => resolveRole(role, chosen[role], versions, snapshot, pluginVersions, repairs)),
      };
    },
  };
}

/** Public store contract produced by {@link createLoadoutStore}. */
export type LoadoutStore = ReturnType<typeof createLoadoutStore>;
