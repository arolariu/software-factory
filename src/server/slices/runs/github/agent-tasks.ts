import Type, { type Static } from 'typebox';
import { ApiFailure } from '../../../core/http/problems.js';
import { publicHttpsUrl } from '../../../core/provider/http.js';
import type { AgentTask, AgentTasksPort, SessionUsage } from '../types.js';
import { lookup, payload, type GitHubRest } from '../../../core/provider/github-rest.js';

const apiVersion = '2026-03-10';
const nanoUnitsPerCredit = 1e9;
const maxErrorLength = 500;

const databaseId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const artifact = Type.Object({
  type: Type.String(),
  data: Type.Object({
    id: Type.Optional(databaseId),
    global_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  }),
});
const session = Type.Object({
  model: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  usage: Type.Optional(Type.Union([Type.Object({ type: Type.String(), amount: Type.Number({ minimum: 0 }) }), Type.Null()])),
  error: Type.Optional(Type.Union([Type.Object({ message: Type.Optional(Type.String()) }), Type.Null()])),
});
const providerTask = Type.Object({
  id: Type.String({ minLength: 1 }),
  state: Type.Enum(['queued', 'in_progress', 'completed', 'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled']),
  created_at: Type.String(), updated_at: Type.Optional(Type.String()), html_url: Type.Optional(Type.String()),
  creator: Type.Optional(Type.Union([Type.Object({ id: databaseId }), Type.Null()])),
  artifacts: Type.Optional(Type.Array(artifact)), sessions: Type.Optional(Type.Array(session)),
});
const pullNode = Type.Object({ node: Type.Union([Type.Object({
  number: Type.Optional(databaseId), repository: Type.Optional(Type.Object({ databaseId })),
}), Type.Null()]) });
const listedPull = Type.Object({ id: databaseId, number: databaseId });

const pullNodeQuery = 'query($id: ID!) { node(id: $id) { ... on PullRequest { number repository { databaseId } } } }';

function time(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new ApiFailure('PROVIDER_ERROR');
  return parsed;
}

function usageOf(sessions: readonly Static<typeof session>[]): SessionUsage | null {
  let nanoCredits: number | null = null;
  let premiumRequests: number | null = null;
  for (const { usage } of sessions) {
    if (usage?.type === 'ai_credits') nanoCredits = (nanoCredits ?? 0) + usage.amount;
    if (usage?.type === 'premium_requests') premiumRequests = (premiumRequests ?? 0) + usage.amount;
  }
  if (nanoCredits === null && premiumRequests === null) return null;
  return { aiCredits: nanoCredits === null ? null : nanoCredits / nanoUnitsPerCredit, premiumRequests };
}

function normalizeModel(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('sweagent-capi:') ? trimmed.slice('sweagent-capi:'.length) : trimmed;
}

function modelOf(sessions: readonly Static<typeof session>[]): string | null {
  for (let i = sessions.length - 1; i >= 0; i -= 1) {
    const model = normalizeModel(sessions[i]?.model);
    if (model !== null) return model;
  }
  return null;
}

/** Creates an `AgentTasksPort` backed by the Copilot and repository GitHub REST clients. */
export function createAgentTasks({ rest, resolver, owner, name, repoId }: {
  rest: GitHubRest; resolver?: GitHubRest; owner: string; name: string; repoId: string;
}): AgentTasksPort {
  const repo = `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const tasksPath = `/agents/repos/${repo}/tasks`;
  // The agent tasks API takes the Copilot grant; reading pull requests may need the repository grant instead.
  const pullReader = resolver ?? rest;

  // Lists recent pull requests on first use, and falls back to open pull requests if the 300-PR listing was truncated.
  function pullListing() {
    let listing: Promise<{ items: Static<typeof listedPull>[]; complete: boolean }> | undefined;
    let openListing: Promise<Static<typeof listedPull>[]> | undefined;
    const all = () => listing ??= pullReader.paginate(`/repos/${repo}/pulls`, {
      apiVersion, maxPages: 3, query: { state: 'all', sort: 'created', direction: 'desc' },
    }).then(({ items, complete }) => ({ items: payload(Type.Array(listedPull), items), complete }));
    const open = () => openListing ??= pullReader.paginate(`/repos/${repo}/pulls`, {
      apiVersion, maxPages: 3, query: { state: 'open', sort: 'updated', direction: 'desc' },
    }).then(({ items }) => payload(Type.Array(listedPull), items));
    return async (id: number): Promise<number | null> => {
      const recent = await all();
      const found = recent.items.find((pull) => pull.id === id);
      if (found) return found.number;
      if (recent.complete) return null;
      return (await open()).find((pull) => pull.id === id)?.number ?? null;
    };
  }

  async function byGlobalId(globalId: string): Promise<number | null> {
    const result = await lookup(pullReader.graphql(pullNodeQuery, { id: globalId }));
    const node = result === null ? null : payload(pullNode, result).node;
    return node?.number !== undefined && String(node.repository?.databaseId) === repoId ? node.number : null;
  }

  async function pullNumber({ id, global_id: globalId }: Static<typeof artifact>['data'], pulls: ReturnType<typeof pullListing>) {
    const byNode = !globalId ? null : await byGlobalId(globalId);
    if (byNode !== null || id === undefined) return byNode;
    return pulls(id);
  }

  async function pullNumbers(artifacts: readonly Static<typeof artifact>[], pulls: ReturnType<typeof pullListing>) {
    const numbers: number[] = [];
    for (const { type, data } of artifacts) {
      const number = type === 'pull' ? await pullNumber(data, pulls) : null;
      if (number !== null) numbers.push(number);
    }
    return numbers;
  }

  async function toAgentTask(data: unknown, pulls: ReturnType<typeof pullListing>): Promise<AgentTask> {
    const value = payload(providerTask, data);
    const createdAt = time(value.created_at);
    const sessions = value.sessions ?? [];
    const error = sessions.at(-1)?.error?.message;
    return {
      id: value.id, state: value.state, createdAt, updatedAt: value.updated_at === undefined ? createdAt : time(value.updated_at),
      creatorId: value.creator ? String(value.creator.id) : null, pullNumbers: await pullNumbers(value.artifacts ?? [], pulls),
      url: publicHttpsUrl(value.html_url), usage: usageOf(sessions), error: error ? error.slice(0, maxErrorLength) : null,
      model: modelOf(sessions), hasSessionDetail: value.sessions !== undefined,
    };
  }

  return {
    async task(taskId) {
      const response = await lookup(rest.request('GET', `${tasksPath}/${encodeURIComponent(taskId)}`, { apiVersion }));
      return response && toAgentTask(response.data, pullListing());
    },
    async tasksSince(creatorId, since) {
      const { items } = await rest.paginate(tasksPath, { apiVersion, maxPages: 3, key: 'tasks', query: {
        creator_id: [creatorId], since: new Date(since).toISOString(), sort: 'created_at', direction: 'desc',
      } });
      const pulls = pullListing();
      const tasks: AgentTask[] = [];
      for (const item of items) tasks.push(await toAgentTask(item, pulls));
      return tasks;
    },
  };
}
