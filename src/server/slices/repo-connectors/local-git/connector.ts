import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../../shared/core/types.js';
import { LocalManifest, type LocalRunArchive } from '../../../../shared/slices/artifacts/local-records.js';
import { artifactBranchName, fallbackOwnerAliasFromHash, sanitizeOwnerAlias } from '../../../../shared/slices/artifacts/manifest.js';
import type { LocalConnectDto } from '../../../../shared/slices/repo-connectors/local-git.js';
import type { ConnectionItemDto } from '../../../../shared/slices/repositories/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { sha256Hex } from '../../../core/security/digest.js';
import { createArtifactBranchStore } from '../../artifacts/module.js';
import { createLocalConnectionRecords } from '../../identity/module.js';
import { gitText } from './git.js';
import { branchHead } from './refs.js';
import { checkLocalConfig, checkRepository } from './repository.js';
import type { createLocalSelections } from './selection.js';
import { createLocalGitStore, type LocalBinding } from './store.js';
import { createTracker, initialRecords, readRecord } from './tracker.js';
import { localWorkItems } from './work-items.js';
import { localStandalone } from './standalone.js';
import { createLocalMedia } from './media.js';
import { createLocalSource } from './source.js';
import { createLocalRunHost } from './pulls.js';
import { localCheckpoints } from './checkpoints.js';
import type { RunRecord } from '../../runs/types.js';

interface ConnectionRow {
  id: string;
  name: string;
  identityId: string;
  repoId: string;
  repositoryId: string;
  generation: number;
  subject: string;
  targetBranch: string;
  alias: string;
}

export function createLocalGitConnector(db: SQLite.Database, selections: ReturnType<typeof createLocalSelections>) {
  let importer: {
    atomic<T>(work: () => T): T;
    hydrate(owner: Requester, id: string, archive: LocalRunArchive): void;
  } | undefined;
  const store = createLocalGitStore(db);
  const records = createLocalConnectionRecords(db);
  const branches = createArtifactBranchStore(db);
  const query = `SELECT c.id,r.name,c.identity_id AS identityId,c.repo_id AS repoId,
    b.repository_id AS repositoryId,c.generation,i.subject,b.target_branch AS targetBranch,a.owner_alias AS alias
    FROM local_git_bindings b JOIN current_connections c ON c.id=b.connection_id
    JOIN identities i ON i.id=c.identity_id JOIN repositories r ON r.id=c.repo_id
    JOIN artifact_branches a ON a.connection_id=c.id
    WHERE c.user_id=? AND b.user_id=c.user_id
      AND c.generation=b.generation AND r.provider='local_git' AND r.provider_repo_id=b.repository_id`;
  const all = db.prepare<[string], ConnectionRow>(`${query} ORDER BY r.name,c.id`);
  const one = db.prepare<[string, string], ConnectionRow>(`${query} AND c.id=?`);
  const knownBindings = db.prepare<[string, string, string | null], { repositoryId: string; head: string }>(
    'SELECT repository_id AS repositoryId,head FROM local_git_bindings WHERE user_id=? AND (fs_identity=? OR repository_id=?)');

  function resolve(id: string, requester: Requester) {
    const row = one.get(requester.id, id);
    if (!row) return undefined;
    return {
      ...row, provider: 'local_git' as const, grantId: null, scope: row.repositoryId,
      runModes: ['factory_managed'] as const,
      target: { host: 'local', scope: row.alias, project: null, name: row.name },
    };
  }

  function list(requester: Requester): ConnectionItemDto[] {
    return all.all(requester.id).map((row) => ({
      id: row.id, repoId: row.repoId, repositoryId: row.repositoryId, generation: row.generation,
      name: row.name, host: 'local', provider: 'local_git',
      repositoryUrl: `/issues?repo=${row.repoId}`, accountLabel: 'Classic Git', targetBranch: row.targetBranch,
      state: 'connected', access: branches.get(row.id)?.state === 'ready' ? 'checked' : 'unchecked',
    }));
  }

  function requireBinding(id: string, requester: Requester) {
    const binding = store.binding(requester.id, id);
    if (!binding) throw new ApiFailure('NOT_FOUND');
    checkRepository(binding);
    return binding;
  }

  function checkHead(binding: LocalBinding, observed: string | null) {
    if (observed === binding.head) return observed;
    branches.markDrifted(binding.connectionId, {
      observedHeadSha: observed, reasonCode: observed ? 'EXTERNAL_COMMITS_DETECTED' : 'BRANCH_DELETED',
    });
    throw new ApiFailure('LOCAL_GIT_DRIFT');
  }

  async function verify(id: string, requester: Requester) {
    const current = requireBinding(id, requester);
    await checkLocalConfig(current.root, 'source');
    await tracker(current).reconcile();
    const binding = requireBinding(id, requester);
    const observed = checkHead(binding, await branchHead(binding, binding.artifactBranch));
    if (!await branchHead(binding, binding.targetBranch)) throw new ApiFailure('LOCAL_GIT_CHANGED');
    branches.recordVerification(id, { observedHeadSha: observed });
    return binding;
  }

  async function inspectSnapshot(id: string, requester: Requester) {
    const binding = requireBinding(id, requester);
    await checkLocalConfig(binding.root, 'source');
    if (store.pending(requester.id, binding.repositoryId)) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    if (!await branchHead(binding, binding.targetBranch)) throw new ApiFailure('LOCAL_GIT_CHANGED');
    const observed = await branchHead(binding, binding.artifactBranch);
    const latest = requireBinding(id, requester);
    if (latest.generation !== binding.generation || latest.identity !== binding.identity ||
      latest.repositoryId !== binding.repositoryId || latest.artifactBranch !== binding.artifactBranch) {
      throw new ApiFailure('LOCAL_GIT_CHANGED');
    }
    // A writer may be between its conditional ref update and receipt confirmation.
    if (store.pending(requester.id, binding.repositoryId)) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    if (latest.head !== binding.head && observed !== latest.head) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return checkHead(latest, observed);
  }

  async function readSnapshot(id: string, requester: Requester) {
    const binding = requireBinding(id, requester);
    for (let attempt = 0; attempt < 2; attempt++) {
      const head = await inspectSnapshot(id, requester);
      const results = await workItems(id, requester).snapshot(head);
      const after = await inspectSnapshot(id, requester);
      const latest = requireBinding(id, requester);
      if (binding.generation !== latest.generation || binding.repositoryId !== latest.repositoryId ||
        binding.identity !== latest.identity) throw new ApiFailure('LOCAL_GIT_CHANGED');
      // Both heads passed tracker verification: an authorized writer advanced the binding.
      if (latest.head !== after || after !== head) continue;
      for (const result of results) {
        if (result.status === 'rejected' && result.reason instanceof ApiFailure &&
          ['LOCAL_GIT_DRIFT', 'LOCAL_GIT_CHANGED', 'LOCAL_GIT_UNSAFE'].includes(result.reason.code)) throw result.reason;
      }
      return results;
    }
    throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
  }

  async function connectLocal(requester: Requester, input: LocalConnectDto) {
    const ownerId = requester.id;
    const owner = records.owner(ownerId);
    const requestId = `connect:${input.requestId}`;
    const fingerprint = sha256Hex(JSON.stringify([input.selectionId, input.targetBranch, input.expectedTargetSha,
      input.expectedArtifactHead, input.connectionId]));
    const receipt = store.operation(ownerId, requestId);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
      const result: { connectionId: string } = JSON.parse(receipt.result);
      return result;
    }
    const { repo, preview, artifactBranch: detected } = await selections.resolve(ownerId, input);
    const initId = `init:${input.requestId}`;
    const init = store.operation(ownerId, initId);
    if (preview.targetSha !== input.expectedTargetSha ||
      (preview.artifactHead !== input.expectedArtifactHead && preview.artifactHead !== init?.intendedHead)) {
      throw new ApiFailure('LOCAL_GIT_CHANGED');
    }
    const manifest = preview.artifactHead
      ? await readRecord(repo, preview.artifactHead, 'manifest.json', LocalManifest) : null;
    const known = knownBindings.all(ownerId, repo.identity, manifest?.repositoryId ?? null);
    if (known.some((row) => row.repositoryId !== manifest?.repositoryId || row.head !== preview.artifactHead)) {
      throw new ApiFailure('LOCAL_GIT_DRIFT');
    }
    const repositoryId = manifest?.repositoryId ?? init?.repositoryId ?? randomUUID();
    const marker = sha256Hex(JSON.stringify(['classic-git', repositoryId, owner.issuer, owner.subject]));
    const alias = manifest?.ownerAlias ?? sanitizeOwnerAlias(owner.login ?? '') ?? fallbackOwnerAliasFromHash(marker);
    const artifactBranch = artifactBranchName(alias);
    if (manifest && (manifest.ownerMarker !== marker || detected !== artifactBranch)) {
      throw new ApiFailure('CONNECTION_ACCOUNT_CONFLICT');
    }
    const existing = records.existing(ownerId, repositoryId);
    if ((input.connectionId && existing?.id !== input.connectionId) ||
      (existing && existing.retired === null && !input.connectionId)) throw new ApiFailure('CONNECTION_ACCOUNT_CONFLICT');
    const connectionId = existing?.id ?? randomUUID();
    const generation = (existing?.generation ?? 0) + 1;
    const target = { root: repo.root, gitDir: repo.gitDir, bare: repo.bare, identity: repo.identity,
      connectionId, ownerId, repositoryId, generation, targetBranch: input.targetBranch, artifactBranch };
    const tracker = createTracker(db, target, effects);
    const head = preview.artifactHead && !init ? preview.artifactHead
      : await tracker.publish(null, initId, initialRecords(repositoryId, alias, marker),
        [{ ref: input.targetBranch, expected: input.expectedTargetSha }]);
    const [root, parents] = await Promise.all([
      gitText(repo.root, ['rev-list', '--max-parents=0', head]),
      gitText(repo.root, ['rev-list', '--min-parents=2', '--max-count=1', head]),
    ]);
    if (root.length !== 40 || parents) throw new ApiFailure('LOCAL_GIT_DRIFT');
    const archives = await localCheckpoints({ ...target, head }, tracker).readAll(head, root);
    if (archives.length && !importer) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    if (await branchHead(repo, artifactBranch) !== head || await branchHead(repo, input.targetBranch) !== input.expectedTargetSha) {
      throw new ApiFailure('LOCAL_GIT_CHANGED');
    }
    const attach = () => {
      selections.consume(ownerId, input.selectionId);
      records.attach(ownerId, repositoryId, connectionId, generation, preview.label);
      store.bind({ ...target, head });
      branches.ensureRecord({ connectionId, userId: ownerId, host: 'local', ownerAlias: alias });
      branches.markReady(connectionId, { rootCommitSha: root, lastFactoryCommitSha: head, observedHeadSha: head });
      const result = { connectionId };
      const op = { ownerId, requestId, repositoryId, generation, fingerprint, oldHead: null,
        intendedHead: head, result: JSON.stringify(result), state: 'prepared' as const };
      store.prepare(op);
      store.confirm(op);
      for (const archive of archives) importer?.hydrate(requester, connectionId, archive);
      return result;
    };
    return importer ? importer.atomic(attach) : db.transaction(attach).immediate();
  }

  function disconnect(id: string, requester: Requester) {
    const binding = store.binding(requester.id, id);
    if (!binding) throw new ApiFailure('NOT_FOUND');
    if (store.pending(requester.id, binding.repositoryId)) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    records.retire(requester.id, id);
  }

  function tracker(binding: LocalBinding) {
    return createTracker(db, binding, effects, (head) => {
      branches.advanceHead(binding.connectionId, { commitSha: head, manifestVersion: 1 });
    });
  }

  const { media, image, effects } = createLocalMedia(db, requireBinding, tracker);

  function workItems(id: string, requester: Requester) {
    const connection = resolve(id, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const binding = requireBinding(id, requester);
    return localWorkItems(binding, tracker(binding), connection.repoId, effects);
  }

  async function documentation(id: string, requester: Requester, signal?: AbortSignal) {
    const binding = requireBinding(id, requester);
    const sha = await branchHead(binding, binding.targetBranch);
    if (!sha) throw new ApiFailure('LOCAL_GIT_CHANGED');
    return createLocalSource(binding).documentation(sha, signal);
  }

  async function runHost(requester: Requester, id: string, run?: RunRecord) {
    const binding = await verify(id, requester);
    const row = resolve(id, requester);
    if (!row || (run && (run.connectionGeneration !== row.generation || run.repoId !== row.repoId ||
      run.identityId !== row.identityId || run.providerRepoId !== row.repositoryId ||
      run.defaultBranch !== binding.targetBranch || !row.runModes.some((mode) => mode === run.workMode)))) {
      throw new ApiFailure('ACCESS_DENIED');
    }
    return createLocalRunHost(binding, tracker(binding), workItems(id, requester), row.alias, row.subject, run);
  }

  function checkpoints(binding: LocalBinding) {
    return localCheckpoints(binding, tracker(binding));
  }

  return { selections, connectLocal, resolve, verify, inspectSnapshot, readSnapshot, list, requireBinding, tracker, disconnect, workItems,
    standalone: (binding: LocalBinding) => localStandalone(binding, tracker(binding)),
    media, image, documentation, runHost, checkpoints,
    bindRunHistory(handler: NonNullable<typeof importer>) { importer = handler; },
  };
}

export type LocalGitConnector = ReturnType<typeof createLocalGitConnector>;
