import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import Type from 'typebox';
import { authorizeCopilotCheck } from '../../identity/copilot-access.js';
import { inspectCatalogWithSdk } from '../../identity/copilot-catalog.js';
import { createGitHubDeviceFlow, githubDeviceApproval } from '../../identity/device-flow.js';
import { createAgentTasks } from '../github/agent-tasks.js';
import { createGitHubPort } from '../github/github-port.js';
import { createGitHubRest, payload, type GitHubRest } from '../../../core/provider/github-rest.js';
import type { GitHubPort } from '../types.js';
import { proofs, type ProofContext, type ProofReceipt } from './proof-steps.js';

interface ProofIo {
  terminal: boolean; ask(question: string): Promise<string>; show(line: string): void;
  writeReceipt(path: string, json: string): Promise<void>;
}
interface ProofOptions {
  clientId: string; owner: string; name: string; repoId: string; userId: string; selected: number[]; receiptPath: string;
  model: string | undefined;
}

const deadlineMs = 1_800_000;
const agentTasksVersion = '2026-03-10';
const databaseId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const taskSessions = Type.Object({
  sessions: Type.Optional(Type.Array(Type.Object({ model: Type.Optional(Type.Union([Type.String(), Type.Null()])) }))),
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
  receipt: { type: 'string' }, model: { type: 'string' },
} as const;
const usage = 'Usage: bash scripts/prove-team-runs.sh --repo https://github.com/OWNER/NAME --repo-id ID --user-id ID ' +
  '--proofs 5|5,10|all --receipt PATH [--model ID], from an interactive terminal with ' +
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
  } = values;
  const [, owner, name] = canonicalRepo.exec(repo) ?? [];
  const clientId = env['FACTORY_GITHUB_CLIENT_ID'] ?? '';
  const selected = list === 'all' ? proofs.map(({ id }) => id) : list.split(',').map(Number);
  if (owner === undefined || name === undefined || name === '.' || name === '..' || !githubId.test(repoId) ||
    !githubId.test(userId) || !proofList.test(list) || !selected.every((id) => proofs.some((proof) => proof.id === id)) ||
    receiptPath === '' || !publicClientId.test(clientId) ||
    (model !== undefined && !modelId.test(model))) return null;
  return { clientId, owner, name, repoId, userId, selected, receiptPath, model };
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

// One device approval yields the requester's token for both GitHub and Copilot, since they are the same user. The
// proofs run only in a personal repository of that user, who must also be able to push to it for Proof 10's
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

// Without --model, the proofs use the first enabled model in the catalog, the way the factory does.
async function chooseModel(token: string, model: string | undefined): Promise<string | undefined> {
  if (model !== undefined) return model;
  return inspectCatalogWithSdk(token).then(
    ({ models }) => models?.find(({ policy }) => policy === 'enabled')?.id, () => undefined);
}

// Everything the selected proofs can write to GitHub, for the owner to confirm. Nothing is cleaned up afterwards.
function plannedWrites(selected: readonly number[]): string {
  return [
    ...(selected.includes(5) ? ['Proof 5 creates a parent issue and two sub-issues, makes the second sub-issue depend on ' +
      'the first, and assigns Copilot to the first. That starts billable work: Copilot pushes a branch and opens a pull ' +
      'request. The proof then posts one @copilot comment there, so Copilot pushes to it again.'] : []),
    ...(selected.includes(10) ? ["Proof 10 approves every workflow run that GitHub holds for approval on Proof 5's pull " +
      'request, so those workflows run.'] : []),
    'Nothing is deleted or closed afterwards.',
  ].join(' ');
}

/** Reads the models of a task's sessions, which the AgentTask adapter leaves out, from the raw task. */
export function agentTaskReader(rest: GitHubRest, owner: string, name: string) {
  const tasks = `/agents/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/tasks`;
  return {
    async taskModels(taskId: string): Promise<string[]> {
      const { data } = await rest.request('GET', `${tasks}/${encodeURIComponent(taskId)}`, { apiVersion: agentTasksVersion });
      return (payload(taskSessions, data).sessions ?? []).flatMap(({ model }) => (model ? [model] : []));
    },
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
  const answer = await io.ask(`This writes to ${target}. ${plannedWrites(options.selected)} ` +
    `Type "${phrase}" to continue: `).catch(() => '');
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
  const model = await chooseModel(token, options.model);
  if (model === undefined) {
    io.show('Copilot did not list an enabled model. Pass --model. No proof ran.');
    return 1;
  }
  const ctx: ProofContext = {
    ports: {
      github, tasks: createAgentTasks({ rest, owner, name, repoId }),
    },
    repo: { owner, name, id: repository.id, defaultBranch: repository.defaultBranch }, viewer, model,
    newId: randomUUID, now: Date.now, sleep: wait, deadlineMs, log: io.show,
    ...agentTaskReader(rest, owner, name),
  };
  const selected = proofs.filter(({ id }) => options.selected.includes(id));
  io.show(`Running proofs ${selected.map(({ id }) => id).join(', ')} on ${target} as ${viewer.login} with ${model}.`);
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
