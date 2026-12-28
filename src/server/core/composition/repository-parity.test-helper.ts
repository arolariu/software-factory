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
import { createConfiguredPortal } from './portal.js';

const transport = vi.hoisted(() => ({
  remote: '', url: 'https://github.com/fixture/catalog', commands: [] as string[][],
}));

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
    return child.execFile(file, args, { ...options, env }, done);
  } };
});

function scriptedGitHub(git: (...args: string[]) => string, commit: string) {
  const paths: string[] = [];
  const request: typeof fetch = async url => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    const repo = { id: 91, name: 'catalog', owner: { id: 42, login: 'fixture' },
      permissions: { push: true }, default_branch: 'reviewed' };
    if (path === '/user') return Response.json({ id: 42, login: 'fixture', name: 'Fixture' });
    if (path === '/user/installations') return Response.json({ installations: [
      { id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } },
    ] });
    if (path === '/user/installations/13/repositories') return Response.json({ repositories: [repo] });
    if (path === '/repos/fixture/catalog' || path === '/repositories/91') return Response.json(repo);
    if (path.endsWith('/commits/reviewed')) return Response.json({ sha: commit });
    if (path.endsWith('/git/ref/heads/software-factory-information')) {
      const sha = git('--git-dir', transport.remote, 'branch', '--list', '--format=%(objectname)', 'software-factory-information');
      return sha ? Response.json({ object: { sha } }) : new Response(null, { status: 404 });
    }
    const sha = /\/git\/commits\/([a-f0-9]{40})$/u.exec(path)?.[1];
    if (sha) {
      const [name, message] = git('--git-dir', transport.remote, 'show', '-s', '--format=%an%x00%B', sha).split('\0');
      return Response.json({ sha, parents: [], message, author: { name } });
    }
    throw new Error(`Unexpected GitHub operation: ${path}`);
  };
  return { paths, request };
}

async function createPair(files: ReadonlyMap<string, string>) {
  transport.commands.length = 0;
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
  const commit = git('rev-parse', 'HEAD');
  transport.remote = join(base, 'hosted.git');
  git('clone', '--quiet', '--no-local', '--bare', '--single-branch', root, transport.remote);
  git('switch', '-q', 'main');
  writeFileSync(join(root, 'README.md'), '# Uncommitted\n');
  const localSelections = createLocalSelections(db, data);
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture' }]);
  const { paths, request } = scriptedGitHub(git, commit);
  const repositoriesRoot = join(data, 'repositories');
  const portal = createConfiguredPortal(db, { origin: 'https://factory.example', registry, localSelections, repositoriesRoot },
    openCredentialVault(join(data, 'vault.sqlite'), randomBytes(32)), randomBytes(32), request);
  const cleanup = () => portal.close();
  onTestFinished(cleanup);
  const { identity } = portal;
  const pre = identity.csrf(undefined).sessionId!;
  const person = { subject: '42', label: 'fixture', avatarUrl: null,
    tokens: { accessToken: 'ghu_fixture', refreshToken: null, expiresAt: null } };
  const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
  const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person).sessionId!;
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
    return { owner, id, module: service!, pin, counters, cleanup, async index(selected?: number[]) {
      transport.commands.length = paths.length = 0;
      const status = await service!.discover(owner, id, new AbortController().signal);
      expect(status.source).toEqual({ ref: pin.ref, commit });
      const result = await service!.start(owner, id, { requestId: 'index', generation: status.generation,
        action: 'index', expectedHead: null, expectedSource: status.source,
        discovery: status.fingerprint, selected: selected ?? status.groups.map(group => group.position) });
      counters.networkCalls = paths.length;
      counters.blobGets = paths.filter(path => path.includes('/git/blobs/')).length;
      counters.sourceGets = paths.filter(path => path.endsWith('/commits/reviewed')).length;
      counters.gitProcesses = transport.commands.length;
      counters.batches = transport.commands.filter(args => args.includes('--batch')).length;
      counters.individual = transport.commands.filter(args => args.includes('cat-file') && !args.includes('--batch')).length;
      expect(result).toMatchObject({ state: 'current', reason: null });
      const records = validateSnapshot(await readTree(result.head!)).files;
      return { records, ...counters };
    } };
  }
  return {
    github: adapter(hosted.id, '91', githubCache!.bind(owner, hosted.id, hosted.generation!).readTree),
    classic: adapter(connectionId, binding.repositoryId, connector.informationPublication(binding).readTree),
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
    git, repositoriesRoot, paths, cacheStatus: () => githubCache!.status(owner, hosted.id),
    deny: () => identity.markConnectionDenied(hosted.id, owner, hosted.generation!),
  };
}

type RepositoryPair = Awaited<ReturnType<typeof createPair>>;

export function pairedRepositories(files: ReadonlyMap<string, string>): Promise<RepositoryPair> {
  return createPair(files);
}
