import Compile from 'typebox/compile';
import { expect, it, vi, type Mock } from 'vitest';
import { createAgentTasks } from './agent-tasks.js';
import { createGitHubRest } from '../../../core/provider/github-rest.js';

vi.mock('typebox/compile', { spy: true });

const api = 'https://api.github.com';
const tasksUrl = `${api}/agents/repos/octo-org/widgets/tasks`;
const pullsUrl = `${api}/repos/octo-org/widgets/pulls?state=all&sort=created&direction=desc&per_page=100`;
const task = {
  id: 'task-1', state: 'completed', created_at: '2026-11-28T10:00:00Z', updated_at: '2026-11-28T10:05:00.000Z',
  creator: { id: 42 }, creator_type: 'user', owner: { id: 42 }, repository: { id: 81 },
  html_url: 'https://github.com/octo-org/widgets/copilot/tasks/task-1',
  artifacts: [
    { provider: 'github', type: 'branch', data: { head_ref: 'copilot/fix-pagination', base_ref: 'main' } },
    { provider: 'github', type: 'pull', data: { id: 7015, global_id: 'PR_kwDOfixture15' } },
  ],
  sessions: [
    { id: 'session-1', state: 'completed', usage: { type: 'premium_requests', amount: 1 }, error: { message: 'Earlier failure' } },
    { id: 'session-2', state: 'completed', usage: { type: 'premium_requests', amount: 0.5 }, error: { message: 'x'.repeat(600) } },
  ],
};
const pullNode = (number: number, databaseId: number) => Response.json({ data: { node: { number, repository: { databaseId } } } });

function agentTasks(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  const rest = createGitHubRest({ token: 'ghu_tasks', fetcher });
  return { fetcher, tasks: createAgentTasks({ rest, owner: 'octo-org', name: 'widgets', repoId: '81' }) };
}

function sent(fetcher: Mock<typeof fetch>) {
  return fetcher.mock.calls.map(([url, init]) => ({
    url, version: (init?.headers as Record<string, string> | undefined)?.['X-GitHub-Api-Version'],
    ...(typeof init?.body === 'string' && { body: JSON.parse(init.body) as unknown }),
  }));
}

it('maps a task and resolves its pull artifact by global ID', async () => {
  const { fetcher, tasks } = agentTasks(Response.json(task), pullNode(15, 81));
  expect(await tasks.task('task-1')).toEqual({
    id: 'task-1', state: 'completed', createdAt: Date.parse('2026-11-28T10:00:00Z'), updatedAt: Date.parse('2026-11-28T10:05:00Z'),
    creatorId: '42', pullNumbers: [15], url: task.html_url, usage: { aiCredits: null, premiumRequests: 1.5 }, error: 'x'.repeat(500),
    model: null, hasSessionDetail: true,
  });
  expect(sent(fetcher)).toEqual([
    { url: `${tasksUrl}/task-1`, version: '2026-03-10' },
    {
      url: `${api}/graphql`, version: expect.any(String),
      body: { query: expect.stringContaining('... on PullRequest { number repository { databaseId } }'), variables: { id: 'PR_kwDOfixture15' } },
    },
  ]);
});

it('falls back to the pull database ID', async () => {
  const { fetcher, tasks } = agentTasks(
    Response.json({ ...task, sessions: [], artifacts: [
      { provider: 'github', type: 'pull', data: { id: 7015 } },
      { provider: 'github', type: 'pull', data: { id: 7016, global_id: 'PR_kwDOunreadable' } },
    ] }),
    Response.json([{ id: 7014, number: 14 }, { id: 7015, number: 15 }, { id: 7016, number: 16 }]),
    Response.json({ data: { node: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node' }] }),
  );
  expect(await tasks.task('task/1')).toMatchObject({ pullNumbers: [15, 16], usage: null, error: null });
  expect(sent(fetcher).map(({ url, version }) => [url, version])).toEqual([
    [`${tasksUrl}/task%2F1`, '2026-03-10'], [pullsUrl, '2026-03-10'], [`${api}/graphql`, expect.any(String)],
  ]);
});

it('drops an unresolvable pull artifact', async () => {
  const { fetcher, tasks } = agentTasks(
    Response.json({ ...task, artifacts: [
      { provider: 'github', type: 'pull', data: { id: 9901, global_id: 'PR_kwDOotherRepository' } },
      { provider: 'github', type: 'pull', data: { global_id: 'I_kwDOnotAPullRequest' } },
      { provider: 'github', type: 'pull', data: {} },
    ] }),
    pullNode(4, 99),
    Response.json([{ id: 7015, number: 15 }]),
    Response.json({ data: { node: {} } }),
  );
  expect(await tasks.task('task-1')).toMatchObject({ pullNumbers: [] });
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('does not drop a pull artifact when its lookup fails', async () => {
  const { tasks } = agentTasks(Response.json(task), new Response('', { status: 502 }));
  await expect(tasks.task('task-1')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('resolves pull artifacts with the resolver when it is given', async () => {
  const copilot = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...task, artifacts: [
    { provider: 'github', type: 'pull', data: { id: 7015, global_id: 'PR_kwDOfixture15' } },
    { provider: 'github', type: 'pull', data: { id: 7016 } },
  ] }));
  const repository = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(pullNode(15, 81)).mockResolvedValueOnce(Response.json([{ id: 7016, number: 16 }]));
  const tasks = createAgentTasks({
    rest: createGitHubRest({ token: 'ghu_copilot', fetcher: copilot }),
    resolver: createGitHubRest({ token: 'ghu_repository', fetcher: repository }),
    owner: 'octo-org', name: 'widgets', repoId: '81',
  });
  expect(await tasks.task('task-1')).toMatchObject({ pullNumbers: [15, 16] });
  const authorization = (fetcher: Mock<typeof fetch>) =>
    fetcher.mock.calls.map(([url, init]) => [url, (init?.headers as Record<string, string>)['Authorization']]);
  expect(authorization(copilot)).toEqual([[`${tasksUrl}/task-1`, 'Bearer ghu_copilot']]);
  expect(authorization(repository)).toEqual([[`${api}/graphql`, 'Bearer ghu_repository'], [pullsUrl, 'Bearer ghu_repository']]);
});

it('sums nano AI credits before dividing', async () => {
  const { tasks } = agentTasks(
    Response.json({ ...task, artifacts: [], sessions: [
      { id: 'session-1', usage: { type: 'ai_credits', amount: 100_000_000 } },
      { id: 'session-2', usage: { type: 'ai_credits', amount: 200_000_000 }, error: null },
      { id: 'session-3', usage: null },
      { id: 'session-4', usage: { type: 'future_unit', amount: 5 }, error: { message: '' } },
    ] }),
    Response.json({ ...task, artifacts: [], sessions: [{ id: 'session-1', error: {} }] }),
  );
  expect(await tasks.task('task-1')).toMatchObject({ usage: { aiCredits: 0.3, premiumRequests: null }, error: null });
  expect(await tasks.task('task-1')).toMatchObject({ usage: null, error: null });
});

it('lists tasks by creator since a time with the 2026-03-10 header', async () => {
  const listed = (id: string, pullId: number) => ({ ...task, id, updated_at: undefined, html_url: undefined, sessions: undefined,
    artifacts: [{ provider: 'github', type: 'pull', data: { id: pullId } }] });
  const { fetcher, tasks } = agentTasks(
    Response.json({ tasks: [listed('task-2', 7015), listed('task-3', 7016), { ...listed('task-4', 0), artifacts: undefined, creator: null }],
      total_active_count: 3 }),
    Response.json([{ id: 7015, number: 15 }, { id: 7016, number: 16 }]),
  );
  const createdAt = Date.parse(task.created_at);
  expect(await tasks.tasksSince('42', Date.parse('2026-11-28T09:55:00Z'))).toEqual([
    { id: 'task-2', state: 'completed', createdAt, updatedAt: createdAt, creatorId: '42', pullNumbers: [15], url: null, usage: null, error: null, model: null, hasSessionDetail: false },
    { id: 'task-3', state: 'completed', createdAt, updatedAt: createdAt, creatorId: '42', pullNumbers: [16], url: null, usage: null, error: null, model: null, hasSessionDetail: false },
    { id: 'task-4', state: 'completed', createdAt, updatedAt: createdAt, creatorId: null, pullNumbers: [], url: null, usage: null, error: null, model: null, hasSessionDetail: false },
  ]);
  expect(sent(fetcher).map(({ url, version }) => [url, version])).toEqual([
    [`${tasksUrl}?creator_id=42&since=2026-11-28T09%3A55%3A00.000Z&sort=created_at&direction=desc&per_page=100`, '2026-03-10'],
    [pullsUrl, '2026-03-10'],
  ]);
});

it('reads at most 3 pages of tasks and 3 pages of pull requests', async () => {
  const { fetcher, tasks } = agentTasks();
  const next = (path: string) => ({ headers: { link: `<${api}${path}?page=next>; rel="next"` } });
  fetcher.mockImplementation(async (url) => String(url).includes('/pulls')
    ? Response.json([{ id: 1, number: 1 }], next('/repos/octo-org/widgets/pulls'))
    : Response.json({ tasks: [{ ...task, sessions: undefined, artifacts: [{ provider: 'github', type: 'pull', data: { id: 7015 } }] }] },
      next('/agents/repos/octo-org/widgets/tasks')));
  expect((await tasks.tasksSince('42', 0)).map(({ pullNumbers }) => pullNumbers)).toEqual([[], [], []]);
  expect(fetcher).toHaveBeenCalledTimes(9);
});

it('falls back to open pull requests when a numeric PR ID falls outside the 300 most recently created PRs', async () => {
  const { fetcher, tasks } = agentTasks();
  const next = { headers: { link: `<${api}/repos/octo-org/widgets/pulls?page=next>; rel="next"` } };
  fetcher.mockImplementation(async (url) => {
    const href = String(url);
    if (href.includes('/agents/')) {
      return Response.json({ ...task, artifacts: [{ provider: 'github', type: 'pull', data: { id: 9999, global_id: '' } }] });
    }
    if (href.includes('state=open')) return Response.json([{ id: 9999, number: 12 }]);
    return Response.json([{ id: 1, number: 1 }], next);
  });
  expect(await tasks.task('task-old-open')).toMatchObject({ pullNumbers: [12] });
  const compiled = vi.mocked(Compile).mock.calls.length;
  expect(await tasks.task('another-task')).toMatchObject({ pullNumbers: [12] });
  expect(Compile).toHaveBeenCalledTimes(compiled);
});

it('returns null for a missing task', async () => {
  const { tasks } = agentTasks(new Response('', { status: 404 }), new Response('', { status: 401 }));
  expect(await tasks.task('task-gone')).toBeNull();
  await expect(tasks.task('task-1')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
});

it.each([
  { state: 'paused' }, { created_at: 'yesterday' }, { updated_at: 'later' }, { creator: { id: '42' } },
  { sessions: [{ id: 'session-1', usage: { type: 'ai_credits', amount: -1 } }] },
])('rejects a malformed task as PROVIDER_ERROR (%j)', async (override) => {
  const { tasks } = agentTasks(Response.json({ ...task, artifacts: [], ...override }));
  await expect(tasks.task('task-1')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('accepts empty or null global_id on pull artifacts and resolves via numeric PR ID without calling GraphQL', async () => {
  const { fetcher, tasks } = agentTasks(
    Response.json({
      ...task,
      sessions: undefined,
      artifacts: [
        { provider: 'github', type: 'pull', data: { id: 5635298683, global_id: '' } },
        { provider: 'github', type: 'pull', data: { global_id: null } },
      ],
    }),
    Response.json([{ id: 5635298683, number: 33 }]),
  );
  expect(await tasks.task('task-live')).toMatchObject({
    pullNumbers: [33],
    hasSessionDetail: false,
    model: null,
  });
  expect(sent(fetcher).map(({ url }) => url)).toEqual([`${tasksUrl}/task-live`, pullsUrl]);
});

it('extracts normalized model and marks hasSessionDetail from single-task sessions', async () => {
  const { tasks } = agentTasks(
    Response.json({
      ...task,
      artifacts: [],
      sessions: [
        { id: 's1', model: 'sweagent-capi:claude-sonnet-5.5', usage: { type: 'ai_credits', amount: 18142700000 } },
      ],
    }),
  );
  expect(await tasks.task('task-detail')).toMatchObject({
    hasSessionDetail: true,
    model: 'claude-sonnet-5.5',
    usage: { aiCredits: 18.1427, premiumRequests: null },
  });

  // Pull artifacts missing both global_id and numeric id resolve to no pull numbers cleanly.
  const { tasks: noIdTasks } = agentTasks(
    Response.json({ ...task, artifacts: [{ type: 'pull', data: {} }] }),
  );
  expect(await noIdTasks.task('task-noid')).toMatchObject({ pullNumbers: [] });
});
