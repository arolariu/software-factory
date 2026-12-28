import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { pairedRepositories } from './repository-parity.test-helper.js';
import { openCredentialVault } from '../../slices/identity/credentials.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { connectedFixture } from '../../slices/repo-connectors/local-git/fixtures.test-helper.js';
import { createLocalSelections } from '../../slices/repo-connectors/module.js';
import { createConfiguredPortal } from './portal.js';
import { validateSnapshot } from '../../slices/repository-information/snapshot.js';

it('uses committed default and configured target, not working HEAD', async () => {
  const files = new Map([['README.md', '# Reviewed\n'], ['.gitignore', 'docs/private.md\n'],
    ['docs/private.md', '# Ignored'], ['src/example.ts', 'export function reviewed() {}']]);
  for (let i = 0; i < 1024; i++) files.set(`docs/guide-${i}.md`, `# Guide ${i}\n\nConfigure operation ${i}.\n`);
  const pair = await pairedRepositories(files);
  const classic = await pair.classic.index();
  const github = await pair.github.index();
  expect(classic.records).toEqual(github.records);
  expect(classic.records).toHaveLength(1026);
  expect(classic.records[0]!.records[0]!.title).toBe('Reviewed');
  expect(classic.networkCalls).toBe(0);
  expect(github.blobGets).toBe(0);
  for (const result of [classic, github]) {
    expect(result.gitProcesses).toBeLessThan(100);
    expect(result.batches).toBe(4);
    expect(result.individual).toBe(0);
  }
  expect(github.networkCalls).toBeLessThan(40);
  expect(github.sourceGets).toBeLessThanOrEqual(4);
  expect(pair.git('branch', '--show-current')).toBe('main');
  expect(pair.git('status', '--porcelain')).toBe('M README.md');
  pair.deny();
  const { module, owner, id } = pair.github;
  await expect(module.status(owner, id)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
}, 150_000);

it('does not fall through to blob requests if a ready GitHub copy becomes unsafe', async () => {
  const { github, repositoriesRoot, paths, cacheStatus } = await pairedRepositories(new Map([['README.md', '# Reviewed']]));
  const dir = join(repositoriesRoot, readdirSync(repositoriesRoot)[0]!);
  writeFileSync(join(dir, 'objects', 'info', 'alternates'), 'untrusted');
  const { module, owner, id } = github;
  const status = await module.status(owner, id);
  const result = await module.start(owner, id, { generation: status.generation, action: 'index', requestId: 'unsafe',
    expectedHead: null, expectedSource: status.source! });
  expect(result.reason).toBe('CACHE_UNAVAILABLE');
  expect(paths.some(path => /\/git\/(?:blobs|trees)\//u.test(path))).toBe(false);
  expect(cacheStatus().state).toBe('failed');
});

it('indexes, detects drift and refreshes committed sections through the configured Classic Git portal', async () => {
  const { db, data, root, git, owner, connector, binding, connectionId: id } = await connectedFixture();
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture' }]);
  const repositoriesRoot = join(data, 'repositories');
  const portal = createConfiguredPortal(db, { origin: 'https://factory.example', registry, repositoriesRoot,
    localSelections: createLocalSelections(db, data) }, openCredentialVault(join(data, 'vault.sqlite'), randomBytes(32)),
  randomBytes(32), vi.fn(async () => { throw new Error('offline'); }));
  const service = portal.portal.slices.repositoryInformation!;
  async function index(requestId: string) {
    const status = await service.status(owner, id);
    return service.start(owner, id, { requestId, action: status.head ? 'reindex' : 'index',
      generation: status.generation, expectedSource: status.source!, expectedHead: status.head });
  }
  try {
    portal.start();
    expect(() => portal.portal.slices.githubCache!.status(owner, id)).toThrow('ACCESS_DENIED');
    expect((await index('first')).state).toBe('current');
    const text = '# Glossary\r\nNew evidence: scopedApproval.\r\n';
    writeFileSync(join(root, 'README.md'), text);
    git('add', 'README.md');
    git('commit', '-qm', 'new revision');
    const newTip = git('rev-parse', 'HEAD');
    const blob = git('rev-parse', 'HEAD:README.md');
    writeFileSync(join(root, 'README.md'), 'working tree canary');
    expect((await service.status(owner, id)).state).toBe('stale');
    const after = await index('refresh');
    expect(after.audit?.source.commit).toBe(newTip);
    const { files } = validateSnapshot(await connector.informationPublication(binding).readTree(after.head!));
    expect(files).toMatchObject([{ file: { path: 'README.md', blob }, records: [{ title: 'Glossary', start: 0 }] }]);
    expect(files[0]!.records[0]!.terms).toContain('approval');
    expect((await index('unchanged')).head).toBe(after.head);
    expect(git('rev-list', '--count', 'software-factory-information')).toBe('2');
    expect(existsSync(repositoriesRoot)).toBe(false);
  } finally { await portal.close(); }
}, 150_000);
