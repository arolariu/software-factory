import Type, { type Static } from 'typebox';
import { id, names, nullable, strictObject } from '../../core/schemas.js';
import { maxPackStorageBytes, maxSourceBytes } from './limits.js';
import { formatId, informationManifest, informationOid, informationSource, referenceCoverage } from './manifest.js';

const fingerprint = Type.String({ pattern: '^[a-f0-9]{64}$' });
const packText = Type.String({ minLength: 1, maxLength: 128 });
const packCost = Type.Integer({ minimum: 0, maximum: maxPackStorageBytes });
export const packPlan = strictObject({
  digest: fingerprint,
  redirectHosts: Type.Optional(Type.Array(packText, { maxItems: 8, uniqueItems: true })),
  packs: Type.Array(strictObject({ id, label: packText, version: Type.Integer({ minimum: 1 }) }), { maxItems: 64 }),
  files: Type.Array(strictObject({
    packIds: Type.Array(id, { minItems: 1, maxItems: 64, uniqueItems: true }),
    name: packText,
    source: packText,
    host: packText,
    revision: packText,
    license: packText,
    bytes: Type.Integer({ minimum: 1, maximum: maxPackStorageBytes }),
    installed: Type.Boolean(),
  }), { maxItems: 128 }),
  missingBytes: packCost,
  storageBytes: packCost,
});
export type PackPlanDto = Static<typeof packPlan>;

const position = Type.Integer({ minimum: 0, maximum: 99_999 });
const offset = Type.Integer({ minimum: 0, maximum: 99_900, multipleOf: 100 });
export const informationPage = strictObject({ fingerprint, offset });
export const informationDiscovery = strictObject({
  generation: Type.Integer({ minimum: 1 }),
  source: informationSource,
  head: nullable(informationOid),
  fingerprint,
  nextOffset: nullable(offset),
  skipped: Type.Integer({ minimum: 0, maximum: 100_000 }),
  detected: Type.Optional(Type.Array(strictObject({
    format: formatId, files: Type.Integer({ minimum: 1, maximum: 100_000 }),
  }), { maxItems: 64 })),
  oversized: Type.Optional(strictObject({
    count: Type.Integer({ minimum: 1, maximum: 100_000 }),
    largestBytes: Type.Integer({ minimum: maxSourceBytes + 1 }),
    maximumBytes: Type.Literal(maxSourceBytes),
  })),
  groups: Type.Array(strictObject({
    position,
    directory: Type.String({ minLength: 1, maxLength: 1024 }),
    format: formatId,
    label: packText,
    requiresPack: Type.Boolean(),
    files: Type.Integer({ minimum: 1, maximum: 100_000 }),
    bytes: Type.Integer({ minimum: 0, maximum: 100_000 * maxSourceBytes }),
    approved: Type.Boolean(),
  }), { maxItems: 100 }),
});

export const informationSelection = strictObject({
  action: names('index', 'reindex', 'adopt'),
  discovery: fingerprint,
  selected: Type.Array(position, { minItems: 1, maxItems: 5000, uniqueItems: true }),
});
export type InformationSelectionDto = Static<typeof informationSelection>;
export const informationCommand = strictObject({
  ...informationSelection.properties,
  generation: Type.Integer({ minimum: 1 }),
  requestId: id,
  expectedSource: informationSource,
  expectedHead: nullable(informationOid),
  planDigest: Type.Optional(fingerprint),
});

const packProblems = ['PACK_REVIEW_CHANGED', 'PACK_MISSING', 'PACK_BUSY', 'PACK_FULL', 'INVALID_PACK',
  'PACK_DOWNLOAD_FAILED', 'PACK_STORAGE_FAILED', 'PACK_TIMEOUT'] as const;

const version = Type.Literal(1);
export const packStorage = strictObject({
  version, storageBytes: Type.Integer({ minimum: 0 }), languageBytes: Type.Integer({ minimum: 0 }),
  maxStorageBytes: packCost, maxLanguageBytes: packCost,
  packs: Type.Array(strictObject({
    id, state: names('missing', 'partial', 'installed', 'invalid'), busy: Type.Boolean(),
    installedBytes: Type.Integer({ minimum: 0 }), affected: Type.Array(id),
  }), { maxItems: 64 }),
});
export const packSelection = strictObject({ version, packId: id, action: names('download', 'remove') });
export const packReview = strictObject({
  ...packSelection.properties, digest: fingerprint, plan: packPlan, affected: Type.Array(id),
  sharedWith: Type.Array(id, { maxItems: 64 }), expiresAt: Type.Integer({ minimum: 0 }),
});
export const packCommand = strictObject({ version, digest: fingerprint, requestId: id });
export const packProgress = strictObject({
  version, requestId: id, state: names('downloading', 'removing', 'confirmed'),
  done: Type.Integer({ minimum: 0, maximum: 128 }), total: Type.Integer({ minimum: 0, maximum: 128 }),
});
export const packProblem = strictObject({ reason: names(...packProblems, 'CANCELLED') });
export type PackStorageDto = Static<typeof packStorage>;
export type PackSelectionDto = Static<typeof packSelection>;
export type PackReviewDto = Static<typeof packReview>;
export type PackCommandDto = Static<typeof packCommand>;
export type PackProgressDto = Static<typeof packProgress>;
export type PackProblemDto = Static<typeof packProblem>;

export const informationStatus = strictObject({
  generation: Type.Integer({ minimum: 1 }),
  state: names('not_indexed', 'current', 'stale', 'blocked', 'empty'),
  source: nullable(informationSource),
  head: nullable(informationOid),
  audit: nullable(Type.Pick(informationManifest, ['lastIndexedAt', 'lastIndexedBy', 'source'])),
  counts: nullable(strictObject({
    ...informationManifest.properties.indexMetadata.properties.counts.properties, coverage: Type.Optional(referenceCoverage),
    vectors: Type.Optional(informationManifest.properties.indexMetadata.properties.counts.properties.vectors),
  })),
  phase: names('idle', 'downloading', 'reading', 'extracting', 'embedding', 'verifying', 'publishing', 'reconciling'),
  operationId: nullable(id),
  done: Type.Integer({ minimum: 0 }),
  total: Type.Integer({ minimum: 0 }),
  limit: Type.Optional(strictObject({
    resource: names('Ignore files', 'Source files', 'Source entries', 'Declarations', 'Section records',
      'Index shards', 'Index shard', 'Index', 'References', 'Syntax depth', 'Syntax matches', 'Lexical terms',
      'Declaration signature', 'Declaration title'),
    unit: names('bytes', 'items', 'tokens'),
    actual: Type.Integer({ minimum: 0 }),
    maximum: Type.Integer({ minimum: 1 }),
  })),
  reason: nullable(names(
    'ACCESS_DENIED', 'ADOPTION_REQUIRED', 'INCOMPATIBLE', 'FOREIGN_BRANCH', 'BRANCH_DELETED',
    'SOURCE_CHANGED', 'HEAD_CHANGED', 'LIMIT_EXCEEDED', 'UNVERIFIED',
    'CANCELLED', 'TIMEOUT', 'FAILED', 'BRANCH_OCCUPIED', 'PUSH_REFUSED', 'CACHE_UNAVAILABLE', 'MODEL_UNAVAILABLE',
    ...packProblems,
  )),
});

export const informationDiscoveryProblem = strictObject({
  reason: names('LIMIT_EXCEEDED', 'CACHE_UNAVAILABLE', 'FAILED', 'TIMEOUT', ...packProblems),
  limit: informationStatus.properties.limit,
});
export type InformationDiscoveryProblemDto = Static<typeof informationDiscoveryProblem>;
export type InformationStatusDto = Static<typeof informationStatus>;
export type InformationCommandDto = Static<typeof informationCommand>;
export type InformationDiscoveryDto = Static<typeof informationDiscovery>;
export type InformationPageDto = Static<typeof informationPage>;
