import Value from 'typebox/value';
import { expect, it } from 'vitest';
import {
  AddAgentVersion, AddServerVersion, AddSkillVersion, AgentPage, AgentSaved, AgentVersionContent, CreateAgent, CreateServer,
  CreateSkill, DefaultLoadouts, DuplicateAgent, DuplicateSkill, GenerateAgent, GeneratedAgent, ImportServers, McpServerPage,
  McpServerSaved, RoleLoadout, RolePreview, SetSecret, SkillFile, SkillListQuery, SkillSaved, SkillVersionFiles,
} from './capability-schemas.js';

const at = '1970-01-01T00:00:01.000Z';
const row = {
  id: 'id-1', name: 'pdf-tools', origin: 'owner', archived: false, latestVersion: 1, description: 'Work with PDFs.',
  sourceRelease: null, hiddenCharacters: 0, updatedAt: at,
};
const file = { path: 'SKILL.md', encoding: 'text', bytes: 52 };
const summary = {
  version: 1, contentHash: 'a'.repeat(64), author: 'owner', note: null, createdAt: at, sourceRelease: null,
  hiddenCharacters: 0, files: [file],
};
const saved = { detail: { skill: row, versions: [summary], references: { defaultLoadouts: 0 } }, version: 1, created: true };
const withDetail = (detail: object) => ({ ...saved, detail: { ...saved.detail, ...detail } });

it('accepts a saved skill and refuses any extra property', () => {
  expect(Value.Check(SkillSaved, saved)).toBe(true);
  expect(Value.Check(SkillSaved, { ...saved, extra: true })).toBe(false);
  expect(Value.Check(SkillSaved, withDetail({ extra: true }))).toBe(false);
  expect(Value.Check(SkillSaved, withDetail({ skill: { ...row, extra: true } }))).toBe(false);
  expect(Value.Check(SkillSaved, withDetail({ versions: [{ ...summary, extra: true }] }))).toBe(false);
  expect(Value.Check(SkillSaved, withDetail({ versions: [{ ...summary, files: [{ ...file, extra: true }] }] }))).toBe(false);
  expect(Value.Check(SkillSaved, withDetail({ references: { defaultLoadouts: 0, extra: true } }))).toBe(false);
  expect(Value.Check(SkillSaved, withDetail({ versions: [{ ...summary, files: [{ ...file, bytes: 1.5 }] }] }))).toBe(false);
});

it('takes a file as text or as base64, never both', () => {
  expect(Value.Check(SkillFile, { path: 'SKILL.md', text: 'x' })).toBe(true);
  expect(Value.Check(SkillFile, { path: 'logo.png', base64: 'AA==' })).toBe(true);
  expect(Value.Check(SkillFile, { path: 'SKILL.md', text: 'x', base64: 'AA==' })).toBe(false);
  expect(Value.Check(SkillFile, { path: '', text: 'x' })).toBe(false);
  expect(Value.Check(SkillFile, { path: `${'a/'.repeat(300)}x`, text: 'x' })).toBe(true);
});

it('leaves file counts and sizes to the parser, but bounds notes and refuses NUL in them', () => {
  const files = [{ path: 'SKILL.md', text: 'x' }];
  expect(Value.Check(CreateSkill, { files })).toBe(true);
  expect(Value.Check(CreateSkill, { files: [] })).toBe(false);
  expect(Value.Check(CreateSkill, { files: Array.from({ length: 101 }, (_, index) => ({ path: `f${index}`, text: '' })) })).toBe(true);
  expect(Value.Check(CreateSkill, { files, note: 'n'.repeat(500) })).toBe(true);
  expect(Value.Check(CreateSkill, { files, note: 'n'.repeat(501) })).toBe(false);
  expect(Value.Check(CreateSkill, { files, note: 'a\u0000b' })).toBe(false);
  expect(Value.Check(AddSkillVersion, { baseVersion: 1, files, note: 'Edited.' })).toBe(true);
  expect(Value.Check(AddSkillVersion, { baseVersion: 0, files })).toBe(false);
  expect(Value.Check(AddSkillVersion, { baseVersion: 1, files, note: 'a\u0000b' })).toBe(false);
});

it('accepts only a valid skill name for a duplicate', () => {
  expect(Value.Check(DuplicateSkill, { name: 'my-planner' })).toBe(true);
  expect(Value.Check(DuplicateSkill, { name: 'a'.repeat(64) })).toBe(true);
  expect(Value.Check(DuplicateSkill, { name: 'a'.repeat(65) })).toBe(false);
  expect(Value.Check(DuplicateSkill, { name: 'x\nlicense: evil' })).toBe(false);
});

it('reads list filters as strings and returns version files with their frontmatter', () => {
  expect(Value.Check(SkillListQuery, { archived: 'true', cursor: 'cGRmLXRvb2xz', limit: '100' })).toBe(true);
  expect(Value.Check(SkillListQuery, { archived: 'yes' })).toBe(false);
  const version = {
    version: 1, files: [{ path: 'SKILL.md', text: 'x' }], body: 'Body',
    frontmatter: { name: 'pdf-tools', description: 'D.', license: 'MIT', metadata: { author: 'me' } },
  };
  expect(Value.Check(SkillVersionFiles, version)).toBe(true);
  expect(Value.Check(SkillVersionFiles, { ...version, frontmatter: { ...version.frontmatter, metadata: { author: 1 } } })).toBe(false);
  expect(Value.Check(SkillVersionFiles, { ...version, frontmatter: { ...version.frontmatter, extra: 'x' } })).toBe(false);
});

const serverRow = {
  id: 'id-1', name: 'sentry', origin: 'owner', archived: false, latestVersion: 1, transport: 'http', target: 'https://mcp.sentry.dev',
  tools: { count: 1, source: 'listed' }, secrets: { total: 1, ready: 1 }, reviewPending: false, incomplete: false, listingNeeded: false,
  updatedAt: at,
};
const serverVersion = {
  version: 1, transport: 'http', settings: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer ${AUTHORIZATION}' } },
  timeoutMs: 60_000, target: 'https://mcp.sentry.dev', declaredTools: [], author: 'owner', note: null, createdAt: at, sourceRelease: null,
};
const tool = { name: 'get_issue', description: '', inputSchema: {}, readOnly: null, definitionHash: 'b'.repeat(64), hiddenCharacters: 0 };
const listing = {
  id: 'id-2', listedAt: at, acceptedAt: at, target: 'https://mcp.sentry.dev', source: 'listed', tools: [tool],
  changes: { added: [], removed: [], changed: [] },
};
const secret = { name: 'AUTHORIZATION', state: 'set', referenced: true, confirmedTarget: 'https://mcp.sentry.dev', changedAt: at };
const serverSaved = {
  detail: {
    server: serverRow, versions: [serverVersion], secrets: [secret], acceptedListing: listing, pendingListing: null,
    references: { defaultLoadouts: 0 },
  },
  version: 1, created: true,
};
const withServerDetail = (detail: object) => ({ ...serverSaved, detail: { ...serverSaved.detail, ...detail } });

it('accepts a saved server with local, remote or built-in settings, and refuses any extra property', () => {
  expect(Value.Check(McpServerSaved, serverSaved)).toBe(true);
  const builtIn = {
    ...serverVersion, transport: 'builtin', settings: {},
    declaredTools: [{ name: 'submit_plan', description: 'Submits a plan.', roles: ['planner'] }],
  };
  const local = { ...serverVersion, transport: 'local', settings: { command: 'npx', args: ['-y', 'docs'], env: { TOKEN: '${TOKEN}' } } };
  expect(Value.Check(McpServerSaved, withServerDetail({ versions: [builtIn, local] }))).toBe(true);
  for (const settings of [{ url: 'https://x.example', headers: {}, command: 'x' }, { command: 'npx', args: [] }, { headers: {} }]) {
    expect(Value.Check(McpServerSaved, withServerDetail({ versions: [{ ...serverVersion, settings }] }))).toBe(false);
  }
  expect(Value.Check(McpServerSaved, { ...serverSaved, extra: true })).toBe(false);
  expect(Value.Check(McpServerSaved, withServerDetail({ server: { ...serverRow, tools: { count: 1, source: 'listed', extra: 1 } } })))
    .toBe(false);
  expect(Value.Check(McpServerSaved, withServerDetail({ secrets: [{ ...secret, name: 'lower' }] }))).toBe(false);
  expect(Value.Check(McpServerSaved, withServerDetail({ acceptedListing: { ...listing, tools: [{ ...tool, definitionHash: 'x' }] } })))
    .toBe(false);
  expect(Value.Check(McpServerSaved, withServerDetail({ pendingListing: { ...listing, changes: { added: [], removed: [] } } }))).toBe(false);
  expect(Value.Check(McpServerSaved, withServerDetail({ versions: [{ ...builtIn, declaredTools: [{ name: 'x', roles: ['owner'] }] }] })))
    .toBe(false);
});

it('says in every server row and detail whether the server needs its tools listed again', () => {
  for (const listingNeeded of [false, true]) {
    expect(Value.Check(McpServerPage, { items: [{ ...serverRow, listingNeeded }], nextCursor: null })).toBe(true);
    expect(Value.Check(McpServerSaved, withServerDetail({ server: { ...serverRow, listingNeeded } }))).toBe(true);
  }
  for (const listingNeeded of [undefined, 'yes', 1]) {
    expect(Value.Check(McpServerPage, { items: [{ ...serverRow, listingNeeded }], nextCursor: null })).toBe(false);
    expect(Value.Check(McpServerSaved, withServerDetail({ server: { ...serverRow, listingNeeded } }))).toBe(false);
  }
});

it('leaves server definitions to the validator, but bounds notes, imports and secret values', () => {
  const settings = { command: 'npx', args: [], env: {} };
  expect(Value.Check(CreateServer, { name: 'Not A Name', transport: 'local', settings, timeoutMs: 1 })).toBe(true);
  expect(Value.Check(CreateServer, { name: 'docs', transport: 'builtin', settings: {} })).toBe(false);
  expect(Value.Check(CreateServer, { name: 'docs', transport: 'local', settings, note: 'a\u0000b' })).toBe(false);
  expect(Value.Check(AddServerVersion, { baseVersion: 1, transport: 'local', settings, note: 'n'.repeat(500) })).toBe(true);
  expect(Value.Check(AddServerVersion, { baseVersion: 1, transport: 'local', settings, note: 'n'.repeat(501) })).toBe(false);
  expect(Value.Check(AddServerVersion, { baseVersion: 0, transport: 'local', settings })).toBe(false);
  const keepPlain = [{ server: 'docs', kind: 'env', key: 'LOG_LEVEL' }];
  expect(Value.Check(ImportServers, { json: 'x'.repeat(1_048_576), dryRun: true, keepPlain })).toBe(true);
  expect(Value.Check(ImportServers, { json: 'x'.repeat(1_048_577), dryRun: true })).toBe(false);
  expect(Value.Check(ImportServers, { json: '{}', dryRun: true, keepPlain: [{ ...keepPlain[0], kind: 'arg' }] })).toBe(false);
  expect(Value.Check(SetSecret, { value: 'x'.repeat(16_384) })).toBe(true);
  expect(Value.Check(SetSecret, { value: '' })).toBe(false);
  expect(Value.Check(SetSecret, { value: 'x'.repeat(16_385) })).toBe(false);
});

it('bounds default loadouts and refuses a repeated skill or tool', () => {
  const role = { skills: ['id-1'], tools: [{ serverId: 'id-2', name: 'search' }] };
  const defaults = { version: 0, roles: { planner: role, implementer: role, reviewer: role } };
  const withPlanner = (planner: object) => ({ ...defaults, roles: { ...defaults.roles, planner } });
  const skills = (length: number) => Array.from({ length }, (_, index) => `id-${index}`);
  const tools = (length: number) => skills(length).map((serverId) => ({ serverId, name: 'search' }));
  expect(Value.Check(DefaultLoadouts, defaults)).toBe(true);
  expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, skills: ['id-1', 'id-1'] }))).toBe(false);
  expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, tools: [...role.tools, { name: 'search', serverId: 'id-2' }] }))).toBe(false);
  expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, tools: [...role.tools, { serverId: 'id-3', name: 'search' }] }))).toBe(true);
  expect(Value.Check(DefaultLoadouts, withPlanner({ skills: skills(100), tools: tools(200) }))).toBe(true);
  expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, skills: skills(101) }))).toBe(false);
  expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, tools: tools(201) }))).toBe(false);
  expect(Value.Check(DefaultLoadouts, { ...defaults, version: -1 })).toBe(false);
  expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, extra: [] }))).toBe(false);
  expect(Value.Check(DefaultLoadouts, { ...defaults, roles: { ...defaults.roles, owner: role } })).toBe(false);

  const pluginUuid = '11111111-2222-4333-8444-555555555555';
  expect(Value.Check(RoleLoadout, { skills: [], plugins: [pluginUuid], tools: [] })).toBe(true);
  expect(Value.Check(RoleLoadout, { skills: [], plugins: [pluginUuid, pluginUuid], tools: [] })).toBe(false);
  expect(Value.Check(RoleLoadout, { skills: [], plugins: skills(51), tools: [] })).toBe(false);

  const previewBase = {
    ready: false,
    toolCount: 0,
    warnings: [],
    skills: [],
    plugins: [{ pluginId: pluginUuid, name: 'acme-kit', version: 1, treeHash: 'a'.repeat(64), hiddenCharacters: 0 }],
    tools: [],
    secrets: [],
    problems: [
      { code: 'PLUGIN_ARCHIVED', subject: 'acme-kit' },
      { code: 'PLUGIN_MISSING', subject: 'missing-kit' },
      { code: 'LOCAL_MCP_UNSUPPORTED', subject: 'local-docs' },
    ],
  };
  expect(Value.Check(RolePreview, previewBase)).toBe(true);
  expect(Value.Check(RolePreview, { ...previewBase, plugins: undefined })).toBe(true);
  expect(Value.Check(RolePreview, { ...previewBase, problems: [{ code: 'UNKNOWN_PROBLEM', subject: 'x' }] })).toBe(false);
});

it('validates agent schemas and refuses unknown phases or extra fields', () => {
  const agentRow = {
    id: 'agent-1', name: 'planner', origin: 'builtin', phase: 'planning', model: null, skills: ['factory-planner'],
    tools: ['get_run_context'], latestVersion: 1, description: 'Plans a run.', sourceAgent: null, sourceRelease: 'dev',
    hiddenCharacters: 0, gitBranch: 'software-factory/agents', gitPath: 'agents/defaults/planner.agent.md',
    gitCommitSha: 'a'.repeat(40), updatedAt: at,
  };
  const agentVersion = {
    version: 1, contentHash: 'b'.repeat(64), author: 'release', note: null, createdAt: at, sourceRelease: 'dev',
    hiddenCharacters: 0, gitBranch: 'software-factory/agents', gitCommitSha: 'a'.repeat(40),
  };
  const agentSaved = { detail: { agent: agentRow, versions: [agentVersion] }, version: 1, created: true };
  expect(Value.Check(AgentSaved, agentSaved)).toBe(true);
  expect(Value.Check(AgentSaved, { ...agentSaved, extra: true })).toBe(false);
  expect(Value.Check(AgentPage, { items: [agentRow], nextCursor: null })).toBe(true);
  expect(Value.Check(AgentPage, { items: [{ ...agentRow, phase: 'unknown' }], nextCursor: null })).toBe(false);
  expect(Value.Check(AgentVersionContent, {
    version: 1, agentMd: '---\nname: planner\n---\nBody',
    frontmatter: { name: 'planner', description: 'Plans a run.', phase: 'planning', model: null, skills: [], tools: [] },
    body: 'Body', gitBranch: 'software-factory/agents', gitPath: 'agents/defaults/planner.agent.md', gitCommitSha: null,
  })).toBe(true);
  expect(Value.Check(CreateAgent, { agentMd: '---\nname: custom\n---\n', note: 'v1' })).toBe(true);
  expect(Value.Check(CreateAgent, { agentMd: '' })).toBe(false);
  expect(Value.Check(AddAgentVersion, { baseVersion: 1, agentMd: '---\nname: custom\n---\n' })).toBe(true);
  expect(Value.Check(AddAgentVersion, { baseVersion: 0, agentMd: 'x' })).toBe(false);
  expect(Value.Check(DuplicateAgent, { name: 'my-planner' })).toBe(true);
  expect(Value.Check(DuplicateAgent, { name: 'Bad Name' })).toBe(false);
  expect(Value.Check(GenerateAgent, { description: 'Create a security reviewer' })).toBe(true);
  expect(Value.Check(GenerateAgent, { description: '   ' })).toBe(false);
  expect(Value.Check(GeneratedAgent, { agentMd: '---\nname: x\n---\n' })).toBe(true);
});
