import {
  classifyJobPath,
  JOB_RUN_YAML_MAX_BYTES,
  JOB_YAML_MAX_BYTES,
  parseAndValidateJobArtifactFile,
  validateJobTreeIntegrity,
  type JobArtifactDocument,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import {
  compileBranchMetadataSchemaArtifact,
  getBranchMetadataSchemaArtifacts,
  RUN_SNAPSHOT_MAX_BYTES,
  WORK_ITEM_METADATA_MAX_BYTES,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import { MAX_DRIFT_VALIDATION_ERROR_LENGTH } from '../../../../shared/slices/artifacts/constants.js';
import {
  ARTIFACT_MANIFEST_PATH,
  assertArtifactPath,
  branchMetadataSchemaPaths,
  parseArtifactManifest,
  RUN_METADATA_SCHEMA_PATH,
  type ArtifactManifest,
  type ArtifactNamespace,
} from '../../../../shared/slices/artifacts/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { canonicalJson, nestedDeeperThan, sha256Hex } from '../../../core/security/digest.js';
import type { ArtifactBranchRecord, ArtifactBranchStore } from '../types.js';
import {
  ALLOWED_ARTIFACT_ROOT_TREES,
  MANIFEST_MAX_BYTES,
  MAX_METADATA_BATCH_BYTES,
  MAX_METADATA_BATCH_FILES,
  MAX_ORPHAN_WALK_DEPTH,
  MAX_SUBTREE_DEPTH,
  MAX_SUBTREE_ENTRIES,
  MAX_SUBTREE_NODES,
} from './constants.js';
import {
  asObject,
  gitBlobSha,
  isSha40,
  ProviderFailure,
  ResponseTooLargeError,
  sha256Digest,
} from './git-data-client.js';
import type {
  ArtifactTreeEntry,
  GitDataApiClient,
  InspectedJobFile,
  MetadataTreeEntry,
  PutMetadataFile,
  VerifiedManifest,
} from './types.js';

// Pin each complete previous schema by JSON value, not by the formatting of its Git blob.
const PREVIOUS_RUN_SCHEMA_SHA256: ReadonlySet<string> = new Set([
  'dc625f586cbdea01988a81fa68b4bea1599b0618860c149833ae4af9c9727cfd', // v53
  'b2a12b8a267490e5f201422c0815efad4096a6a7c31d1c83bb25ef2022c29d16', // v54
  'f5e8466704d33467f4f20b765de866ed05f300e96a0509728bc5730e40276b7d', // v62
]);
const schemaDecoder = new TextDecoder('utf-8', { fatal: true });

function isPreviousRunSchema(bytes: Buffer): boolean {
  const document: unknown = JSON.parse(schemaDecoder.decode(bytes));
  if (nestedDeeperThan(document, 64)) throw new TypeError('Invalid run schema depth.');
  return PREVIOUS_RUN_SCHEMA_SHA256.has(sha256Hex(canonicalJson(document)));
}

export function compilePublishedSchema(path: string, bytes: Buffer): (rawText: string) => boolean {
  if (path === RUN_METADATA_SCHEMA_PATH && bytes.length <= RUN_SNAPSHOT_MAX_BYTES) {
    const current = getBranchMetadataSchemaArtifacts().find((schema) => schema.repositoryPath === path);
    if (!current) throw new TypeError('Missing local run schema.');
    if (!bytes.equals(current.bytes) && isPreviousRunSchema(bytes)) {
      return compileBranchMetadataSchemaArtifact(path, current.bytes);
    }
  }
  return compileBranchMetadataSchemaArtifact(path, bytes);
}

/** Classifies a `work-items/<key>.json` or `runs/<id>.json` record path, returning `null` otherwise. */
export function classifyMetadataPath(repositoryPath: string): { namespace: 'work-items' | 'runs'; key: string } | null {
  if (repositoryPath.startsWith('work-items/')) {
    try {
      assertArtifactPath('work-items', repositoryPath);
      return { namespace: 'work-items', key: repositoryPath.slice('work-items/'.length, -'.json'.length) };
    } catch {
      return null;
    }
  }
  if (repositoryPath.startsWith('runs/')) {
    try {
      assertArtifactPath('runs', repositoryPath);
      return { namespace: 'runs', key: repositoryPath.slice('runs/'.length, -'.json'.length) };
    } catch {
      return null;
    }
  }
  return null;
}

/** Validates a batch of `PutMetadataFile` entries against namespace rules, uniqueness, and byte ceilings. */
export function validateMetadataFiles(files: PutMetadataFile[]): PutMetadataFile[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_METADATA_BATCH_FILES) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    const classified = classifyMetadataPath(file.repositoryPath);
    if (
      !classified
      || branchMetadataSchemaPaths.some((path) => path === file.repositoryPath)
      || seen.has(file.repositoryPath)
    ) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    const maxBytes = classified.namespace === 'work-items' ? WORK_ITEM_METADATA_MAX_BYTES : RUN_SNAPSHOT_MAX_BYTES;
    if (!Buffer.isBuffer(file.bytes) || file.bytes.length < 1 || file.bytes.length > maxBytes) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    seen.add(file.repositoryPath);
    totalBytes += file.bytes.length;
    if (totalBytes > MAX_METADATA_BATCH_BYTES) {
      throw new ApiFailure('INVALID_REQUEST');
    }
  }
  return files;
}

/** Decodes a base64 GitHub `/git/blobs/:sha` payload and verifies its Git `blob <size>\0` SHA-1 digest. */
export function decodeVerifiedBlob(
  data: Record<string, unknown>,
  expectedSha: string,
  maxBytes: number,
  exactSize?: number,
): Buffer | null {
  if (
    (exactSize !== undefined && (data['sha'] !== expectedSha || data['size'] !== exactSize)) ||
    data['encoding'] !== 'base64' ||
    typeof data['content'] !== 'string' ||
    /[^A-Za-z0-9+/=\r\n]/.test(data['content'])
  ) {
    return null;
  }
  const encoded = data['content'].replace(/[\r\n]/g, '');
  const maxEncoded = Math.ceil(maxBytes / 3) * 4;
  if (encoded.length > maxEncoded || (exactSize !== undefined && encoded.length !== Math.ceil(exactSize / 3) * 4)) {
    return null;
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded || bytes.length > maxBytes || gitBlobSha(bytes) !== expectedSha) {
    return null;
  }
  return bytes;
}

/** Reads and validates `manifest.json` at `commitSha` against `ownerAlias` and `repositoryId`. */
export async function readManifestAt(
  api: GitDataApiClient,
  commitSha: string,
  expected: { ownerAlias: string; repositoryId: string },
): Promise<VerifiedManifest | null> {
  let entry: { kind: 'file'; sha: string } | { kind: 'other' } | null;
  let data: Record<string, unknown>;
  try {
    entry = await api.pathBlob(ARTIFACT_MANIFEST_PATH, commitSha);
    if (!entry || entry.kind !== 'file') return null;
    data = asObject(await api.request(`/git/blobs/${entry.sha}`));
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return null;
    if (error instanceof ProviderFailure && error.status === 404) return null;
    throw error;
  }
  const bytes = decodeVerifiedBlob(data, entry.sha, MANIFEST_MAX_BYTES);
  if (!bytes) return null;
  const parsed = parseArtifactManifest(bytes.toString('utf8'), {
    ownerAlias: expected.ownerAlias,
    provider: 'github',
    repositoryId: expected.repositoryId,
  });
  return parsed ? { blobSha: entry.sha, digest: sha256Digest(bytes), manifest: parsed } : null;
}

/** Updates `manifestVersion` on a ready `ArtifactBranchRecord` when a remote v2 manifest is observed. */
export function syncManifestVersion(
  branches: ArtifactBranchStore,
  connectionId: string,
  record: ArtifactBranchRecord,
  manifestVersion: number,
): ArtifactBranchRecord {
  if (record.state !== 'ready' || !record.lastFactoryCommitSha || record.manifestVersion === manifestVersion) {
    return record;
  }
  return branches.advanceHead(connectionId, {
    commitSha: record.lastFactoryCommitSha,
    etag: record.etag,
    manifestVersion,
  }) ?? record;
}

/** Checks whether `manifest.json` changed via a valid schema v1 -> v2 upgrade preserving `createdAt`. */
export async function isValidV1ToV2ManifestUpgrade(
  api: GitDataApiClient,
  params: {
    baseSha: string;
    ownerAlias: string;
    repositoryId: string;
    fileStatus: string;
    headManifest: ArtifactManifest;
  },
): Promise<boolean> {
  if (params.fileStatus !== 'modified' || params.headManifest.schemaVersion !== 2) {
    return false;
  }
  const baseManifest = await readManifestAt(api, params.baseSha, {
    ownerAlias: params.ownerAlias,
    repositoryId: params.repositoryId,
  });
  return baseManifest !== null
    && baseManifest.manifest.schemaVersion === 1
    && baseManifest.manifest.createdAt === params.headManifest.createdAt;
}

/** Reads and SHA-1-verifies a file blob at `commitSha`, using `blobShaHint` when supplied. */
export async function readVerifiedBlobAt(
  api: GitDataApiClient,
  commitSha: string,
  repositoryPath: string,
  blobShaHint: string | null,
  maxBytes: number,
): Promise<Buffer | null> {
  let targetSha = blobShaHint;
  if (!targetSha) {
    const entry = await api.pathBlob(repositoryPath, commitSha);
    if (!entry || entry.kind !== 'file') return null;
    targetSha = entry.sha;
  }
  let data: Record<string, unknown>;
  try {
    data = asObject(await api.request(`/git/blobs/${targetSha}`));
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return null;
    if (error instanceof ProviderFailure && error.status === 404) return null;
    throw error;
  }
  if (typeof data['size'] === 'number' && data['size'] > maxBytes) return null;
  return decodeVerifiedBlob(data, targetSha, maxBytes);
}

/** Whether the verified manifest or the run schema at `commitSha` uses an earlier release's format. */
export async function isFormatOutdatedAt(
  api: GitDataApiClient,
  commitSha: string,
  expected: { ownerAlias: string; repositoryId: string },
): Promise<boolean> {
  const verified = await readManifestAt(api, commitSha, expected);
  if (!verified) return false;
  if (verified.manifest.schemaVersion === 1) return true;
  const schema = await readVerifiedBlobAt(api, commitSha, RUN_METADATA_SCHEMA_PATH, null, RUN_SNAPSHOT_MAX_BYTES);
  return schema !== null && isPreviousRunSchema(schema);
}

/** Verifies that `commitSha`'s root tree contains `manifest.json` and only allowed namespace directories. */
export async function verifySafeTreeAt(
  api: GitDataApiClient,
  commitSha: string,
): Promise<{ safe: boolean; commit: { sha: string; treeSha: string; parents: string[] } }> {
  const commitInfo = await api.commit(commitSha);
  const rootTree = await api.tree(commitInfo.treeSha);
  if (rootTree.truncated) return { safe: false, commit: commitInfo };
  let sawManifest = false;
  for (const entry of rootTree.entries) {
    if (entry.path === ARTIFACT_MANIFEST_PATH) {
      if (entry.type !== 'blob') return { safe: false, commit: commitInfo };
      sawManifest = true;
    } else if (ALLOWED_ARTIFACT_ROOT_TREES.has(entry.path)) {
      if (entry.type !== 'tree') return { safe: false, commit: commitInfo };
    } else {
      return { safe: false, commit: commitInfo };
    }
  }
  return { safe: sawManifest, commit: commitInfo };
}

/** Verifies that `startCommit` traces to an orphan artifact root commit without sharing ancestry with `defaultBranch`. */
export async function verifyOrphanAncestry(
  api: GitDataApiClient,
  startCommit: { sha: string; treeSha: string; parents: string[] },
  defaultBranch: string | null,
): Promise<boolean> {
  let current = startCommit;
  for (let depth = 0; depth <= MAX_ORPHAN_WALK_DEPTH; depth += 1) {
    if (current.parents.length === 0) {
      if (current.sha === startCommit.sha) return true;
      return (await verifySafeTreeAt(api, current.sha)).safe;
    }
    if (current.parents.length > 1) return false;
    if (depth === MAX_ORPHAN_WALK_DEPTH) break;
    current = await api.commit(current.parents[0]!);
  }
  if (!defaultBranch) return false;
  return !(await api.hasCommonAncestor(defaultBranch, startCommit.sha));
}

/** Reads a blob directly by `blobSha` and verifies its SHA-1 digest within `maxBytes`. */
export async function readBlobByShaWithApi(
  api: GitDataApiClient,
  blobSha: string,
  maxBytes: number,
): Promise<Buffer | null> {
  let data: Record<string, unknown>;
  try {
    data = asObject(await api.request(`/git/blobs/${blobSha}`));
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return null;
    throw error;
  }
  return decodeVerifiedBlob(data, blobSha, maxBytes);
}

/** Lists all blob entries under `namespace/` at `commitSha`, falling back to a bounded BFS walk if truncated. */
export async function listNamespaceTreeAt(
  api: GitDataApiClient,
  commitSha: string,
  namespace: ArtifactNamespace,
): Promise<ArtifactTreeEntry[]> {
  const commitInfo = await api.commit(commitSha);
  const prefix = `${namespace}/`;
  const recursive = await api.tree(commitInfo.treeSha, true);
  if (!recursive.truncated) {
    return recursive.entries
      .filter((entry) => entry.type === 'blob' && entry.path.startsWith(prefix))
      .map((entry) => ({ path: entry.path, sha: entry.sha, size: entry.size }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  const rootTree = await api.tree(commitInfo.treeSha, false);
  if (rootTree.truncated) throw new Error('Artifact root tree is truncated');
  const nsRoot = rootTree.entries.find((entry) => entry.path === namespace && entry.type === 'tree');
  if (!nsRoot) return [];
  if (!isSha40(nsRoot.sha)) throw new Error('Invalid namespace tree sha');

  const results: ArtifactTreeEntry[] = [];
  const queue: Array<{ dirPath: string; dirSha: string; depth: number }> = [
    { dirPath: namespace, dirSha: nsRoot.sha, depth: 0 },
  ];
  let visitedNodes = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    visitedNodes += 1;
    if (visitedNodes > MAX_SUBTREE_NODES || current.depth > MAX_SUBTREE_DEPTH) {
      throw new Error('Namespace tree exceeds bounded walk limits');
    }
    const sub = await api.tree(current.dirSha, false);
    if (sub.truncated) throw new Error('Namespace subtree is truncated');
    for (const entry of sub.entries) {
      const fullPath = `${current.dirPath}/${entry.path}`;
      if (entry.type === 'blob') {
        if (results.length >= MAX_SUBTREE_ENTRIES) {
          throw new Error('Namespace tree exceeds maximum entry limit');
        }
        results.push({ path: fullPath, sha: entry.sha, size: entry.size });
      } else if (entry.type === 'tree') {
        if (!isSha40(entry.sha)) throw new Error('Invalid subtree sha');
        queue.push({ dirPath: fullPath, dirSha: entry.sha, depth: current.depth + 1 });
      }
    }
  }

  return results.sort((a, b) => a.path.localeCompare(b.path));
}

/** Reads `work-items/` and `runs/` tree entries at `commitSha` for `putMetadataBatch` deduplication. */
export async function metadataBatchTreeAt(
  api: GitDataApiClient,
  commitSha: string,
): Promise<Array<{ path: string; type: string; sha: string; size: number }>> {
  const recursive = await api.tree(commitSha, true);
  if (!recursive.truncated) return recursive.entries;

  const root = await api.tree(commitSha);
  if (root.truncated) throw new Error('Truncated metadata root tree.');
  const entries: typeof root.entries = [];
  for (const dir of ['work-items', 'runs'] as const) {
    const namespace = root.entries.find((entry) => entry.path === dir);
    if (!namespace) continue;
    if (namespace.type !== 'tree' || !isSha40(namespace.sha)) {
      throw new Error('Invalid metadata namespace tree entry.');
    }
    const subtree = await api.tree(namespace.sha);
    if (subtree.truncated) throw new Error('Truncated metadata subtree.');
    entries.push(...subtree.entries.map((entry) => ({ ...entry, path: `${dir}/${entry.path}` })));
  }
  return entries;
}

/** Lists all `work-items/` and `runs/` record and JSON Schema blobs at `commitSha`. */
export async function listMetadataTreeAt(
  api: GitDataApiClient,
  commitSha: string,
): Promise<MetadataTreeEntry[]> {
  const recursiveTree = await api.tree(commitSha, true);
  const results: MetadataTreeEntry[] = [];
  if (!recursiveTree.truncated) {
    for (const entry of recursiveTree.entries) {
      if (branchMetadataSchemaPaths.some((path) => path === entry.path) && (entry.type !== 'blob' || !entry.sha)) {
        throw new Error('Invalid metadata schema tree entry.');
      }
      if (entry.type !== 'blob' || !entry.sha) continue;
      if (!classifyMetadataPath(entry.path) && !branchMetadataSchemaPaths.some((path) => path === entry.path)) continue;
      results.push({ repositoryPath: entry.path, blobSha: entry.sha, size: entry.size });
    }
  } else {
    const rootTree = await api.tree(commitSha, false);
    if (rootTree.truncated) throw new Error('Truncated metadata root tree.');
    for (const dir of ['work-items', 'runs'] as const) {
      if (rootTree.entries.some((entry) => entry.path === dir && (entry.type !== 'tree' || !entry.sha))) {
        throw new Error('Invalid metadata namespace tree entry.');
      }
      const subtreeEntry = rootTree.entries.find((e) => e.path === dir && e.type === 'tree' && e.sha);
      if (!subtreeEntry?.sha) continue;
      const subTree = await api.tree(subtreeEntry.sha, false);
      if (subTree.truncated) throw new Error('Truncated metadata subtree.');
      for (const entry of subTree.entries) {
        const fullPath = `${dir}/${entry.path}`;
        if (branchMetadataSchemaPaths.some((path) => path === fullPath) && (entry.type !== 'blob' || !entry.sha)) {
          throw new Error('Invalid metadata schema tree entry.');
        }
        if (entry.type !== 'blob' || !entry.sha) continue;
        if (!classifyMetadataPath(fullPath) && !branchMetadataSchemaPaths.some((path) => path === fullPath)) continue;
        results.push({ repositoryPath: fullPath, blobSha: entry.sha, size: entry.size });
      }
    }
  }
  results.sort((a, b) => a.repositoryPath.localeCompare(b.repositoryPath));
  return results;
}

/** Validates every file and cross-file version reference under `jobs/` at `commitSha`. */
export async function validateAllJobsAt(
  api: GitDataApiClient,
  commitSha: string,
): Promise<{ valid: true; hasJobs: boolean } | { valid: false; path: string; reason: string }> {
  const entries = await listNamespaceTreeAt(api, commitSha, 'jobs');
  const parsed = new Map<string, JobArtifactDocument>();
  for (const entry of entries) {
    const classified = classifyJobPath(entry.path);
    if (!classified) {
      return { valid: false, path: entry.path, reason: `Unrecognized or invalid job artifact path: "${entry.path}".` };
    }
    const maxBytes = classified.kind === 'run' ? JOB_RUN_YAML_MAX_BYTES : JOB_YAML_MAX_BYTES;
    if (entry.size > maxBytes) {
      return { valid: false, path: entry.path, reason: `Job YAML size ${entry.size} bytes exceeds maximum ${maxBytes} bytes.` };
    }
    const bytes = await readBlobByShaWithApi(api, entry.sha, maxBytes);
    if (!bytes) {
      return { valid: false, path: entry.path, reason: `Blob "${entry.path}" failed SHA-1 verification or exceeded byte cap.` };
    }
    const check = parseAndValidateJobArtifactFile(entry.path, bytes);
    if (!check.valid) {
      return { valid: false, path: entry.path, reason: check.reason };
    }
    parsed.set(entry.path, check.doc);
  }
  const integrity = validateJobTreeIntegrity(parsed);
  if (!integrity.valid) {
    return { valid: false, path: integrity.offendingPath, reason: integrity.reason };
  }
  return { valid: true, hasJobs: entries.length > 0 };
}

/** Inspects all `jobs/` files at `commitSha` and collects per-file bytes and validation diagnostics for drift UI. */
export async function inspectAllJobsAt(
  api: GitDataApiClient,
  commitSha: string,
): Promise<{ entries: ArtifactTreeEntry[]; byPath: Map<string, InspectedJobFile>; valid: boolean }> {
  const entries = await listNamespaceTreeAt(api, commitSha, 'jobs');
  const byPath = new Map<string, InspectedJobFile>();
  const parsed = new Map<string, JobArtifactDocument>();
  let valid = true;

  for (const entry of entries) {
    const classified = classifyJobPath(entry.path);
    const maxBytes = classified?.kind === 'job' || classified?.kind === 'version'
      ? JOB_YAML_MAX_BYTES
      : JOB_RUN_YAML_MAX_BYTES;
    const bytes = entry.size <= maxBytes
      ? await readBlobByShaWithApi(api, entry.sha, maxBytes)
      : null;
    if (!bytes) {
      valid = false;
      byPath.set(entry.path, {
        entry,
        bytes: null,
        valid: false,
        validationError: 'File exceeds size cap or failed SHA-1 verification.',
      });
      continue;
    }
    const check = parseAndValidateJobArtifactFile(entry.path, bytes);
    if (check.valid) {
      parsed.set(entry.path, check.doc);
      byPath.set(entry.path, { entry, bytes, valid: true, validationError: null });
    } else {
      valid = false;
      byPath.set(entry.path, {
        entry,
        bytes,
        valid: false,
        validationError: check.reason.slice(0, MAX_DRIFT_VALIDATION_ERROR_LENGTH),
      });
    }
  }

  const integrity = validateJobTreeIntegrity(parsed);
  if (!integrity.valid) {
    valid = false;
    const target = byPath.get(integrity.offendingPath);
    const cls = classifyJobPath(integrity.offendingPath);
    let referencedPathExists = false;
    if (cls?.kind === 'job') {
      const doc = parsed.get(integrity.offendingPath);
      referencedPathExists = doc?.kind === 'software-factory-job'
        && byPath.has(`jobs/${doc.id}/versions/v${doc.currentVersion}.yaml`);
    } else if (cls !== null) {
      referencedPathExists = byPath.has(`jobs/${cls.jobId}/job.yaml`);
    }
    if (target && target.valid && !referencedPathExists) {
      target.valid = false;
      target.validationError = integrity.reason.slice(0, MAX_DRIFT_VALIDATION_ERROR_LENGTH);
    }
  }

  return { entries, byPath, valid };
}
