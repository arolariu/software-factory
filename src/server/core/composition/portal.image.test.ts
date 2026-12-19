import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const serverModule = (path: string) => pathToFileURL(`${process.cwd()}/dist/server/${path}`).href;
const { openDatabase } = await import(serverModule('core/persistence/open.js')) as typeof import('../persistence/open.js');
const { createSetupStore } = await import(serverModule('slices/settings/setup.js')) as typeof import('../../slices/settings/setup.js');
const db = openDatabase('/data/factory.sqlite');
try {
  switch (process.argv[2]) {
    case 'seed': {
      // A populated, unclaimed database is intentionally refused on managed startup.
      const { DEFAULT_GITHUB_CLIENT_ID } = await import(serverModule('core/constants.js')) as typeof import('../constants.js');
      const { createRegistry } = await import(serverModule('slices/identity/github-hosts.js')) as typeof import('../../slices/identity/github-hosts.js');
      const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: DEFAULT_GITHUB_CLIENT_ID }]);
      const setup = createSetupStore(db);
      const session = crypto.randomUUID();
      setup.pair(session, setup.issueCode().code);
      setup.claimOwner(session, {
        provider: 'github', host: 'github.com', subject: '42', registrationId: registry.registration('github.com', 'portal').binding,
      });
      db.exec(`
        INSERT INTO users(id) VALUES ('smoke-user');
        INSERT INTO identities(id, user_id, provider, issuer, subject)
          VALUES ('smoke-identity', 'smoke-user', 'github', 'github.com', '42');
        INSERT INTO repositories(id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
          VALUES ('smoke-repo', 'github', 'github.com', 'test', '42', 'https://github.com/example/fixture');
        INSERT INTO repo_connections(id, repo_id, user_id, identity_id, connected_at)
          VALUES ('smoke-connection', 'smoke-repo', 'smoke-user', 'smoke-identity', 1);
      `);
      break;
    }
    case 'check':
      assert.equal(createSetupStore(db).status().state, 'claimed');
      assert.ok(db.prepare("SELECT 1 FROM repo_connections WHERE id = 'smoke-connection'").get());
      break;
    case 'backup':
      await db.backup('/backup/factory.sqlite');
      break;
    default:
      throw new Error('Expected seed, check, or backup.');
  }
} finally {
  db.close();
}
