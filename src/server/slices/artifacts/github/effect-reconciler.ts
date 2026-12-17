import type { Requester } from '../../../../shared/core/types.js';
import {
  ATTACHMENT_MAX_BYTES,
  AttachmentValidationError,
} from '../../../../shared/slices/artifacts/attachments.js';
import {
  ARTIFACT_MANIFEST_PATH,
  assertArtifactPath,
} from '../../../../shared/slices/artifacts/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { ARTIFACT_CANDIDATE_REF, SHA256_HEX_64_PATTERN } from '../constants.js';
import type {
  ArtifactBranchRecord,
  ArtifactBranchStore,
  ArtifactEffect,
  ArtifactEffectNamespace,
  ArtifactEffectStore,
  ArtifactEvidence,
  ArtifactRepositoryAccess,
} from '../types.js';
import { INSPECT_MAX_BYTES } from './constants.js';
import type { GitHubAccessCoordinator } from './access-coordinator.js';
import {
  asObject,
  effectFailure,
  isEffectFailure,
  isSha40,
  normalizeEtag,
  providerFailure,
  responseLimit,
  ResponseTooLargeError,
  sha256Digest,
} from './git-data-client.js';
import {
  decodeVerifiedBlob,
  readManifestAt,
  verifySafeTreeAt,
} from './manifest-ops.js';
import type { GitDataApiClient } from './types.js';

/** Effect ledger reconciler and blob reader bound to `ArtifactBranchStore` and `ArtifactEffectStore`. */
export interface ArtifactEffectReconciler {
  ownedEffect(
    id: string,
    requester: Requester,
    connectionId: string,
    connection: ArtifactRepositoryAccess,
  ): ArtifactEffect;
  evidence(
    repositoryPath: string | null,
    branchName: string,
    kind: ArtifactEvidence['kind'],
  ): ArtifactEvidence;
  reconcileUnsettledInitsWithRemote(
    connectionId: string,
    branchName: string,
    remoteSha: string,
    verified: { blobSha: string; digest: string },
  ): void;
  releaseUnsettledInitsOnAbsence(
    connectionId: string,
    branchName: string,
  ): { exhausted: ArtifactEffect | undefined };
  observeEffect(
    effect: ArtifactEffect,
    api: GitDataApiClient,
    commitSha: string,
    options?: { candidateCommit?: boolean },
  ): Promise<ArtifactEvidence | null>;
  reconcileEffectLocked(
    effect: ArtifactEffect,
    connection: ArtifactRepositoryAccess,
    token: string,
    requester: Requester,
    options?: { releaseOnAbsence?: boolean },
  ): Promise<ArtifactEffect>;
  reconcilePriorUnsettled(
    requester: Requester,
    connection: ArtifactRepositoryAccess,
    token: string,
    excludeEffectId?: string,
    targetNamespace?: ArtifactEffectNamespace,
    targetScopeId?: string,
  ): Promise<void>;
  readArtifactBlob(requester: Requester, connectionId: string, effect: ArtifactEffect): Promise<Buffer>;
  recheckEffect(
    requester: Requester,
    connectionId: string,
    effectId: string,
  ): Promise<{ effect: ArtifactEffect; connection: ArtifactRepositoryAccess }>;
  abandonEffect(requester: Requester, connectionId: string, effectId: string): Promise<void>;
  abandonAttachmentBatch(requester: Requester, connectionId: string, batchId: string): Promise<void>;
}

/** Creates the effect-ledger reconciler reconciling `in_flight`/`uncertain`/`failed` rows against GitHub. */
export function createArtifactEffectReconciler(deps: {
  branches: ArtifactBranchStore;
  effects: ArtifactEffectStore;
  access: GitHubAccessCoordinator;
  now: () => number;
}): ArtifactEffectReconciler {
  const { branches, effects, access, now } = deps;

  function ownedEffect(
    id: string,
    requester: Requester,
    connectionId: string,
    connection: ArtifactRepositoryAccess,
  ): ArtifactEffect {
    const effect = effects.get(id);
    if (
      !effect ||
      effect.userId !== requester.id ||
      effect.connectionId !== connectionId ||
      effect.host !== connection.target.host
    ) {
      throw new ApiFailure('NOT_FOUND');
    }
    return effect;
  }

  function evidence(
    repositoryPath: string | null,
    branchName: string,
    kind: ArtifactEvidence['kind'],
  ): ArtifactEvidence {
    return {
      kind,
      providerRef: branchName,
      path: kind === 'path_absent' ? repositoryPath : null,
      blobSha: null,
      commitSha: null,
      observedAt: now(),
    };
  }

  function reconcileUnsettledInitsWithRemote(
    connectionId: string,
    branchName: string,
    remoteSha: string,
    verified: { blobSha: string; digest: string },
  ): void {
    const unsettled = effects.listUnsettled(connectionId, 'init_branch');
    for (const effect of unsettled) {
      if (effect.contentDigest !== verified.digest) continue;
      if (
        effect.evidence?.providerRef === ARTIFACT_CANDIDATE_REF
        && (effect.evidence.commitSha !== remoteSha || effect.evidence.blobSha !== verified.blobSha)
      ) {
        continue;
      }
      effects.confirm(effect.id, {
        kind: 'path_confirmed',
        providerRef: branchName,
        path: ARTIFACT_MANIFEST_PATH,
        blobSha: verified.blobSha,
        commitSha: remoteSha,
        observedAt: now(),
      });
    }
  }

  function releaseUnsettledInitsOnAbsence(
    connectionId: string,
    branchName: string,
  ): { exhausted: ArtifactEffect | undefined } {
    const unsettled = effects.listUnsettled(connectionId, 'init_branch');
    let exhausted: ArtifactEffect | undefined;
    for (const effect of unsettled) {
      const released = effects.releaseAfterAbsence(
        effect.id,
        evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'),
      );
      if (!released && !exhausted) exhausted = effect;
    }
    return { exhausted };
  }

  function isImmutableNamespace(namespace: ArtifactEffect['namespace']): boolean {
    return namespace === 'attachments' || namespace === 'manifest' || namespace === 'workers';
  }

  async function observeEffect(
    effect: ArtifactEffect,
    api: GitDataApiClient,
    commitSha: string,
    options?: { candidateCommit?: boolean },
  ): Promise<ArtifactEvidence | null> {
    const allowMutableMismatch = !isImmutableNamespace(effect.namespace) && !options?.candidateCommit;
    try {
      const entry = await api.pathBlob(effect.repositoryPath, commitSha);
      if (!entry) return null;
      if (entry.kind !== 'file') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
      const data = asObject(await api.request(`/git/blobs/${entry.sha}`));
      const bytes = decodeVerifiedBlob(data, entry.sha, ATTACHMENT_MAX_BYTES);
      if (!bytes) return null;
      if (bytes.length !== effect.sizeBytes || sha256Digest(bytes) !== effect.contentDigest) {
        if (allowMutableMismatch) return null;
        throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
      }
      return {
        kind: 'path_confirmed',
        providerRef: effect.branchName,
        path: effect.repositoryPath,
        blobSha: entry.sha,
        commitSha,
        observedAt: now(),
      };
    } catch (error) {
      if (allowMutableMismatch && error instanceof ResponseTooLargeError) return null;
      throw error;
    }
  }

  function advanceOrRecoverDriftedHead(
    branch: ArtifactBranchRecord | undefined,
    connectionId: string,
    commitSha: string,
    etag: string | null,
  ): void {
    if (
      branch?.state === 'drifted'
      && branch.reasonCode === 'EXTERNAL_COMMITS_DETECTED'
      && branch.observedHeadSha === commitSha
    ) {
      branches.markReady(connectionId, {
        lastFactoryCommitSha: commitSha,
        observedHeadSha: commitSha,
        etag,
      });
    } else {
      branches.advanceFactoryHead(connectionId, { commitSha, etag });
    }
  }

  async function reconcileEffectLocked(
    effect: ArtifactEffect,
    connection: ArtifactRepositoryAccess,
    token: string,
    requester: Requester,
    options?: { releaseOnAbsence?: boolean },
  ): Promise<ArtifactEffect> {
    if (effect.state !== 'uncertain' && effect.state !== 'in_flight' && effect.state !== 'failed') {
      return effect;
    }
    const api = access.client(
      connection,
      token,
      requester,
      connection.id,
      responseLimit(Math.max(effect.sizeBytes, INSPECT_MAX_BYTES)),
    );
    try {
      await api.verifyRepository();
      if (effect.evidence?.providerRef === ARTIFACT_CANDIDATE_REF) {
        const candidate = effect.evidence;
        if (!candidate.commitSha || !candidate.blobSha) return effect;
        const found = await observeEffect(effect, api, candidate.commitSha, { candidateCommit: true });
        if (!found) return effect;
        if (found.blobSha !== candidate.blobSha) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        const confirmed = effects.confirm(effect.id, found)!;
        const remote = await api.ref(effect.branchName);
        if (remote && remote !== 'not_modified' && remote.sha === candidate.commitSha) {
          const branch = branches.getForUser(connection.id, requester.id);
          advanceOrRecoverDriftedHead(branch, connection.id, candidate.commitSha, normalizeEtag(remote.etag));
        }
        return confirmed;
      }

      const remote = await api.ref(effect.branchName);
      if (!remote || remote === 'not_modified') return effect;

      if (effect.state === 'failed') {
        if (isImmutableNamespace(effect.namespace)) {
          const existing = await api.pathBlob(effect.repositoryPath, remote.sha);
          if (existing) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        } else {
          const matched = await observeEffect(effect, api, remote.sha);
          if (matched) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        }
        return effects.releaseForRetry(effect.id, {
          kind: 'path_absent',
          providerRef: `${effect.branchName}@${remote.sha}`,
          path: effect.repositoryPath,
          blobSha: null,
          commitSha: null,
          observedAt: now(),
        }) ?? effect;
      }

      const found = await observeEffect(effect, api, remote.sha);
      if (!found) {
        if (options?.releaseOnAbsence) {
          const existing = await api.pathBlob(effect.repositoryPath, remote.sha);
          if (existing === null) {
            return effects.releaseAfterAbsence(effect.id, {
              kind: 'path_absent',
              providerRef: `${effect.branchName}@${remote.sha}`,
              path: effect.repositoryPath,
              blobSha: null,
              commitSha: null,
              observedAt: now(),
            }) ?? effect;
          }
        }
        return effect;
      }

      const branch = branches.getForUser(connection.id, requester.id);
      if (!branch || branch.ownerAlias === null) return effect;

      const etag = normalizeEtag(remote.etag);
      const manifestOk = await readManifestAt(api, remote.sha, {
        ownerAlias: branch.ownerAlias,
        repositoryId: connection.repositoryId,
      });
      const treeCheck = manifestOk ? await verifySafeTreeAt(api, remote.sha) : null;
      if (!manifestOk || !treeCheck?.safe) {
        branches.markDrifted(connection.id, {
          reasonCode: 'FOREIGN_BRANCH_CONTENT',
          observedHeadSha: remote.sha,
          etag,
        });
        return effect;
      }

      const parents = remote.sha === branch.lastFactoryCommitSha ? null : treeCheck.commit.parents;
      const confirmed = effects.confirm(effect.id, found)!;
      if (branch.lastFactoryCommitSha !== null) {
        if (parents === null || (parents.length === 1 && parents[0] === branch.lastFactoryCommitSha)) {
          advanceOrRecoverDriftedHead(branch, connection.id, remote.sha, etag);
        } else {
          branches.markDrifted(connection.id, {
            reasonCode: 'EXTERNAL_COMMITS_DETECTED',
            observedHeadSha: remote.sha,
            etag,
          });
        }
      } else if (effect.operation === 'init_branch' && parents?.length === 0) {
        branches.markReady(connection.id, {
          rootCommitSha: branch.rootCommitSha ?? remote.sha,
          lastFactoryCommitSha: remote.sha,
          observedHeadSha: remote.sha,
          etag,
        });
      } else {
        branches.markDrifted(connection.id, {
          reasonCode: 'EXTERNAL_COMMITS_DETECTED',
          observedHeadSha: remote.sha,
          etag,
        });
      }
      return confirmed;
    } catch (error) {
      if (isEffectFailure(error)) throw error;
      if (error instanceof AttachmentValidationError) throw new ApiFailure(error.code, undefined, undefined, effect.id);
      throw providerFailure(error, effect.id);
    }
  }

  async function reconcilePriorUnsettled(
    requester: Requester,
    connection: ArtifactRepositoryAccess,
    token: string,
    excludeEffectId?: string,
    targetNamespace?: ArtifactEffectNamespace,
    targetScopeId?: string,
  ): Promise<void> {
    const blocksTarget = (item: ArtifactEffect): boolean => {
      if (targetNamespace === 'workers') return false;
      if (item.namespace === 'workers') return false;
      if (targetNamespace === 'attachments' || targetNamespace === 'manifest') {
        return item.namespace === 'manifest' || item.namespace === 'attachments';
      }
      return true;
    };

    const prior = effects
      .listUnsettled(connection.id)
      .filter((item) => item.id !== excludeEffectId);

    for (const item of prior) {
      let reconciled: ArtifactEffect = item;
      let conflicted = false;
      try {
        reconciled = await reconcileEffectLocked(item, connection, token, requester);
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'ATTACHMENT_CONFLICT' && !blocksTarget(item)) {
          conflicted = true;
        } else {
          throw error;
        }
      }
      if (
        targetNamespace === 'workers'
        && item.namespace === 'workers'
        && targetScopeId !== undefined
        && item.scopeId === targetScopeId
        && (conflicted || reconciled.state === 'in_flight' || reconciled.state === 'uncertain')
      ) {
        effects.abandon(item.id);
      }
    }

    if (targetNamespace === 'workers') return;

    const remaining = effects
      .listUnsettled(connection.id)
      .filter((item) => item.id !== excludeEffectId && blocksTarget(item));
    if (remaining.length > 0) {
      throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY', undefined, undefined, remaining[0]!.id);
    }
  }

  async function readArtifactBlob(
    requester: Requester,
    connectionId: string,
    effect: ArtifactEffect,
  ): Promise<Buffer> {
    return access.withGitHubAccess(requester, connectionId, async ({ connection, token }) => {
      let validPath = false;
      try {
        validPath = effect.namespace === 'manifest'
          ? effect.repositoryPath === ARTIFACT_MANIFEST_PATH
          : assertArtifactPath(effect.namespace, effect.repositoryPath) === effect.repositoryPath;
      } catch {
        validPath = false;
      }
      if (
        effect.userId !== requester.id ||
        effect.connectionId !== connectionId ||
        effect.host !== connection.target.host ||
        effect.state !== 'confirmed' ||
        !validPath ||
        !isSha40(effect.commitSha) ||
        !isSha40(effect.blobSha) ||
        !Number.isSafeInteger(effect.sizeBytes) ||
        effect.sizeBytes < 1 ||
        effect.sizeBytes > ATTACHMENT_MAX_BYTES ||
        !SHA256_HEX_64_PATTERN.test(effect.contentDigest)
      ) {
        throw new ApiFailure('NOT_FOUND');
      }

      const limit = responseLimit(effect.sizeBytes);
      const api = access.client(connection, token, requester, connectionId, limit, limit);
      try {
        await api.verifyRepository();
        const entry = await api.pathBlob(effect.repositoryPath, effect.commitSha);
        if (!entry || entry.kind !== 'file' || entry.sha !== effect.blobSha) {
          throw new ApiFailure('PROVIDER_ERROR');
        }
        const data = asObject(await api.request(`/git/blobs/${effect.blobSha}`));
        const bytes = decodeVerifiedBlob(data, effect.blobSha, effect.sizeBytes, effect.sizeBytes);
        if (!bytes || bytes.length !== effect.sizeBytes || sha256Digest(bytes) !== effect.contentDigest) {
          throw new ApiFailure('PROVIDER_ERROR');
        }
        return bytes;
      } catch (error) {
        throw providerFailure(error, effect.id);
      }
    });
  }

  async function recheckEffect(
    requester: Requester,
    connectionId: string,
    effectId: string,
  ): Promise<{ effect: ArtifactEffect; connection: ArtifactRepositoryAccess }> {
    return access.withGitHubAccess(requester, connectionId, async ({ connection, token }) => {
      const current = ownedEffect(effectId, requester, connectionId, connection);
      const effect = await reconcileEffectLocked(current, connection, token, requester);
      if (effect.state === 'confirmed') return { effect, connection };
      if (effect.state === 'abandoned') throw effectFailure('ATTACHMENT_ABANDONED', effect.id);
      if (effect.state === 'reserved') throw effectFailure('ATTACHMENT_RETRYABLE', effect.id);
      if (effect.state === 'failed') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
      throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
    });
  }

  async function abandonEffect(requester: Requester, connectionId: string, effectId: string): Promise<void> {
    return access.withGitHubAccess(requester, connectionId, async ({ connection }) => {
      const effect = ownedEffect(effectId, requester, connectionId, connection);
      const wasUnsettled = effect.state === 'in_flight' || effect.state === 'uncertain';
      effects.abandon(effect.id);
      if (wasUnsettled) {
        branches.markNeedsRecovery(connectionId, 'PROVISIONING_UNCERTAIN');
      }
    });
  }

  async function abandonAttachmentBatch(requester: Requester, connectionId: string, batchId: string): Promise<void> {
    return access.withLockedAccess(requester, connectionId, async () => {
      const unsettledInBatch = effects.listUnsettled(connectionId, 'put_artifact')
        .filter((item) => item.userId === requester.id && item.scopeId === batchId && item.namespace === 'attachments');
      effects.abandonAttachmentBatch(requester.id, connectionId, batchId);
      for (const item of unsettledInBatch) {
        effects.abandon(item.id);
      }
      if (unsettledInBatch.length > 0) {
        branches.markNeedsRecovery(connectionId, 'PROVISIONING_UNCERTAIN');
      }
    });
  }

  return {
    ownedEffect,
    evidence,
    reconcileUnsettledInitsWithRemote,
    releaseUnsettledInitsOnAbsence,
    observeEffect,
    reconcileEffectLocked,
    reconcilePriorUnsettled,
    readArtifactBlob,
    recheckEffect,
    abandonEffect,
    abandonAttachmentBatch,
  };
}
