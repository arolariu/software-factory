import { execFileSync, type ExecFileException, type ExecFileOptionsWithBufferEncoding, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import { openCredentialVault } from '../../slices/identity/credentials.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { localFixture } from '../../slices/repo-connectors/local-git/fixtures.test-helper.js';
import { createLocalGitConnector, createLocalSelections } from '../../slices/repo-connectors/module.js';
import { validateSnapshot } from '../../slices/repository-information/snapshot.js';
import { syntheticEmbedding } from '../../slices/repository-information/encoder.test-helper.js';
import { formatFor, languagePacks } from '../../slices/repository-information/catalog.js';
import { seedFixture } from '../../slices/repository-information/syntax.test-helper.js';
import { createConfiguredPortal } from './portal.js';

const transport = vi.hoisted(() => ({
  remote: '', url: 'https://github.com/fixture/catalog', commands: [] as string[][],
  batches: [] as number[], onBatch: undefined as (() => Promise<void>) | undefined,
  loseReply: false, writable: true, mutations: 0,
}));

vi.mock('../../slices/repo-connectors/github-objects.js', async original => {
  const objects = await original<typeof import('../../slices/repo-connectors/github-objects.js')>();
  return { ...objects, async readBatch(...args: Parameters<typeof objects.readBatch>) {
    transport.batches.push(args[1].length);
    await transport.onBatch?.();
    return objects.readBatch(...args);
  } };
});

// Keep the real Git client, including pack creation, but replace only the HTTPS endpoint with a local bare remote.
vi.mock('node:child_process', async original => {
  const child = await original<typeof import('node:child_process')>();
  return { ...child, spawn(file: string, args: string[], options: SpawnOptions) {
    if (file === 'git') {
      expect(options.env?.['GIT_ALLOW_PROTOCOL']).toBe('file');
      transport.commands.push(args);
    }
    return child.spawn(file, args, options);
  }, execFile(file: string, args: string[], options: ExecFileOptionsWithBufferEncoding,
    done: (err: ExecFileException | null, stdout: Buffer, stderr: Buffer) => void) {
    if (file !== 'git') return child.execFile(file, args, options, done);
    const env: NodeJS.ProcessEnv = { ...options.env, GIT_ALLOW_PROTOCOL: 'file' };
    delete env['GIT_CONFIG_COUNT'];
    delete env['GIT_CONFIG_KEY_0'];
    delete env['GIT_CONFIG_VALUE_0'];
    if (options.env?.['GIT_ALLOW_PROTOCOL'] === 'https') {
      expect(args).toContain(`${transport.url}.git`);
      args = args.map(arg => arg === `${transport.url}.git` ? transport.remote : arg);
    }
    transport.commands.push(args);
    return child.execFile(file, args, { ...options, env }, (error, stdout, stderr) => {
      if (!error && transport.loseReply && args.includes('update-ref') && args.includes('--stdin')) {
        transport.loseReply = false;
        done(new Error('lost'), stdout, stderr);
      } else done(error, stdout, stderr);
    });
  } };
});

const branch = 'software-factory-information';

function update(dir: string, parent: string, files: ReadonlyMap<string, string>, message: string) {
  const lines = ['commit refs/fixture/change', 'committer Fixture <fixture@example.invalid> 1700000000 +0000',
    `data ${Buffer.byteLength(message)}`, message, `from ${parent}`];
  for (const [name, text] of files) lines.push(`M 100644 inline ${name}`, `data ${Buffer.byteLength(text)}`, text);
  execFileSync('git', [`--git-dir=${dir === transport.remote ? '.' : '.git'}`, 'fast-import', '--quiet', '--done'], {
    cwd: dir, input: [...lines, '', 'done', ''].join('\n'), stdio: ['pipe', 'ignore', 'ignore'],
  });
}

function conditionalCommit(git: (...args: string[]) => string, body: string) {
  const { variables: { input } } = JSON.parse(body) as { variables: { input: {
    expectedHeadOid: string; branch: { branchName: string }; message: { headline: string; body: string };
    fileChanges: { additions: { path: string; contents: string }[]; deletions?: unknown[] };
  } } };
  const bare = (...args: string[]) => git('--git-dir', transport.remote, ...args);
  const parent = bare('rev-parse', branch);
  expect(input.branch.branchName).toBe(branch);
  expect(input.expectedHeadOid).toBe(parent);
  expect(input.fileChanges.deletions).toBeUndefined();
  expect(input.fileChanges.additions).toHaveLength(2);
  const files = new Map(input.fileChanges.additions.map(file => [file.path, Buffer.from(file.contents, 'base64').toString()]));
  update(transport.remote, parent, files, `${input.message.headline}\n\n${input.message.body}`);
  const oid = bare('rev-parse', 'refs/fixture/change');
  bare('update-ref', `refs/heads/${branch}`, oid, parent);
  bare('update-ref', '-d', 'refs/fixture/change');
  if (transport.loseReply) {
    transport.loseReply = false;
    throw new Error('lost');
  }
  return Response.json({ data: { createCommitOnBranch: { commit: { oid } } } });
}

function scriptedGitHub(git: (...args: string[]) => string, source: () => string) {
  const paths: string[] = [];
  let defaultBranch: string | null = 'reviewed';
  const overrides = new Map<string, () => Promise<Response>>();
  const request: typeof fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    const respond = overrides.get(path);
    if (respond) {
      overrides.delete(path);
      return respond();
    }
    if (path === '/graphql') {
      transport.mutations++;
      return conditionalCommit(git, String(options?.body));
    }
    const repo = { id: 91, name: 'catalog', owner: { id: 42, login: 'fixture' },
      permissions: { push: transport.writable }, default_branch: defaultBranch };
    if (path === '/user') return Response.json({ id: 42, login: 'fixture', name: 'Fixture' });
    if (path === '/user/installations') return Response.json({ installations: [
      { id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } },
    ] });
    if (path === '/user/installations/13/repositories') return Response.json({ repositories: [repo] });
    if (path === '/repos/fixture/catalog' || path === '/repositories/91') return Response.json(repo);
    if (path.endsWith('/git/ref/heads/reviewed')) {
      return Response.json({ ref: 'refs/heads/reviewed', object: { type: 'commit', sha: source() } });
    }
    if (path.endsWith('/git/ref/heads/release/next')) {
      return Response.json({ ref: 'refs/heads/release/next', object: { type: 'commit', sha: source() } });
    }
    if (path.endsWith('/git/ref/heads/software-factory-information')) {
      const sha = git('--git-dir', transport.remote, 'branch', '--list', '--format=%(objectname)', 'software-factory-information');
      return sha ? Response.json({ object: { sha } }) : new Response(null, { status: 404 });
    }
    const sha = /\/git\/commits\/([a-f0-9]{40})$/u.exec(path)?.[1];
    if (sha) {
      const [name, message, parent] = git('--git-dir', transport.remote, 'show', '-s', '--format=%an%x00%B%x00%P', sha).split('\0');
      return Response.json({ sha, parents: parent ? [{ sha: parent }] : [], message, author: { name } });
    }
    throw new Error('Unexpected GitHub operation');
  };
  return { paths, request, changeDefault(branch: string | null) { defaultBranch = branch; },
    respondOnce(path: string, response: () => Promise<Response>) { overrides.set(path, response); } };
}

async function createPair(files: ReadonlyMap<string, string>, embedding: Parameters<typeof createConfiguredPortal>[1]['embedding']) {
  transport.commands.length = 0;
  transport.writable = true;
  transport.loseReply = false;
  transport.onBatch = undefined;
  const { db, data, git, root, base } = await localFixture();
  // Refuse to create any hosted binding if another import loaded Git before the file-only interceptor.
  expect(transport.commands.length).toBeGreaterThan(0);
  git('switch', '-qc', 'reviewed');
  for (const [path, text] of files) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  git('add', '-f', '.');
  git('commit', '-qm', 'reviewed revision');
  let commit = git('rev-parse', 'HEAD');
  transport.remote = join(base, 'hosted.git');
  git('clone', '--quiet', '--no-local', '--bare', '--single-branch', root, transport.remote);
  git('switch', '-q', 'main');
  writeFileSync(join(root, 'README.md'), '# Uncommitted\n');
  const localSelections = createLocalSelections(db, data);
  const { paths, request, changeDefault, respondOnce } = scriptedGitHub(git, () => commit);
  const repositoriesRoot = join(data, 'repositories');
  const packsRoot = join(data, 'packs');
  const formats = new Set([...files.keys()].map(path => formatFor(path, languagePacks)));
  const syntax = languagePacks.filter(pack => pack.files.length && formats.has(pack.id));
  if (syntax.length) await seedFixture(packsRoot, syntax);
  const vaultKey = randomBytes(32);
  const open = (deviceClientId = 'fixture') => createConfiguredPortal(db, { origin: 'https://factory.example',
    registry: createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId }]), localSelections, repositoriesRoot, packsRoot,
    embedding: embedding ?? syntheticEmbedding() },
    openCredentialVault(join(data, 'vault.sqlite'), vaultKey), randomBytes(32), request);
  let portal = open();
  const cleanup = () => portal.close();
  onTestFinished(cleanup);
  const { identity } = portal;
  const person = { subject: '42', label: 'fixture', avatarUrl: null,
    tokens: { accessToken: 'ghu_fixture', refreshToken: null, expiresAt: null } };
  function signIn() {
    const { identity } = portal;
    const pre = identity.csrf(undefined).sessionId!;
    const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
    return identity.persistAuthorization(pre, signIn.pending, signIn.registration, person).sessionId!;
  }
  const signed = signIn();
  const owner = identity.resolveRequester(signed)!;
  const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: transport.url }, signed, owner);
  identity.persistAuthorization(signed, connect.pending, connect.registration, {
    ...person, repo: { id: '91', scope: '42', name: 'catalog', host: 'github.com', url: transport.url },
  });
  const hosted = identity.connections(owner).items[0]!;
  const connector = createLocalGitConnector(db, localSelections);
  const { connectionId } = await connector.connectLocal(owner, {
    selectionId: await localSelections.stageLocalSelection(owner.id, root), targetBranch: 'reviewed',
    expectedTargetSha: commit, expectedArtifactHead: null, requestId: 'local', confirmed: true,
  });
  const binding = connector.requireBinding(connectionId, owner);
  const { githubCache, repositoryInformation: service } = portal.portal.slices;
  expect(githubCache).toBeDefined();
  await githubCache!.prepare(owner, hosted.id);
  expect(githubCache!.status(owner, hosted.id).state).toBe('ready');

  function adapter(id: string, repositoryId: string, readTree: (head: string) => Promise<Map<string, string>>) {
    const pin = { repositoryId, ref: 'refs/heads/reviewed', commit };
    const counters = { networkCalls: 0, sourceGets: 0, blobGets: 0, gitProcesses: 0, batches: 0, individual: 0 };
    async function review(requestId: string, selected?: number[]) {
      transport.commands.length = paths.length = transport.batches.length = transport.mutations = 0;
      const status = await service!.discover(owner, id, new AbortController().signal);
      expect(status.source).toEqual({ ref: pin.ref, commit });
      return { requestId, generation: status.generation,
        action: status.head ? 'reindex' as const : 'index' as const, expectedHead: status.head, expectedSource: status.source,
        discovery: status.fingerprint, selected: selected ?? status.groups.map(group => group.position) };
    }
    function costs() {
      counters.networkCalls = paths.length;
      counters.blobGets = paths.filter(path => path.includes('/git/blobs/')).length;
      counters.sourceGets = paths.filter(path => path.endsWith('/git/ref/heads/reviewed')).length;
      counters.gitProcesses = transport.commands.length;
      counters.batches = transport.commands.filter(args => args.includes('--batch')).length;
      counters.individual = transport.commands.filter(args => args.includes('cat-file') && !args.includes('--batch')).length;
      return { ...counters, reads: [...transport.batches], mutations: transport.mutations,
        pushes: transport.commands.filter(args => args.includes('push')).length,
        updates: transport.commands.filter(args => args.includes('update-ref') && args.includes('--stdin')).length,
        transfers: transport.commands.filter(args => args.includes(transport.remote)).length };
    }
    const bare = (...args: string[]) => id === connectionId ? git(...args) : git('--git-dir', transport.remote, ...args);
    return { owner, id, module: service!, pin, counters, cleanup, review, costs, readTree,
      head: () => bare('rev-parse', branch),
      republishExternally() {
        const parent = bare('rev-parse', branch);
        const author = bare('show', '-s', '--format=%an', parent);
        const head = bare('-c', `user.name=${author}`, 'commit-tree', `${parent}^{tree}`, '-p', parent, '-m', 'external snapshot');
        bare('update-ref', `refs/heads/${branch}`, head, parent);
        return head;
      },
      parents: () => bare('show', '-s', '--format=%P', branch),
      async index(selected?: number[]) {
        const result = await service!.start(owner, id, await review('index', selected));
        expect(result).toMatchObject({ state: 'current', reason: null });
        const counts = costs();
        const records = validateSnapshot(await readTree(result.head!)).files;
        return { records, ...counts };
      } };
  }
  return {
    github: adapter(hosted.id, '91', githubCache!.bind(owner, hosted.id, hosted.generation!).readTree),
    classic: adapter(connectionId, binding.repositoryId, connector.informationPublication(binding).readTree),
    edit(changes: ReadonlyMap<string, string>) {
      update(root, commit, changes, 'edit');
      const next = git('rev-parse', 'refs/fixture/change');
      git('update-ref', 'refs/heads/reviewed', next, commit);
      git('update-ref', '-d', 'refs/fixture/change');
      git('--git-dir', transport.remote, 'fetch', '-q', '--no-tags', root, 'refs/heads/reviewed:refs/heads/reviewed');
      commit = next;
    },
    duringRead(callback?: () => Promise<void>) { transport.onBatch = callback; },
    loseReply() { transport.loseReply = true; },
    forbidWrite() { transport.writable = false; },
    disconnectClassic() { portal.disconnectRepository(connectionId, owner); },
    signIn,
    async restart(deviceClientId?: string) {
      await portal.close();
      portal = open(deviceClientId);
      return portal.portal.slices.repositoryInformation!;
    },
    informationHead(count: number, size: number, schema = '{}') {
      const ref = 'refs/heads/software-factory-information';
      const blob = (input: Buffer | string) => execFileSync('git', ['hash-object', '-w', '--stdin'],
        { cwd: root, input, encoding: 'utf8' }).trim();
      const tree = (input: string) => execFileSync('git', ['mktree'], { cwd: root, input, encoding: 'utf8' }).trim();
      const shard = blob(Buffer.alloc(size, 32));
      const records = tree(Array.from({ length: count }, (_, i) =>
        `100644 blob ${shard}\t${String(i).padStart(4, '0')}.json\n`).join(''));
      const index = tree(`100644 blob ${blob('{}')}\tmanifest.json\n040000 tree ${records}\trecords\n100644 blob ${blob(schema)}\tschema.json\n`);
      const head = git('commit-tree', index, '-m', 'external snapshot');
      git('update-ref', ref, head);
      git('--git-dir', transport.remote, 'fetch', '-q', '--no-tags', root, `${ref}:${ref}`);
      transport.commands.length = 0;
      return { head, batches: () => transport.commands.filter(args => args.includes('--batch')).length };
    },
    git, repositoriesRoot, paths, changeDefault, respondOnce, cacheStatus: () => githubCache!.status(owner, hosted.id),
    deny: () => identity.markConnectionDenied(hosted.id, owner, hosted.generation!),
  };
}

type RepositoryPair = Awaited<ReturnType<typeof createPair>>;

export function pairedRepositories(files: ReadonlyMap<string, string>,
  embedding?: Parameters<typeof createConfiguredPortal>[1]['embedding']): Promise<RepositoryPair> {
  return createPair(files, embedding);
}
