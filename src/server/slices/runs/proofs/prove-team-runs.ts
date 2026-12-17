import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import Type from 'typebox';
import { ApiFailure } from '../../../core/http/problems.js';
import { authorizeCopilotCheck } from '../../identity/copilot-access.js';
import { inspectCatalogWithSdk } from '../../identity/copilot-catalog.js';
import { createSdk, withCopilotRuntime, type Runtime, type RuntimeFactory } from '../../../core/copilot/runtime.js';
import { createGitHubDeviceFlow, githubDeviceApproval } from '../../identity/device-flow.js';
import type { CloudEvent } from '../../tasks/module.js';
import { createAgentTasks } from '../github/agent-tasks.js';
import { createGitHubPort } from '../github/github-port.js';
import { createGitHubRest, payload, type GitHubRest } from '../../../core/provider/github-rest.js';
import { pickReviewer } from '../models.js';
import type { GitHubPort } from '../types.js';
import { proofs, type ProofContext, type ProofReceipt, type TaskArtifact } from './proof-steps.js';

type Deny = { kind: 'denied-no-approval-rule-and-could-not-request-from-user' };
export interface SessionToolsClient {
  getAuthStatus(): Promise<{ isAuthenticated: boolean; authType?: string; login?: string }>;
  resumeSession(sessionId: string, config: {
    availableTools: []; continuePendingWork: true; suppressResumeEvent: true; onPermissionRequest: () => Deny;
  }): Promise<{ getEvents(): Promise<CloudEvent[]>; abort(): Promise<void> }>;
}
type ToolsSession = Awaited<ReturnType<SessionToolsClient['resumeSession']>>;
interface ProofIo {
  terminal: boolean; ask(question: string): Promise<string>; show(line: string): void;
  writeReceipt(path: string, json: string): Promise<void>;
}
interface ProofOptions {
  clientId: string; owner: string; name: string; repoId: string; userId: string; selected: number[]; receiptPath: string;
  model: string | undefined; reviewerModel: string | undefined;
}

// createSdk constructs the SDK's CopilotClient, which also implements resumeSession.
const createToolsSdk = createSdk as RuntimeFactory<Awaited<ReturnType<typeof createSdk>> & SessionToolsClient>;
const deadlineMs = 1_800_000;
const readTimeoutMs = 30_000;
const agentTasksVersion = '2026-03-10';
const databaseId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const taskSessions = Type.Object({
  sessions: Type.Optional(Type.Array(Type.Object({ model: Type.Optional(Type.Union([Type.String(), Type.Null()])) }))),
});
const taskArtifactList = Type.Object({
  artifacts: Type.Optional(Type.Array(Type.Object({
    type: Type.String(), data: Type.Object({ id: Type.Optional(databaseId), head_ref: Type.Optional(Type.String()) }),
  }))),
});
const repositoryAccess = Type.Object({
  id: databaseId, default_branch: Type.String({ minLength: 1 }), owner: Type.Object({ id: databaseId, type: Type.String() }),
  permissions: Type.Optional(Type.Object({ push: Type.Optional(Type.Boolean()) })),
});
const userToken = /^ghu_[A-Za-z0-9_]+$/;
const canonicalRepo = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})$/;
const githubId = /^[1-9][0-9]{0,19}$/;
const publicClientId = /^[A-Za-z0-9_.-]+$/;
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const proofList = /^(?:all|[0-9]+(?:,[0-9]+)*)$/;
const flagSpec = {
  repo: { type: 'string' }, 'repo-id': { type: 'string' }, 'user-id': { type: 'string' }, proofs: { type: 'string' },
  receipt: { type: 'string' }, model: { type: 'string' }, 'reviewer-model': { type: 'string' },
} as const;
const usage = 'Usage: bash scripts/prove-team-runs.sh --repo https://github.com/OWNER/NAME --repo-id ID --user-id ID ' +
  '--proofs 1,2,...|all --receipt PATH [--model ID] [--reviewer-model ID], from an interactive terminal with ' +
  "FACTORY_GITHUB_CLIENT_ID set to the GitHub App's public Client ID.";

function flags(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: flagSpec, strict: true, allowPositionals: false }).values;
  } catch {
    return null;
  }
}

function parse(argv: string[], env: NodeJS.ProcessEnv): ProofOptions | null {
  const values = flags(argv);
  if (values === null) return null;
  const {
    repo = '', 'repo-id': repoId = '', 'user-id': userId = '', proofs: list = '', receipt: receiptPath = '', model,
    'reviewer-model': reviewerModel,
  } = values;
  const [, owner, name] = canonicalRepo.exec(repo) ?? [];
  const clientId = env['FACTORY_GITHUB_CLIENT_ID'] ?? '';
  const selected = list === 'all' ? proofs.map(({ id }) => id) : list.split(',').map(Number);
  if (owner === undefined || name === undefined || name === '.' || name === '..' || !githubId.test(repoId) ||
    !githubId.test(userId) || !proofList.test(list) || !selected.every((id) => proofs.some((proof) => proof.id === id)) ||
    receiptPath === '' || !publicClientId.test(clientId) ||
    ![model, reviewerModel].every((id) => id === undefined || modelId.test(id))) return null;
  return { clientId, owner, name, repoId, userId, selected, receiptPath, model, reviewerModel };
}

// The port's repository read leaves out the owner, so the repository is read raw, once.
async function readAccount(rest: GitHubRest, github: GitHubPort, owner: string, name: string) {
  const viewer = await github.viewer();
  const { data } = await rest.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`);
  const repository = payload(repositoryAccess, data);
  return {
    viewer, repository: { id: String(repository.id), defaultBranch: repository.default_branch },
    personal: repository.owner.type === 'User' && String(repository.owner.id) === viewer.id,
    canPush: repository.permissions?.push === true,
  };
}

// One device approval yields the requester's token for both GitHub and Copilot, since they are the same user. Like the
// cloud trial, the proofs run only in a personal repository of that user, who must also be able to push to it for Proof 10's
// approvals. Returns why access was refused, or the access.
async function verifiedAccess({ clientId, owner, name, repoId, userId }: ProofOptions, io: ProofIo) {
  let token: string;
  try {
    token = await authorizeCopilotCheck(clientId, createGitHubDeviceFlow(),
      (code) => io.show(`Open ${githubDeviceApproval} and enter ${code}.`), wait, Date.now);
  } catch {
    return 'GitHub did not authorize the device.';
  }
  if (!userToken.test(token)) return "GitHub's grant isn't a GitHub App user token.";
  const rest = createGitHubRest({ token, fetcher: fetch });
  const github = createGitHubPort({ rest, owner, name, repoId });
  const account = await readAccount(rest, github, owner, name).catch(() => null);
  if (account === null) return 'GitHub could not verify the account and repository.';
  const { viewer, repository } = account;
  if (viewer.id !== userId || repository.id !== repoId) return 'The approved token is not for --user-id on --repo-id.';
  if (!account.personal) return `${owner}/${name} is not a personal repository of ${viewer.login}.`;
  if (!account.canPush) return `${viewer.login} can't push to ${owner}/${name}.`;
  return { token, rest, github, viewer, repository };
}

// Without both models, the proofs use the catalog the way the factory does: an enabled implementer, and a reviewer from
// another family when one is enabled.
async function chooseModels(token: string, model: string | undefined, reviewerModel: string | undefined) {
  if (model !== undefined && reviewerModel !== undefined) return { model, reviewerModel };
  const enabled = await inspectCatalogWithSdk(token).then(
    ({ models }) => (models ?? []).filter(({ policy }) => policy === 'enabled').map(({ id }) => id), () => []);
  const implementer = model ?? enabled[0];
  return implementer === undefined
    ? null : { model: implementer, reviewerModel: reviewerModel ?? pickReviewer(implementer, enabled).model };
}

/**
 * The agent tasks API reports each session's model and every artifact, including a branch pushed without a pull request,
 * which the AgentTask adapter leaves out, so the raw task is read here.
 */
export function agentTaskReader(rest: GitHubRest, owner: string, name: string) {
  const tasks = `/agents/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/tasks`;
  const read = async (taskId: string): Promise<unknown> =>
    (await rest.request('GET', `${tasks}/${encodeURIComponent(taskId)}`, { apiVersion: agentTasksVersion })).data;
  return {
    taskModels: async (taskId: string): Promise<string[]> =>
      (payload(taskSessions, await read(taskId)).sessions ?? []).flatMap(({ model }) => (model ? [model] : [])),
    taskArtifacts: async (taskId: string): Promise<TaskArtifact[]> =>
      (payload(taskArtifactList, await read(taskId)).artifacts ?? []).map(({ type, data }) => ({
        type, pullId: data.id === undefined ? null : String(data.id), headRef: data.head_ref ?? null,
      })),
  };
}

/** Creates live `@github/copilot-sdk` session helpers for `prove-team-runs`. */
export function sdkSessionTools(token: string, expectedLogin: string,
  create: RuntimeFactory<Runtime & SessionToolsClient> = createToolsSdk) {
  const resumed = <T>(sessionId: string, act: (session: ToolsSession) => Promise<T>) =>
    withCopilotRuntime(token, create, async (client) => {
      const status = await client.getAuthStatus();
      if (!status.isAuthenticated || status.authType !== 'token' || status.login?.toLowerCase() !== expectedLogin.toLowerCase()) {
        throw new ApiFailure('ACCESS_UNVERIFIED');
      }
      // Resumed like every poll: no session.resume event is recorded, and pending work goes on rather than being interrupted.
      return act(await client.resumeSession(sessionId, {
        availableTools: [], continuePendingWork: true, suppressResumeEvent: true,
        onPermissionRequest: () => ({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' }),
      }));
    }, readTimeoutMs).catch((error: unknown) => {
      throw error instanceof ApiFailure ? error : new ApiFailure('PROVIDER_ERROR');
    });
  return {
    abortSession: (sessionId: string) => resumed(sessionId, (session) => session.abort()),
    sessionEvents: (sessionId: string) => resumed(sessionId, (session) => session.getEvents()),
  };
}

/** Runs the `prove-team-runs` CLI entrypoint against live GitHub and Copilot credentials. */
export async function runProofCli(argv: string[], env: NodeJS.ProcessEnv, io: ProofIo): Promise<number> {
  const options = io.terminal ? parse(argv, env) : null;
  if (options === null) {
    io.show(usage);
    return 2;
  }
  const { owner, name, repoId, receiptPath } = options;
  const target = `${owner}/${name}`;
  const phrase = `run proofs on ${target}`;
  const answer = await io.ask('The proofs start billable Copilot cloud sessions and create issues, comments and pull ' +
    `requests in ${target}. Type "${phrase}" to continue: `).catch(() => '');
  if (answer !== phrase) {
    io.show('Stopped: the confirmation did not match. No proof ran.');
    return 2;
  }
  try {
    await io.writeReceipt(receiptPath, '[]');
  } catch {
    io.show(`Can't write the receipt file ${receiptPath}. No proof ran.`);
    return 2;
  }
  const access = await verifiedAccess(options, io);
  if (typeof access === 'string') {
    io.show(`${access} No proof ran.`);
    return 1;
  }
  const { token, rest, github, viewer, repository } = access;
  const models = await chooseModels(token, options.model, options.reviewerModel);
  if (models === null) {
    io.show('Copilot did not list an enabled model. Pass --model and --reviewer-model. No proof ran.');
    return 1;
  }
  const ctx: ProofContext = {
    ports: {
      github, tasks: createAgentTasks({ rest, owner, name, repoId }),
    },
    repo: { owner, name, id: repository.id, defaultBranch: repository.defaultBranch }, viewer, ...models,
    newId: randomUUID, now: Date.now, sleep: wait, deadlineMs, log: io.show, ...sdkSessionTools(token, viewer.login),
    ...agentTaskReader(rest, owner, name),
  };
  const selected = proofs.filter(({ id }) => options.selected.includes(id));
  io.show(`Running proofs ${selected.map(({ id }) => id).join(', ')} on ${target} as ${viewer.login}: ` +
    `${models.model} implements, ${models.reviewerModel} reviews.`);
  const receipts: ProofReceipt[] = [];
  for (const proof of selected) {
    const receipt = await proof.run(ctx, [...receipts]);
    receipts.push(receipt);
    io.show(receipt.passed ? `Proof ${receipt.proof} passed.` : `Proof ${receipt.proof} failed: ${receipt.problem}`);
    await io.writeReceipt(receiptPath, JSON.stringify(receipts, null, 2));
  }
  io.show(`Receipts: ${receiptPath}`);
  return receipts.every(({ passed }) => passed) ? 0 : 1;
}

/** Creates interactive terminal prompt/output helpers over `input` and `output` streams. */
export function terminalIo(input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream & { isTTY?: boolean }): ProofIo {
  return {
    terminal: input.isTTY === true && output.isTTY === true,
    async ask(question) {
      const shell = createInterface({ input, output });
      try {
        return await shell.question(question);
      } finally {
        shell.close();
      }
    },
    show(line) {
      output.write(`${line}\n`);
    },
    writeReceipt: (path, json) => writeFile(path, `${json}\n`),
  };
}

if (import.meta.main) process.exitCode = await runProofCli(process.argv.slice(2), process.env, terminalIo(process.stdin, process.stdout));
