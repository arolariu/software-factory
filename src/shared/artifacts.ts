import Type, { type Static } from 'typebox';
import Value from 'typebox/value';

export const ARTIFACT_BRANCH_PREFIX = 'software-factory-artifacts-';
export const ARTIFACT_MANIFEST_PATH = 'manifest.json';
export const ARTIFACT_MANIFEST_SCHEMA_VERSION = 2;
export const ARTIFACT_MANIFEST_SUPPORTED_VERSIONS = [1, 2] as const;
export const ARTIFACT_OWNER_ALIAS_MAX_LENGTH = 39;
export const ARTIFACT_OWNER_ALIAS_PATTERN = '(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?';
export const WORK_ITEM_METADATA_SCHEMA_PATH = 'work-items/schema.json';
export const RUN_METADATA_SCHEMA_PATH = 'runs/schema.json';

export const artifactNamespaces = ['attachments', 'work-items', 'runs', 'jobs', 'workers'] as const;
export type ArtifactNamespace = (typeof artifactNamespaces)[number];
export const branchMetadataSchemaPaths = [
  WORK_ITEM_METADATA_SCHEMA_PATH,
  RUN_METADATA_SCHEMA_PATH,
] as const;

export const artifactBranchStates = [
  'pending',
  'provisioning',
  'ready',
  'drifted',
  'unavailable',
  'needs_recovery',
] as const;
export type ArtifactBranchState = (typeof artifactBranchStates)[number];

export const artifactBranchReasons = [
  'MISSING_WRITE_PERMISSION',
  'EMPTY_REPOSITORY',
  'RULESET_BLOCKED',
  'PLATFORM_UNSUPPORTED',
  'EXTERNAL_COMMITS_DETECTED',
  'FOREIGN_BRANCH_CONTENT',
  'BRANCH_DELETED',
  'OWNER_ALIAS_UNAVAILABLE',
  'PROVISIONING_UNCERTAIN',
] as const;
export type ArtifactBranchReasonCode = (typeof artifactBranchReasons)[number];

export const artifactProviders = ['github', 'azure_devops'] as const;
export type ArtifactProvider = (typeof artifactProviders)[number];

export type ArtifactBranchStatus =
  | {
    connectionId: string;
    branchName: string;
    ownerAlias: string;
    state: ArtifactBranchState;
    reasonCode: ArtifactBranchReasonCode | null;
    rootCommitSha: string | null;
    lastFactoryCommitSha: string | null;
    observedHeadSha: string | null;
    lastVerifiedAt: string | null;
    pendingMetadataCount?: number;
  }
  | {
    connectionId: string;
    branchName: null;
    ownerAlias: null;
    state: 'needs_recovery';
    reasonCode: 'OWNER_ALIAS_UNAVAILABLE';
    rootCommitSha: null;
    lastFactoryCommitSha: null;
    observedHeadSha: null;
    lastVerifiedAt: string | null;
    pendingMetadataCount?: number;
  };

const ownerAliasRegex = new RegExp(`^${ARTIFACT_OWNER_ALIAS_PATTERN}$`, 'u');
const workItemKeyRegex = /^[1-9][0-9]{0,15}$/u;
const runIdRegex = /^[a-z0-9][a-z0-9_-]{0,127}$/iu;
const hexDigestRegex = /^[0-9a-f]{8,}$/u;
const controlCharRegex = /[\u0000-\u001f\u007f]/u;
const isoUtcTimestamp = Type.String({
  format: 'date-time',
  pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$',
});

const manifestCommonFields = {
  kind: Type.Literal('software-factory-artifacts'),
  ownerAlias: Type.String({ pattern: `^${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
  provider: Type.Enum(artifactProviders),
  repositoryId: Type.String({ minLength: 1, maxLength: 256 }),
  createdAt: isoUtcTimestamp,
};

const attachmentsNamespaceSchema = Type.Object({
  path: Type.Literal('attachments'),
  immutability: Type.Literal('append-only'),
}, { additionalProperties: false });

const jobsNamespaceSchema = Type.Object({
  path: Type.Literal('jobs'),
  immutability: Type.Literal('versioned-reviewed'),
}, { additionalProperties: false });

const workersNamespaceSchema = Type.Object({
  path: Type.Literal('workers'),
  immutability: Type.Literal('versioned-hash-pinned'),
}, { additionalProperties: false });

export const ArtifactManifestV1 = Type.Object({
  schemaVersion: Type.Literal(1),
  ...manifestCommonFields,
  namespaces: Type.Object({
    attachments: attachmentsNamespaceSchema,
    jobs: jobsNamespaceSchema,
    workers: workersNamespaceSchema,
  }, { additionalProperties: false }),
}, { additionalProperties: false });
export type ArtifactManifestV1 = Static<typeof ArtifactManifestV1>;

export const ArtifactManifestV2 = Type.Object({
  schemaVersion: Type.Literal(2),
  ...manifestCommonFields,
  namespaces: Type.Object({
    attachments: attachmentsNamespaceSchema,
    workItems: Type.Object({
      path: Type.Literal('work-items'),
      immutability: Type.Literal('versioned-metadata'),
    }, { additionalProperties: false }),
    runs: Type.Object({
      path: Type.Literal('runs'),
      immutability: Type.Literal('versioned-metadata'),
    }, { additionalProperties: false }),
    jobs: jobsNamespaceSchema,
    workers: workersNamespaceSchema,
  }, { additionalProperties: false }),
}, { additionalProperties: false });
export type ArtifactManifestV2 = Static<typeof ArtifactManifestV2>;

export const ArtifactManifest = Type.Union([ArtifactManifestV1, ArtifactManifestV2]);
export type ArtifactManifest = ArtifactManifestV1 | ArtifactManifestV2;

export function sanitizeOwnerAlias(raw: string): string | null {
  const cleaned = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, ARTIFACT_OWNER_ALIAS_MAX_LENGTH)
    .replace(/-+$/gu, '');
  return cleaned.length > 0 ? cleaned : null;
}

export function fallbackOwnerAliasFromHash(hexDigest: string): string {
  const normalized = hexDigest.trim().toLowerCase();
  if (!hexDigestRegex.test(normalized)) {
    throw new TypeError('Owner alias hash digest must contain at least 8 hexadecimal characters.');
  }
  return `owner-${normalized.slice(0, 8)}`;
}

export function artifactBranchName(ownerAlias: string): string {
  if (!ownerAliasRegex.test(ownerAlias)) {
    throw new TypeError(`Invalid artifact branch owner alias: "${ownerAlias}".`);
  }
  return `${ARTIFACT_BRANCH_PREFIX}${ownerAlias}`;
}

export function workItemMetadataPath(workItemKey: string): string {
  if (!workItemKeyRegex.test(workItemKey)) {
    throw new TypeError(`Invalid work-item metadata key: "${workItemKey}".`);
  }
  return `work-items/${workItemKey}.json`;
}

export function runSnapshotPath(runId: string): string {
  if (!runIdRegex.test(runId) || runId === 'schema') {
    throw new TypeError(`Invalid run snapshot id: "${runId}".`);
  }
  return `runs/${runId}.json`;
}

export function branchMetadataSchemaPath(
  namespace: 'work-items' | 'runs',
): typeof branchMetadataSchemaPaths[number] {
  return namespace === 'work-items' ? WORK_ITEM_METADATA_SCHEMA_PATH : RUN_METADATA_SCHEMA_PATH;
}

export function isBranchMetadataSchemaPath(
  path: string,
): path is typeof branchMetadataSchemaPaths[number] {
  return branchMetadataSchemaPaths.includes(path as typeof branchMetadataSchemaPaths[number]);
}

export function assertArtifactPath(namespace: ArtifactNamespace, path: string): string {
  if (!artifactNamespaces.includes(namespace)) {
    throw new TypeError(`Unsupported artifact namespace: "${String(namespace)}".`);
  }
  if (isBranchMetadataSchemaPath(path)) {
    throw new TypeError(`Schema artifact path "${path}" is not a metadata record path.`);
  }
  const prefix = `${namespace}/`;
  if (
    !path.startsWith(prefix) ||
    path.length === prefix.length ||
    path.includes('\\') ||
    controlCharRegex.test(path)
  ) {
    throw new TypeError(`Invalid artifact path for namespace "${namespace}".`);
  }
  const segments = path.slice(prefix.length).split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new TypeError(`Invalid artifact path for namespace "${namespace}".`);
  }
  if (namespace === 'work-items') {
    const file = segments[0];
    if (segments.length !== 1 || !file?.endsWith('.json') || !workItemKeyRegex.test(file.slice(0, -5))) {
      throw new TypeError(`Invalid artifact path for namespace "${namespace}".`);
    }
  } else if (namespace === 'runs') {
    const file = segments[0];
    if (segments.length !== 1 || !file?.endsWith('.json') || !runIdRegex.test(file.slice(0, -5))) {
      throw new TypeError(`Invalid artifact path for namespace "${namespace}".`);
    }
  }
  return path;
}

export function buildArtifactManifest(input: {
  ownerAlias: string;
  provider: ArtifactProvider;
  repositoryId: string;
  createdAt: string;
}): ArtifactManifestV2 {
  artifactBranchName(input.ownerAlias);
  const manifest: ArtifactManifestV2 = {
    schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
    kind: 'software-factory-artifacts',
    ownerAlias: input.ownerAlias,
    provider: input.provider,
    repositoryId: input.repositoryId,
    namespaces: {
      attachments: { path: 'attachments', immutability: 'append-only' },
      workItems: { path: 'work-items', immutability: 'versioned-metadata' },
      runs: { path: 'runs', immutability: 'versioned-metadata' },
      jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
      workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
    },
    createdAt: input.createdAt,
  };
  if (!Value.Check(ArtifactManifestV2, manifest)) {
    throw new TypeError('Invalid artifact manifest fields.');
  }
  return manifest;
}

export function parseArtifactManifest(
  rawText: string,
  expected: { ownerAlias: string; provider: ArtifactProvider; repositoryId: string },
): ArtifactManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!Value.Check(ArtifactManifest, parsed)) return null;
  if (
    parsed.ownerAlias !== expected.ownerAlias ||
    parsed.provider !== expected.provider ||
    parsed.repositoryId !== expected.repositoryId
  ) {
    return null;
  }
  return parsed;
}
