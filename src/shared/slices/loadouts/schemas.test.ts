import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  MAX_ROLE_PLUGINS,
  MAX_ROLE_SKILLS,
  MAX_ROLE_TOOLS,
  TOOL_WARNING_THRESHOLD,
} from './constants.js';
import { DefaultLoadouts, LoadoutPreview, RoleLoadout, RolePreview } from './schemas.js';

describe('loadouts shared schemas', () => {
  it('bounds default loadouts, exposes TOOL_WARNING_THRESHOLD, and refuses repeated skills, plugins, or tools', () => {
    expect(TOOL_WARNING_THRESHOLD).toBe(25);
    const role = { skills: ['id-1'], tools: [{ serverId: 'id-2', name: 'search' }] };
    const defaults = { version: 0, roles: { planner: role, implementer: role, reviewer: role } };
    const withPlanner = (planner: object) => ({ ...defaults, roles: { ...defaults.roles, planner } });
    const ids = (length: number) => Array.from({ length }, (_, index) => `id-${index}`);
    const tools = (length: number) => ids(length).map((serverId) => ({ serverId, name: 'search' }));

    expect(Value.Check(DefaultLoadouts, defaults)).toBe(true);
    expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, skills: ['id-1', 'id-1'] }))).toBe(false);
    expect(
      Value.Check(DefaultLoadouts, withPlanner({ ...role, tools: [...role.tools, { name: 'search', serverId: 'id-2' }] })),
    ).toBe(false);
    expect(
      Value.Check(DefaultLoadouts, withPlanner({ ...role, tools: [...role.tools, { serverId: 'id-3', name: 'search' }] })),
    ).toBe(true);
    expect(Value.Check(DefaultLoadouts, withPlanner({ skills: ids(MAX_ROLE_SKILLS), tools: tools(MAX_ROLE_TOOLS) }))).toBe(true);
    expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, skills: ids(MAX_ROLE_SKILLS + 1) }))).toBe(false);
    expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, tools: tools(MAX_ROLE_TOOLS + 1) }))).toBe(false);
    expect(Value.Check(DefaultLoadouts, { ...defaults, version: -1 })).toBe(false);
    expect(Value.Check(DefaultLoadouts, withPlanner({ ...role, extra: [] }))).toBe(false);
    expect(Value.Check(DefaultLoadouts, { ...defaults, roles: { ...defaults.roles, owner: role } })).toBe(false);

    const pluginUuid = '11111111-2222-4333-8444-555555555555';
    expect(Value.Check(RoleLoadout, { skills: [], plugins: [pluginUuid], tools: [] })).toBe(true);
    expect(Value.Check(RoleLoadout, { skills: [], plugins: [pluginUuid, pluginUuid], tools: [] })).toBe(false);
    expect(Value.Check(RoleLoadout, { skills: [], plugins: ids(MAX_ROLE_PLUGINS + 1), tools: [] })).toBe(false);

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
    expect(
      Value.Check(LoadoutPreview, {
        roles: { planner: previewBase, implementer: previewBase, reviewer: previewBase },
      }),
    ).toBe(true);
  });
});
