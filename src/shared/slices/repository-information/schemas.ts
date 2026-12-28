import Type, { type Static } from 'typebox';
import { id, names, nullable, strictObject } from '../../core/schemas.js';
import { informationManifest, informationOid, informationSource } from './manifest.js';

export const informationCommand = strictObject({
  generation: Type.Integer({ minimum: 1 }),
  requestId: id,
  action: names('index', 'reindex', 'adopt'),
  expectedSource: informationSource,
  expectedHead: nullable(informationOid),
});

export const informationStatus = strictObject({
  generation: Type.Integer({ minimum: 1 }),
  state: names('not_indexed', 'current', 'stale', 'blocked', 'empty'),
  source: nullable(informationSource),
  head: nullable(informationOid),
  audit: nullable(Type.Pick(informationManifest, ['lastIndexedAt', 'lastIndexedBy', 'source'])),
  counts: nullable(informationManifest.properties.indexMetadata.properties.counts),
  phase: names('idle', 'reading', 'extracting', 'verifying', 'publishing', 'reconciling'),
  operationId: nullable(id),
  done: Type.Integer({ minimum: 0 }),
  total: Type.Integer({ minimum: 0 }),
  limit: Type.Optional(strictObject({
    resource: names('Ignore files', 'Source files', 'Source entries', 'Declarations', 'Section records',
      'Index shards', 'Index shard', 'Index'),
    unit: names('bytes', 'items'),
    actual: Type.Integer({ minimum: 0 }),
    maximum: Type.Integer({ minimum: 1 }),
  })),
  reason: nullable(names(
    'ACCESS_DENIED', 'ADOPTION_REQUIRED', 'INCOMPATIBLE', 'FOREIGN_BRANCH', 'BRANCH_DELETED',
    'SOURCE_CHANGED', 'HEAD_CHANGED', 'LIMIT_EXCEEDED', 'UNVERIFIED',
    'CANCELLED', 'TIMEOUT', 'FAILED', 'BRANCH_OCCUPIED', 'PUSH_REFUSED', 'CACHE_UNAVAILABLE',
  )),
});

export type InformationStatusDto = Static<typeof informationStatus>;
export type InformationCommandDto = Static<typeof informationCommand>;
