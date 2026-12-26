import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openCredentialVault } from '../../slices/identity/credentials.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { connectedFixture } from '../../slices/repo-connectors/local-git/fixtures.test-helper.js';
import { createLocalSelections } from '../../slices/repo-connectors/module.js';
import { createConfiguredPortal } from './portal.js';

it('indexes, detects drift, refreshes and resolves the new section through the configured Classic Git portal', async () => {
  const { db, data, root, git, owner, connectionId: id } = await connectedFixture();
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture' }]);
  const repositoriesRoot = join(data, 'repositories');
  const portal = createConfiguredPortal(db, { origin: 'https://factory.example', registry, repositoriesRoot,
    localSelections: createLocalSelections(db, data) }, openCredentialVault(join(data, 'vault.sqlite'), randomBytes(32)),
  randomBytes(32), vi.fn(async () => { throw new Error('offline'); }));
  const service = portal.portal.slices.repositoryInformation!;
  const signal = new AbortController().signal;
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
    const expected = git('show', 'HEAD:README.md');
    writeFileSync(join(root, 'README.md'), 'working tree canary');
    const query = { text: 'scopedApproval' };
    expect((await service.search(owner, id, query, signal)).reason).toBe('STALE');
    const after = await index('refresh');
    expect(after.audit?.source.commit).toBe(newTip);
    const result = await service.search(owner, id, query, signal);
    const resolved = await service.resolve(owner, id, { snapshot: result.snapshot!, id: result.hits[0]!.id }, signal);
    expect(resolved.text.trim()).toBe(expected);
    expect(resolved.commit).toBe(newTip);
    expect((await index('unchanged')).head).toBe(after.head);
    expect(git('rev-list', '--count', 'software-factory-information')).toBe('2');
    expect(existsSync(repositoriesRoot)).toBe(false);
  } finally { await portal.close(); }
}, 150_000);
