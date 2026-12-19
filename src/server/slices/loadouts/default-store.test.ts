import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  DefaultLoadouts,
  LoadoutPreview,
  RolePreview,
  type RoleLoadout,
} from '../../../shared/slices/loadouts/schemas.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { openCredentialVault, type CredentialVault } from '../identity/credentials.js';
import {
  builtInServer,
  createMcpServerStore,
  toToolDefinition,
  type McpServerStore,
  type Role,
  type ServerSnapshot,
} from '../mcp-servers/module.js';
import { computePluginTreeHash, createPluginStore, type PluginStore } from '../plugins/module.js';
import { assertInstanceOwner } from '../settings/module.js';
import { builtInSkills, createSkillStore, type SkillStore } from '../skills/module.js';
import { seedHistoricalSkill } from '../skills/historical-skill.test-helper.js';
import { createLoadoutStore, resolveRole, type LoadoutStore } from './default-store.js';

type Tool = RoleLoadout['tools'][number];

const owner = { id: 'owner' };
const sha256 = /^[0-9a-f]{64}$/;
const ids = () => {
  let next = 0;
  return () => `id-${++next}`;
};
const md = (name: string, description: string) =>
  [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${description}\n---\nBody` }];
const local = (declaredTools: { name: string }[], env: Record<string, string> = {}) =>
  ({ transport: 'local' as const, settings: { command: 'npx', args: ['-y', '@acme/docs-mcp'], env }, declaredTools });
const remote = (url: string, headers: Record<string, string> = {}) => ({ transport: 'http' as const, settings: { url, headers } });
const names = (tools: Tool[]) => tools.map((tool) => tool.name);
const serverSnapshot = (fields: Partial<ServerSnapshot> & Pick<ServerSnapshot, 'id' | 'name'>): ServerSnapshot => ({
  origin: 'owner', archived: false, transport: 'local', target: '["npx"]', latestVersion: 1, declaredTools: [], acceptedTools: null,
  secrets: [], incomplete: false, listingNeeded: false, toolsUnderReview: [], ...fields,
});

let directory: string;
let db: SQLite.Database;
let vault: CredentialVault;
let skillStore: SkillStore;
let serverStore: McpServerStore;
let pluginStore: PluginStore;
let loadouts: LoadoutStore;
let factory: string;

const count = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
const audit = () => db.prepare(`SELECT actor,action,object_type,object_id,object_version,occurred_at FROM management_audit
  WHERE object_type = 'default_loadouts' ORDER BY id`).all();
const skillNames = (skills: string[]) => skills.map((id) => skillStore.latestVersions().get(id)?.name);

function withRole(defaults: DefaultLoadouts, role: Role, change: (loadout: RoleLoadout) => RoleLoadout): DefaultLoadouts {
  return { ...defaults, roles: { ...defaults.roles, [role]: change(defaults.roles[role]) } };
}
const adding = (defaults: DefaultLoadouts, role: Role,
  { skills = [], plugins = [], tools = [] }: { skills?: string[]; plugins?: string[]; tools?: Tool[] }) =>
  withRole(defaults, role, (loadout) => ({
    skills: [...loadout.skills, ...skills],
    plugins: [...(loadout.plugins ?? []), ...plugins],
    tools: [...loadout.tools, ...tools],
  }));
const withoutTool = (defaults: DefaultLoadouts, role: Role, name: string) =>
  withRole(defaults, role, (loadout) => ({ ...loadout, tools: loadout.tools.filter((tool) => tool.name !== name) }));

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-loadouts-'));
  vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
  db = openMigratedTestDb();
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
    INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
  const newId = ids();
  const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
  skillStore = createSkillStore(db, { assertOwner, clock: () => 1, newId });
  serverStore = createMcpServerStore(db, vault, { assertOwner, clock: () => 1, newId });
  pluginStore = createPluginStore(db, vault, serverStore, { assertOwner, clock: () => 1, newId });
  skillStore.seedBuiltIns(builtInSkills, 'rev-1');
  serverStore.seedBuiltIn('rev-1');
  factory = serverStore.snapshot()[0]!.id;
  loadouts = createLoadoutStore(db, skillStore, serverStore, pluginStore, { clock: () => 1_000 });
});

afterEach(() => {
  db.close();
  vault.close();
  rmSync(directory, { recursive: true });
});

it('starts each role with its built-in skill and its software-factory tools', () => {
  const defaults = loadouts.read(owner);
  const { roles, version } = defaults;
  expect(version).toBe(0);
  expect(Value.Check(DefaultLoadouts, defaults)).toBe(true);
  expect(names(roles.planner.tools)).toEqual(['ask_owner', 'get_run_context', 'report_finding', 'submit_plan']);
  expect(names(roles.implementer.tools)).toEqual(['ask_owner', 'get_run_context', 'report_finding', 'report_progress']);
  expect(names(roles.reviewer.tools)).toEqual(['ask_owner', 'get_run_context', 'report_finding', 'submit_review']);
  expect(new Set([roles.planner, roles.implementer, roles.reviewer].flatMap((role) => role.tools.map((tool) => tool.serverId))))
    .toEqual(new Set([factory]));
  expect(skillNames(roles.planner.skills)).toEqual(['factory-planner']);
  expect(skillNames(roles.implementer.skills)).toEqual(['factory-implementer', 'factory-visual-evidence']);
  expect(skillNames(roles.reviewer.skills)).toEqual(['factory-reviewer']);
  expect([roles.planner.plugins, roles.implementer.plugins, roles.reviewer.plugins]).toEqual([[], [], []]);
  expect(count('default_loadout_settings')).toBe(0);
});

it('allows the merger skill in an existing loadout role without adding a role', () => {
  const defaults = loadouts.read(owner);
  const mergerId = skillStore.list(owner, {}).items.find((skill) => skill.name === 'factory-merger')!.id;
  const saved = loadouts.update(owner, adding(defaults, 'implementer', { skills: [mergerId] }));

  expect(Object.keys(saved.roles)).toEqual(['planner', 'implementer', 'reviewer']);
  expect(skillNames(saved.roles.implementer.skills)).toEqual(['factory-implementer', 'factory-merger', 'factory-visual-evidence']);
});

it('starts a role only with the built-ins it finds, and saves nothing without the required tools', () => {
  db.exec(`DELETE FROM mcp_servers WHERE origin = 'builtin';
    DELETE FROM skills WHERE name = 'factory-planner';
    INSERT INTO skills (id, name, origin, created_at) VALUES ('mine', 'factory-planner', 'owner', 1);
    INSERT INTO skill_versions (skill_id, version, content_hash, description, hidden_characters, author, created_at)
      VALUES ('mine', 1, '${'a'.repeat(64)}', 'Mine.', 0, 'owner', 1);`);
  const current = loadouts.read(owner);
  expect(current.roles.planner).toEqual({ skills: [], plugins: [], tools: [] });
  expect(skillNames(current.roles.implementer.skills)).toEqual(['factory-implementer', 'factory-visual-evidence']);
  expect(current.roles.reviewer.tools).toEqual([]);
  expect(() => loadouts.update(owner, current)).toThrow(expect.objectContaining({ code: 'REQUIRED_TOOL', fields: [
    { field: 'roles.planner.tools', code: 'GET_RUN_CONTEXT' },
    { field: 'roles.implementer.tools', code: 'GET_RUN_CONTEXT' },
    { field: 'roles.reviewer.tools', code: 'GET_RUN_CONTEXT' },
  ] }));
  expect(count('default_loadout_settings')).toBe(0);
});

it('saves with a version check and refuses a loadout without its required tools', () => {
  const current = loadouts.read(owner);
  const saved = loadouts.update(owner, current);
  expect(saved.version).toBe(1);
  expect(saved).toEqual({ ...current, version: 1 });
  expect(loadouts.read(owner)).toEqual(saved);
  expect(() => loadouts.update(owner, current)).toThrow('SETTINGS_CHANGED');
  const missing = withoutTool(saved, 'reviewer', 'get_run_context');
  expect(() => loadouts.update(owner, missing)).toThrow(expect.objectContaining({ code: 'REQUIRED_TOOL',
    fields: [{ field: 'roles.reviewer.tools', code: 'GET_RUN_CONTEXT' }] }));
  const stripped = withoutTool(withoutTool(saved, 'planner', 'get_run_context'), 'reviewer', 'get_run_context');
  expect(() => loadouts.update(owner, stripped)).toThrow(expect.objectContaining({ code: 'REQUIRED_TOOL', fields: [
    { field: 'roles.planner.tools', code: 'GET_RUN_CONTEXT' },
    { field: 'roles.reviewer.tools', code: 'GET_RUN_CONTEXT' },
  ] }));
  const docs = serverStore.create(owner, { name: 'docs', ...local([{ name: 'get_run_context' }]) }).detail.server.id;
  const impostor = adding(withoutTool(saved, 'implementer', 'get_run_context'), 'implementer',
    { tools: [{ serverId: docs, name: 'get_run_context' }] });
  expect(() => loadouts.update(owner, impostor)).toThrow(expect.objectContaining({ code: 'REQUIRED_TOOL',
    fields: [{ field: 'roles.implementer.tools', code: 'GET_RUN_CONTEXT' }] }));
  const lean = loadouts.update(owner, withoutTool(saved, 'implementer', 'report_progress'));
  expect(lean.version).toBe(2);
  expect(names(lean.roles.implementer.tools)).toEqual(['ask_owner', 'get_run_context', 'report_finding']);
  expect(loadouts.update(owner, adding(lean, 'implementer', { tools: [{ serverId: factory, name: 'report_progress' }] })))
    .toEqual({ ...saved, version: 3 });
  expect([count('default_loadout_skills'), count('default_loadout_tools')]).toEqual([4, 12]);
  expect(audit()).toEqual([1, 2, 3].map((version) => ({
    actor: 'owner', action: 'DEFAULT_LOADOUTS_UPDATED', object_type: 'default_loadouts', object_id: 'owner', object_version: version,
    occurred_at: 1_000,
  })));
});

it('checks the version first, then the entries a save adds, then the required tools', () => {
  const current = loadouts.read(owner);
  const unknown = adding(withoutTool(current, 'planner', 'get_run_context'), 'planner', { skills: ['missing'] });
  expect(() => loadouts.update(owner, { ...unknown, version: 1 })).toThrow('SETTINGS_CHANGED');
  expect(() => loadouts.update(owner, unknown)).toThrow(expect.objectContaining({ code: 'INVALID_LOADOUT',
    fields: [{ field: 'roles.planner.skills[1]', code: 'SKILL_UNKNOWN' }] }));
  expect(() => loadouts.update(owner, withoutTool(current, 'planner', 'get_run_context'))).toThrow('REQUIRED_TOOL');
  expect([count('default_loadout_settings'), audit()]).toEqual([0, []]);
});

it('refuses unknown, archived and role-mismatched entries', () => {
  const docs = serverStore.create(owner, { name: 'docs', ...local([{ name: 'search' }]) }).detail.server.id;
  const legacy = serverStore.create(owner, { name: 'legacy', ...local([{ name: 'search' }]) }).detail.server.id;
  serverStore.archive(owner, legacy);
  const notes = skillStore.create(owner, { files: md('release-notes', 'Writes release notes.') }).detail.skill.id;
  skillStore.archive(owner, notes);
  const current = loadouts.read(owner);
  const input = adding(adding(current, 'planner', { tools: [{ serverId: factory, name: 'report_progress' }] }), 'reviewer', {
    skills: ['missing', notes],
    tools: [
      { serverId: factory, name: 'submit_plan' }, { serverId: docs, name: 'fetch' }, { serverId: 'gone', name: 'search' },
      { serverId: legacy, name: 'search' }, { serverId: docs, name: 'search' },
    ],
  });
  expect(() => loadouts.update(owner, input)).toThrow(expect.objectContaining({ code: 'INVALID_LOADOUT', fields: [
    { field: 'roles.planner.tools[4]', code: 'TOOL_ROLE_MISMATCH' },
    { field: 'roles.reviewer.skills[1]', code: 'SKILL_UNKNOWN' },
    { field: 'roles.reviewer.skills[2]', code: 'SKILL_ARCHIVED' },
    { field: 'roles.reviewer.tools[4]', code: 'TOOL_ROLE_MISMATCH' },
    { field: 'roles.reviewer.tools[5]', code: 'TOOL_UNKNOWN' },
    { field: 'roles.reviewer.tools[6]', code: 'SERVER_UNKNOWN' },
    { field: 'roles.reviewer.tools[7]', code: 'SERVER_ARCHIVED' },
  ] }));
  expect(loadouts.read(owner)).toEqual(current);
  const saved = loadouts.update(owner, adding(current, 'reviewer', { tools: [{ serverId: docs, name: 'search' }] }));
  expect(saved.roles.reviewer.tools).toEqual([{ serverId: docs, name: 'search' }, ...current.roles.reviewer.tools]);
});

it('blocks new uses of a repair-only skill per role without preventing unrelated edits or removal', () => {
  const { id } = seedHistoricalSkill(db);
  const other = skillStore.create(owner, { files: md('other', 'Valid') }).detail.skill.id;
  loadouts.update(owner, loadouts.read(owner));
  db.prepare("INSERT INTO default_loadout_skills VALUES ('owner', 'planner', ?)").run(id);
  const current = loadouts.read(owner);
  const copied = adding(current, 'reviewer', { skills: [id] });
  expect(() => loadouts.update(owner, { ...copied, version: 0 })).toThrow('SETTINGS_CHANGED');
  expect(() => loadouts.update(owner, copied)).toThrow(expect.objectContaining({
    code: 'INVALID_LOADOUT', fields: [{ field: 'roles.reviewer.skills[1]', code: 'SKILL_NEEDS_REPAIR' }],
  }));
  expect(loadouts.read(owner)).toEqual(current);
  expect(audit()).toHaveLength(1);
  const kept = loadouts.update(owner, adding(current, 'reviewer', { skills: [other] }));
  const preview = loadouts.preview(owner);
  expect(Value.Check(LoadoutPreview, preview)).toBe(true);
  expect(preview.roles.planner).toMatchObject({
    ready: false, problems: [{ code: 'SKILL_NEEDS_REPAIR', subject: 'legacy-skill' }],
  });
  expect(preview.roles.reviewer.ready).toBe(true);
  const removed = loadouts.update(owner, withRole(kept, 'planner', (role) => ({
    ...role, skills: role.skills.filter((skill) => skill !== id),
  })));
  const readded = adding(removed, 'planner', { skills: [id] });
  expect(() => loadouts.update(owner, readded)).toThrow('INVALID_LOADOUT');
  skillStore.addVersion(owner, id, { baseVersion: 1, files: md(id, 'Fixed') });
  loadouts.update(owner, readded);
  expect(loadouts.preview(owner).roles.planner.ready).toBe(true);
});

it('rejects a plugin with an invalid embedded header until the owner corrects it', () => {
  const path = 'skills/guide/SKILL.md';
  const files = [{ path, text: md('guide', 'Example')[0]!.text }];
  const id = pluginStore.create(owner, { name: 'team-kit', files }).detail.plugin.id;
  const bytes = Buffer.from(files[0]!.text.replace('description:', 'extra: &ignored text\ndescription:'));
  const hash = computePluginTreeHash([{ path, mode: '100644', bytes }]);
  db.prepare(`INSERT INTO plugin_versions (plugin_id, version, tree_hash, source_kind, description, hidden_characters, parts_json, author, created_at)
    SELECT plugin_id, 2, ?, source_kind, description, 0, parts_json, author, 2 FROM plugin_versions WHERE plugin_id = ?`)
    .run(hash, id);
  db.prepare("INSERT INTO plugin_files VALUES (?, 2, ?, '100644', 'text', ?, 'skill')").run(id, path, bytes);
  const current = loadouts.update(owner, loadouts.read(owner));
  expect(() => loadouts.update(owner, adding(current, 'planner', { plugins: [id] }))).toThrow(expect.objectContaining({
    code: 'INVALID_LOADOUT', fields: [{ field: 'roles.planner.plugins[0]', code: 'PLUGIN_SKILL_NEEDS_REPAIR' }],
  }));
  db.prepare("INSERT INTO default_loadout_plugins VALUES ('owner', 'planner', ?)").run(id);
  expect(loadouts.preview(owner).roles.planner).toMatchObject({
    ready: false, problems: [{ code: 'PLUGIN_SKILL_NEEDS_REPAIR', subject: 'team-kit' }],
  });
  pluginStore.addVersion(owner, id, { baseVersion: 2, files });
  expect(loadouts.preview(owner).roles.planner.ready).toBe(true);
  expect(pluginStore.needsSkillRepair(new Map([[id, 2]]))).toEqual(new Set([id]));
});

it('checks only the entries a save adds to a role, and keeps the ones it already has', () => {
  db.exec("UPDATE skills SET archived_at = 1 WHERE name = 'factory-reviewer'");
  const first = loadouts.update(owner, loadouts.read(owner));
  expect(loadouts.preview(owner).roles.reviewer.problems).toEqual([{ code: 'SKILL_ARCHIVED', subject: 'factory-reviewer' }]);
  const conventions = skillStore.create(owner, { files: md('repo-conventions', 'Coding conventions.') }).detail.skill.id;
  const notes = skillStore.create(owner, { files: md('release-notes', 'Writes release notes.') }).detail.skill.id;
  const sentry = serverStore.create(owner, { name: 'sentry', ...remote('https://mcp.sentry.dev/mcp') }).detail.server.id;
  serverStore.acceptListing(owner, sentry, serverStore.recordListing(owner, sentry, [{ name: 'get_issue' }, { name: 'search' }]).id);
  const saved = loadouts.update(owner,
    adding(first, 'implementer', { skills: [conventions], tools: [{ serverId: sentry, name: 'get_issue' }] }));
  skillStore.archive(owner, conventions);
  skillStore.archive(owner, notes);
  serverStore.recordListing(owner, sentry, [{ name: 'get_issue', description: 'Changed.' }, { name: 'search' }, { name: 'resolve' }]);
  expect(loadouts.update(owner, saved)).toEqual({ ...saved, version: 3 });
  const added = adding(adding({ ...saved, version: 3 }, 'implementer', { skills: [notes] }), 'reviewer', {
    skills: [conventions], tools: ['get_issue', 'resolve', 'search'].map((name) => ({ serverId: sentry, name })),
  });
  expect(() => loadouts.update(owner, added)).toThrow(expect.objectContaining({ code: 'INVALID_LOADOUT', fields: [
    { field: 'roles.implementer.skills[3]', code: 'SKILL_ARCHIVED' },
    { field: 'roles.reviewer.skills[1]', code: 'SKILL_ARCHIVED' },
    { field: 'roles.reviewer.tools[4]', code: 'TOOL_REVIEW_PENDING' },
    { field: 'roles.reviewer.tools[5]', code: 'TOOL_UNKNOWN' },
  ] }));
  const docs = serverStore.create(owner, { name: 'docs', ...local([{ name: 'search' }], { DOCS_TOKEN: '${DOCS_TOKEN}' }) }).detail.server.id;
  const withDocs = adding({ ...saved, version: 3 }, 'reviewer', { tools: [{ serverId: docs, name: 'search' }] });
  expect(() => loadouts.update(owner, withDocs)).toThrow(expect.objectContaining({ code: 'INVALID_LOADOUT',
    fields: [{ field: 'roles.reviewer.tools[4]', code: 'SERVER_INCOMPLETE' }] }));
  serverStore.setSecret(owner, docs, 'DOCS_TOKEN', 'tok-1');
  expect(loadouts.update(owner, withDocs).version).toBe(4);
});

it('refuses to add a tool of a server that lost its listing, and keeps the ones a role already holds', () => {
  const wiki = serverStore.create(owner, { name: 'wiki', ...remote('https://wiki.example/mcp'), declaredTools: [{ name: 'search' }] })
    .detail.server.id;
  serverStore.acceptListing(owner, wiki, serverStore.recordListing(owner, wiki, [{ name: 'get_page' }]).id);
  const getPage = { serverId: wiki, name: 'get_page' };
  const saved = loadouts.update(owner, adding(loadouts.read(owner), 'implementer', { tools: [getPage] }));
  serverStore.addVersion(owner, wiki, { baseVersion: 1, ...remote('https://wiki.example.org/mcp'), declaredTools: [{ name: 'search' }] });
  const kept = loadouts.update(owner, saved);
  expect(kept).toEqual({ ...saved, version: 2 });
  expect(loadouts.preview(owner).roles.implementer).toMatchObject({ ready: false, problems: [{ code: 'LISTING_NEEDED', subject: 'wiki' }] });
  const added = adding(adding(kept, 'implementer', { tools: [{ serverId: wiki, name: 'search' }] }), 'reviewer', { tools: [getPage] });
  expect(() => loadouts.update(owner, added)).toThrow(expect.objectContaining({ code: 'INVALID_LOADOUT', fields: [
    { field: 'roles.implementer.tools[5]', code: 'LISTING_NEEDED' },
    { field: 'roles.reviewer.tools[4]', code: 'LISTING_NEEDED' },
  ] }));
  serverStore.acceptListing(owner, wiki, serverStore.recordListing(owner, wiki, [{ name: 'get_page' }]).id);
  expect(loadouts.update(owner, added).version).toBe(3);
  expect(loadouts.preview(owner).roles.implementer).toMatchObject({ ready: true, problems: [] });
});

it('keeps each requester\'s defaults apart, with no owner check', () => {
  db.exec("INSERT INTO users VALUES ('member')");
  const member = { id: 'member' };
  const initial = loadouts.read(owner);
  const saved = loadouts.update(member, withoutTool(loadouts.read(member), 'implementer', 'report_progress'));
  expect(saved.version).toBe(1);
  expect(loadouts.read(member)).toEqual(saved);
  expect(loadouts.read(owner)).toEqual(initial);
  expect(names(loadouts.preview(member).roles.implementer.tools)).toEqual(['ask_owner', 'get_run_context', 'report_finding']);
  expect(names(loadouts.preview(owner).roles.implementer.tools)).toContain('report_progress');
  expect(audit()).toEqual([{
    actor: 'member', action: 'DEFAULT_LOADOUTS_UPDATED', object_type: 'default_loadouts', object_id: 'member', object_version: 1,
    occurred_at: 1_000,
  }]);
});

it('rolls a save back when its audit row fails', () => {
  const saved = loadouts.update(owner, loadouts.read(owner));
  db.exec("CREATE TRIGGER audit_down BEFORE INSERT ON management_audit BEGIN SELECT RAISE(ABORT, 'audit down'); END");
  expect(() => loadouts.update(owner, withoutTool(saved, 'implementer', 'report_progress'))).toThrow('audit down');
  expect(loadouts.read(owner)).toEqual(saved);
  expect(count('default_loadout_tools')).toBe(12);
});

it('carries an escaped metadata-key warning from a saved skill into its loadout preview', () => {
  const text = '---\nname: guide\ndescription: Guide\nmetadata: {"\\u202Eowner": yes}\n---\nBody';
  const { skill } = skillStore.create(owner, { files: [{ path: 'SKILL.md', text }] }).detail;
  loadouts.update(owner, adding(loadouts.read(owner), 'implementer', { skills: [skill.id] }));
  const selected = loadouts.preview(owner).roles.implementer.skills.find((entry) => entry.skillId === skill.id);
  expect([skill.hiddenCharacters, selected?.hiddenCharacters]).toEqual([1, 1]);
});

it('resolves listed tools by hash, declared tools by name, and names every blocking problem', () => {
  const sentryHeaders = { Authorization: 'Bearer ${SENTRY_TOKEN}' };
  const sentry = serverStore.create(owner, { name: 'sentry', ...remote('https://mcp.sentry.dev/mcp', sentryHeaders) }).detail.server.id;
  serverStore.setSecret(owner, sentry, 'SENTRY_TOKEN', 'sk-1');
  const listing = serverStore.recordListing(owner, sentry, [{ name: 'get_issue', description: 'Gets an issue.' }]);
  serverStore.acceptListing(owner, sentry, listing.id);
  const docsEnv = { DOCS_TOKEN: '${DOCS_TOKEN}' };
  const docs = serverStore.create(owner, { name: 'docs', ...local([{ name: 'search' }, { name: 'fetch' }], docsEnv) }).detail.server.id;
  serverStore.setSecret(owner, docs, 'DOCS_TOKEN', 'tok-1');
  const conventions = skillStore.create(owner, { files: md('repo-conventions', 'Coding conventions.') }).detail.skill.id;
  const current = loadouts.read(owner);
  loadouts.update(owner, adding(current, 'implementer', {
    skills: [conventions], tools: [{ serverId: sentry, name: 'get_issue' }, { serverId: docs, name: 'search' }],
  }));
  skillStore.addVersion(owner, conventions, { baseVersion: 1, files: md('repo-conventions', 'Sharper conventions.') });

  const ready = loadouts.preview(owner);
  expect(Value.Check(LoadoutPreview, ready)).toBe(true);
  expect(JSON.stringify(ready)).not.toMatch(/sk-1|tok-1/);
  const implementer = ready.roles.implementer;
  expect(implementer).toMatchObject({
    ready: false, toolCount: 6, warnings: [], problems: [{ code: 'LOCAL_MCP_UNSUPPORTED', subject: 'docs' }],
  });
  expect(implementer.skills).toEqual([
    { skillId: current.roles.implementer.skills[0], name: 'factory-implementer', version: 1, contentHash: expect.stringMatching(sha256),
      hiddenCharacters: 0 },
    { skillId: current.roles.implementer.skills[1], name: 'factory-visual-evidence', version: 1, contentHash: expect.stringMatching(sha256),
      hiddenCharacters: 0 },
    { skillId: conventions, name: 'repo-conventions', version: 2, contentHash: expect.stringMatching(sha256), hiddenCharacters: 0 },
  ]);
  expect(listing.tools[0]?.definitionHash).toMatch(sha256);
  expect(implementer.tools.slice(0, 2)).toEqual([
    { serverId: docs, serverName: 'docs', serverVersion: 1, name: 'search', source: 'declared', definitionHash: null, required: false },
    { serverId: sentry, serverName: 'sentry', serverVersion: 1, name: 'get_issue', source: 'listed',
      definitionHash: listing.tools[0]?.definitionHash, required: false },
  ]);
  expect(implementer.tools.slice(2).map(({ serverName, source, required }) => [serverName, source, required])).toEqual([
    ['software-factory', 'declared', false], ['software-factory', 'declared', true], ['software-factory', 'declared', false],
    ['software-factory', 'declared', false],
  ]);
  expect(implementer.secrets).toEqual([
    { serverId: docs, serverName: 'docs', name: 'DOCS_TOKEN', state: 'set' },
    { serverId: sentry, serverName: 'sentry', name: 'SENTRY_TOKEN', state: 'set' },
  ]);

  const problems = () => loadouts.preview(owner).roles.implementer.problems;
  const archivedSkill = { code: 'SKILL_ARCHIVED', subject: 'repo-conventions' };
  const localUnsupported = { code: 'LOCAL_MCP_UNSUPPORTED', subject: 'docs' };
  const unsetSecret = { code: 'SECRET_UNSET', subject: 'docs.DOCS_TOKEN' };
  const missingTool = { code: 'TOOL_MISSING', subject: 'docs.search' };
  skillStore.archive(owner, conventions);
  expect(problems()).toEqual([archivedSkill, localUnsupported]);
  serverStore.deleteSecret(owner, docs, 'DOCS_TOKEN');
  expect(problems()).toEqual([archivedSkill, localUnsupported, unsetSecret]);
  serverStore.addVersion(owner, docs, { baseVersion: 1, ...local([{ name: 'fetch' }], docsEnv) });
  expect(problems()).toEqual([archivedSkill, localUnsupported, missingTool, unsetSecret]);
  serverStore.addVersion(owner, sentry, { baseVersion: 1, ...remote('https://mcp.sentry.io/mcp', sentryHeaders) });
  const blocked = loadouts.preview(owner);
  expect(blocked.roles.implementer.ready).toBe(false);
  expect(blocked.roles.implementer.problems).toEqual([
    archivedSkill, localUnsupported, missingTool, { code: 'LISTING_NEEDED', subject: 'sentry' }, unsetSecret,
    { code: 'SECRET_UNCONFIRMED', subject: 'sentry.SENTRY_TOKEN' },
  ]);
  expect(blocked.roles.implementer.tools.slice(0, 2)).toMatchObject([
    { name: 'search', serverVersion: 2, source: 'missing', definitionHash: null },
    { name: 'get_issue', serverVersion: 2, source: 'missing', definitionHash: null },
  ]);
  expect([blocked.roles.planner.ready, blocked.roles.reviewer.ready]).toEqual([true, true]);
  expect(loadouts.update(owner, loadouts.read(owner)).version).toBe(2);
  expect(loadouts.preview(owner)).toEqual(blocked);
});

it('resolves each tool against its server\'s snapshot and names each problem once', () => {
  const getIssue = toToolDefinition({ name: 'get_issue' });
  const servers = [
    serverSnapshot({ id: 'factory', name: 'software-factory', origin: 'builtin', transport: 'builtin',
      declaredTools: builtInServer.declaredTools }),
    serverSnapshot({ id: 'sentry', name: 'sentry', transport: 'http', archived: true, acceptedTools: [getIssue],
      secrets: [{ name: 'SENTRY_TOKEN', state: 'unconfirmed' }, { name: 'TEAM', state: 'set' }] }),
    serverSnapshot({ id: 'moved', name: 'moved', transport: 'http', declaredTools: [{ name: 'search' }], listingNeeded: true }),
    serverSnapshot({ id: 'linear', name: 'linear', transport: 'http' }),
    serverSnapshot({ id: 'empty', name: 'empty', transport: 'http', acceptedTools: [] }),
    serverSnapshot({ id: 'docs', name: 'docs', transport: 'http', declaredTools: [{ name: 'search' }],
      secrets: [{ name: 'DOCS_TOKEN', state: 'unset' }] }),
    serverSnapshot({ id: 'legacy', name: 'legacy', transport: 'sse' }),
  ];
  const skills = new Map([['notes', {
    id: 'notes', name: 'release-notes', origin: 'owner' as const, archived: true, version: 3, contentHash: 'c'.repeat(64),
    hiddenCharacters: 2,
  }]]);
  const chosen = (serverId: string, ...tools: string[]) => tools.map((name) => ({ serverId, name }));
  const preview = resolveRole('implementer', {
    skills: ['notes', 'gone'],
    tools: [
      ...chosen('factory', 'get_run_context', 'submit_review'), ...chosen('sentry', 'get_issue', 'resolve'),
      ...chosen('moved', 'search', 'fetch'), ...chosen('linear', 'list_issues'), ...chosen('empty', 'search'),
      ...chosen('docs', 'search', 'get_run_context'), ...chosen('legacy', 'search'), ...chosen('gone', 'search'),
    ],
  }, skills, servers);
  expect(Value.Check(RolePreview, preview)).toBe(true);
  expect(preview).toMatchObject({ ready: false, toolCount: 12, warnings: [] });
  expect(preview.skills).toEqual([
    { skillId: 'notes', name: 'release-notes', version: 3, contentHash: 'c'.repeat(64), hiddenCharacters: 2 },
    { skillId: 'gone', name: 'gone', version: null, contentHash: null, hiddenCharacters: 0 },
  ]);
  const resolved = (serverId: string, name: string, source: string, definitionHash: string | null = null) => ({
    serverId, serverName: serverId, serverVersion: 1, name, source, definitionHash, required: false,
  });
  expect(preview.tools).toEqual([
    { ...resolved('factory', 'get_run_context', 'declared'), serverName: 'software-factory', required: true },
    { ...resolved('factory', 'submit_review', 'declared'), serverName: 'software-factory' },
    resolved('sentry', 'get_issue', 'listed', getIssue.definitionHash), resolved('sentry', 'resolve', 'missing'),
    resolved('moved', 'search', 'missing'), resolved('moved', 'fetch', 'missing'), resolved('linear', 'list_issues', 'missing'),
    resolved('empty', 'search', 'missing'), resolved('docs', 'search', 'declared'), resolved('docs', 'get_run_context', 'missing'),
    resolved('legacy', 'search', 'missing'), { ...resolved('gone', 'search', 'missing'), serverVersion: null },
  ]);
  expect(preview.secrets).toEqual([
    { serverId: 'sentry', serverName: 'sentry', name: 'SENTRY_TOKEN', state: 'unconfirmed' },
    { serverId: 'sentry', serverName: 'sentry', name: 'TEAM', state: 'set' },
    { serverId: 'docs', serverName: 'docs', name: 'DOCS_TOKEN', state: 'unset' },
  ]);
  expect(preview.problems).toEqual([
    { code: 'SKILL_ARCHIVED', subject: 'release-notes' },
    { code: 'SKILL_MISSING', subject: 'gone' },
    { code: 'SERVER_ARCHIVED', subject: 'sentry' },
    { code: 'TOOL_MISSING', subject: 'sentry.resolve' },
    { code: 'LISTING_NEEDED', subject: 'moved' },
    { code: 'LISTING_NEEDED', subject: 'linear' },
    { code: 'TOOL_MISSING', subject: 'empty.search' },
    { code: 'TOOL_MISSING', subject: 'docs.get_run_context' },
    { code: 'TOOL_MISSING', subject: 'legacy.search' },
    { code: 'TOOL_MISSING', subject: 'gone.search' },
    { code: 'SECRET_UNCONFIRMED', subject: 'sentry.SENTRY_TOKEN' },
    { code: 'SECRET_UNSET', subject: 'docs.DOCS_TOKEN' },
  ]);
});

it('fails closed on a skill or a server it doesn\'t know', () => {
  const unknownSkill = resolveRole('implementer', { skills: ['gone'], tools: [] }, new Map(), []);
  expect(unknownSkill).toEqual({
    ready: false, toolCount: 0, warnings: [], tools: [], secrets: [], plugins: [],
    skills: [{ skillId: 'gone', name: 'gone', version: null, contentHash: null, hiddenCharacters: 0 }],
    problems: [{ code: 'SKILL_MISSING', subject: 'gone' }],
  });
  const unknownServer = resolveRole('implementer', { skills: [], tools: [{ serverId: 'gone', name: 'search' }] }, new Map(), []);
  expect(unknownServer).toEqual({
    ready: false, toolCount: 1, warnings: [], skills: [], plugins: [], secrets: [],
    tools: [{
      serverId: 'gone', serverName: 'gone', serverVersion: null, name: 'search', source: 'missing', definitionHash: null, required: false,
    }],
    problems: [{ code: 'TOOL_MISSING', subject: 'gone.search' }],
  });
  expect([Value.Check(RolePreview, unknownSkill), Value.Check(RolePreview, unknownServer)]).toEqual([true, true]);
});

it('warns above 25 tools, the required ones included', () => {
  const wide = serverStore.create(owner, {
    name: 'wide', ...remote('https://wide.example/mcp'),
    declaredTools: Array.from({ length: 30 }, (_, index) => ({ name: `tool_${index}` })),
  }).detail.server.id;
  const skillsMap = skillStore.latestVersions();
  const servers = serverStore.snapshot();
  const selectionWith = (tools: number): RoleLoadout => ({
    skills: [],
    tools: [{ serverId: factory, name: 'get_run_context' },
      ...Array.from({ length: tools - 1 }, (_, index) => ({ serverId: wide, name: `tool_${index}` }))],
  });
  expect(resolveRole('implementer', selectionWith(26), skillsMap, servers).warnings).toEqual(['TOO_MANY_TOOLS']);
  expect(resolveRole('implementer', selectionWith(25), skillsMap, servers).warnings).toEqual([]);
  expect(resolveRole('implementer', selectionWith(26), skillsMap, servers)).toMatchObject({ ready: true, toolCount: 26, problems: [] });
});

it('persists default_loadout_plugins, validates unknown/archived plugins, and stays compatible with omitted plugins', () => {
  const beta = pluginStore.create(owner, {
    name: 'beta-kit',
    files: [{ path: 'com.github.copilot/rules/beta.md', text: '# Beta\n' }],
  }).detail.plugin.id;
  const alpha = pluginStore.create(owner, {
    name: 'alpha-kit',
    files: [{ path: 'com.github.copilot/rules/alpha.md', text: '# Alpha\n' }],
  }).detail.plugin.id;
  const archivedPlugin = pluginStore.create(owner, {
    name: 'old-kit',
    files: [{ path: 'com.github.copilot/rules/old.md', text: '# Old\n' }],
  }).detail.plugin.id;
  pluginStore.archive(owner, archivedPlugin);

  const initial = loadouts.read(owner);
  expect(() => loadouts.update(owner, adding(initial, 'planner', { plugins: ['missing-plugin', archivedPlugin] })))
    .toThrow(expect.objectContaining({
      code: 'INVALID_LOADOUT',
      fields: [
        { field: 'roles.planner.plugins[0]', code: 'PLUGIN_MISSING' },
        { field: 'roles.planner.plugins[1]', code: 'PLUGIN_ARCHIVED' },
      ],
    }));

  const saved = loadouts.update(owner, adding(initial, 'implementer', { plugins: [beta, alpha] }));
  expect(saved.roles.implementer.plugins).toEqual([alpha, beta]);
  expect(loadouts.read(owner).roles.implementer.plugins).toEqual([alpha, beta]);
  expect(pluginStore.detail(owner, alpha).references).toEqual({ defaultLoadouts: 1 });
  expect(() => pluginStore.remove(owner, alpha)).toThrow('PLUGIN_IN_USE');

  const readyPreview = loadouts.preview(owner);
  expect(Value.Check(LoadoutPreview, readyPreview)).toBe(true);
  expect(readyPreview.roles.implementer.ready).toBe(true);
  expect(readyPreview.roles.implementer.plugins).toEqual([
    { pluginId: alpha, name: 'alpha-kit', version: 1, treeHash: expect.stringMatching(sha256), hiddenCharacters: 0 },
    { pluginId: beta, name: 'beta-kit', version: 1, treeHash: expect.stringMatching(sha256), hiddenCharacters: 0 },
  ]);

  pluginStore.archive(owner, beta);
  const archivedPreview = loadouts.preview(owner);
  expect(archivedPreview.roles.implementer.ready).toBe(false);
  expect(archivedPreview.roles.implementer.problems).toEqual([{ code: 'PLUGIN_ARCHIVED', subject: 'beta-kit' }]);
  expect(loadouts.update(owner, saved).version).toBe(2);

  const missingPreview = resolveRole('reviewer', { skills: [], plugins: ['gone-plugin'], tools: [] }, new Map(), [], new Map());
  expect(missingPreview).toMatchObject({
    ready: false,
    plugins: [{ pluginId: 'gone-plugin', name: 'gone-plugin', version: null, treeHash: null, hiddenCharacters: 0 }],
    problems: [{ code: 'PLUGIN_MISSING', subject: 'gone-plugin' }],
  });

  const withoutPluginsField: DefaultLoadouts = {
    version: 2,
    roles: {
      planner: { skills: saved.roles.planner.skills, tools: saved.roles.planner.tools },
      implementer: { skills: saved.roles.implementer.skills, tools: saved.roles.implementer.tools },
      reviewer: { skills: saved.roles.reviewer.skills, tools: saved.roles.reviewer.tools },
    },
  };
  const cleared = loadouts.update(owner, withoutPluginsField);
  expect(cleared.roles.implementer.plugins).toEqual([]);
  expect(count('default_loadout_plugins')).toBe(0);
});
