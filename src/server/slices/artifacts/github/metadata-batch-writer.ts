import type { Requester } from '../../../../shared/core/types.js';
import {
  getBranchMetadataSchemaArtifacts,
  parseBranchMetadataSchemaArtifact,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import {
  ARTIFACT_MANIFEST_PATH,
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  branchMetadataSchemaPaths,
  buildArtifactManifest,
} from '../../../../shared/slices/artifacts/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { ArtifactBranchRecord, ArtifactBranchStore } from '../types.js';
import { withArtifactCasSpan, type GitHubAccessCoordinator } from './access-coordinator.js';
import type { ArtifactBranchLifecycle } from './branch-lifecycle.js';
import {
  INSPECT_MAX_BYTES,
  MAX_CAS_ATTEMPTS,
  MAX_METADATA_BATCH_BYTES,
  MAX_METADATA_BATCH_FILES,
} from './constants.js';
import type { ArtifactEffectReconciler } from './effect-reconciler.js';
import {
  BeforeDispatchFailure,
  classifyWriteForbidden,
  gitBlobSha,
  isSha40,
  normalizeEtag,
  ProviderFailure,
  providerFailure,
  responseLimit,
} from './git-data-client.js';
import {
  metadataBatchTreeAt,
  readManifestAt,
  validateMetadataFiles,
} from './manifest-ops.js';
import { tryFastForward } from './provenance.js';
import type {
  FastForwardDelta,
  FastForwardOutcome,
  PutMetadataBatchInput,
  PutMetadataBatchResult,
  PutMetadataFile,
  VerifiedManifest,
} from './types.js';

/** Commits a batch of `work-items/` and `runs/` JSON blobs (plus v2 manifest/schema upgrades) via CAS GraphQL. */
export function createMetadataBatchWriter(deps: {
  branches: ArtifactBranchStore;
  access: GitHubAccessCoordinator;
  reconciler: ArtifactEffectReconciler;
  lifecycle: ArtifactBranchLifecycle;
}): {
  putMetadataBatch(
    requester: Requester,
    connectionId: string,
    input: PutMetadataBatchInput,
  ): Promise<PutMetadataBatchResult>;
} {
  const { branches, access, reconciler, lifecycle } = deps;

  return {
    async putMetadataBatch(requester, connectionId, input) {
      if (typeof input.commitMessage !== 'string' || !input.commitMessage.trim()) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (input.expectedHeadSha !== undefined && !isSha40(input.expectedHeadSha)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      validateMetadataFiles(input.files);
      const schemas = getBranchMetadataSchemaArtifacts();
      const schemaPaths = new Set(schemas.map((schema) => schema.repositoryPath));
      if (
        schemaPaths.size !== schemas.length
        || schemas.some((schema) => !branchMetadataSchemaPaths.some((path) => path === schema.repositoryPath))
      ) {
        throw new Error('Invalid metadata schema catalog.');
      }
      for (const schema of schemas) parseBranchMetadataSchemaArtifact(schema.repositoryPath, schema.bytes);

      return withArtifactCasSpan('put_metadata_batch', connectionId, (casSpan) =>
        access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
          await reconciler.reconcilePriorUnsettled(requester, connection, token);
          let currentBranch: ArtifactBranchRecord = await lifecycle.ensureReadyBranchForWrite(
            requester,
            connection,
            token,
            subject,
          );
          if (input.expectedHeadSha && currentBranch.lastFactoryCommitSha !== input.expectedHeadSha) {
            throw new ApiFailure('RUN_STATE_CHANGED');
          }

          const api = access.client(
            connection,
            token,
            requester,
            connectionId,
            responseLimit(INSPECT_MAX_BYTES),
            undefined,
            subject,
          );
          try {
            const repo = await api.verifyRepository();
            if (repo.pushAllowed === false) {
              branches.markUnavailable(connectionId, 'MISSING_WRITE_PERMISSION');
              throw new ApiFailure('CAPABILITY_UNAVAILABLE');
            }
          } catch (error) {
            if (error instanceof ApiFailure) throw error;
            throw providerFailure(error);
          }

          let activeFiles = [...input.files];

          for (let attempt = 1; ; attempt += 1) {
            casSpan.setAttribute('attempts', attempt);
            const branchName = currentBranch.branchName!;
            const ownerAlias = currentBranch.ownerAlias!;
            const expectedHeadOid = currentBranch.lastFactoryCommitSha!;

            let tree: Awaited<ReturnType<typeof metadataBatchTreeAt>>;
            try {
              tree = await metadataBatchTreeAt(api, expectedHeadOid);
            } catch (error) {
              throw providerFailure(error);
            }
            const entries = new Map(tree.map((entry) => [entry.path, entry]));
            let additions: PutMetadataFile[] = [];
            for (const file of activeFiles) {
              const existing = entries.get(file.repositoryPath);
              if (existing?.type !== 'blob' || (existing.sha !== file.publishedBlobSha && existing.sha !== gitBlobSha(file.bytes))) {
                additions.push(file);
              }
            }
            const deletions: Array<{ path: string }> = [];
            for (const path of branchMetadataSchemaPaths) {
              const existing = entries.get(path);
              if (existing && existing.type !== 'blob') {
                branches.markDrifted(connectionId, {
                  reasonCode: 'FOREIGN_BRANCH_CONTENT',
                  observedHeadSha: expectedHeadOid,
                  etag: currentBranch.etag,
                });
                throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
              }
              const desired = schemas.find((schema) => schema.repositoryPath === path);
              if (desired) {
                const bytes = Buffer.from(desired.bytes);
                if (!existing || existing.sha !== gitBlobSha(bytes)) additions.push({ repositoryPath: path, bytes });
              } else if (existing) {
                deletions.push({ path });
              }
            }
            if (
              additions.some((file) => !activeFiles.some((active) => active.repositoryPath === file.repositoryPath))
              || deletions.length > 0
            ) {
              additions = [
                ...activeFiles,
                ...additions.filter((file) => !activeFiles.some((active) => active.repositoryPath === file.repositoryPath)),
              ];
            }
            let upgradedManifestVersion: number | undefined;
            if (input.upgradeManifestIfV1 && currentBranch.manifestVersion === 1) {
              let existingManifest: VerifiedManifest | null;
              try {
                existingManifest = await readManifestAt(api, expectedHeadOid, {
                  ownerAlias,
                  repositoryId: connection.repositoryId,
                });
              } catch (error) {
                throw providerFailure(error);
              }
              if (!existingManifest) {
                branches.markDrifted(connectionId, {
                  reasonCode: 'FOREIGN_BRANCH_CONTENT',
                  observedHeadSha: expectedHeadOid,
                  etag: currentBranch.etag,
                });
                throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
              }
              if (existingManifest.manifest.schemaVersion === 1) {
                const upgraded = buildArtifactManifest({
                  ownerAlias,
                  provider: 'github',
                  repositoryId: connection.repositoryId,
                  createdAt: existingManifest.manifest.createdAt,
                });
                const manifestBytes = Buffer.from(`${JSON.stringify(upgraded, null, 2)}\n`, 'utf8');
                additions = [{ repositoryPath: ARTIFACT_MANIFEST_PATH, bytes: manifestBytes }, ...additions];
              }
              upgradedManifestVersion = ARTIFACT_MANIFEST_SCHEMA_VERSION;
            }

            const blobShaOf = (file: PutMetadataFile) =>
              additions.includes(file) ? gitBlobSha(file.bytes) : entries.get(file.repositoryPath)!.sha;

            const totalAdditionBytes = additions.reduce((sum, file) => sum + file.bytes.length, 0);
            if (additions.length + deletions.length > MAX_METADATA_BATCH_FILES || totalAdditionBytes > MAX_METADATA_BATCH_BYTES) {
              throw new ApiFailure('INVALID_REQUEST');
            }

            try {
              if (additions.length === 0 && deletions.length === 0) {
                const remote = await api.ref(branchName);
                if (!remote) {
                  branches.markDrifted(connectionId, {
                    reasonCode: 'BRANCH_DELETED',
                    observedHeadSha: null,
                    etag: null,
                  });
                  throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
                }
                if (remote === 'not_modified' || remote.sha !== expectedHeadOid) throw new ProviderFailure(422);
                return {
                  commitSha: expectedHeadOid,
                  headEtag: normalizeEtag(remote.etag),
                  blobs: activeFiles.map((file) => ({
                    repositoryPath: file.repositoryPath,
                    blobSha: blobShaOf(file),
                  })),
                };
              }
              const { commitSha } = await api.createCommitOnBranch({
                branch: branchName,
                expectedHeadOid,
                message: input.commitMessage,
                additions: additions.map((file) => ({
                  path: file.repositoryPath,
                  contentsBase64: file.bytes.toString('base64'),
                })),
                deletions,
              });
              let headEtag: string | null = null;
              try {
                const refCheck = await api.ref(branchName);
                if (refCheck && refCheck !== 'not_modified' && refCheck.sha === commitSha) {
                  headEtag = normalizeEtag(refCheck.etag);
                }
              } catch {
                // Keep best-effort null ETag; commit already succeeded on GitHub.
              }
              branches.advanceHead(connectionId, {
                commitSha,
                etag: headEtag,
                ...(upgradedManifestVersion !== undefined ? { manifestVersion: upgradedManifestVersion } : {}),
              });
              return {
                commitSha,
                headEtag,
                blobs: [
                  ...activeFiles,
                  ...additions.filter((file) => !activeFiles.some((active) => active.repositoryPath === file.repositoryPath)),
                ].map((file) => ({
                  repositoryPath: file.repositoryPath,
                  blobSha: blobShaOf(file),
                })),
              };
            } catch (error) {
              if (error instanceof BeforeDispatchFailure) {
                throw providerFailure(error);
              }
              if (error instanceof ProviderFailure && error.status === 403) {
                const classified = await classifyWriteForbidden(api, error);
                if (classified.kind === 'read_failed') throw providerFailure(classified.error);
                branches.markUnavailable(connectionId, classified.reason);
                throw new ApiFailure('CAPABILITY_UNAVAILABLE');
              }
              if (error instanceof ProviderFailure && error.status === 404) {
                branches.markDrifted(connectionId, {
                  reasonCode: 'BRANCH_DELETED',
                  observedHeadSha: null,
                  etag: null,
                });
                throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
              }
              if (error instanceof ProviderFailure && error.status === 422) {
                if (error.rulesetBlocked) {
                  branches.markUnavailable(connectionId, 'RULESET_BLOCKED');
                  throw new ApiFailure('CAPABILITY_UNAVAILABLE');
                }
                let remote: { sha: string; etag: string | null } | 'not_modified' | null;
                try {
                  remote = await api.ref(branchName);
                } catch (refError) {
                  throw providerFailure(refError);
                }
                if (remote === null) {
                  branches.markDrifted(connectionId, {
                    reasonCode: 'BRANCH_DELETED',
                    observedHeadSha: null,
                    etag: null,
                  });
                  throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
                }
                if (remote !== 'not_modified' && remote.sha !== expectedHeadOid) {
                  const etag = normalizeEtag(remote.etag);
                  let ff: FastForwardOutcome;
                  try {
                    ff = await tryFastForward(api, {
                      connection,
                      ownerAlias,
                      baseSha: expectedHeadOid,
                      headSha: remote.sha,
                      subject,
                      etag,
                    });
                  } catch (ffError) {
                    throw providerFailure(ffError);
                  }
                  if (ff.kind !== 'fast_forwarded') {
                    branches.markDrifted(connectionId, {
                      reasonCode: ff.reasonCode,
                      observedHeadSha: remote.sha,
                      etag,
                    });
                    throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
                  }
                  const advanced = branches.advanceHead(connectionId, {
                    commitSha: remote.sha,
                    etag: ff.etag,
                    manifestVersion: ff.manifestVersion,
                  })!;
                  const delta: FastForwardDelta = {
                    previousHeadSha: expectedHeadOid,
                    newHeadSha: remote.sha,
                    etag: ff.etag,
                    changedPaths: ff.changedPaths,
                    manifestVersion: ff.manifestVersion,
                  };
                  currentBranch = advanced;
                  if (input.onFastForward) {
                    const nextFiles = await input.onFastForward(delta);
                    if (!nextFiles || nextFiles.length === 0) {
                      return {
                        commitSha: advanced.lastFactoryCommitSha!,
                        headEtag: advanced.etag,
                        blobs: [],
                      };
                    }
                    validateMetadataFiles(nextFiles);
                    activeFiles = [...nextFiles];
                  }
                  if (attempt < MAX_CAS_ATTEMPTS) continue;
                  throw new ApiFailure('ATTACHMENT_CONFLICT');
                }
                throw providerFailure(error);
              }
              throw providerFailure(error);
            }
          }
        }));
    },
  };
}
