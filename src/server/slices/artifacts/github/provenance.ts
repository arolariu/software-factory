import {
  classifyJobPath,
  JOB_RUN_YAML_MAX_BYTES,
  JOB_YAML_MAX_BYTES,
  parseAndValidateJobArtifactFile,
  type JobYamlDocument,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import type { Requester } from '../../../../shared/core/types.js';
import {
  compileBranchMetadataSchemaArtifact,
  getBranchMetadataSchemaArtifacts,
  parseBranchMetadataSchemaArtifact,
  parseRunBranchSnapshot,
  parseWorkItemBranchMetadata,
  RUN_SNAPSHOT_MAX_BYTES,
  WORK_ITEM_METADATA_MAX_BYTES,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import {
  ARTIFACT_MANIFEST_PATH,
  assertArtifactPath,
  branchMetadataSchemaPaths,
  RUN_METADATA_SCHEMA_PATH,
  WORK_ITEM_METADATA_SCHEMA_PATH,
} from '../../../../shared/slices/artifacts/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { ArtifactBranchStore, ArtifactRepositoryAccess } from '../types.js';
import {
  MANIFEST_MAX_BYTES,
  MAX_COMPARE_COMMITS,
  MAX_FAST_FORWARD_COMMITS,
  MAX_FAST_FORWARD_FILES,
  SAFE_ATTACHMENT_PATH,
  WEB_FLOW_COMMITTER_LOGIN,
} from './constants.js';
import {
  asObject,
  isSha40,
  responseLimit,
  ResponseTooLargeError,
} from './git-data-client.js';
import type { GitHubAccessCoordinator } from './access-coordinator.js';
import {
  classifyMetadataPath,
  isValidV1ToV2ManifestUpgrade,
  listNamespaceTreeAt,
  readBlobByShaWithApi,
  readManifestAt,
  readVerifiedBlobAt,
   validateAllJobsAt,
  verifyOrphanAncestry,
  verifySafeTreeAt,
} from './manifest-ops.js';
import type {
  AdoptionEvaluation,
  ArtifactTreeEntry,
  FastForwardOutcome,
  FileCommitProvenance,
  GitDataApiClient,
  VerifiedCommitRecord,
} from './types.js';

/**
 * Returns `true` when `commit` carries a verified GitHub signature authored by `expectedSubject`
 * and committed by either `expectedSubject` or GitHub's `web-flow` service identity.
 */
export function isOwnerVerifiedCommit(
  commit: VerifiedCommitRecord,
  expectedSubject: string,
  options?: { requireSingleParent?: boolean },
): boolean {
  if (!/^[1-9][0-9]*$/.test(expectedSubject)) return false;
  if (!Array.isArray(commit.parents)) return false;
  if (options?.requireSingleParent ? commit.parents.length !== 1 : commit.parents.length > 1) {
    return false;
  }
  if (commit.verification?.verified !== true) return false;
  const authorId = commit.author?.id;
  if (authorId === undefined || authorId === null || String(authorId) !== expectedSubject) {
    return false;
  }
  const committerId = commit.committer?.id;
  const committerLogin = commit.committer?.login;
  const committerIsOwner = committerId !== undefined && committerId !== null && String(committerId) === expectedSubject;
  const committerIsWebFlow = committerLogin === WEB_FLOW_COMMITTER_LOGIN;
  return committerIsOwner || committerIsWebFlow;
}

/** Walks up to {@link MAX_FAST_FORWARD_COMMITS} linear commits verifying owner-signed lineage back to root. */
export async function verifyOwnerVerifiedLineage(
  api: GitDataApiClient,
  headSha: string,
  subject: string,
): Promise<boolean> {
  if (!/^[1-9][0-9]*$/.test(subject)) return false;
  let cursor: string | null = headSha;
  const visited = new Set<string>();
  for (let step = 0; step < MAX_FAST_FORWARD_COMMITS && cursor !== null; step += 1) {
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const commit = await api.repoCommit(cursor);
    if (!commit || !isOwnerVerifiedCommit(commit, subject)) {
      return false;
    }
    if (commit.parents.length === 0) {
      return true;
    }
    cursor = commit.parents[0]!;
  }
  return false;
}

/** Evaluates whether a pre-existing remote artifact branch can be safely adopted as `ready` or must mark `drifted`. */
export async function evaluateBranchAdoption(
  api: GitDataApiClient,
  params: {
    headSha: string;
    ownerAlias: string;
    repositoryId: string;
    defaultBranch: string | null;
    subject: string;
  },
): Promise<AdoptionEvaluation> {
  const verified = await readManifestAt(api, params.headSha, {
    ownerAlias: params.ownerAlias,
    repositoryId: params.repositoryId,
  });
  if (!verified) return { outcome: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT' };
  const treeCheck = await verifySafeTreeAt(api, params.headSha);
  if (!treeCheck.safe) return { outcome: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT' };
  const orphanOk = await verifyOrphanAncestry(api, treeCheck.commit, params.defaultBranch);
  if (!orphanOk) return { outcome: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT' };
  const jobsCheck = await validateAllJobsAt(api, params.headSha);
  if (!jobsCheck.valid) return { outcome: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT' };
  if (jobsCheck.hasJobs) {
    const lineageOk = await verifyOwnerVerifiedLineage(api, params.headSha, params.subject);
    if (!lineageOk) {
      return { outcome: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED' };
    }
  }
  return { outcome: 'ready', verified };
}

/** Validates an added/modified/removed `work-items/` or `runs/` record or JSON Schema change at `headSha`. */
export async function validateMetadataFileChange(
  api: GitDataApiClient,
  params: {
    headSha: string;
    repositoryId: string;
    filename: string;
    fileStatus: string;
    blobShaHint: string | null;
    schemas: Map<string, Promise<((rawText: string) => boolean) | null | false>>;
  },
): Promise<boolean> {
  if (branchMetadataSchemaPaths.some((path) => path === params.filename)) {
    if (params.fileStatus === 'removed') {
      return !getBranchMetadataSchemaArtifacts().some((schema) => schema.repositoryPath === params.filename);
    }
    if (params.fileStatus !== 'added' && params.fileStatus !== 'modified') return false;
    const maxBytes = params.filename.startsWith('work-items/')
      ? WORK_ITEM_METADATA_MAX_BYTES
      : RUN_SNAPSHOT_MAX_BYTES;
    const bytes = await readVerifiedBlobAt(api, params.headSha, params.filename, params.blobShaHint, maxBytes);
    if (!bytes) return false;
    try {
      parseBranchMetadataSchemaArtifact(params.filename, bytes);
      return true;
    } catch {
      return false;
    }
  }
  const classified = classifyMetadataPath(params.filename);
  if (!classified || (params.fileStatus !== 'added' && params.fileStatus !== 'modified')) {
    return false;
  }
  const maxBytes = classified.namespace === 'work-items'
    ? WORK_ITEM_METADATA_MAX_BYTES
    : RUN_SNAPSHOT_MAX_BYTES;
  const bytes = await readVerifiedBlobAt(api, params.headSha, params.filename, params.blobShaHint, maxBytes);
  if (!bytes) return false;
  const rawText = bytes.toString('utf8');
  const schemaPath = classified.namespace === 'work-items'
    ? WORK_ITEM_METADATA_SCHEMA_PATH
    : RUN_METADATA_SCHEMA_PATH;
  let schema = params.schemas.get(schemaPath);
  if (!schema) {
    schema = (async () => {
      let entry: Awaited<ReturnType<GitDataApiClient['pathBlob']>>;
      try {
        entry = await api.pathBlob(schemaPath, params.headSha);
      } catch (error) {
        if (error instanceof ResponseTooLargeError) return false;
        throw error;
      }
      if (!entry) return null;
      if (entry.kind !== 'file') return false;
      const schemaBytes = await readVerifiedBlobAt(api, params.headSha, schemaPath, entry.sha, maxBytes);
      if (!schemaBytes) return false;
      try {
        return compileBranchMetadataSchemaArtifact(schemaPath, schemaBytes);
      } catch {
        return false;
      }
    })();
    params.schemas.set(schemaPath, schema);
  }
  const validator = await schema;
  if (validator === false || (validator && !validator(rawText))) return false;
  const parsed = classified.namespace === 'work-items'
    ? parseWorkItemBranchMetadata(rawText, {
      provider: 'github',
      repositoryId: params.repositoryId,
      workItemKey: classified.key,
    })
    : parseRunBranchSnapshot(rawText, {
      provider: 'github',
      repositoryId: params.repositoryId,
      runId: classified.key,
    });
  return parsed !== null;
}

/**
 * Evaluates whether commits between `baseSha` and `headSha` qualify for automatic fast-forward
 * (owner-verified lineage across all namespaces, or bounded schema-valid metadata-only commits).
 */
export async function tryFastForward(
  api: GitDataApiClient,
  params: {
    connection: ArtifactRepositoryAccess;
    ownerAlias: string;
    baseSha: string;
    headSha: string;
    subject: string;
    etag: string | null;
  },
): Promise<FastForwardOutcome> {
  const verified = await readManifestAt(api, params.headSha, {
    ownerAlias: params.ownerAlias,
    repositoryId: params.connection.repositoryId,
  });
  if (!verified) {
    return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
  }
  const treeCheck = await verifySafeTreeAt(api, params.headSha);
  if (!treeCheck.safe) {
    return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
  }

  const cmp = await api.compare(params.baseSha, params.headSha);
  if (!cmp || cmp.status !== 'ahead') {
    return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
  }
  if (cmp.baseCommitSha !== null && cmp.baseCommitSha !== params.baseSha) {
    return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
  }
  if (cmp.files.length < 1 || cmp.files.length >= MAX_FAST_FORWARD_FILES) {
    return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
  }

  const allOwnerVerified = /^[1-9][0-9]*$/.test(params.subject)
    && cmp.aheadBy >= 1
    && cmp.aheadBy <= MAX_FAST_FORWARD_COMMITS
    && cmp.commits.length === cmp.aheadBy
    && cmp.commits.every((commit) =>
      commit !== null && isOwnerVerifiedCommit(commit, params.subject, { requireSingleParent: true }));

  const schemas = new Map<string, Promise<((rawText: string) => boolean) | null | false>>();
  if (allOwnerVerified) {
    const changedPaths: string[] = [];
    let touchedJobs = false;
    const parsedChangedJobs = new Map<string, JobYamlDocument>();

    for (const rawFile of cmp.files) {
      const file = asObject(rawFile);
      const filename = typeof file['filename'] === 'string' ? file['filename'] : null;
      const fileStatus = typeof file['status'] === 'string' ? file['status'] : null;
      const fileSha = isSha40(file['sha']) ? file['sha'] : null;
      if (!filename || !fileStatus) {
        return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
      }
      if (filename === ARTIFACT_MANIFEST_PATH) {
        const validUpgrade = await isValidV1ToV2ManifestUpgrade(api, {
          baseSha: params.baseSha,
          ownerAlias: params.ownerAlias,
          repositoryId: params.connection.repositoryId,
          fileStatus,
          headManifest: verified.manifest,
        });
        if (!validUpgrade) {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        changedPaths.push(filename);
        continue;
      }
      if (filename.startsWith('attachments/')) {
        if (fileStatus !== 'added') {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        try {
          assertArtifactPath('attachments', filename);
        } catch {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
        changedPaths.push(filename);
        continue;
      }
      if (filename.startsWith('workers/')) {
        if (fileStatus !== 'added') {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        try {
          assertArtifactPath('workers', filename);
        } catch {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
        changedPaths.push(filename);
        continue;
      }
      if (filename.startsWith('work-items/') || filename.startsWith('runs/')) {
        const validMeta = await validateMetadataFileChange(api, {
          headSha: params.headSha,
          repositoryId: params.connection.repositoryId,
          filename,
          fileStatus,
          blobShaHint: fileSha,
          schemas,
        });
        if (!validMeta) {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        changedPaths.push(filename);
        continue;
      }
      if (filename.startsWith('jobs/')) {
        touchedJobs = true;
        if (fileStatus === 'removed' || fileStatus === 'renamed') {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        const classified = classifyJobPath(filename);
        if (!classified) {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
        if (classified.kind === 'version' && fileStatus !== 'added') {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        if ((classified.kind === 'job' || classified.kind === 'run') && fileStatus !== 'added' && fileStatus !== 'modified') {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        const maxBytes = classified.kind === 'run' ? JOB_RUN_YAML_MAX_BYTES : JOB_YAML_MAX_BYTES;
        let pathEntry: { kind: 'file'; sha: string } | { kind: 'other' } | null;
        try {
          pathEntry = await api.pathBlob(filename, params.headSha);
        } catch (error) {
          if (error instanceof ResponseTooLargeError) {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          throw error;
        }
        if (!pathEntry || pathEntry.kind !== 'file') {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
        if (fileSha && pathEntry.sha !== fileSha) {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
        const bytes = await readBlobByShaWithApi(api, pathEntry.sha, maxBytes);
        if (!bytes) {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
        const check = parseAndValidateJobArtifactFile(filename, bytes);
        if (!check.valid) {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
        if (check.doc.kind === 'software-factory-job') {
          parsedChangedJobs.set(filename, check.doc);
        }
        changedPaths.push(filename);
        continue;
      }
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }

    if (touchedJobs) {
      const headJobEntries = await listNamespaceTreeAt(api, params.headSha, 'jobs');
      const headJobPaths = new Set<string>();
      const headJobIds = new Set<string>();
      const headChildArtifacts: Array<{ jobId: string }> = [];
      const headJobYamlEntries: ArtifactTreeEntry[] = [];

      for (const entry of headJobEntries) {
        const classified = classifyJobPath(entry.path);
        if (!classified) {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
        headJobPaths.add(entry.path);
        if (classified.kind === 'job') {
          headJobIds.add(classified.jobId);
          headJobYamlEntries.push(entry);
        } else {
          headChildArtifacts.push({ jobId: classified.jobId });
        }
      }

      for (const child of headChildArtifacts) {
        if (!headJobIds.has(child.jobId)) {
          return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
        }
      }

      for (const entry of headJobYamlEntries) {
        let jobDoc = parsedChangedJobs.get(entry.path);
        if (!jobDoc) {
          const bytes = entry.size <= JOB_YAML_MAX_BYTES
            ? await readBlobByShaWithApi(api, entry.sha, JOB_YAML_MAX_BYTES)
            : null;
          const check = bytes ? parseAndValidateJobArtifactFile(entry.path, bytes) : null;
          if (!check?.valid || check.doc.kind !== 'software-factory-job') {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          jobDoc = check.doc;
        }
        if (jobDoc.status !== 'deleted') {
          const expectedVersionPath = `jobs/${jobDoc.id}/versions/v${jobDoc.currentVersion}.yaml`;
          if (!headJobPaths.has(expectedVersionPath)) {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
        }
      }
    }

    return {
      kind: 'fast_forwarded',
      etag: params.etag,
      changedPaths,
      manifestVersion: verified.manifest.schemaVersion,
      verified,
    };
  }

  // Fallback: safe-namespace metadata fast-forward when commits are not all owner-verified.
  const parsedFiles = cmp.files.map((rawFile) => {
    const file = asObject(rawFile);
    return {
      filename: typeof file['filename'] === 'string' ? file['filename'] : '',
      status: typeof file['status'] === 'string' ? file['status'] : '',
      sha: isSha40(file['sha']) ? file['sha'] : null,
    };
  });
  const metadataOnlyPaths = parsedFiles.every(({ filename }) =>
    filename === ARTIFACT_MANIFEST_PATH
    || filename.startsWith('attachments/')
    || filename.startsWith('work-items/')
    || filename.startsWith('runs/'));
  if (!metadataOnlyPaths) {
    return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
  }

  if (cmp.totalCommits < 1 || cmp.totalCommits > MAX_COMPARE_COMMITS) {
    return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
  }
  if (cmp.commits.some((commit) => commit !== null && commit.parents.length > 1)) {
    return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
  }
  if (cmp.commits.length !== cmp.totalCommits) {
    return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
  }
  let expectedParentSha = params.baseSha;
  for (const commit of cmp.commits) {
    if (!commit || commit.parents.length !== 1 || commit.parents[0] !== expectedParentSha) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }
    expectedParentSha = commit.sha;
  }
  if (expectedParentSha !== params.headSha) {
    return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
  }

  const changedPaths: string[] = [];
  for (const file of parsedFiles) {
    const { filename, status: fileStatus, sha: fileSha } = file;
    if (!filename) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }
    if (filename === ARTIFACT_MANIFEST_PATH) {
      const validUpgrade = await isValidV1ToV2ManifestUpgrade(api, {
        baseSha: params.baseSha,
        ownerAlias: params.ownerAlias,
        repositoryId: params.connection.repositoryId,
        fileStatus,
        headManifest: verified.manifest,
      });
      if (!validUpgrade) {
        return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
      }
      changedPaths.push(filename);
      continue;
    }
    if (filename.startsWith('attachments/')) {
      if (fileStatus !== 'added' || !SAFE_ATTACHMENT_PATH.test(filename)) {
        return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
      }
      changedPaths.push(filename);
      continue;
    }
    const validMeta = await validateMetadataFileChange(api, {
      headSha: params.headSha,
      repositoryId: params.connection.repositoryId,
      filename,
      fileStatus,
      blobShaHint: fileSha,
      schemas,
    });
    if (!validMeta) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }
    changedPaths.push(filename);
  }

  return {
    kind: 'fast_forwarded',
    etag: params.etag,
    changedPaths,
    manifestVersion: verified.manifest.schemaVersion,
    verified,
  };
}

/** Inspects the latest Git commit touching `repositoryPath` and verifies owner signature and author match. */
export async function inspectFileCommitProvenance(
  deps: {
    branches: ArtifactBranchStore;
    access: GitHubAccessCoordinator;
  },
  requester: Requester,
  connectionId: string,
  repositoryPath: string,
  ownerGithubId: string,
  atCommitSha?: string,
): Promise<FileCommitProvenance> {
  if (!ownerGithubId || typeof ownerGithubId !== 'string') {
    throw new ApiFailure('INVALID_REQUEST');
  }
  if (atCommitSha !== undefined && !isSha40(atCommitSha)) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  const isMetadata = classifyMetadataPath(repositoryPath) !== null;
  const isAttachment = SAFE_ATTACHMENT_PATH.test(repositoryPath);
  if (!isMetadata && !isAttachment) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  return deps.access.withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
    const record = deps.branches.getForUser(connectionId, requester.id);
    if (!record?.branchName) {
      return { verified: false, reason: 'not_found', commitSha: null, authorLogin: null };
    }
    const api = deps.access.client(
      connection,
      token,
      requester,
      connectionId,
      responseLimit(MANIFEST_MAX_BYTES),
      undefined,
      subject,
    );
    let commits: unknown[] | null;
    try {
      await api.verifyRepository();
      commits = await api.listFileCommits(atCommitSha ?? record.branchName, repositoryPath);
    } catch {
      return { verified: false, reason: 'provider_error', commitSha: null, authorLogin: null };
    }
    if (!commits || commits.length === 0) {
      return { verified: false, reason: 'not_found', commitSha: null, authorLogin: null };
    }
    const latest = asObject(commits[0]);
    const commitSha = isSha40(latest['sha']) ? latest['sha'] : null;
    const author = asObject(latest['author']);
    const authorId = author['id'] !== undefined && author['id'] !== null ? String(author['id']) : null;
    const authorLogin = typeof author['login'] === 'string' && author['login'].length > 0
      ? author['login']
      : null;
    const committer = asObject(latest['committer']);
    const committerId = committer['id'] !== undefined && committer['id'] !== null ? String(committer['id']) : null;
    const committerLogin = typeof committer['login'] === 'string' && committer['login'].length > 0
      ? committer['login']
      : null;
    const verification = asObject(asObject(latest['commit'])['verification']);
    if (verification['verified'] !== true) {
      return { verified: false, reason: 'unsigned_commit', commitSha, authorLogin };
    }
    const committerMatches = committerId === ownerGithubId || committerLogin === WEB_FLOW_COMMITTER_LOGIN;
    if (authorId !== ownerGithubId || !committerMatches) {
      return { verified: false, reason: 'different_author', commitSha, authorLogin };
    }
    return { verified: true, reason: 'verified_owner', commitSha, authorLogin };
  });
}
