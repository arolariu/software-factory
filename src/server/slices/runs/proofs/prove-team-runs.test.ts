import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { inspectCatalogWithSdk } from '../../identity/copilot-catalog.js';
import { createGitHubRest } from '../../../core/provider/github-rest.js';
import type { ProofReceipt } from './proof-steps.js';
import { agentTaskReader, runProofCli, terminalIo } from './prove-team-runs.js';

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
vi.mock('../../identity/copilot-catalog.js', () => ({ inspectCatalogWithSdk: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const env = { FACTORY_GITHUB_CLIENT_ID: 'Iv1.proofs' };
const args = ['--repo', 'https://github.com/org/repo', '--repo-id', '7', '--user-id', '14', '--proofs', '10',
  '--receipt', 'receipts.json', '--model', 'gpt-5'];
const replaced = (flag: string, value: string) => args.map((arg, index) => (args[index - 1] === flag ? value : arg));
const without = (flag: string) => args.filter((arg, index) => arg !== flag && args[index - 1] !== flag);
const authorizationFailure = 'GitHub did not authorize the device. No proof ran.';

function terminal(answer = 'run proofs on org/repo') {
  const shown: string[] = [];
  const written: [string, string][] = [];
  const io = {
    terminal: true,
    ask: vi.fn(async (_question: string) => answer),
    show: (line: string) => { shown.push(line); },
    writeReceipt: vi.fn(async (path: string, json: string) => { written.push([path, json]); }),
  };
  return { io, shown, written };
}

// GitHub as the proofs see it: the device flow, the viewer and their personal repository, and the calls Proof 5 makes for
// GitHub-managed work, where Copilot's task has already pushed pull request #46 and a @copilot comment moves its head.
function github({
  user = 14, repo = 7, owner = { id: 14, type: 'User' }, push = true, denied = false, token = 'ghu_proof_token',
  userStatus = 200,
} = {}) {
  let issues = 42;
  let commented = false;
  const created = (data: unknown) => Response.json(data, { status: 201 });
  const task = {
    id: 'task-1', state: 'completed', created_at: '2026-11-28T10:00:00Z', html_url: 'https://github.com/org/repo/copilot/tasks/task-1',
    creator: { id: 14 }, artifacts: [{ type: 'pull', data: { id: 5046 } }], sessions: [{ model: 'gpt-5' }, { model: null }],
  };
  const routes: Record<string, () => Response> = {
    'POST https://github.com/login/device/code': () => Response.json({
      device_code: 'private-device', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device',
      expires_in: 900, interval: 5,
    }),
    'POST https://github.com/login/oauth/access_token': () => Response.json(denied ? { error: 'access_denied' } : {
      access_token: token, refresh_token: 'ghr_private_refresh', token_type: 'bearer', expires_in: 28_800,
    }),
    'GET https://api.github.com/user': () => Response.json({ login: 'alice', id: user }, { status: userStatus }),
    'GET https://api.github.com/repos/org/repo': () => Response.json({
      id: repo, default_branch: 'main', owner, permissions: { push },
    }),
    'POST https://api.github.com/repos/org/repo/issues': () => {
      issues += 1;
      return created({ number: issues, id: 1_000 + issues, html_url: `https://github.com/org/repo/issues/${issues}` });
    },
    'POST https://api.github.com/repos/org/repo/issues/43/sub_issues': () => created({}),
    'GET https://api.github.com/repos/org/repo/issues/43/sub_issues': () => Response.json([{ id: 1_044 }, { id: 1_045 }]),
    'POST https://api.github.com/repos/org/repo/issues/45/dependencies/blocked_by': () => created({}),
    'GET https://api.github.com/repos/org/repo/issues/45/dependencies/blocked_by': () => Response.json([{ id: 1_044 }]),
    'POST https://api.github.com/repos/org/repo/issues/44/assignees': () => created({}),
    'GET https://api.github.com/repos/org/repo/issues/44': () => Response.json({
      number: 44, id: 1_044, html_url: 'https://github.com/org/repo/issues/44', state: 'open', title: 'Add the proof-5 note',
      body: '', assignees: [{ login: 'Copilot' }],
    }),
    'GET https://api.github.com/agents/repos/org/repo/tasks': () => Response.json({ tasks: [task] }),
    'GET https://api.github.com/agents/repos/org/repo/tasks/task-1': () => Response.json(task),
    'GET https://api.github.com/repos/org/repo/pulls': () => Response.json([{ id: 5_046, number: 46 }]),
    'GET https://api.github.com/repos/org/repo/pulls/46': () => Response.json({
      number: 46, html_url: 'https://github.com/org/repo/pull/46', state: 'open', draft: true, user: { login: 'Copilot' },
      base: { ref: 'main' }, head: { sha: commented ? 'sha-2' : 'sha-1', ref: 'copilot/issue-44', repo: { id: 7 } },
    }),
    'POST https://api.github.com/graphql': () => Response.json({ data: { repository: { pullRequest: {
      closingIssuesReferences: { nodes: [{ number: 44, repository: { databaseId: 7 } }] },
    } } } }),
    'POST https://api.github.com/repos/org/repo/issues/46/comments': () => {
      commented = true;
      return created({ id: 9_001 });
    },
  };
  const wire = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const route = routes[`${init?.method ?? 'GET'} ${url.origin}${url.pathname}`];
    return route ? route() : new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', wire);
  return wire;
}

const catalogModel = (id: string, policy: 'enabled' | 'disabled') => ({ id, name: id, reasoning: [], policy, defaultReasoning: null });

it.each<[string, string[], NodeJS.ProcessEnv, boolean]>([
  ['no terminal', args, env, false],
  ['a repository URL without a name', replaced('--repo', 'https://github.com/org'), env, true],
  ['a repository URL on another host', replaced('--repo', 'https://github.example.com/org/repo'), env, true],
  ['a repository URL with a query', replaced('--repo', 'https://github.com/org/repo?tab=issues'), env, true],
  ['a dot-dot repository name', replaced('--repo', 'https://github.com/org/..'), env, true],
  ['an unknown proof', replaced('--proofs', '5,11'), env, true],
  ['a removed proof', replaced('--proofs', '1'), env, true],
  ['a malformed proof list', replaced('--proofs', '5,,10'), env, true],
  ['a non-numeric user ID', replaced('--user-id', 'alice'), env, true],
  ['no repository ID', without('--repo-id'), env, true],
  ['no receipt path', without('--receipt'), env, true],
  ['an empty model', replaced('--model', ''), env, true],
  ['an unknown option', [...args, '--force'], env, true],
  ['a positional argument', [...args, 'extra'], env, true],
  ['no client ID', args, {}, true],
  ['a malformed client ID', args, { FACTORY_GITHUB_CLIENT_ID: 'not an id' }, true],
])('exits 2 without a terminal or with a bad repository URL (%s)', async (_case, argv, environment, isTerminal) => {
  const wire = github();
  const { io, shown } = terminal();
  expect(await runProofCli(argv, environment, { ...io, terminal: isTerminal })).toBe(2);
  expect(shown).toEqual([expect.stringMatching(/^Usage: bash scripts\/prove-team-runs\.sh --repo /)]);
  expect(io.ask).not.toHaveBeenCalled();
  expect(io.writeReceipt).not.toHaveBeenCalled();
  expect(wire).not.toHaveBeenCalled();
});

it('stops on a confirmation mismatch', async () => {
  const wire = github();
  const { io, shown } = terminal('run proofs on org/other');
  expect(await runProofCli(args, env, io)).toBe(2);
  io.ask.mockRejectedValueOnce(new Error('Terminal closed'));
  expect(await runProofCli(args, env, io)).toBe(2);
  expect(shown).toEqual(Array(2).fill('Stopped: the confirmation did not match. No proof ran.'));
  expect(io.writeReceipt).not.toHaveBeenCalled();
  expect(wire).not.toHaveBeenCalled();
});

it('says exactly what the selected proofs write before it asks for confirmation', async () => {
  github();
  const { io } = terminal('no');
  const fifth = 'Proof 5 creates a parent issue and two sub-issues, makes the second sub-issue depend on the first, and ' +
    'assigns Copilot to the first. That starts billable work: Copilot pushes a branch and opens a pull request. The proof then ' +
    'posts one @copilot comment there, so Copilot pushes to it again.';
  const tenth = "Proof 10 approves every workflow run that GitHub holds for approval on Proof 5's pull request, so those " +
    'workflows run.';
  const question = (writes: string) =>
    `This writes to org/repo. ${writes} Nothing is deleted or closed afterwards. Type "run proofs on org/repo" to continue: `;
  for (const list of ['all', '5,10', '5', '10']) await runProofCli(replaced('--proofs', list), env, io);
  expect(io.ask.mock.calls.map(([asked]) => asked))
    .toEqual([question(`${fifth} ${tenth}`), question(`${fifth} ${tenth}`), question(fifth), question(tenth)]);
});

it('stops before device approval when the receipt file cannot be written', async () => {
  const wire = github();
  const { io, shown } = terminal();
  io.writeReceipt.mockRejectedValueOnce(new Error('EACCES'));
  expect(await runProofCli(args, env, io)).toBe(2);
  expect(shown).toEqual(["Can't write the receipt file receipts.json. No proof ran."]);
  expect(wire).not.toHaveBeenCalled();
});

it.each([['another user', { user: 15 }], ['another repository', { repo: 8 }]])(
  'refuses a token for another user or repository (%s)', async (_case, account) => {
    const wire = github(account);
    const { io, shown, written } = terminal();
    expect(await runProofCli(args, env, io)).toBe(1);
    expect(wire.mock.calls.map(([url]) => String(url))).toEqual([
      'https://github.com/login/device/code', 'https://github.com/login/oauth/access_token', 'https://api.github.com/user',
      'https://api.github.com/repos/org/repo',
    ]);
    expect(shown).toEqual([
      'Open https://github.com/login/device and enter ABCD-EFGH.',
      'The approved token is not for --user-id on --repo-id. No proof ran.',
    ]);
    expect(written).toEqual([['receipts.json', '[]']]);
    expect(inspectCatalogWithSdk).not.toHaveBeenCalled();
  });

it('stops when GitHub denies the device approval', async () => {
  github({ denied: true });
  const { io, shown, written } = terminal();
  expect(await runProofCli(args, env, io)).toBe(1);
  expect(shown).toEqual(['Open https://github.com/login/device and enter ABCD-EFGH.', authorizationFailure]);
  expect(written).toEqual([['receipts.json', '[]']]);
});

it('refuses a grant that is not a GitHub App user token before calling the API', async () => {
  const wire = github({ token: 'ghu_not a user token!' });
  const { io, shown, written } = terminal();
  expect(await runProofCli(args, env, io)).toBe(1);
  expect(shown).toEqual([
    'Open https://github.com/login/device and enter ABCD-EFGH.',
    "GitHub's grant isn't a GitHub App user token. No proof ran.",
  ]);
  expect(wire.mock.calls.map(([url]) => String(url)))
    .toEqual(['https://github.com/login/device/code', 'https://github.com/login/oauth/access_token']);
  expect(written).toEqual([['receipts.json', '[]']]);
});

it.each<[string, Parameters<typeof github>[0], string]>([
  ["an organization's repository", { owner: { id: 14, type: 'Organization' } }, 'org/repo is not a personal repository of alice.'],
  ["another user's repository", { owner: { id: 15, type: 'User' } }, 'org/repo is not a personal repository of alice.'],
  ['a repository the account cannot push to', { push: false }, "alice can't push to org/repo."],
  ['an account GitHub cannot read', { userStatus: 502 }, 'GitHub could not verify the account and repository.'],
  ['a repository GitHub describes malformed', { repo: 0 }, 'GitHub could not verify the account and repository.'],
])('refuses %s before any proof runs', async (_case, account, problem) => {
  github(account);
  const { io, shown, written } = terminal();
  expect(await runProofCli(args, env, io)).toBe(1);
  expect(shown).toEqual(['Open https://github.com/login/device and enter ABCD-EFGH.', `${problem} No proof ran.`]);
  expect(written).toEqual([['receipts.json', '[]']]);
  expect(inspectCatalogWithSdk).not.toHaveBeenCalled();
});

it('writes receipts and exits 1 when a proof fails', async () => {
  github();
  const { io, shown, written } = terminal();
  expect(await runProofCli(args, env, io)).toBe(1);
  expect(written.map(([path]) => path)).toEqual(['receipts.json', 'receipts.json']);
  const problem = 'Proof 10 needs the pull request of Proof 5; run both in one command';
  const json = written.at(-1)?.[1] ?? '';
  expect(JSON.parse(json)).toEqual([{
    proof: 10, title: 'Held workflow runs are approved and checks classified', passed: false, observedAt: expect.any(String),
    evidence: { transientErrors: 0 }, problem,
  }]);
  expect(shown).toEqual([
    'Open https://github.com/login/device and enter ABCD-EFGH.',
    'Running proofs 10 on org/repo as alice with gpt-5.',
    `Proof 10 failed: ${problem}`,
    'Receipts: receipts.json',
  ]);
  expect(`${json}${shown.join('\n')}`).not.toMatch(/ghu_|ghr_|private-device/);
});

it('runs the GitHub-managed proof through the real adapters with the one token, and exits 0 when it passes', async () => {
  const wire = github();
  const { io, written } = terminal();
  expect(await runProofCli(replaced('--proofs', '5'), env, io)).toBe(0);
  const [receipt] = JSON.parse(written.at(-1)?.[1] ?? '[]') as ProofReceipt[];
  expect(receipt).toMatchObject({ proof: 5, passed: true, evidence: {
    subIssueNumber: 44, dependentNumber: 45, taskId: 'task-1', taskUrl: 'https://github.com/org/repo/copilot/tasks/task-1',
    prNumber: 46, requestedModel: 'gpt-5', observedModels: 'gpt-5', modelObservable: true, headBefore: 'sha-1',
    commentId: '9001', headAfter: 'sha-2',
  } });
  const apiCalls = wire.mock.calls.filter(([url]) => String(url).startsWith('https://api.github.com/'));
  expect(apiCalls.length).toBeGreaterThan(10);
  expect(apiCalls.every(([, init]) => new Headers(init?.headers).get('Authorization') === 'Bearer ghu_proof_token')).toBe(true);
  const taskReads = apiCalls.filter(([url]) => String(url) === 'https://api.github.com/agents/repos/org/repo/tasks/task-1');
  expect(taskReads.map(([, init]) => new Headers(init?.headers).get('X-GitHub-Api-Version'))).toEqual(['2026-03-10', '2026-03-10']);
});

it.each<[string, unknown, string[]]>([
  ['the models of its sessions', { sessions: [{ model: 'gpt-5' }, { model: '' }, { model: null }, {}, { model: 'claude-sonnet-4' }] },
    ['gpt-5', 'claude-sonnet-4']],
  ['no models when it lists no sessions', { id: 'task 1', state: 'queued' }, []],
])('reads %s from an agent task', async (_case, task, expected) => {
  const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json(task));
  const reader = agentTaskReader(createGitHubRest({ token: 'ghu_proof_token', fetcher }), 'org', 'repo');
  expect(await reader.taskModels('task/1')).toEqual(expected);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.github.com/agents/repos/org/repo/tasks/task%2F1',
    expect.objectContaining({ method: 'GET' }));
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('X-GitHub-Api-Version')).toBe('2026-03-10');
});

it('refuses an agent task whose session models are malformed', async () => {
  const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({ sessions: [{ model: 5 }] }));
  await expect(agentTaskReader(createGitHubRest({ token: 'ghu_proof_token', fetcher }), 'org', 'repo').taskModels('task-1'))
    .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('uses the first enabled catalog model when none is given', async () => {
  github();
  vi.mocked(inspectCatalogWithSdk).mockResolvedValueOnce({ quota: null, credits: null, models: [
    catalogModel('claude-opus-4', 'disabled'), catalogModel('gpt-5', 'enabled'), catalogModel('claude-sonnet-4', 'enabled'),
  ] });
  const { io, shown } = terminal();
  expect(await runProofCli(without('--model'), env, io)).toBe(1);
  expect(inspectCatalogWithSdk).toHaveBeenLastCalledWith('ghu_proof_token');
  expect(shown).toContain('Running proofs 10 on org/repo as alice with gpt-5.');
});

it.each<[string, () => void]>([
  ['the catalog enables no model', () => {
    vi.mocked(inspectCatalogWithSdk).mockResolvedValueOnce({ quota: null, credits: null, models: [catalogModel('gpt-5', 'disabled')] });
  }],
  ['the catalog lists no models', () => {
    vi.mocked(inspectCatalogWithSdk).mockResolvedValueOnce({ quota: null, credits: null, models: null });
  }],
  ['the catalog cannot be read', () => { vi.mocked(inspectCatalogWithSdk).mockRejectedValueOnce(new Error('private detail')); }],
])('stops without a proof when %s and no model is given', async (_case, catalog) => {
  github();
  catalog();
  const { io, shown, written } = terminal();
  expect(await runProofCli(without('--model'), env, io)).toBe(1);
  expect(shown.at(-1)).toBe('Copilot did not list an enabled model. Pass --model. No proof ran.');
  expect(written).toEqual([['receipts.json', '[]']]);
});

it('asks and reports on the terminal and writes receipt files', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (chunk) => { printed += String(chunk); });
  const io = terminalIo(input, output);
  expect(io.terminal).toBe(false);
  const tty = () => Object.assign(new PassThrough(), { isTTY: true });
  expect(terminalIo(tty(), tty()).terminal).toBe(true);
  const answer = io.ask('Type the phrase: ');
  input.end('run proofs on org/repo\n');
  expect(await answer).toBe('run proofs on org/repo');
  io.show('Proof 1 passed.');
  expect(printed).toBe('Type the phrase: Proof 1 passed.\n');
  const directory = mkdtempDisposableSync(join(tmpdir(), 'factory-proofs-'));
  try {
    await io.writeReceipt(join(directory.path, 'receipts.json'), '[]');
    expect(readFileSync(join(directory.path, 'receipts.json'), 'utf8')).toBe('[]\n');
  } finally {
    directory.remove();
  }
});
