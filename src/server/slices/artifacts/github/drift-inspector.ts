import { formatLineDiff } from '../../../../shared/core/line-diff.js';
import type { Requester } from '../../../../shared/core/types.js';
import {
  JOB_RUN_YAML_MAX_BYTES,
  validateJobArtifactFile,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import {
  MAX_DRIFT_PATH_LENGTH,
  MAX_DRIFT_VALIDATION_ERROR_LENGTH,
} from '../../../../shared/slices/artifacts/constants.js';
import type {
  ArtifactBranchDriftFileDto,
  ArtifactBranchDriftResponse,
  ArtifactBranchStatus,
} from '../../../../shared/slices/artifacts/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { ArtifactBranchStore } from '../types.js';
import {
  INSPECT_MAX_BYTES,
  MAX_DRIFT_DIFF_FILES,
  MAX_DRIFT_LINE_DIFF_CHARS,
  MAX_DRIFT_LINE_DIFF_LINES,
  MAX_FAST_FORWARD_FILES,
} from './constants.js';
import type { ArtifactEffectReconciler } from './effect-reconciler.js';
import { toBranchStatus, type GitHubAccessCoordinator } from './access-coordinator.js';
import {
  asObject,
  normalizeEtag,
  ProviderFailure,
  providerFailure,
  responseLimit,
  ResponseTooLargeError,
} from './git-data-client.js';
import {
  inspectAllJobsAt,
  readBlobByShaWithApi,
  readManifestAt,
  syncManifestVersion,
  validateAllJobsAt,
  verifySafeTreeAt,
} from './manifest-ops.js';
import type { DriftDiffOptions, GitDataApiClient, VerifiedManifest } from './types.js';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

async function reviewLink(api: GitDataApiClient, repo: string, base: string | null, head: string, compared: boolean) {
  if (!base) return { reviewUrl: `${repo}/tree/${head}/jobs` };
  // A failed Compare request may mean the old base is no longer reachable.
  if (!compared) {
    try {
      if (!await api.repoCommit(base)) return {};
    } catch (error) {
      if (error instanceof ProviderFailure && error.status === 422) return {};
      throw error;
    }
  }
  return { reviewUrl: `${repo}/compare/${base}..${head}` };
}

function decodeUtf8OrNull(bytes: Buffer): string | null {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** Drift diff pagination and acknowledgement operations for `ArtifactGitHubService`. */
interface ArtifactDriftInspector {
  getDriftDiff(
    requester: Requester,
    connectionId: string,
    options?: DriftDiffOptions,
  ): Promise<ArtifactBranchDriftResponse>;
  acknowledgeDrift(
    requester: Requester,
    connectionId: string,
    reviewedHead?: string,
  ): Promise<ArtifactBranchStatus>;
}

/** Creates the drift inspector computing paginated `jobs/` YAML diffs and validating `acknowledgeDrift`. */
export function createArtifactDriftInspector(deps: {
  branches: ArtifactBranchStore;
  access: GitHubAccessCoordinator;
  reconciler: ArtifactEffectReconciler;
}): ArtifactDriftInspector {
  const { branches, access, reconciler } = deps;

  async function getDriftDiff(
    requester: Requester,
    connectionId: string,
    options?: DriftDiffOptions,
  ): Promise<ArtifactBranchDriftResponse> {
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? MAX_DRIFT_DIFF_FILES;
    if (
      !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DRIFT_DIFF_FILES
    ) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    return access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
      const record = branches.getForUser(connectionId, requester.id);
      if (!record || record.ownerAlias === null || record.branchName === null) {
        throw new ApiFailure('NOT_FOUND');
      }
      const baseSha = record.lastFactoryCommitSha;
      const headSha = record.observedHeadSha;
      if (headSha === null) {
        return {
          baseSha,
          headSha: null,
          files: [],
          valid: false,
          totalFiles: 0,
          offset,
          limit,
          hasMore: false,
          truncated: false,
          omittedCount: 0,
        };
      }
      if (baseSha !== null && baseSha === headSha) {
        return {
          baseSha,
          headSha,
          files: [],
          valid: true,
          totalFiles: 0,
          offset,
          limit,
          hasMore: false,
          truncated: false,
          omittedCount: 0,
        };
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
        await api.verifyRepository();
        const headJobs = await inspectAllJobsAt(api, headSha);
        const diffFiles: ArtifactBranchDriftFileDto[] = [];

        const readOptionalBlob = async (filePath: string, commitRef: string): Promise<Buffer | null> => {
          let entry: { kind: 'file'; sha: string } | { kind: 'other' } | null;
          try {
            entry = await api.pathBlob(filePath, commitRef);
          } catch (error) {
            if (error instanceof ResponseTooLargeError) return null;
            throw error;
          }
          if (!entry || entry.kind !== 'file') return null;
          try {
            return await readBlobByShaWithApi(api, entry.sha, JOB_RUN_YAML_MAX_BYTES);
          } catch (error) {
            if (error instanceof ProviderFailure && error.status === 404) return null;
            throw error;
          }
        };

        const buildDriftFileDto = (
          filePath: string,
          status: ArtifactBranchDriftFileDto['status'],
          beforeBytes: Buffer | null,
          afterBytes: Buffer | null,
          valid: boolean,
          validationError: string | null,
        ): ArtifactBranchDriftFileDto => {
          const beforeText = status === 'added' ? '' : (beforeBytes ? decodeUtf8OrNull(beforeBytes) : null);
          const afterText = status === 'removed' ? '' : (afterBytes ? decodeUtf8OrNull(afterBytes) : null);
          const patch = beforeText !== null && afterText !== null
            ? formatLineDiff(beforeText, afterText, {
              maxLines: MAX_DRIFT_LINE_DIFF_LINES,
              // Reserve one extra character to distinguish an exact fit from a clipped review.
              maxChars: MAX_DRIFT_LINE_DIFF_CHARS + 1,
            })
            : null;
          return {
            path: filePath.slice(0, MAX_DRIFT_PATH_LENGTH),
            status,
            patch: patch !== null && patch.length > MAX_DRIFT_LINE_DIFF_CHARS ? null : patch,
            valid,
            validationError,
          };
        };

        const cmp = baseSha === null ? null : await api.compare(baseSha, headSha);
        // A head-only listing cannot account for files removed since a known base.
        const compareTruncated = baseSha !== null && (cmp?.status !== 'ahead' || cmp.files.length >= MAX_FAST_FORWARD_FILES);
        let totalFiles = 0;
        let overallValid = headJobs.valid;

        if (!cmp || compareTruncated) {
          totalFiles = headJobs.entries.length;
          const pageEntries = headJobs.entries.slice(offset, offset + limit);
          for (const entry of pageEntries) {
            const info = headJobs.byPath.get(entry.path)!;
            diffFiles.push(buildDriftFileDto(
              entry.path,
              'added',
              null,
              info.bytes,
              info.valid,
              info.validationError,
            ));
          }
        } else {
          const allJobChanges = cmp.files
            .map((raw) => asObject(raw))
            .filter((file) => {
              const name = typeof file['filename'] === 'string' ? file['filename'] : '';
              const prev = typeof file['previous_filename'] === 'string' ? file['previous_filename'] : '';
              return name.startsWith('jobs/') || prev.startsWith('jobs/');
            });

          const hasInvalidNonHeadChange = allJobChanges.some((file) => {
            const rawStatus = typeof file['status'] === 'string' ? file['status'] : 'modified';
            const filename = typeof file['filename'] === 'string' ? file['filename'] : '';
            return rawStatus !== 'removed' && !headJobs.byPath.has(filename);
          });
          if (hasInvalidNonHeadChange) overallValid = false;

          totalFiles = allJobChanges.length;
          const pageChanges = allJobChanges.slice(offset, offset + limit);

          for (const file of pageChanges) {
            const filename = typeof file['filename'] === 'string' ? file['filename'] : '';
            const previousFilename = typeof file['previous_filename'] === 'string' ? file['previous_filename'] : null;
            const rawStatus = typeof file['status'] === 'string' ? file['status'] : 'modified';
            const status: ArtifactBranchDriftFileDto['status'] =
              rawStatus === 'added' || rawStatus === 'modified' || rawStatus === 'removed' || rawStatus === 'renamed'
                ? rawStatus
                : 'modified';
            const beforeBytes = status === 'added' ? null : await readOptionalBlob(previousFilename ?? filename, baseSha!);
            if (status === 'removed') {
              diffFiles.push(buildDriftFileDto(filename, status, beforeBytes, null, true, null));
              continue;
            }
            const headInfo = headJobs.byPath.get(filename);
            if (headInfo) {
              diffFiles.push(buildDriftFileDto(
                filename,
                status,
                beforeBytes,
                headInfo.bytes,
                headInfo.valid,
                headInfo.validationError,
              ));
            } else {
              const afterBytes = await readOptionalBlob(filename, headSha);
              let fileValid = false;
              let validationError: string | null = 'File exceeds size cap or failed SHA-1 verification.';
              if (afterBytes) {
                const check = validateJobArtifactFile(filename, afterBytes);
                fileValid = check.valid;
                validationError = check.valid ? null : check.reason.slice(0, MAX_DRIFT_VALIDATION_ERROR_LENGTH);
              }
              if (!fileValid) overallValid = false;
              diffFiles.push(buildDriftFileDto(filename, status, beforeBytes, afterBytes, fileValid, validationError));
            }
          }
        }

        const hasMore = offset + diffFiles.length < totalFiles;
        const omittedCount = Math.max(0, totalFiles - (offset + diffFiles.length));
        const { host, scope, name } = connection.target;
        const repo = `https://${host}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;

        return {
          baseSha,
          headSha,
          ...await reviewLink(api, repo, baseSha, headSha, cmp !== null),
          ...(compareTruncated ? { headOnly: true as const } : {}),
          files: diffFiles,
          valid: overallValid,
          totalFiles,
          offset,
          limit,
          hasMore,
          truncated: compareTruncated || hasMore,
          omittedCount,
        };
      } catch (error) {
        throw providerFailure(error);
      }
    });
  }

  async function acknowledgeDrift(
    requester: Requester,
    connectionId: string,
    reviewedHead?: string,
  ): Promise<ArtifactBranchStatus> {
    return access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
      await reconciler.reconcilePriorUnsettled(requester, connection, token, undefined, 'attachments');
      const record = branches.getForUser(connectionId, requester.id);
      if (!record || record.ownerAlias === null || record.branchName === null) {
        throw new ApiFailure('NOT_FOUND');
      }
      if (reviewedHead !== undefined && reviewedHead !== record.observedHeadSha) {
        throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
      }
      if (record.state === 'ready') return toBranchStatus(record);
      if (record.state === 'unavailable') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      if (record.state === 'needs_recovery') throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
      if (record.state !== 'drifted' || record.reasonCode !== 'EXTERNAL_COMMITS_DETECTED') {
        throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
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
      access.invalidateVerifiedRepo(connection);
      let remote: { sha: string; etag: string | null } | null;
      try {
        await api.verifyRepository();
        const refResult = await api.ref(record.branchName);
        remote = refResult === 'not_modified' ? null : refResult;
      } catch (error) {
        throw providerFailure(error);
      }

      if (remote === null) {
        branches.markDrifted(connectionId, {
          reasonCode: 'BRANCH_DELETED',
          observedHeadSha: null,
          etag: null,
        });
        throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
      }

      let verified: VerifiedManifest | null;
      let treeSafe = false;
      let jobsCheck: { valid: true } | { valid: false; path: string; reason: string } = { valid: true };
      try {
        verified = await readManifestAt(api, remote.sha, {
          ownerAlias: record.ownerAlias,
          repositoryId: connection.repositoryId,
        });
        if (verified) {
          treeSafe = (await verifySafeTreeAt(api, remote.sha)).safe;
          if (treeSafe) {
            jobsCheck = await validateAllJobsAt(api, remote.sha);
          }
        }
      } catch (error) {
        throw providerFailure(error);
      }

      const etag = normalizeEtag(remote.etag);
      if (!verified || !treeSafe) {
        branches.markDrifted(connectionId, {
          reasonCode: 'FOREIGN_BRANCH_CONTENT',
          observedHeadSha: remote.sha,
          etag,
        });
        throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
      }

      if (record.observedHeadSha !== null && remote.sha !== record.observedHeadSha) {
        branches.markDrifted(connectionId, {
          reasonCode: 'EXTERNAL_COMMITS_DETECTED',
          observedHeadSha: remote.sha,
          etag,
        });
        throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
      }

      if (!jobsCheck.valid) {
        throw new ApiFailure('JOB_INVALID_YAML');
      }

      const ready = syncManifestVersion(
        branches,
        connectionId,
        branches.markReady(connectionId, {
          rootCommitSha: record.rootCommitSha ?? remote.sha,
          lastFactoryCommitSha: remote.sha,
          observedHeadSha: remote.sha,
          etag,
        })!,
        verified.manifest.schemaVersion,
      );
      return toBranchStatus(ready);
    });
  }

  return { getDriftDiff, acknowledgeDrift };
}
