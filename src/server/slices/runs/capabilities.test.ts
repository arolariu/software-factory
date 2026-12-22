import Value from 'typebox/value';
import { expect, it, vi } from 'vitest';
import type { CopilotAccountsDto } from '../../../shared/slices/identity/schemas.js';
import { RunOptionsResponse, type StartRunDto } from '../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { TeamRunSettings } from '../settings/types.js';
import type { RunDefaults } from './store/store.js';
import { createRunCapabilities, type ActivePiece, type CatalogModel, type RunConnection } from './capabilities.js';
import { probeGit, type GitProbeResult } from './runtimes/factory-managed/git-exec.js';
import { marker } from './instructions/shared-instructions.js';
import { RunAccessLost, type GitHubPort, type IssueInfo, type RunPorts } from './types.js';

const requester = { id: 'alice' };
const granted = { issues: 'write', pull_requests: 'write', actions: 'write', checks: 'read', statuses: 'read', contents: 'write' };
const gpt5: CatalogModel = { id: 'gpt-5', name: 'GPT-5', supportedEfforts: ['low', 'high'], enabled: true };
const gpt5Mini: CatalogModel = { id: 'gpt-5-mini', name: 'GPT-5 mini', supportedEfforts: [], enabled: true };
const sonnet: CatalogModel = { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', supportedEfforts: ['high'], enabled: true };
const gemini: CatalogModel = { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', supportedEfforts: [], enabled: false };
const catalog = [gpt5, gpt5Mini, sonnet, gemini];
const both = ['github_managed', 'factory_managed'];
const listed = [
  { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low', 'high'], workModes: both },
  { id: 'gpt-5-mini', name: 'GPT-5 mini', family: 'openai', supportedEfforts: [], workModes: both },
  { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: ['high'], workModes: both },
];
const limits = {
  maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
  maxConflictAttempts: 3, conflictStageMs: 1_800_000,
};
const connection: RunConnection = {
  id: 'conn', repoId: 'repo', generation: 2, grantId: 'grant', provider: 'github', repositoryId: '7', scope: '5',
  target: { host: 'github.com', scope: 'org', project: null, name: 'repo' }, subject: '14', identityId: 'identity',
};
const classicGit: RunConnection = {
  ...connection, grantId: null, provider: 'local_git', targetBranch: 'main',
  runModes: ['factory_managed'], target: { ...connection.target, host: 'local' },
};
const account = { id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' } as const;
const issue: IssueInfo = {
  number: 42, id: 'I_42', url: 'https://github.com/org/repo/issues/42', state: 'open', title: 'Fix pagination on large imports',
  body: 'Imports over 10k rows lose their place.', assigneeLogins: [],
};
const start = (patch: Partial<StartRunDto> = {}): StartRunDto => ({
  startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot', workMode: 'github_managed', ...patch,
});

function world(gitProbe?: typeof probeGit) {
  const state = {
    settings: { mode: 'all' } as TeamRunSettings,
    connection: connection as RunConnection | undefined,
    access: 'valid' as 'valid' | 'denied' | 'unverified',
    accounts: { items: [account], defaultAccountId: 'copilot' } as CopilotAccountsDto,
    catalog: catalog as readonly CatalogModel[] | Error,
    portsError: undefined as Error | undefined,
    permissions: { ...granted } as Record<string, string> | null,
    repository: { id: '7', defaultBranch: 'main', canPush: true },
    assignable: true as boolean | Error,
    issue: issue as IssueInfo | null,
    defaults: undefined as RunDefaults | undefined,
    pieces: [] as ActivePiece[],
    git: { available: true, version: '2.45.0', reasonCode: null } as GitProbeResult,
    clock: 0,
    calls: [] as string[],
  };
  const github: Pick<GitHubPort, 'installationPermissions' | 'repository' | 'copilotAssignable' | 'viewer' | 'issue'> = {
    async installationPermissions() {
      state.calls.push('installationPermissions');
      return state.permissions;
    },
    async repository() {
      state.calls.push('repository');
      // A user-to-server token reaches only repositories where the GitHub App is installed.
      if (state.permissions === null) throw new ApiFailure('NOT_FOUND');
      return state.repository;
    },
    async copilotAssignable() {
      state.calls.push('copilotAssignable');
      if (state.assignable instanceof Error) throw state.assignable;
      return state.assignable;
    },
    async viewer() {
      return { login: 'alice', id: '14' };
    },
    async issue(issueNumber) {
      state.calls.push(`issue:${issueNumber}`);
      return state.issue;
    },
  };
  // Capabilities read only these GitHub methods.
  const ports = { github } as unknown as RunPorts;
  const capabilities = createRunCapabilities({
    settings: () => state.settings,
    connection: (_requester, connectionId) => connectionId === 'conn' ? state.connection : undefined,
    access: () => state.access,
    copilotAccounts: () => state.accounts,
    async models() {
      state.calls.push('models');
      if (state.catalog instanceof Error) throw state.catalog;
      return state.catalog;
    },
    async portsFor(_requester, connectionId, accountId) {
      state.calls.push(`portsFor:${connectionId}:${accountId}`);
      if (state.portsError) throw state.portsError;
      return ports;
    },
    defaults: () => state.defaults,
    activePieces: (repoId) => repoId === 'repo' ? state.pieces : [],
    probeGit: gitProbe ?? (async () => {
      state.calls.push('probeGit');
      return state.git;
    }),
    now: () => state.clock,
  });
  return { state, capabilities, github };
}
type State = ReturnType<typeof world>['state'];

function closed(reasonCode: string, copilotAccountId: string | null) {
  const reason = { available: false, reasonCode };
  return {
    copilotAccountId, start: reason, workModes: { github_managed: reason, factory_managed: reason },
    models: { availability: reason, items: [] }, defaults: null, limits,
  };
}

const gitUnavailable = { available: false, reasonCode: 'GIT_UNAVAILABLE' };
const refused = (code: string) => ({ code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code }] });

it('keeps Classic Git factory-only when Copilot, Git or repository writes are unavailable', async () => {
  const { state, capabilities } = world();
  state.connection = classicGit;
  const options = () => capabilities.options(requester, 'conn', {});
  state.repository.canPush = false;
  expect(await options()).toMatchObject({ start: { reasonCode: 'WRITE_ACCESS_REQUIRED' },
    workModes: { github_managed: { reasonCode: 'PLATFORM_UNSUPPORTED' } } });
  state.repository.canPush = true;
  state.git = { available: false, reasonCode: 'GIT_UNAVAILABLE', version: null };
  expect((await options()).start).toEqual(gitUnavailable);
  state.portsError = new RunAccessLost('REAUTH_REQUIRED');
  expect((await options()).start).toMatchObject({ available: false });
  state.accounts = { items: [], defaultAccountId: null };
  expect(await options()).toMatchObject({ start: { reasonCode: 'COPILOT_ACCOUNT_REQUIRED' },
    workModes: { github_managed: { reasonCode: 'PLATFORM_UNSUPPORTED' } } });
  expect(state.calls).not.toContain('installationPermissions');
});

it('offers both work modes when all preconditions are met', async () => {
  const { state, capabilities } = world();
  const options = await capabilities.options(requester, 'conn', {});
  expect(Value.Check(RunOptionsResponse, options)).toBe(true);
  expect(options).toEqual({
    copilotAccountId: 'copilot', start: { available: true },
    workModes: {
      github_managed: { available: true },
      factory_managed: { available: true },
    },
    models: { availability: { available: true }, items: listed },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' },
      merger: { model: 'auto' },
    },
    limits,
  });
  expect(state.calls).toEqual(['portsFor:conn:copilot', 'installationPermissions', 'repository', 'copilotAssignable', 'probeGit', 'models']);
});

it.each<[string, (state: State) => void, string, string | null]>([
  ['team runs are off', (state) => {
    state.settings = { mode: 'off' };
    state.connection = undefined;
  }, 'RUNS_DISABLED', null],
  ['the repository is not on github.com', (state) => {
    state.connection = { ...connection, target: { ...connection.target, host: 'github.example.com' } };
    state.access = 'denied';
  }, 'NOT_GITHUB_COM', null],
  ['the repository is on Azure DevOps', (state) => {
    state.connection = { ...connection, provider: 'azure_devops' };
  }, 'NOT_GITHUB_COM', null],
  ['no Copilot account is linked', (state) => {
    state.accounts = { items: [], defaultAccountId: null };
  }, 'COPILOT_ACCOUNT_REQUIRED', null],
  ['the Copilot account needs reauthorization', (state) => {
    state.accounts = { items: [{ ...account, state: 'needs_auth', entitlement: 'unverified' }], defaultAccountId: 'copilot' };
  }, 'COPILOT_REAUTH_REQUIRED', 'copilot'],
  ['the account is not entitled to the cloud agent', (state) => {
    state.accounts = { items: [{ ...account, entitlement: 'unavailable' }], defaultAccountId: 'copilot' };
  }, 'CLOUD_AGENT_UNAVAILABLE', 'copilot'],
  ['the GitHub App is not installed', (state) => {
    state.permissions = null;
  }, 'APP_NOT_INSTALLED', 'copilot'],
  ['the requester cannot push', (state) => {
    state.repository = { ...state.repository, canPush: false };
    state.permissions = {};
  }, 'WRITE_ACCESS_REQUIRED', 'copilot'],
])('cannot start when %s', async (_, arrange, reasonCode, copilotAccountId) => {
  const { state, capabilities } = world();
  arrange(state);
  const options = await capabilities.options(requester, 'conn', {});
  expect(options).toEqual(closed(reasonCode, copilotAccountId));
  expect(Value.Check(RunOptionsResponse, options)).toBe(true);
  expect(state.calls).not.toContain('models');
  await expect(capabilities.admit(requester, 'conn', start())).rejects.toMatchObject(refused(reasonCode));
});

it('offers runs to an account whose cloud agent entitlement is unverified', async () => {
  const verified = await world().capabilities.options(requester, 'conn', {});
  const { state, capabilities } = world();
  state.accounts = { items: [{ ...account, entitlement: 'unverified' }], defaultAccountId: 'copilot' };
  expect(await capabilities.options(requester, 'conn', {})).toEqual(verified);
  await expect(capabilities.admit(requester, 'conn', start())).resolves.toMatchObject({ copilotAccountId: 'copilot' });
});

it('checks the connection and its access before probing the repository', async () => {
  const { state, capabilities } = world();
  await expect(capabilities.options(requester, 'other', {})).rejects.toThrow('NOT_FOUND');
  state.access = 'denied';
  await expect(capabilities.options(requester, 'conn', {})).rejects.toThrow('ACCESS_DENIED');
  state.access = 'unverified';
  await expect(capabilities.options(requester, 'conn', {})).rejects.toThrow('ACCESS_UNVERIFIED');
  expect(state.calls).toEqual([]);
});

it('uses the Copilot account named by the query, or the default one', async () => {
  const { state, capabilities } = world();
  state.accounts = { items: [account, { ...account, id: 'work', accountLabel: 'alice-work' }], defaultAccountId: null };
  expect(await capabilities.options(requester, 'conn', {})).toEqual(closed('COPILOT_ACCOUNT_REQUIRED', null));
  expect((await capabilities.options(requester, 'conn', { copilotAccountId: 'work' })).copilotAccountId).toBe('work');
  expect(state.calls[0]).toBe('portsFor:conn:work');
  expect(await capabilities.options(requester, 'conn', { copilotAccountId: 'unknown' })).toEqual(closed('COPILOT_ACCOUNT_REQUIRED', null));
});

it('requires the shared run permissions and probes mode-specific permissions independently', async () => {
  // Missing any shared permission (contents: write, pull_requests: write, issues: read, actions: read, checks: read, statuses: read) closes both modes.
  const sharedShort = [
    ['contents', 'read'], ['pull_requests', 'read'], ['issues', null], ['actions', null], ['checks', null], ['statuses', null],
  ] as const;
  for (const [name, level] of sharedShort) {
    const { state, capabilities } = world();
    const permissions: Record<string, string> = { ...granted };
    if (level === null) delete permissions[name];
    else permissions[name] = level;
    state.permissions = permissions;
    expect(await capabilities.options(requester, 'conn', {})).toEqual(closed('PERMISSIONS_MISSING', 'copilot'));
    expect(state.calls).not.toContain('copilotAssignable');
    expect(state.calls).not.toContain('probeGit');
  }

  // Missing issues: write or actions: write disables only github_managed; factory_managed stays available!
  for (const [name, level] of [['issues', 'read'], ['actions', 'read']] as const) {
    const { state, capabilities } = world();
    state.permissions = { ...granted, [name]: level };
    expect(await capabilities.options(requester, 'conn', {})).toMatchObject({
      start: { available: true },
      workModes: {
        github_managed: { available: false, reasonCode: 'PERMISSIONS_MISSING' },
        factory_managed: { available: true },
      },
      defaults: { workMode: 'factory_managed', merger: { model: 'gpt-5' } },
    });
    expect(state.calls).not.toContain('copilotAssignable');
    await expect(capabilities.admit(requester, 'conn', start({ workMode: 'github_managed' }))).rejects.toThrow('CAPABILITY_UNAVAILABLE');
    await expect(capabilities.admit(requester, 'conn', start({ workMode: 'factory_managed' }))).resolves.toMatchObject({
      workMode: 'factory_managed',
    });
  }

  const { state, capabilities } = world();
  state.permissions = { ...granted, checks: 'write', statuses: 'write' };
  expect((await capabilities.options(requester, 'conn', {})).start).toEqual({ available: true });
});

it('keeps factory_managed available when Copilot is not assignable, and refuses start only if git is also unavailable', async () => {
  const { state, capabilities } = world();
  state.assignable = false;
  const unassignable = { available: false, reasonCode: 'COPILOT_NOT_ASSIGNABLE' };
  expect(await capabilities.options(requester, 'conn', {})).toMatchObject({
    start: { available: true },
    workModes: { github_managed: unassignable, factory_managed: { available: true } },
    defaults: { workMode: 'factory_managed' },
  });
  await expect(capabilities.admit(requester, 'conn', start({ workMode: 'github_managed' }))).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  await expect(capabilities.admit(requester, 'conn', start({ workMode: 'factory_managed' }))).resolves.toMatchObject({
    workMode: 'factory_managed',
  });

  // When git is also unavailable, neither mode can start and the primary reason preserves GitHub-managed's refusal.
  const bothDown = world();
  bothDown.state.assignable = false;
  bothDown.state.git = { available: false, version: null, reasonCode: 'GIT_UNAVAILABLE' };
  const offer = await bothDown.capabilities.options(requester, 'conn', {});
  expect(offer.defaults).toBeNull();
  expect(offer).toMatchObject({
    start: unassignable,
    workModes: { github_managed: unassignable, factory_managed: gitUnavailable },
  });
  expect(Object.keys(offer.workModes).sort()).toEqual(['factory_managed', 'github_managed']);
});

it('keeps factory_managed available when the GitHub copilotAssignable probe throws, without caching the failure', async () => {
  const { state, capabilities } = world();
  state.assignable = new ApiFailure('PROVIDER_ERROR');
  const options = await capabilities.options(requester, 'conn', {});
  expect(options).toMatchObject({
    start: { available: true },
    workModes: {
      github_managed: { available: false, reasonCode: 'COPILOT_ASSIGNMENT_UNVERIFIED' },
      factory_managed: { available: true },
    },
    defaults: { workMode: 'factory_managed', merger: { model: 'gpt-5' } },
  });
  await expect(capabilities.admit(requester, 'conn', start({ workMode: 'github_managed' }))).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  await expect(capabilities.admit(requester, 'conn', start({ workMode: 'factory_managed' }))).resolves.toMatchObject({
    workMode: 'factory_managed',
  });

  // Once the transient GraphQL probe recovers, the next options() call sees github_managed available again.
  state.assignable = true;
  expect(await capabilities.options(requester, 'conn', {})).toMatchObject({
    start: { available: true },
    workModes: { github_managed: { available: true }, factory_managed: { available: true } },
  });
});

it('offers factory_managed when the owner allows only factory-managed runs, and reports GIT_UNAVAILABLE when git is missing', async () => {
  const { state, capabilities } = world();
  state.settings = { mode: 'factory_managed' };
  expect(await capabilities.options(requester, 'conn', {})).toMatchObject({
    start: { available: true },
    workModes: { github_managed: { available: false, reasonCode: 'MODE_DISABLED' }, factory_managed: { available: true } },
    defaults: { workMode: 'factory_managed', merger: { model: 'gpt-5' } },
  });
  expect(state.calls).not.toContain('copilotAssignable');
  await expect(capabilities.admit(requester, 'conn', start({ workMode: 'github_managed' }))).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  await expect(capabilities.admit(requester, 'conn', start({ workMode: 'factory_managed' }))).resolves.toMatchObject({
    workMode: 'factory_managed',
  });

  const noGit = world();
  noGit.state.settings = { mode: 'factory_managed' };
  noGit.state.git = { available: false, version: null, reasonCode: 'GIT_UNAVAILABLE' };
  expect(await noGit.capabilities.options(requester, 'conn', {})).toMatchObject({
    start: gitUnavailable,
    workModes: { github_managed: { available: false, reasonCode: 'MODE_DISABLED' }, factory_managed: gitUnavailable },
  });
  await expect(noGit.capabilities.admit(requester, 'conn', start({ workMode: 'factory_managed' }))).rejects.toThrow('CAPABILITY_UNAVAILABLE');
});

it('names lost access as the start reason and does not cache failures', async () => {
  const { state, capabilities } = world();
  state.portsError = new RunAccessLost('ACCOUNT_CHANGED');
  expect(await capabilities.options(requester, 'conn', {})).toEqual(closed('ACCOUNT_CHANGED', 'copilot'));
  state.portsError = new ApiFailure('PROVIDER_ERROR');
  await expect(capabilities.options(requester, 'conn', {})).rejects.toThrow('PROVIDER_ERROR');
  state.portsError = undefined;
  expect((await capabilities.options(requester, 'conn', {})).start).toEqual({ available: true });
  expect(state.calls.filter((call) => call.startsWith('portsFor'))).toHaveLength(3);
});

it('lists the models as unavailable when the catalog fails', async () => {
  const { state, capabilities } = world();
  state.catalog = new ApiFailure('COPILOT_REAUTH_REQUIRED');
  const options = await capabilities.options(requester, 'conn', {});
  expect(options).toMatchObject({
    start: { available: true }, models: { availability: { available: false, reasonCode: 'MODELS_UNAVAILABLE' }, items: [] },
    defaults: null,
  });
  expect(Value.Check(RunOptionsResponse, options)).toBe(true);
  await expect(capabilities.admit(requester, 'conn', start())).rejects.toMatchObject(refused('MODELS_UNAVAILABLE'));

  state.catalog = catalog.map((model) => ({ ...model, enabled: false }));
  expect(await capabilities.options(requester, 'conn', {}))
    .toMatchObject({ models: { availability: { available: true }, items: [] }, defaults: null });
});

it('prefers a reviewer from another family in the defaults', async () => {
  const { state, capabilities } = world();
  state.catalog = [gpt5Mini, gpt5, sonnet];
  expect((await capabilities.options(requester, 'conn', {})).defaults).toEqual({
    workMode: 'github_managed', planner: { model: 'gpt-5-mini' }, implementer: { model: 'gpt-5-mini' },
    reviewer: { model: 'claude-sonnet-4' }, merger: { model: 'auto' },
  });
  state.catalog = [gpt5, gpt5Mini];
  expect((await capabilities.options(requester, 'conn', {})).defaults).toEqual({
    workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'gpt-5' },
    merger: { model: 'auto' },
  });
});

it('defaults to the saved available work mode, else GitHub-managed, else factory-managed', async () => {
  const { state, capabilities } = world();
  const workMode = async () => (await capabilities.options(requester, 'conn', {})).defaults?.workMode;
  expect(await workMode()).toBe('github_managed');
  state.defaults = {
    workMode: 'factory_managed', plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null,
  };
  expect(await workMode()).toBe('factory_managed');
  state.git = { available: false, version: null, reasonCode: 'GIT_UNAVAILABLE' };
  state.clock += 60_000;
  expect(await workMode()).toBe('github_managed');
});

it('uses the saved defaults while they are available', async () => {
  const { state, capabilities } = world();
  state.defaults = {
    workMode: 'github_managed', plannerModel: 'gpt-5-mini', implementerModel: 'claude-sonnet-4', reviewerModel: 'gpt-5-mini',
    mergerModel: 'claude-sonnet-4',
  };
  expect((await capabilities.options(requester, 'conn', {})).defaults).toEqual({
    workMode: 'github_managed', planner: { model: 'gpt-5-mini' }, implementer: { model: 'claude-sonnet-4' },
    reviewer: { model: 'gpt-5-mini' }, merger: { model: 'claude-sonnet-4' },
  });
  state.defaults = {
    workMode: 'nonsense', plannerModel: 'gemini-2.5-pro', implementerModel: 'gemini-2.5-pro', reviewerModel: 'retired-model',
    mergerModel: 'retired-model',
  };
  expect((await capabilities.options(requester, 'conn', {})).defaults).toEqual({
    workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' },
    merger: { model: 'auto' },
  });
});

it("defaults the planner to the implementer's model unless a saved planner is enabled", async () => {
  const { state, capabilities } = world();
  const planner = async () => (await capabilities.options(requester, 'conn', {})).defaults?.planner;
  state.defaults = {
    workMode: null, plannerModel: null, implementerModel: 'claude-sonnet-4', reviewerModel: null, mergerModel: null,
  };
  expect(await planner()).toEqual({ model: 'claude-sonnet-4' });
  state.defaults = {
    workMode: null, plannerModel: 'retired-model', implementerModel: 'claude-sonnet-4', reviewerModel: null, mergerModel: null,
  };
  expect(await planner()).toEqual({ model: 'claude-sonnet-4' });
  state.defaults = {
    workMode: null, plannerModel: 'gpt-5-mini', implementerModel: 'claude-sonnet-4', reviewerModel: null, mergerModel: null,
  };
  expect(await planner()).toEqual({ model: 'gpt-5-mini' });
});

it("falls back from an absent or unavailable merger to the implementer without changing other roles", async () => {
  const { state, capabilities } = world();
  const defaults = async () => (await capabilities.options(requester, 'conn', {})).defaults;
  state.defaults = {
    workMode: null, plannerModel: 'gpt-5-mini', implementerModel: 'claude-sonnet-4',
    reviewerModel: 'gpt-5-mini', mergerModel: null,
  };
  expect(await defaults()).toEqual({
    workMode: 'github_managed', planner: { model: 'gpt-5-mini' }, implementer: { model: 'claude-sonnet-4' },
    reviewer: { model: 'gpt-5-mini' }, merger: { model: 'auto' },
  });
  expect((await capabilities.admit(requester, 'conn', start())).merger.model).toBe('auto');
  state.defaults = { ...state.defaults, mergerModel: 'gemini-2.5-pro' };
  expect(await defaults()).toMatchObject({
    planner: { model: 'gpt-5-mini' }, implementer: { model: 'claude-sonnet-4' },
    reviewer: { model: 'gpt-5-mini' }, merger: { model: 'auto' },
  });
  expect((await capabilities.admit(requester, 'conn', start())).merger.model).toBe('auto');
  state.defaults = { ...state.defaults, mergerModel: 'retired-model' };
  expect((await capabilities.admit(requester, 'conn', start())).merger.model).toBe('auto');
  expect((await capabilities.admit(requester, 'conn', start({ merger: { model: 'auto' } }))).merger.model).toBe('auto');
});

it('caches the probe for 60 seconds', async () => {
  const { state, capabilities } = world();
  state.accounts = { items: [account, { ...account, id: 'work' }], defaultAccountId: 'copilot' };
  const probes = () => state.calls.filter((call) => call.startsWith('portsFor'));
  await capabilities.options(requester, 'conn', {});
  state.clock = 59_999;
  state.assignable = false;
  expect((await capabilities.options(requester, 'conn', {})).workModes.github_managed).toEqual({ available: true });
  expect(probes()).toEqual(['portsFor:conn:copilot']);
  await capabilities.options(requester, 'conn', { copilotAccountId: 'work' });
  expect(probes()).toEqual(['portsFor:conn:copilot', 'portsFor:conn:work']);
  state.clock = 60_000;
  expect((await capabilities.options(requester, 'conn', {})).workModes.github_managed)
    .toEqual({ available: false, reasonCode: 'COPILOT_NOT_ASSIGNABLE' });
  expect(probes()).toEqual(['portsFor:conn:copilot', 'portsFor:conn:work', 'portsFor:conn:copilot']);
});

it.each([connection, classicGit])('rechecks host Git for a factory-managed start on $provider despite a warm Git cache', async (target) => {
  const { state, capabilities } = world(probeGit);
  state.connection = target;
  const options = () => capabilities.options(requester, 'conn', {});
  expect((await options()).workModes.factory_managed.available).toBe(true);
  try {
    vi.stubEnv('PATH', '');
    expect((await options()).workModes.factory_managed.available).toBe(true);
    await expect(capabilities.admit(requester, 'conn', start({ workMode: 'factory_managed' })))
      .rejects.toMatchObject(refused('GIT_UNAVAILABLE'));
    expect((await options()).workModes.factory_managed).toEqual(gitUnavailable);
    vi.unstubAllEnvs();
    const refreshed = await capabilities.options(requester, 'conn', { refresh: '1' });
    expect(refreshed.workModes.factory_managed).toEqual({ available: true });
    expect((await options()).workModes.factory_managed.available).toBe(true);
    if (target.provider === 'github') {
      await expect(capabilities.admit(requester, 'conn', start())).resolves.toMatchObject({ workMode: 'github_managed' });
    }
  } finally {
    vi.unstubAllEnvs();
    await probeGit({ force: true });
  }
});

it.each([
  ['lost', false, 'COPILOT_NOT_ASSIGNABLE'],
  ['unverified', new ApiFailure('PROVIDER_ERROR'), 'COPILOT_ASSIGNMENT_UNVERIFIED'],
] as const)('discards a cached offer when assignment is %s at start', async (_, assignment, reason) => {
  const { state, capabilities } = world();
  expect((await capabilities.options(requester, 'conn', {})).workModes.github_managed.available).toBe(true);
  state.assignable = assignment;
  await expect(capabilities.admit(requester, 'conn', start())).rejects.toMatchObject(refused(reason));
  state.assignable = false;
  expect((await capabilities.options(requester, 'conn', {})).workModes.github_managed)
    .toEqual({ available: false, reasonCode: 'COPILOT_NOT_ASSIGNABLE' });
});

it('rechecks repository permissions on explicit refresh even inside the offer lifetime', async () => {
  const { state, capabilities } = world();
  state.repository.canPush = false;
  expect(await capabilities.options(requester, 'conn', {})).toEqual(closed('WRITE_ACCESS_REQUIRED', 'copilot'));
  state.repository.canPush = true;
  expect((await capabilities.options(requester, 'conn', { refresh: '1' })).start.available).toBe(true);
  expect((await capabilities.options(requester, 'conn', {})).start.available).toBe(true);
});

it('refuses a run and discards the cached offer if push access disappears at the final repository read', async () => {
  const { state, capabilities, github } = world();
  expect((await capabilities.options(requester, 'conn', {})).start.available).toBe(true);
  vi.spyOn(github, 'repository').mockResolvedValueOnce(state.repository);
  state.repository = { ...state.repository, canPush: false };
  await expect(capabilities.admit(requester, 'conn', start())).rejects.toMatchObject(refused('WRITE_ACCESS_REQUIRED'));
  expect(await capabilities.options(requester, 'conn', {})).toEqual(closed('WRITE_ACCESS_REQUIRED', 'copilot'));
});

it('refuses a stale connection generation both before launch and during the final issue read', async () => {
  const { state, capabilities, github } = world();
  state.connection = classicGit;
  const input = { ...start({ workMode: 'factory_managed' }), expectedConnectionGeneration: 1 };
  await expect(capabilities.admit(requester, 'conn', input)).rejects.toMatchObject(refused('GENERATION_ADVANCED'));
  expect(state.calls).toEqual([]);
  vi.spyOn(github, 'issue').mockImplementationOnce(async () => {
    state.connection = { ...classicGit, generation: 3, targetBranch: 'release' };
    return issue;
  });
  await expect(capabilities.admit(requester, 'conn', { ...input, expectedConnectionGeneration: 2 }))
    .rejects.toMatchObject(refused('GENERATION_ADVANCED'));
  await expect(capabilities.admit(requester, 'conn', { ...input, expectedConnectionGeneration: 3 }))
    .resolves.toMatchObject({ connectionGeneration: 3 });
});

it('admits a run bound to the connection, the requester and the issue', async () => {
  const { state, capabilities } = world();
  expect(await capabilities.admit(requester, 'conn', start())).toEqual({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 2,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42,
    title: 'Fix pagination on large imports', issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'github_managed',
    customInstructions: null,
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'auto', reasoningEffort: null },
  });
  expect(state.calls).toContain('issue:42');
});

it('admits a GitHub-managed run with only a planner model', async () => {
  const { state, capabilities } = world();
  const admit = (input: Partial<StartRunDto>) => capabilities.admit(requester, 'conn', start(input));
  // Copilot's work in the pull request runs on GitHub's Auto model, so the planner's effort and any other model are left out.
  expect(await admit({
    planner: { model: 'gpt-5-mini', reasoningEffort: 'high' }, implementer: { model: 'gemini-2.5-pro', reasoningEffort: 'low' },
    reviewer: { model: 'retired-model' }, merger: { model: 'claude-sonnet-4' },
  })).toMatchObject({
    workMode: 'github_managed', planner: { model: 'gpt-5-mini', reasoningEffort: null },
    implementer: { model: 'auto', reasoningEffort: null }, reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  });

  for (const model of ['gemini-2.5-pro', 'retired-model']) {
    await expect(admit({ planner: { model } }), model).rejects.toThrow('INVALID_REQUEST');
    await expect(admit({ merger: { model } }), model).rejects.toThrow('INVALID_REQUEST');
  }
  state.catalog = [];
  await expect(admit({})).rejects.toThrow('INVALID_REQUEST');
  expect(state.calls.filter((call) => call.startsWith('issue'))).toEqual(['issue:42']);
});

it('trims and persists optional custom instructions with the admitted run', async () => {
  const { capabilities } = world();
  const withInstructions = await capabilities.admit(
    requester, 'conn', start({ customInstructions: '  Prefer cursor-keyset pagination.\nKeep the API stable.  ' }),
  );
  expect(withInstructions.customInstructions).toBe('Prefer cursor-keyset pagination.\nKeep the API stable.');
  expect((await capabilities.admit(requester, 'conn', start({ customInstructions: ' \n\t ' }))).customInstructions).toBeNull();
});

it('admits the requested planner, or else the default one', async () => {
  const { state, capabilities } = world();
  const planner = async (input: Partial<StartRunDto>) => (await capabilities.admit(requester, 'conn', start(input))).planner;
  expect(await planner({ planner: { model: 'claude-sonnet-4' } })).toEqual({ model: 'claude-sonnet-4', reasoningEffort: null });
  // The default planner is the one the options offer, whatever implementer the request names.
  expect(await planner({ implementer: { model: 'claude-sonnet-4' } })).toEqual({ model: 'gpt-5', reasoningEffort: null });
  state.defaults = {
    workMode: null, plannerModel: 'gpt-5-mini', implementerModel: null, reviewerModel: null, mergerModel: null,
  };
  expect(await planner({})).toEqual({ model: 'gpt-5-mini', reasoningEffort: null });
});

it.each(['github_managed', 'factory_managed'] as const)('identifies a withdrawn %s planner without substituting another model', async (workMode) => {
  const { state, capabilities } = world();
  const { planner } = (await capabilities.options(requester, 'conn', {})).defaults!;
  state.catalog = [sonnet];
  await expect(capabilities.admit(requester, 'conn', start({ workMode, planner }))).rejects.toMatchObject({
    code: 'INVALID_REQUEST', fields: [{ field: 'planner.model', code: 'MODEL_UNAVAILABLE' }],
  });
  expect(state.calls).not.toContain('issue:42');
});

it('admits and pins a valid merger override ahead of the saved default', async () => {
  const { state, capabilities } = world();
  state.defaults = {
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: 'gpt-5-mini',
  };
  expect((await capabilities.admit(requester, 'conn', start())).merger)
    .toEqual({ model: 'gpt-5-mini', reasoningEffort: null });
  expect((await capabilities.admit(requester, 'conn', start({ merger: { model: 'claude-sonnet-4' } }))).merger)
    .toEqual({ model: 'claude-sonnet-4', reasoningEffort: null });
});

it('admits a factory-managed run with per-role models, reasoning efforts, auto merger resolution, and sameFamily', async () => {
  const { state, capabilities } = world();
  const admit = (input: Partial<StartRunDto> = {}) =>
    capabilities.admit(requester, 'conn', start({ workMode: 'factory_managed', ...input }));

  // Defaults + cross-family reviewer + auto merger resolving to implementer model.
  expect(await admit()).toMatchObject({
    workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: null },
    implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });

  // Explicit per-role models, reasoningEffort, same-family reviewer, and merger: 'auto' -> implementer.model.
  expect(await admit({
    planner: { model: 'gpt-5', reasoningEffort: 'low' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'gpt-5-mini' },
    merger: { model: 'auto', reasoningEffort: 'low' },
  })).toMatchObject({
    workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: 'low' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'gpt-5-mini', reasoningEffort: null, sameFamily: true },
    merger: { model: 'gpt-5', reasoningEffort: 'low' },
  });

  // Explicit supported merger model.
  expect(await admit({
    implementer: { model: 'gpt-5' },
    merger: { model: 'claude-sonnet-4', reasoningEffort: 'high' },
  })).toMatchObject({
    merger: { model: 'claude-sonnet-4', reasoningEffort: 'high' },
  });

  // Unsupported model or unsupported reasoningEffort rejects with INVALID_REQUEST.
  await expect(admit({ planner: { model: 'gemini-2.5-pro' } })).rejects.toThrow('INVALID_REQUEST');
  await expect(admit({ implementer: { model: 'retired-model' } })).rejects.toThrow('INVALID_REQUEST');
  await expect(admit({ reviewer: { model: 'retired-model' } })).rejects.toThrow('INVALID_REQUEST');
  await expect(admit({ merger: { model: 'retired-model' } })).rejects.toThrow('INVALID_REQUEST');
  await expect(admit({ planner: { model: 'gpt-5', reasoningEffort: 'extreme' } })).rejects.toThrow('INVALID_REQUEST');
  await expect(admit({ implementer: { model: 'gpt-5-mini', reasoningEffort: 'low' } })).rejects.toThrow('INVALID_REQUEST');
  await expect(admit({ reviewer: { model: 'claude-sonnet-4', reasoningEffort: 'low' } })).rejects.toThrow('INVALID_REQUEST');
  await expect(admit({ merger: { model: 'claude-sonnet-4', reasoningEffort: 'low' } })).rejects.toThrow('INVALID_REQUEST');

  // Refused when git is unavailable.
  state.git = { available: false, version: null, reasonCode: 'GIT_UNAVAILABLE' };
  state.clock += 60_000;
  await expect(admit()).rejects.toThrow('CAPABILITY_UNAVAILABLE');
});

it('never calls github.copilotAssignable on a cold probe cache when admitting factory_managed under mode all', async () => {
  const { state, capabilities } = world();
  state.settings = { mode: 'all' };
  const admitted = await capabilities.admit(requester, 'conn', start({ workMode: 'factory_managed' }));
  expect(admitted).toMatchObject({ workMode: 'factory_managed' });
  expect(state.calls).not.toContain('copilotAssignable');
  expect(state.calls).toContain('probeGit');
});

it('refuses an unknown work mode with CAPABILITY_UNAVAILABLE', async () => {
  const { capabilities } = world();
  await expect(capabilities.admit(requester, 'conn', start({ workMode: 'copilot_managed' }))).rejects.toThrow('CAPABILITY_UNAVAILABLE');
});

it('refuses a start when access is lost after the probe', async () => {
  const { state, capabilities, github } = world();
  vi.spyOn(github, 'repository').mockImplementationOnce(async () => {
    state.portsError = new RunAccessLost('REAUTH_REQUIRED');
    return state.repository;
  });
  await expect(capabilities.admit(requester, 'conn', start())).rejects.toMatchObject(refused('REAUTH_REQUIRED'));
  expect(await capabilities.options(requester, 'conn', {})).toEqual(closed('REAUTH_REQUIRED', 'copilot'));
});

it('refuses a closed issue with ISSUE_CHANGED', async () => {
  const { state, capabilities } = world();
  state.issue = { ...issue, state: 'closed' };
  await expect(capabilities.admit(requester, 'conn', start())).rejects.toThrow('ISSUE_CHANGED');
  state.issue = null;
  await expect(capabilities.admit(requester, 'conn', start())).rejects.toThrow('NOT_FOUND');
  for (const workItemKey of ['0', '042', '4.2', 'abc', '99999999999999999999']) {
    await expect(capabilities.admit(requester, 'conn', start({ workItemKey }))).rejects.toThrow('INVALID_REQUEST');
  }
  expect(state.calls.filter((call) => call.startsWith('issue'))).toEqual(['issue:42', 'issue:42']);
});

it('refuses a repository that no longer matches the connection', async () => {
  const { state, capabilities } = world();
  state.repository = { ...state.repository, id: '9' };
  await expect(capabilities.admit(requester, 'conn', start())).rejects.toThrow('ACCESS_DENIED');
});

it("refuses an issue that is a piece of an active run, by the run's records or by the piece's marker", async () => {
  const { state, capabilities } = world();
  const admit = () => capabilities.admit(requester, 'conn', start());
  state.pieces = [{ runId: 'run-7', pieceId: 'p1', issueNumber: 41 }, { runId: 'run-7', pieceId: 'p2', issueNumber: 42 }];
  await expect(admit()).rejects.toThrow('PIECE_OF_ACTIVE_RUN');
  // A piece whose issue the run hasn't recorded yet is known by the marker it was filed with.
  state.pieces = [{ runId: 'run-7', pieceId: 'p2', issueNumber: null }];
  state.issue = { ...issue, body: `Scope\n\n${marker('run-7', 'issue:p2')}` };
  await expect(admit()).rejects.toThrow('PIECE_OF_ACTIVE_RUN');
  for (const body of [`Scope\n\n${marker('run-8', 'issue:p2')}`, `Scope\n\n${marker('run-7', 'issue:p3')}`, 'Mentions issue:p2.']) {
    state.issue = { ...issue, body };
    await expect(admit(), body).resolves.toMatchObject({ workItemKey: '42', parentIssueNumber: 42 });
  }
});

it('offers runs on any github.com connection while they are on', () => {
  const { state, capabilities } = world();
  expect(capabilities.offered(requester, 'conn')).toBe(true);
  expect(capabilities.offered(requester, 'other')).toBe(false);
  state.connection = { ...connection, target: { ...connection.target, host: 'github.example.com' } };
  expect(capabilities.offered(requester, 'conn')).toBe(false);
  state.connection = { ...connection, provider: 'azure_devops' };
  expect(capabilities.offered(requester, 'conn')).toBe(false);
  state.connection = connection;
  state.settings = { mode: 'factory_managed' };
  expect(capabilities.offered(requester, 'conn')).toBe(true);
  state.settings = { mode: 'off' };
  expect(capabilities.offered(requester, 'conn')).toBe(false);
  expect(state.calls).toEqual([]);
});

it('offers a work mode only while the owner enables it', () => {
  const { state, capabilities } = world();
  expect(capabilities.offered(requester, 'conn', 'github_managed')).toBe(true);
  state.settings = { mode: 'factory_managed' };
  expect(capabilities.offered(requester, 'conn', 'factory_managed')).toBe(true);
  expect(capabilities.offered(requester, 'conn', 'github_managed')).toBe(false);
  state.settings = { mode: 'off' };
  expect(capabilities.offered(requester, 'conn', 'factory_managed')).toBe(false);
});
