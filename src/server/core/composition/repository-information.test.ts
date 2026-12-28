import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openCredentialVault } from '../../slices/identity/credentials.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { connectedFixture } from '../../slices/repo-connectors/local-git/fixtures.test-helper.js';
import { createLocalSelections } from '../../slices/repo-connectors/module.js';
import { createConfiguredPortal } from './portal.js';
import { validateSnapshot } from '../../slices/repository-information/snapshot.js';

it('indexes, detects drift and refreshes committed sections through the configured Classic Git portal', async () => {
  const { db, data, root, git, owner, connector, binding, connectionId: id } = await connectedFixture();
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture' }]);
  const portal = createConfiguredPortal(db, { origin: 'https://factory.example', registry,
    localSelections: createLocalSelections(db, data) }, openCredentialVault(join(data, 'vault.sqlite'), randomBytes(32)),
  randomBytes(32), vi.fn(async () => { throw new Error('offline'); }));
  const service = portal.portal.slices.repositoryInformation!;
  async function index(requestId: string) {
    const status = await service.status(owner, id);
    return service.start(owner, id, { requestId, action: status.head ? 'reindex' : 'index',
      generation: status.generation, expectedSource: status.source!, expectedHead: status.head });
  }
  try {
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
  } finally { await portal.close(); }
}, 150_000);
