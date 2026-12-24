import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import {
  ARTIFACT_BRANCH_PREFIX,
  ARTIFACT_BRANCH_REASONS,
  ARTIFACT_BRANCH_STATES,
  ARTIFACT_MANIFEST_PATH,
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  ARTIFACT_NAMESPACES,
  ARTIFACT_OWNER_ALIAS_MAX_LENGTH,
  ARTIFACT_OWNER_ALIAS_PATTERN,
  ARTIFACT_PROVIDERS,
  BRANCH_METADATA_SCHEMA_PATHS,
  RUN_METADATA_SCHEMA_PATH,
  WORK_ITEM_METADATA_SCHEMA_PATH,
} from './constants.js';
import type { ArtifactBranchStatus } from './schemas.js';

export {
  ARTIFACT_BRANCH_PREFIX,
  ARTIFACT_MANIFEST_PATH,
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  ARTIFACT_OWNER_ALIAS_MAX_LENGTH,
  ARTIFACT_OWNER_ALIAS_PATTERN,
  RUN_METADATA_SCHEMA_PATH,
  WORK_ITEM_METADATA_SCHEMA_PATH,
  type ArtifactBranchStatus,
};

/** Allowed top-level namespace directory names on a Software Factory artifact branch. */
export const artifactNamespaces = ARTIFACT_NAMESPACES;
export type ArtifactNamespace = (typeof artifactNamespaces)[number];

/** Canonical JSON Schema paths stored in v2 artifact-branch metadata namespaces. */
export const branchMetadataSchemaPaths = BRANCH_METADATA_SCHEMA_PATHS;

/** Allowed lifecycle state values for an artifact branch. */
export const artifactBranchStates = ARTIFACT_BRANCH_STATES;
export type ArtifactBranchState = (typeof artifactBranchStates)[number];

/** Machine-readable reason codes explaining degraded, drifted, or unavailable artifact branches. */
export const artifactBranchReasons = ARTIFACT_BRANCH_REASONS;
export type ArtifactBranchReasonCode = (typeof artifactBranchReasons)[number];

/** Source-control providers recognized by artifact-branch manifests. */
export const artifactProviders = ARTIFACT_PROVIDERS;
export type ArtifactProvider = (typeof artifactProviders)[number];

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

/** Schema v1 `manifest.json` contract (`attachments`, `jobs`, and `workers` namespaces). */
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

/** Schema v2 `manifest.json` contract adding `work-items` and `runs` metadata namespaces. */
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

/** Union schema accepting either v1 or v2 `manifest.json` documents. */
export const ArtifactManifest = Type.Union([ArtifactManifestV1, ArtifactManifestV2]);
export type ArtifactManifest = ArtifactManifestV1 | ArtifactManifestV2;

/** Normalizes a raw owner login into a valid lowercase alias, or returns `null` when empty after stripping. */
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

/** Derives a deterministic `owner-<8hex>` fallback alias from a hexadecimal digest of at least 8 characters. */
export function fallbackOwnerAliasFromHash(hexDigest: string): string {
  const normalized = hexDigest.trim().toLowerCase();
  if (!hexDigestRegex.test(normalized)) {
    throw new TypeError('Owner alias hash digest must contain at least 8 hexadecimal characters.');
  }
  return `owner-${normalized.slice(0, 8)}`;
}

/** Formats and validates the full `software-factory-artifacts-<ownerAlias>` Git branch name. */
export function artifactBranchName(ownerAlias: string): string {
  if (!ownerAliasRegex.test(ownerAlias)) {
    throw new TypeError(`Invalid artifact branch owner alias: "${ownerAlias}".`);
  }
  return `${ARTIFACT_BRANCH_PREFIX}${ownerAlias}`;
}

/** Formats and validates the canonical `work-items/<workItemKey>.json` path for a numeric issue key. */
export function workItemMetadataPath(workItemKey: string): string {
  if (!workItemKeyRegex.test(workItemKey)) {
    throw new TypeError(`Invalid work-item metadata key: "${workItemKey}".`);
  }
  return `work-items/${workItemKey}.json`;
}

/** Formats and validates the canonical `runs/<runId>.json` path for a run identifier. */
export function runSnapshotPath(runId: string): string {
  if (!runIdRegex.test(runId) || runId === 'schema') {
    throw new TypeError(`Invalid run snapshot id: "${runId}".`);
  }
  return `runs/${runId}.json`;
}

/** Returns the committed JSON Schema path (`work-items/schema.json` or `runs/schema.json`) for `namespace`. */
export function branchMetadataSchemaPath(
  namespace: 'work-items' | 'runs',
): (typeof branchMetadataSchemaPaths)[number] {
  return namespace === 'work-items' ? WORK_ITEM_METADATA_SCHEMA_PATH : RUN_METADATA_SCHEMA_PATH;
}

/** Type guard returning `true` when `path` is one of the reserved metadata JSON Schema paths. */
export function isBranchMetadataSchemaPath(
  path: string,
): path is (typeof branchMetadataSchemaPaths)[number] {
  return branchMetadataSchemaPaths.includes(path as (typeof branchMetadataSchemaPaths)[number]);
}

/** Validates that `path` is a safe, canonical record path inside `namespace`, throwing `TypeError` otherwise. */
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

/** Builds and schema-checks a canonical v2 `manifest.json` object for a repository's artifact branch. */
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

/** Parses and validates `rawText` as an expected v1/v2 `ArtifactManifest`, returning `null` on mismatch. */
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
