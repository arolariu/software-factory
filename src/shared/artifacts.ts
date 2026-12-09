import Type, { type Static } from 'typebox';
import Value from 'typebox/value';

export const ARTIFACT_BRANCH_PREFIX = 'software-factory-artifacts-';
export const ARTIFACT_MANIFEST_PATH = 'manifest.json';
export const ARTIFACT_MANIFEST_SCHEMA_VERSION = 1;
export const ARTIFACT_OWNER_ALIAS_MAX_LENGTH = 39;
export const ARTIFACT_OWNER_ALIAS_PATTERN = '(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?';

export const artifactNamespaces = ['attachments', 'jobs', 'workers'] as const;
export type ArtifactNamespace = (typeof artifactNamespaces)[number];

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
  };

const ownerAliasRegex = new RegExp(`^${ARTIFACT_OWNER_ALIAS_PATTERN}$`, 'u');
const hexDigestRegex = /^[0-9a-f]{8,}$/u;
const controlCharRegex = /[\u0000-\u001f\u007f]/u;
const isoUtcTimestamp = Type.String({
  format: 'date-time',
  pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$',
});

export const ArtifactManifest = Type.Object({
  schemaVersion: Type.Literal(ARTIFACT_MANIFEST_SCHEMA_VERSION),
  kind: Type.Literal('software-factory-artifacts'),
  ownerAlias: Type.String({ pattern: `^${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
  provider: Type.Enum(artifactProviders),
  repositoryId: Type.String({ minLength: 1, maxLength: 256 }),
  namespaces: Type.Object({
    attachments: Type.Object({
      path: Type.Literal('attachments'),
      immutability: Type.Literal('append-only'),
    }, { additionalProperties: false }),
    jobs: Type.Object({
      path: Type.Literal('jobs'),
      immutability: Type.Literal('versioned-reviewed'),
    }, { additionalProperties: false }),
    workers: Type.Object({
      path: Type.Literal('workers'),
      immutability: Type.Literal('versioned-hash-pinned'),
    }, { additionalProperties: false }),
  }, { additionalProperties: false }),
  createdAt: isoUtcTimestamp,
}, { additionalProperties: false });
export type ArtifactManifest = Static<typeof ArtifactManifest>;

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

export function assertArtifactPath(namespace: ArtifactNamespace, path: string): string {
  if (!artifactNamespaces.includes(namespace)) {
    throw new TypeError(`Unsupported artifact namespace: "${String(namespace)}".`);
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
  return path;
}

export function buildArtifactManifest(input: {
  ownerAlias: string;
  provider: ArtifactProvider;
  repositoryId: string;
  createdAt: string;
}): ArtifactManifest {
  artifactBranchName(input.ownerAlias);
  const manifest: ArtifactManifest = {
    schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
    kind: 'software-factory-artifacts',
    ownerAlias: input.ownerAlias,
    provider: input.provider,
    repositoryId: input.repositoryId,
    namespaces: {
      attachments: { path: 'attachments', immutability: 'append-only' },
      jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
      workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
    },
    createdAt: input.createdAt,
  };
  if (!Value.Check(ArtifactManifest, manifest)) {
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
