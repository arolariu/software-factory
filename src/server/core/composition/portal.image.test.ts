import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const server = pathToFileURL(`${process.cwd()}/dist/server/`);
const { openDatabase } = await import(new URL('core/persistence/open.js', server).href) as typeof import('../persistence/open.js');
const { createSetupStore } = await import(new URL('slices/settings/module.js', server).href) as typeof import('../../slices/settings/module.js');
const { createBrainstormStore } = await import(new URL('slices/issues/brainstorming/store.js', server).href) as
  typeof import('../../slices/issues/brainstorming/store.js');
const db = openDatabase('/data/factory.sqlite');
try {
  const boards = createBrainstormStore(db);
  const binding = {
    ownerId: 'smoke-user', connectionId: 'smoke-connection', generation: 1, provider: 'github', repositoryId: '42',
  } as const;
  const start = {
    requestId: 'smoke-start', accountId: 'smoke-account', agents: 20,
    primary: { model: 'smoke-model' }, seed: { title: 'Restore a discussion' },
  };
  const legacy = { ...start, requestId: 'legacy-start', agents: 5 };
  switch (process.argv[2]) {
    case 'seed': {
      const { DEFAULT_GITHUB_CLIENT_ID } = await import(new URL('core/constants.js', server).href) as typeof import('../constants.js');
      const { createRegistry } = await import(new URL('slices/identity/module.js', server).href) as typeof import('../../slices/identity/module.js');
      const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: DEFAULT_GITHUB_CLIENT_ID }]);
      // A populated but unclaimed database is rejected on restart.
      const setup = createSetupStore(db);
      setup.grantNativeClaim('smoke');
      setup.claimOwner('smoke', {
        provider: 'github', host: 'github.com', subject: '42',
        registrationId: registry.registration('github.com', 'portal').binding,
      });
      db.exec(`
        INSERT INTO users(id) VALUES ('smoke-user');
        INSERT INTO identities(id, user_id, provider, issuer, subject)
          VALUES ('smoke-identity', 'smoke-user', 'github', 'portal:github.com', '42');
        INSERT INTO repositories(id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
          VALUES ('smoke-repo', 'github', 'github.com', 'test', '42', 'https://github.com/example/fixture');
        INSERT INTO repo_connections(id, repo_id, user_id, identity_id, connected_at)
          VALUES ('smoke-connection', 'smoke-repo', 'smoke-user', 'smoke-identity', 1);
      `);
      const { id } = boards.start(binding, start);
      const round = boards.beginRound(binding, id, 'context');
      assert.ok(round);
      assert.ok(boards.record(round, { kind: 'proposal', peer: 20, text: 'Check recovery.' }));
      assert.ok(boards.record(round, { kind: 'progress', peer: 1, stage: 'propose', status: 'working' }));
      const previous = boards.start(binding, legacy);
      const proposals = boards.beginRound(binding, previous.id);
      assert.ok(proposals);
      for (let peer = 1; peer <= 5; peer++) {
        assert.ok(boards.record(proposals, { kind: 'proposal', peer, text: 'Agree on v2.' }));
      }
      assert.ok(boards.record(proposals, { kind: 'pause', problem: 'DRAFT_TIMEOUT' }));
      break;
    }
    case 'check': {
      assert.equal(createSetupStore(db).status().state, 'claimed');
      assert.ok(db.prepare("SELECT 1 FROM repo_connections WHERE id = 'smoke-connection'").get());
      const saved = boards.replay(binding, null, start);
      assert.ok(saved);
      const board = boards.read(binding, saved.id);
      assert.equal(board.state, 'paused');
      assert.equal(board.problem, 'DRAFT_CANCELLED');
      assert.equal(board.roster.length, 20);
      assert.equal(board.roster[0]?.usageIncomplete, true);
      assert.equal(board.progress?.proposals, 1);
      assert.equal(board.progress?.steps[0]?.status, 'failed');
      assert.equal(board.recovery, 'retry');
      assert.equal(board.posts.at(-1)?.peer, 20);
      assert.equal(board.publication, null);
      const previous = boards.replay(binding, null, legacy);
      assert.ok(previous);
      const old = boards.read(binding, previous.id);
      assert.equal(old.state, 'paused');
      assert.equal(old.recovery, 'review_saved');
      assert.equal(boards.preview(binding, previous.id, { digest: 'context', verified: true }).normal, 6);
      assert.equal(old.votes.length, 0);
      assert.equal(old.current, null);
      assert.equal(db.prepare('SELECT count(*) FROM issue_brainstorm_publications').pluck().get(), 0);
      assert.deepEqual(db.pragma('foreign_key_check'), []);
      break;
    }
    case 'backup':
      await db.backup('/backup/factory.sqlite');
      break;
    default:
      throw new Error('Expected seed, check, or backup.');
  }
} finally {
  db.close();
}
