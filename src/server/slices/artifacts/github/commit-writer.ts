import type { Requester } from '../../../../shared/core/types.js';
import {
  ATTACHMENT_MAX_BYTES,
  AttachmentValidationError,
} from '../../../../shared/slices/artifacts/attachments.js';
import {
  assertArtifactPath,
  type ArtifactNamespace,
} from '../../../../shared/slices/artifacts/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import {
  ArtifactRequestIdReuseError,
  AttachmentBatchEndedError,
  type ArtifactBranchRecord,
  type ArtifactBranchStore,
  type ArtifactEffect,
  type ArtifactEffectStore,
  type ArtifactRepositoryAccess,
} from '../types.js';
import { withArtifactCasSpan, type GitHubAccessCoordinator } from './access-coordinator.js';
import type { ArtifactBranchLifecycle } from './branch-lifecycle.js';
import { INSPECT_MAX_BYTES, MAX_CAS_ATTEMPTS } from './constants.js';
import type { ArtifactEffectReconciler } from './effect-reconciler.js';
import {
  BeforeDispatchFailure,
  classifyWriteForbidden,
  effectFailure,
  gitBlobSha,
  isEffectFailure,
  normalizeEtag,
  ProviderFailure,
  providerFailure,
  responseLimit,
  sha256Digest,
} from './git-data-client.js';
import { tryFastForward } from './provenance.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubOptions,
  type CommitArtifactFile,
  type CommitArtifactsInput,
  type PutArtifactInput,
} from './types.js';

type NormalizedCommitFile = {
  repositoryPath: string;
  displayName: string;
  mimeType: string;
  bytes: Buffer;
  expectedBlobSha: string;
};

/** Candidate-ref CAS commit writer backing `putArtifact` and `commitArtifacts`. */
export interface ArtifactCommitWriter {
  putArtifact(
    requester: Requester,
    connectionId: string,
    input: PutArtifactInput,
  ): Promise<{ effect: ArtifactEffect; branch: ArtifactBranchRecord; connection: ArtifactRepositoryAccess }>;
  commitArtifacts(
    requester: Requester,
    connectionId: string,
    input: CommitArtifactsInput,
  ): Promise<{
    effect: ArtifactEffect;
    branch: ArtifactBranchRecord;
    connection: ArtifactRepositoryAccess;
    commitSha: string;
    fileShas: Record<string, string>;
  }>;
}

/** Creates the candidate-ref CAS file committer preserving effect reservation, CAS fast-forward, and verification. */
export function createArtifactCommitWriter(deps: {
  branches: ArtifactBranchStore;
  effects: ArtifactEffectStore;
  access: GitHubAccessCoordinator;
  reconciler: ArtifactEffectReconciler;
  lifecycle: ArtifactBranchLifecycle;
  onFastForwardCommitted?: ArtifactGitHubOptions['onFastForwardCommitted'] | undefined;
  now: () => number;
}): ArtifactCommitWriter {
  const { branches, effects, access, reconciler, lifecycle, onFastForwardCommitted, now } = deps;

  async function commitFiles(
    requester: Requester,
    connectionId: string,
    params: {
      scopeId: string;
      namespace: ArtifactNamespace;
      requestId: string;
      primaryPath: string;
      files: readonly CommitArtifactFile[];
      commitMessage: string;
      expectedBaseSha?: string | null;
      throwStaleHeadError: boolean;
    },
  ): Promise<{
    effect: ArtifactEffect;
    branch: ArtifactBranchRecord;
    connection: ArtifactRepositoryAccess;
    commitSha: string;
    fileShas: Record<string, string>;
  }> {
    if (params.files.length < 1) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    let primaryPath: string;
    try {
      primaryPath = assertArtifactPath(params.namespace, params.primaryPath);
    } catch {
      throw new ApiFailure('INVALID_REQUEST');
    }

    const seenPaths = new Set<string>();
    const normalizedFiles: NormalizedCommitFile[] = [];
    let maxFileBytes = 0;
    for (const file of params.files) {
      if (file.bytes.length < 1 || file.bytes.length > ATTACHMENT_MAX_BYTES) {
        throw new ApiFailure('ATTACHMENT_TOO_LARGE');
      }
      let normalizedPath: string;
      try {
        normalizedPath = assertArtifactPath(params.namespace, file.repositoryPath);
      } catch {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (seenPaths.has(normalizedPath)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      seenPaths.add(normalizedPath);
      maxFileBytes = Math.max(maxFileBytes, file.bytes.length);
      normalizedFiles.push({
        repositoryPath: normalizedPath,
        displayName: file.displayName,
        mimeType: file.mimeType,
        bytes: file.bytes,
        expectedBlobSha: gitBlobSha(file.bytes),
      });
    }

    const primaryFile = normalizedFiles.find((file) => file.repositoryPath === primaryPath);
    if (!primaryFile) {
      throw new ApiFailure('INVALID_REQUEST');
    }

    const contentDigest = sha256Digest(primaryFile.bytes);
    const fileShas: Record<string, string> = {};
    for (const file of normalizedFiles) {
      fileShas[file.repositoryPath] = file.expectedBlobSha;
    }

    let fastForwardedHeadSha: string | null = null;
    let committedHeadSha: string | null = null;

    try {
      return await withArtifactCasSpan('commit_artifacts', connectionId, (casSpan) =>
        access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
          const existingSelf = effects.findByKey(
            requester.id,
            connectionId,
            params.scopeId,
            'put_artifact',
            params.requestId,
          );
          await reconciler.reconcilePriorUnsettled(
            requester,
            connection,
            token,
            existingSelf?.id,
            params.namespace,
            params.scopeId,
          );

          const branch = await lifecycle.ensureReadyBranchForWrite(requester, connection, token, subject);

          const replayExistingSelf = existingSelf !== undefined
            && (existingSelf.state === 'confirmed'
              || existingSelf.state === 'uncertain'
              || existingSelf.state === 'in_flight');

          if (
            !replayExistingSelf
            && params.throwStaleHeadError
            && params.expectedBaseSha !== undefined
            && params.expectedBaseSha !== null
            && branch.lastFactoryCommitSha !== params.expectedBaseSha
          ) {
            throw new ArtifactStaleHeadError(connectionId, params.expectedBaseSha, branch.lastFactoryCommitSha);
          }

          const branchName = branch.branchName;
          const ownerAlias = branch.ownerAlias;
          const baseCommitSha = branch.lastFactoryCommitSha;

          let effect: ArtifactEffect;
          try {
            effect = effects.reserve({
              userId: requester.id,
              connectionId,
              scopeId: params.scopeId,
              namespace: params.namespace,
              operation: 'put_artifact',
              requestId: params.requestId,
              branchName,
              repositoryPath: primaryFile.repositoryPath,
              displayName: primaryFile.displayName,
              mimeType: primaryFile.mimeType,
              sizeBytes: primaryFile.bytes.length,
              contentDigest,
              host: connection.target.host,
            });
          } catch (error) {
            if (error instanceof ArtifactRequestIdReuseError) {
              throw new ApiFailure('REQUEST_ID_REUSED', undefined, undefined, error.effectId);
            }
            if (error instanceof AttachmentBatchEndedError) {
              throw new ApiFailure('INVALID_REQUEST');
            }
            if (error instanceof AttachmentValidationError) {
              throw new ApiFailure(error.code);
            }
            throw error;
          }

          if (effect.state === 'confirmed') {
            return { effect, branch, connection, commitSha: effect.commitSha!, fileShas };
          }
          if (effect.state === 'abandoned') throw effectFailure('ATTACHMENT_ABANDONED', effect.id);
          if (params.namespace === 'workers') {
            if (effect.state === 'failed' || effect.state === 'uncertain' || effect.state === 'in_flight') {
              effect = await reconciler.reconcileEffectLocked(effect, connection, token, requester, { releaseOnAbsence: true });
              if (effect.state === 'confirmed') {
                return {
                  effect,
                  branch: branches.getForUser(connectionId, requester.id) ?? branch,
                  connection,
                  commitSha: effect.commitSha!,
                  fileShas,
                };
              }
              if (effect.state !== 'reserved') {
                throw effectFailure(effect.state === 'failed' ? 'ATTACHMENT_CONFLICT' : 'ATTACHMENT_UNCERTAIN', effect.id);
              }
            }
          } else {
            if (effect.state === 'uncertain' || effect.state === 'in_flight') {
              effect = await reconciler.reconcileEffectLocked(effect, connection, token, requester);
              if (effect.state === 'confirmed') {
                return {
                  effect,
                  branch: branches.getForUser(connectionId, requester.id) ?? branch,
                  connection,
                  commitSha: effect.commitSha!,
                  fileShas,
                };
              }
              throw effectFailure(effect.state === 'failed' ? 'ATTACHMENT_CONFLICT' : 'ATTACHMENT_UNCERTAIN', effect.id);
            }
            if (effect.state === 'failed') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
          }

          const api = access.client(
            connection,
            token,
            requester,
            connectionId,
            responseLimit(Math.max(maxFileBytes, INSPECT_MAX_BYTES)),
            undefined,
            subject,
          );
          access.invalidateVerifiedRepo(connection);
          let existingWorkerBlobSha: string | null = null;
          try {
            const repo = await api.verifyRepository();
            if (repo.pushAllowed === false) {
              branches.markUnavailable(connectionId, 'MISSING_WRITE_PERMISSION');
              throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
            }
            if (params.namespace === 'attachments') {
              for (const file of normalizedFiles) {
                const existing = await api.pathBlob(file.repositoryPath, baseCommitSha);
                if (existing) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
              }
            } else if (params.namespace === 'workers') {
              const existing = await api.pathBlob(primaryFile.repositoryPath, baseCommitSha);
              if (existing) {
                if (existing.kind === 'file' && existing.sha === primaryFile.expectedBlobSha) {
                  existingWorkerBlobSha = existing.sha;
                } else {
                  effects.begin(effect.id, branchName);
                  effects.fail(effect.id, {
                    kind: 'provider_unavailable',
                    providerRef: branchName,
                    path: effect.repositoryPath,
                    blobSha: existing.kind === 'file' ? existing.sha : null,
                    commitSha: baseCommitSha,
                    observedAt: now(),
                  });
                  throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
                }
              }
            }
          } catch (error) {
            if (error instanceof ApiFailure) throw error;
            throw providerFailure(error, effect.id);
          }

          effect = effects.begin(effect.id, branchName)!;
          if (existingWorkerBlobSha !== null) {
            const confirmed = effects.confirm(effect.id, {
              kind: 'path_confirmed',
              providerRef: branchName,
              path: effect.repositoryPath,
              blobSha: existingWorkerBlobSha,
              commitSha: baseCommitSha,
              observedAt: now(),
            })!;
            return { effect: confirmed, branch, connection, commitSha: baseCommitSha, fileShas };
          }

          let verifying = false;
          let writeDispatched = false;
          let effectSettled = false;
          let currentBaseSha = baseCommitSha;
          try {
            for (let attempt = 1; ; attempt += 1) {
              casSpan.setAttribute('attempts', attempt);
              verifying = false;
              writeDispatched = true;
              let commitSha: string;
              try {
                const created = await api.createCommitOnBranch({
                  branch: branchName,
                  expectedHeadOid: currentBaseSha,
                  message: params.commitMessage,
                  additions: normalizedFiles.map((file) => ({
                    path: file.repositoryPath,
                    contentsBase64: file.bytes.toString('base64'),
                  })),
                });
                commitSha = created.commitSha;
              } catch (casError) {
                if (casError instanceof ProviderFailure && casError.status === 422) {
                  writeDispatched = false;
                  if (casError.rulesetBlocked) {
                    effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
                    effectSettled = true;
                    branches.markUnavailable(connectionId, 'RULESET_BLOCKED');
                    throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
                  }
                  const remote = await api.ref(branchName);
                  if (remote === null) {
                    effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
                    effectSettled = true;
                    branches.markDrifted(connectionId, {
                      reasonCode: 'BRANCH_DELETED',
                      observedHeadSha: null,
                      etag: null,
                    });
                    throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
                  }
                  if (remote !== 'not_modified' && remote.sha !== currentBaseSha) {
                    const etag = normalizeEtag(remote.etag);
                    const ff = await tryFastForward(api, {
                      connection,
                      ownerAlias,
                      baseSha: currentBaseSha,
                      headSha: remote.sha,
                      subject,
                      etag,
                    });
                    if (ff.kind !== 'fast_forwarded') {
                      effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
                      effectSettled = true;
                      branches.markDrifted(connectionId, {
                        reasonCode: ff.reasonCode,
                        observedHeadSha: remote.sha,
                        etag,
                      });
                      throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
                    }
                    branches.advanceHead(connectionId, {
                      commitSha: remote.sha,
                      etag: ff.etag,
                      manifestVersion: ff.manifestVersion,
                    });
                    fastForwardedHeadSha = remote.sha;
                    if (params.throwStaleHeadError) {
                      effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
                      effects.releaseForRetry(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
                      effectSettled = true;
                      throw new ArtifactStaleHeadError(connectionId, currentBaseSha, remote.sha, effect.id);
                    }
                    currentBaseSha = remote.sha;
                    if (params.namespace === 'attachments') {
                      for (const file of normalizedFiles) {
                        const existing = await api.pathBlob(file.repositoryPath, currentBaseSha);
                        if (existing) {
                          effects.fail(effect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
                          effectSettled = true;
                          throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
                        }
                      }
                    } else if (params.namespace === 'workers') {
                      const existing = await api.pathBlob(primaryFile.repositoryPath, currentBaseSha);
                      if (existing) {
                        if (existing.kind === 'file' && existing.sha === primaryFile.expectedBlobSha) {
                          const confirmed = effects.confirm(effect.id, {
                            kind: 'path_confirmed',
                            providerRef: branchName,
                            path: effect.repositoryPath,
                            blobSha: existing.sha,
                            commitSha: currentBaseSha,
                            observedAt: now(),
                          })!;
                          const currentBranch = branches.getForUser(connectionId, requester.id) ?? branch;
                          committedHeadSha = currentBaseSha;
                          return {
                            effect: confirmed,
                            branch: currentBranch,
                            connection,
                            commitSha: currentBaseSha,
                            fileShas,
                          };
                        }
                        effects.fail(effect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
                        effectSettled = true;
                        throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
                      }
                    }
                    if (attempt < MAX_CAS_ATTEMPTS) continue;
                    effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
                    effectSettled = true;
                    throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
                  }
                  effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
                  effectSettled = true;
                  branches.markDrifted(connectionId, {
                    reasonCode: 'EXTERNAL_COMMITS_DETECTED',
                    observedHeadSha: remote !== 'not_modified' ? remote.sha : branch.observedHeadSha,
                    etag: remote !== 'not_modified' ? normalizeEtag(remote.etag) : null,
                  });
                  throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
                }
                throw casError;
              }
              verifying = true;

              effect = effects.recordCandidate(effect.id, primaryFile.expectedBlobSha, commitSha)!;

              const refCheck = await api.ref(branchName);
              const found = await reconciler.observeEffect(effect, api, commitSha, { candidateCommit: true });
              if (!found || found.blobSha !== primaryFile.expectedBlobSha) {
                throw new Error('Artifact write could not be verified');
              }
              for (const file of normalizedFiles) {
                if (file.repositoryPath === primaryFile.repositoryPath) continue;
                const entry = await api.pathBlob(file.repositoryPath, commitSha);
                if (!entry || entry.kind !== 'file' || entry.sha !== file.expectedBlobSha) {
                  throw new Error('Artifact multi-file write could not be verified');
                }
              }

              const confirmed = effects.confirm(effect.id, found)!;
              const updatedBranch = branches.advanceFactoryHead(connectionId, {
                commitSha,
                etag: refCheck && refCheck !== 'not_modified' && refCheck.sha === commitSha
                  ? normalizeEtag(refCheck.etag)
                  : null,
              })!;
              committedHeadSha = commitSha;

              return { effect: confirmed, branch: updatedBranch, connection, commitSha, fileShas };
            }
          } catch (error) {
            if (effectSettled) throw error;
            if (isEffectFailure(error)) {
              effects.uncertain(effect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
              throw error;
            }
            if (verifying) {
              effects.uncertain(effect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
              if (error instanceof ApiFailure || error instanceof ProviderFailure) throw providerFailure(error, effect.id);
              throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
            }
            if (error instanceof BeforeDispatchFailure) {
              effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
              throw providerFailure(error, effect.id);
            }
            if (error instanceof ProviderFailure && error.status === 403) {
              const classified = await classifyWriteForbidden(api, error);
              effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
              if (classified.kind === 'read_failed') throw providerFailure(classified.error, effect.id);
              branches.markUnavailable(connectionId, classified.reason);
              throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
            }
            if (error instanceof ProviderFailure && error.status === 404) {
              effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
              branches.markDrifted(connectionId, { reasonCode: 'BRANCH_DELETED', observedHeadSha: null, etag: null });
              throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
            }
            if (
              (error instanceof ProviderFailure && [400, 401, 409].includes(error.status)) ||
              (error instanceof ApiFailure && error.code === 'RATE_LIMITED')
            ) {
              effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
              if (error instanceof ProviderFailure && error.status === 409 && error.emptyRepository) {
                branches.markUnavailable(connectionId, 'EMPTY_REPOSITORY');
                throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
              }
              throw providerFailure(error, effect.id);
            }
            if (!writeDispatched) {
              effects.fail(effect.id, reconciler.evidence(effect.repositoryPath, branchName, 'path_absent'));
              throw providerFailure(error, effect.id);
            }
            effects.uncertain(effect.id, reconciler.evidence(null, branchName, 'provider_unavailable'));
            throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
          }
        }));
    } finally {
      if (fastForwardedHeadSha !== null) {
        onFastForwardCommitted?.(requester, connectionId, committedHeadSha ?? fastForwardedHeadSha);
      }
    }
  }

  return {
    async putArtifact(requester, connectionId, input) {
      const result = await commitFiles(requester, connectionId, {
        scopeId: input.scopeId,
        namespace: input.namespace,
        requestId: input.requestId,
        primaryPath: input.repositoryPath,
        files: [{
          repositoryPath: input.repositoryPath,
          displayName: input.displayName,
          mimeType: input.mimeType,
          bytes: input.bytes,
        }],
        commitMessage: input.commitMessage,
        throwStaleHeadError: false,
      });
      return { effect: result.effect, branch: result.branch, connection: result.connection };
    },

    async commitArtifacts(requester, connectionId, input) {
      return commitFiles(requester, connectionId, {
        scopeId: input.scopeId,
        namespace: input.namespace,
        requestId: input.requestId,
        primaryPath: input.primaryPath,
        files: input.files,
        commitMessage: input.commitMessage,
        ...(input.expectedBaseSha === undefined ? {} : { expectedBaseSha: input.expectedBaseSha }),
        throwStaleHeadError: true,
      });
    },
  };
}
