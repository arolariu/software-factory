import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../../shared/core/types.js';
import {
  ARTIFACT_MANIFEST_PATH,
  buildArtifactManifest,
} from '../../../../shared/slices/artifacts/manifest.js';
import type { ArtifactBranchStatus } from '../../../../shared/slices/artifacts/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import {
  ArtifactRequestIdReuseError,
  type ArtifactBranchRecord,
  type ArtifactBranchStore,
  type ArtifactEffect,
  type ArtifactEffectStore,
  type ArtifactRepositoryAccess,
} from '../types.js';
import { toBranchStatus, type GitHubAccessCoordinator } from './access-coordinator.js';
import {
  INIT_BRANCH_COMMIT_MESSAGE,
  INSPECT_MAX_BYTES,
} from './constants.js';
import type { ArtifactEffectReconciler } from './effect-reconciler.js';
import {
  asObject,
  BeforeDispatchFailure,
  classifyWriteForbidden,
  effectFailure,
  gitBlobSha,
  normalizeEtag,
  ProviderFailure,
  providerFailure,
  requireSha,
  responseLimit,
  sha256Digest,
} from './git-data-client.js';
import {
  readManifestAt,
  syncManifestVersion,
  verifySafeTreeAt,
} from './manifest-ops.js';
import {
  evaluateBranchAdoption,
  tryFastForward,
} from './provenance.js';
import type {
  AdoptionEvaluation,
  ArtifactGitHubOptions,
  EnsureBranchOptions,
  FastForwardOutcome,
  GitDataApiClient,
  InspectBranchDeltaResult,
  ResolvedAccess,
  VerifiedManifest,
  VerifiedRepoInfo,
} from './types.js';

/** Branch provisioning, inspection, and readiness lifecycle operations for `ArtifactGitHubService`. */
export interface ArtifactBranchLifecycle {
  ensureBranchLocked(
    requester: Requester,
    resolved: ResolvedAccess,
    options?: EnsureBranchOptions,
  ): Promise<ArtifactBranchStatus>;
  inspectBranchWithDeltaLocked(
    requester: Requester,
    resolved: ResolvedAccess,
    options?: { bypassEtag?: boolean },
  ): Promise<InspectBranchDeltaResult>;
  ensureReadyBranchForWrite(
    requester: Requester,
    connection: ArtifactRepositoryAccess,
    token: string,
    subject: string,
  ): Promise<ArtifactBranchRecord & { branchName: string; ownerAlias: string; lastFactoryCommitSha: string }>;
}

async function createGitCommit(
  api: GitDataApiClient,
  params: {
    bytes: Buffer;
    expectedBlobSha: string;
    repositoryPath: string;
    message: string;
    baseCommitSha: string | null;
  },
): Promise<{ blobSha: string; commitSha: string }> {
  const blobResp = asObject(await api.request('/git/blobs', 'POST', {
    content: params.bytes.toString('base64'),
    encoding: 'base64',
  }));
  const blobSha = requireSha(blobResp['sha'], 'blob');
  if (blobSha !== params.expectedBlobSha) throw new Error('Invalid GitHub blob response');

  const treeBody = params.baseCommitSha === null
    ? { tree: [{ path: params.repositoryPath, mode: '100644', type: 'blob', sha: blobSha }] }
    : { base_tree: params.baseCommitSha, tree: [{ path: params.repositoryPath, mode: '100644', type: 'blob', sha: blobSha }] };
  const treeSha = requireSha(asObject(await api.request('/git/trees', 'POST', treeBody))['sha'], 'tree');

  const commitSha = requireSha(asObject(await api.request('/git/commits', 'POST', {
    message: params.message,
    tree: treeSha,
    parents: params.baseCommitSha === null ? [] : [params.baseCommitSha],
  }))['sha'], 'commit');

  return { blobSha, commitSha };
}

/** Creates the branch-lifecycle controller handling orphan provisioning, ETag inspection, and fast-forward adoption. */
export function createArtifactBranchLifecycle(deps: {
  branches: ArtifactBranchStore;
  effects: ArtifactEffectStore;
  access: GitHubAccessCoordinator;
  reconciler: ArtifactEffectReconciler;
  resolveOwnerAlias: ArtifactGitHubOptions['resolveOwnerAlias'];
  now: () => number;
}): ArtifactBranchLifecycle {
  const { branches, effects, access, reconciler, resolveOwnerAlias, now } = deps;

  async function ensureBoundRecord(
    requester: Requester,
    connection: ArtifactRepositoryAccess,
  ): Promise<{ bound: true; record: ArtifactBranchRecord } | { bound: false; record: ArtifactBranchRecord }> {
    const existing = branches.getForUser(connection.id, requester.id);
    if (existing && existing.ownerAlias !== null && existing.branchName !== null) {
      return { bound: true, record: existing };
    }
    try {
      const { ownerAlias } = await resolveOwnerAlias(requester);
      const record = branches.ensureRecord({
        connectionId: connection.id,
        userId: requester.id,
        host: connection.target.host,
        ownerAlias,
      });
      return { bound: true, record };
    } catch {
      const record = branches.markAliasUnavailable({
        connectionId: connection.id,
        userId: requester.id,
        host: connection.target.host,
      });
      return { bound: false, record };
    }
  }

  async function ensureBranchLocked(
    requester: Requester,
    resolved: ResolvedAccess,
    options?: EnsureBranchOptions,
  ): Promise<ArtifactBranchStatus> {
    const { connection } = resolved;
    const boundResult = await ensureBoundRecord(requester, connection);
    if (!boundResult.bound) return toBranchStatus(boundResult.record);
    const record = boundResult.record;

    if (resolved.kind === 'unsupported') {
      return toBranchStatus(branches.markUnavailable(connection.id, 'PLATFORM_UNSUPPORTED')!);
    }

    const ownerAlias = record.ownerAlias!;
    const branchName = record.branchName!;

    if (record.state === 'ready') return toBranchStatus(record);
    if (record.state === 'drifted') {
      if (record.reasonCode === 'EXTERNAL_COMMITS_DETECTED') return toBranchStatus(record);
      if (record.reasonCode === 'BRANCH_DELETED' && !options?.allowReinitAfterDelete) return toBranchStatus(record);
    }

    const api = access.client(
      connection,
      resolved.token,
      requester,
      connection.id,
      responseLimit(INSPECT_MAX_BYTES),
      undefined,
      resolved.subject,
    );
    access.invalidateVerifiedRepo(connection);
    let repo: { pushAllowed: boolean | undefined; defaultBranch: string | null };
    let remote: { sha: string; etag: string | null } | null;
    try {
      repo = await api.verifyRepository();
      const refResult = await api.ref(branchName);
      remote = refResult === 'not_modified' ? null : refResult;
    } catch (error) {
      throw providerFailure(error);
    }

    if (remote !== null) {
      const etag = normalizeEtag(remote.etag);
      let readyVerified: VerifiedManifest | null = null;
      let driftReason: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT' = 'FOREIGN_BRANCH_CONTENT';
      try {
        if (record.lastFactoryCommitSha === null) {
          const adoption = await evaluateBranchAdoption(api, {
            headSha: remote.sha,
            ownerAlias,
            repositoryId: connection.repositoryId,
            defaultBranch: repo.defaultBranch,
            subject: resolved.subject,
          });
          if (adoption.outcome === 'ready') {
            readyVerified = adoption.verified;
          } else {
            driftReason = adoption.reasonCode;
          }
        } else {
          const verified = await readManifestAt(api, remote.sha, { ownerAlias, repositoryId: connection.repositoryId });
          const treeCheck = verified ? await verifySafeTreeAt(api, remote.sha) : null;
          if (remote.sha !== record.lastFactoryCommitSha) {
            driftReason = verified && treeCheck?.safe ? 'EXTERNAL_COMMITS_DETECTED' : 'FOREIGN_BRANCH_CONTENT';
          } else if (verified !== null && treeCheck?.safe === true) {
            readyVerified = verified;
          }
        }
      } catch (error) {
        throw providerFailure(error);
      }

      if (readyVerified !== null) {
        reconciler.reconcileUnsettledInitsWithRemote(connection.id, branchName, remote.sha, readyVerified);
        if (options?.requestId !== undefined) {
          const existingInit = effects.findByKey(
            requester.id,
            connection.id,
            connection.id,
            'init_branch',
            options.requestId,
          );
          if (
            existingInit &&
            (existingInit.state === 'uncertain' || existingInit.state === 'in_flight') &&
            existingInit.contentDigest === readyVerified.digest
          ) {
            effects.confirm(existingInit.id, {
              kind: 'path_confirmed',
              providerRef: branchName,
              path: ARTIFACT_MANIFEST_PATH,
              blobSha: readyVerified.blobSha,
              commitSha: remote.sha,
              observedAt: now(),
            });
          }
        }
        const ready = syncManifestVersion(
          branches,
          connection.id,
          branches.markReady(connection.id, {
            rootCommitSha: record.rootCommitSha ?? remote.sha,
            lastFactoryCommitSha: remote.sha,
            observedHeadSha: remote.sha,
            etag,
          })!,
          readyVerified.manifest.schemaVersion,
        );
        return toBranchStatus(ready);
      }
      const drifted = branches.markDrifted(connection.id, {
        reasonCode: driftReason,
        observedHeadSha: remote.sha,
        etag,
      })!;
      return toBranchStatus(drifted);
    }

    const { exhausted } = reconciler.releaseUnsettledInitsOnAbsence(connection.id, branchName);
    if (exhausted) {
      branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN');
      throw effectFailure('ATTACHMENT_CONFLICT', exhausted.id);
    }

    if (repo.pushAllowed === false) {
      return toBranchStatus(branches.markUnavailable(connection.id, 'MISSING_WRITE_PERMISSION')!);
    }

    const manifest = buildArtifactManifest({
      ownerAlias,
      provider: 'github',
      repositoryId: connection.repositoryId,
      createdAt: new Date(record.createdAt).toISOString(),
    });
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestDigest = sha256Digest(manifestBytes);
    const expectedBlobSha = gitBlobSha(manifestBytes);

    const reusableInit = options?.requestId === undefined
      ? effects.findLatestReusableInit(requester.id, connection.id)
      : undefined;
    const initRequestId = options?.requestId ?? reusableInit?.requestId ?? randomUUID();

    let initEffect: ArtifactEffect;
    try {
      initEffect = effects.reserve({
        userId: requester.id,
        connectionId: connection.id,
        scopeId: connection.id,
        namespace: 'manifest',
        operation: 'init_branch',
        requestId: initRequestId,
        branchName,
        repositoryPath: ARTIFACT_MANIFEST_PATH,
        displayName: ARTIFACT_MANIFEST_PATH,
        mimeType: 'application/json',
        sizeBytes: manifestBytes.length,
        contentDigest: manifestDigest,
        host: connection.target.host,
      });
    } catch (error) {
      if (error instanceof ArtifactRequestIdReuseError) {
        throw new ApiFailure('REQUEST_ID_REUSED', undefined, undefined, error.effectId);
      }
      throw error;
    }

    if (initEffect.state === 'abandoned') {
      throw effectFailure('ATTACHMENT_ABANDONED', initEffect.id);
    }
    if (initEffect.state === 'uncertain' || initEffect.state === 'in_flight') {
      branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN');
      throw effectFailure('ATTACHMENT_UNCERTAIN', initEffect.id);
    }
    if (initEffect.state === 'confirmed') {
      throw effectFailure('ATTACHMENT_CONFLICT', initEffect.id);
    }
    if (initEffect.state === 'failed') {
      const released = effects.releaseForRetry(
        initEffect.id,
        reconciler.evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'),
      );
      if (!released) throw effectFailure('ATTACHMENT_CONFLICT', initEffect.id);
      initEffect = released;
    }

    const started = effects.begin(initEffect.id, branchName);
    if (!started) throw effectFailure('ATTACHMENT_CONFLICT', initEffect.id);
    initEffect = started;
    branches.markProvisioning(connection.id);

    let verifying = false;
    let refDispatched = false;
    try {
      const { blobSha, commitSha } = await createGitCommit(api, {
        bytes: manifestBytes,
        expectedBlobSha,
        repositoryPath: ARTIFACT_MANIFEST_PATH,
        message: INIT_BRANCH_COMMIT_MESSAGE,
        baseCommitSha: null,
      });

      refDispatched = true;
      await api.request('/git/refs', 'POST', {
        ref: `refs/heads/${branchName}`,
        sha: commitSha,
      });
      verifying = true;

      effects.recordCandidate(initEffect.id, blobSha, commitSha);

      const refCheck = await api.ref(branchName);
      if (!refCheck || refCheck === 'not_modified' || refCheck.sha !== commitSha) {
        throw new Error('Unable to verify created artifact branch ref');
      }
      const verified = await readManifestAt(api, commitSha, { ownerAlias, repositoryId: connection.repositoryId });
      if (!verified || verified.blobSha !== blobSha || verified.digest !== manifestDigest) {
        throw new Error('Unable to verify created artifact manifest');
      }

      effects.confirm(initEffect.id, {
        kind: 'path_confirmed',
        providerRef: branchName,
        path: ARTIFACT_MANIFEST_PATH,
        blobSha,
        commitSha,
        observedAt: now(),
      });

      const ready = branches.markReady(connection.id, {
        rootCommitSha: commitSha,
        lastFactoryCommitSha: commitSha,
        observedHeadSha: commitSha,
        etag: normalizeEtag(refCheck.etag),
      })!;
      return toBranchStatus(ready);
    } catch (error) {
      if (verifying) {
        effects.uncertain(initEffect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
        return toBranchStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
      }
      if (error instanceof BeforeDispatchFailure) {
        effects.fail(initEffect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
        branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN');
        throw providerFailure(error, initEffect.id);
      }
      if (error instanceof ProviderFailure && error.status === 409) {
        effects.fail(initEffect.id, reconciler.evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
        return toBranchStatus(branches.markUnavailable(connection.id, 'EMPTY_REPOSITORY')!);
      }
      if (error instanceof ProviderFailure && error.status === 403) {
        const classified = await classifyWriteForbidden(api, error);
        if (classified.kind === 'read_failed') {
          effects.fail(initEffect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
          branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN');
          throw providerFailure(classified.error, initEffect.id);
        }
        effects.fail(initEffect.id, reconciler.evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
        return toBranchStatus(branches.markUnavailable(connection.id, classified.reason)!);
      }
      if (error instanceof ProviderFailure && error.status === 422) {
        if (error.rulesetBlocked) {
          effects.fail(initEffect.id, reconciler.evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
          return toBranchStatus(branches.markUnavailable(connection.id, 'RULESET_BLOCKED')!);
        }
        try {
          const raced = await api.ref(branchName);
          if (raced && raced !== 'not_modified') {
            const adoption = await evaluateBranchAdoption(api, {
              headSha: raced.sha,
              ownerAlias,
              repositoryId: connection.repositoryId,
              defaultBranch: repo.defaultBranch,
              subject: resolved.subject,
            });
            effects.fail(initEffect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
            if (adoption.outcome === 'ready') {
              const ready = syncManifestVersion(
                branches,
                connection.id,
                branches.markReady(connection.id, {
                  rootCommitSha: record.rootCommitSha ?? raced.sha,
                  lastFactoryCommitSha: raced.sha,
                  observedHeadSha: raced.sha,
                  etag: normalizeEtag(raced.etag),
                })!,
                adoption.verified.manifest.schemaVersion,
              );
              return toBranchStatus(ready);
            }
            const drifted = branches.markDrifted(connection.id, {
              reasonCode: adoption.reasonCode,
              observedHeadSha: raced.sha,
              etag: normalizeEtag(raced.etag),
            })!;
            return toBranchStatus(drifted);
          }
          effects.fail(initEffect.id, reconciler.evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
          return toBranchStatus(branches.markUnavailable(connection.id, 'RULESET_BLOCKED')!);
        } catch {
          // Fall through to uncertain recovery state.
        }
      }
      if (!refDispatched) {
        effects.fail(initEffect.id, reconciler.evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
        return toBranchStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
      }
      effects.uncertain(initEffect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
      return toBranchStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
    }
  }

  async function inspectBranchWithDeltaLocked(
    requester: Requester,
    resolved: ResolvedAccess,
    options?: { bypassEtag?: boolean },
  ): Promise<InspectBranchDeltaResult> {
    const { connection } = resolved;
    const boundResult = await ensureBoundRecord(requester, connection);
    if (!boundResult.bound) {
      return { status: toBranchStatus(boundResult.record), headChanged: false, fastForwarded: false, headSha: null };
    }
    const record = boundResult.record;

    if (resolved.kind === 'unsupported') {
      const status = toBranchStatus(branches.markUnavailable(connection.id, 'PLATFORM_UNSUPPORTED')!);
      return { status, headChanged: false, fastForwarded: false, headSha: null };
    }

    const ownerAlias = record.ownerAlias!;
    const branchName = record.branchName!;
    const api = access.client(
      connection,
      resolved.token,
      requester,
      connection.id,
      responseLimit(INSPECT_MAX_BYTES),
      undefined,
      resolved.subject,
    );

    const canUseCachedVerify = !options?.bypassEtag && record.state === 'ready' && record.etag !== null;
    const cachedRepo = canUseCachedVerify ? access.getCachedVerifiedRepo(connection) : null;
    let repo: VerifiedRepoInfo | null = cachedRepo;
    let refCheck: { sha: string; etag: string | null } | 'not_modified' | null;
    try {
      if (repo === null) {
        repo = await api.verifyRepository();
      }
      refCheck = await api.ref(branchName, !options?.bypassEtag && record.state === 'ready' ? record.etag : null);
      if (cachedRepo !== null && refCheck !== 'not_modified') {
        access.invalidateVerifiedRepo(connection);
        repo = await api.verifyRepository();
      }
      if (refCheck !== null) {
        access.cacheVerifiedRepo(connection, repo);
      } else {
        access.invalidateVerifiedRepo(connection);
      }
    } catch (error) {
      if (
        cachedRepo !== null
        || (error instanceof ProviderFailure && (error.status === 401 || error.status === 403 || error.status === 404))
        || (error instanceof ApiFailure && (error.code === 'AUTH_REQUIRED' || error.code === 'ACCESS_DENIED' || error.code === 'NOT_FOUND'))
      ) {
        access.invalidateVerifiedRepo(connection);
      }
      throw providerFailure(error);
    }

    if (refCheck === 'not_modified') {
      const verified = branches.recordVerification(connection.id, {
        observedHeadSha: record.observedHeadSha ?? record.lastFactoryCommitSha!,
        etag: record.etag,
      })!;
      return {
        status: toBranchStatus(verified),
        headChanged: false,
        fastForwarded: false,
        headSha: verified.observedHeadSha ?? verified.lastFactoryCommitSha,
      };
    }

    if (refCheck === null) {
      const { exhausted } = reconciler.releaseUnsettledInitsOnAbsence(connection.id, branchName);
      if (
        record.state === 'ready'
        || record.lastFactoryCommitSha !== null
        || (record.state === 'drifted' && record.reasonCode === 'BRANCH_DELETED')
      ) {
        const drifted = branches.markDrifted(connection.id, {
          reasonCode: 'BRANCH_DELETED',
          observedHeadSha: null,
          etag: null,
        })!;
        return { status: toBranchStatus(drifted), headChanged: false, fastForwarded: false, headSha: null };
      }
      if (exhausted) {
        const status = toBranchStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
        return { status, headChanged: false, fastForwarded: false, headSha: null };
      }
      if (record.state === 'needs_recovery' || (record.state === 'drifted' && record.reasonCode === 'FOREIGN_BRANCH_CONTENT')) {
        const status = toBranchStatus(branches.markPending(connection.id) ?? record);
        return { status, headChanged: false, fastForwarded: false, headSha: null };
      }
      return { status: toBranchStatus(record), headChanged: false, fastForwarded: false, headSha: null };
    }

    const headSha = refCheck.sha;
    const etag = normalizeEtag(refCheck.etag);

    if (record.lastFactoryCommitSha !== null) {
      const unsettledPuts = effects.listUnsettled(connection.id, 'put_artifact');
      for (const item of unsettledPuts) {
        await reconciler.reconcileEffectLocked(item, connection, resolved.token, requester);
      }
      const afterPutReconcile = branches.getForUser(connection.id, requester.id) ?? record;
      if (afterPutReconcile.lastFactoryCommitSha === headSha) {
        // A valid manifest cannot repair an ownership conflict discovered while hydrating this head.
        if (afterPutReconcile.state === 'drifted' && afterPutReconcile.reasonCode === 'EXTERNAL_COMMITS_DETECTED'
          && afterPutReconcile.observedHeadSha === headSha && afterPutReconcile.lastHydratedCommitSha !== headSha) {
          return { status: toBranchStatus(afterPutReconcile), headChanged: false, fastForwarded: false, headSha };
        }
        const headMovedByReconcile = afterPutReconcile.lastFactoryCommitSha !== record.lastFactoryCommitSha;
        if (afterPutReconcile.state === 'ready') {
          const updated = branches.recordVerification(connection.id, { observedHeadSha: headSha, etag })!;
          return { status: toBranchStatus(updated), headChanged: headMovedByReconcile, fastForwarded: false, headSha };
        }
        let verified: VerifiedManifest | null;
        let treeSafe = false;
        try {
          verified = await readManifestAt(api, headSha, { ownerAlias, repositoryId: connection.repositoryId });
          if (verified) treeSafe = (await verifySafeTreeAt(api, headSha)).safe;
        } catch (error) {
          throw providerFailure(error);
        }
        if (verified && treeSafe) {
          reconciler.reconcileUnsettledInitsWithRemote(connection.id, branchName, headSha, verified);
          const ready = syncManifestVersion(
            branches,
            connection.id,
            branches.markReady(connection.id, {
              lastFactoryCommitSha: headSha,
              observedHeadSha: headSha,
              etag,
            })!,
            verified.manifest.schemaVersion,
          );
          return { status: toBranchStatus(ready), headChanged: true, fastForwarded: false, headSha };
        }
        const drifted = branches.markDrifted(connection.id, {
          reasonCode: 'FOREIGN_BRANCH_CONTENT',
          observedHeadSha: headSha,
          etag,
        })!;
        return { status: toBranchStatus(drifted), headChanged: false, fastForwarded: false, headSha };
      }

      if (afterPutReconcile.lastFactoryCommitSha !== null) {
        let outcome: FastForwardOutcome;
        try {
          outcome = await tryFastForward(api, {
            connection,
            ownerAlias,
            baseSha: afterPutReconcile.lastFactoryCommitSha,
            headSha,
            subject: resolved.subject,
            etag,
          });
        } catch (error) {
          throw providerFailure(error);
        }
        if (outcome.kind === 'fast_forwarded') {
          reconciler.reconcileUnsettledInitsWithRemote(connection.id, branchName, headSha, outcome.verified);
          const ready = syncManifestVersion(
            branches,
            connection.id,
            branches.markReady(connection.id, {
              lastFactoryCommitSha: headSha,
              observedHeadSha: headSha,
              etag: outcome.etag,
            })!,
            outcome.manifestVersion,
          );
          return { status: toBranchStatus(ready), headChanged: true, fastForwarded: true, headSha };
        }
        const drifted = branches.markDrifted(connection.id, {
          reasonCode: outcome.reasonCode,
          observedHeadSha: headSha,
          etag,
        })!;
        return { status: toBranchStatus(drifted), headChanged: false, fastForwarded: false, headSha };
      }
    }

    let adoption: AdoptionEvaluation;
    try {
      adoption = await evaluateBranchAdoption(api, {
        headSha,
        ownerAlias,
        repositoryId: connection.repositoryId,
        defaultBranch: repo.defaultBranch,
        subject: resolved.subject,
      });
    } catch (error) {
      throw providerFailure(error);
    }
    if (adoption.outcome === 'ready') {
      reconciler.reconcileUnsettledInitsWithRemote(connection.id, branchName, headSha, adoption.verified);
      const ready = syncManifestVersion(
        branches,
        connection.id,
        branches.markReady(connection.id, {
          rootCommitSha: record.rootCommitSha ?? headSha,
          lastFactoryCommitSha: headSha,
          observedHeadSha: headSha,
          etag,
        })!,
        adoption.verified.manifest.schemaVersion,
      );
      return { status: toBranchStatus(ready), headChanged: true, fastForwarded: false, headSha };
    }
    const drifted = branches.markDrifted(connection.id, {
      reasonCode: adoption.reasonCode,
      observedHeadSha: headSha,
      etag,
    })!;
    return { status: toBranchStatus(drifted), headChanged: false, fastForwarded: false, headSha };
  }

  async function ensureReadyBranchForWrite(
    requester: Requester,
    connection: ArtifactRepositoryAccess,
    token: string,
    subject: string,
  ): Promise<ArtifactBranchRecord & { branchName: string; ownerAlias: string; lastFactoryCommitSha: string }> {
    let branch = branches.getForUser(connection.id, requester.id);
    if (!branch || branch.state === 'pending') {
      await ensureBranchLocked(requester, { kind: 'github', connection, token, subject });
      branch = branches.getForUser(connection.id, requester.id);
    } else if (branch.state === 'needs_recovery' && branch.lastFactoryCommitSha === null) {
      await inspectBranchWithDeltaLocked(requester, { kind: 'github', connection, token, subject });
      branch = branches.getForUser(connection.id, requester.id);
    }

    if (!branch || branch.state === 'needs_recovery') {
      throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    }
    if (branch.state === 'drifted') {
      throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
    }
    if (branch.state === 'unavailable') {
      throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    }
    if (branch.state !== 'ready' || !branch.branchName || !branch.ownerAlias || !branch.lastFactoryCommitSha) {
      throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    }
    return branch as ArtifactBranchRecord & {
      branchName: string;
      ownerAlias: string;
      lastFactoryCommitSha: string;
    };
  }

  return {
    ensureBranchLocked,
    inspectBranchWithDeltaLocked,
    ensureReadyBranchForWrite,
  };
}
