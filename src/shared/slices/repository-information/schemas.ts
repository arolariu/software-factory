import Type from 'typebox';
import { id, names, nullable, strictObject } from '../../core/schemas.js';
import { informationManifest, informationOid, informationSource } from './manifest.js';

export const informationCommand = strictObject({
  requestId: id,
  action: names('index', 'reindex', 'adopt'),
  expectedSource: informationSource,
  expectedHead: nullable(informationOid),
});

export const informationStatus = strictObject({
  state: names('not_indexed', 'current', 'stale', 'blocked', 'empty'),
  source: nullable(informationSource),
  head: nullable(informationOid),
  audit: nullable(Type.Pick(informationManifest, ['lastIndexedAt', 'lastIndexedBy', 'source'])),
  counts: nullable(informationManifest.properties.indexMetadata.properties.counts),
  phase: names('idle', 'reading', 'extracting', 'embedding', 'verifying', 'publishing', 'reconciling'),
  operationId: nullable(id),
  reason: nullable(names(
    'ACCESS_DENIED', 'ADOPTION_REQUIRED', 'INCOMPATIBLE', 'FOREIGN_BRANCH', 'BRANCH_DELETED',
    'MODEL_UNAVAILABLE', 'SOURCE_CHANGED', 'HEAD_CHANGED', 'LIMIT_EXCEEDED', 'UNVERIFIED',
    'CANCELLED', 'TIMEOUT', 'FAILED',
  )),
});
