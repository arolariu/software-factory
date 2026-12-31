import Type, { type Static } from 'typebox';
import { id, nullable, strictObject } from '../../core/schemas.js';
import { maxLanguageBytes, maxPackStorageBytes, maxSourceBytes } from './limits.js';
import { formatId } from './manifest.js';

const range = (minimum: number, maximum: number) => ({ minimum, maximum });
export const informationLimits = {
  perChannel: range(1, 64), graphSeeds: range(1, 8), graphFanOut: range(1, 8),
  weight: range(0.01, 100), constant: range(1, 1000), limit: range(1, 20), corroborationRank: range(1, 8),
  scoreMaximum: 1, observations: 256, graphHops: 1, passageBytes: 4096, maxSourceBytes,
  maxPackStorageBytes, maxLanguageBytes,
} as const;

const formats = nullable(Type.Array(formatId, { minItems: 1, maxItems: 64, uniqueItems: true }));
const retrieval = strictObject({
  exact: Type.Boolean(), lexical: Type.Boolean(), semantic: Type.Boolean(), graph: Type.Boolean(),
  perChannel: Type.Integer(informationLimits.perChannel), graphSeeds: Type.Integer(informationLimits.graphSeeds),
  graphFanOut: Type.Integer(informationLimits.graphFanOut),
});
const weight = Type.Union([Type.Literal(0), Type.Number(informationLimits.weight)]);
const weights = strictObject({ exact: weight, lexical: weight, semantic: weight });
const ranking = strictObject({
  constant: Type.Integer(informationLimits.constant), limit: Type.Integer(informationLimits.limit),
  threshold: Type.Number({ minimum: 0, maximum: informationLimits.scoreMaximum }),
  corroboration: Type.Number({ minimum: 0, maximum: informationLimits.scoreMaximum }),
  corroborationRank: Type.Integer(informationLimits.corroborationRank),
});
export const informationSettings = strictObject({
  formats, model: formatId, retrieval, ranking: strictObject({ ...ranking.properties, weights }),
});
const sparse = { additionalProperties: false, minProperties: 1 };
export const informationOverride = strictObject({
  formats: Type.Optional(formats), model: Type.Optional(formatId),
  retrieval: Type.Optional(Type.Partial(retrieval, sparse)),
  ranking: Type.Optional(Type.Partial(strictObject({ ...ranking.properties, weights: Type.Partial(weights, sparse) }), sparse)),
});
export type InformationSettingsDto = Static<typeof informationSettings>;
export type InformationOverrideDto = Static<typeof informationOverride>;

const version = Type.Literal(1);
const revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const digest = Type.String({ pattern: '^[a-f0-9]{64}$' });
const rangeSchema = strictObject({ minimum: Type.Number(), maximum: Type.Number() });
const pack = { id: formatId, label: Type.String({ minLength: 1, maxLength: 128 }),
  version: Type.Integer({ minimum: 1 }), bytes: Type.Integer({ minimum: 0, maximum: maxPackStorageBytes }) };
const catalog = strictObject({
  release: informationSettings,
  formats: Type.Array(strictObject({ ...pack, suffixes: Type.Array(Type.String(), { maxItems: 64 }) }), { maxItems: 64 }),
  models: Type.Array(strictObject({ ...pack, ready: Type.Boolean(), maxTokens: Type.Integer({ minimum: 1 }),
    dimensions: Type.Integer({ minimum: 1 }), minimumThreshold: Type.Number(), minimumCorroboration: Type.Number() }),
  { maxItems: 64 }),
  limits: strictObject({
    perChannel: rangeSchema, graphSeeds: rangeSchema, graphFanOut: rangeSchema, weight: rangeSchema, constant: rangeSchema,
    limit: rangeSchema, corroborationRank: rangeSchema, scoreMaximum: Type.Number(), observations: Type.Integer(),
    graphHops: Type.Integer(), passageBytes: Type.Integer(), maxSourceBytes: Type.Integer(),
    maxPackStorageBytes: Type.Integer(), maxLanguageBytes: Type.Integer(),
  }),
});
export const informationDefaults = strictObject({ version, revision, settings: informationSettings, catalog });
export const informationConfiguration = strictObject({
  version, connectionId: id, generation: Type.Integer({ minimum: 1 }), binding: digest,
  revision, defaultsRevision: revision, defaults: informationSettings, override: informationOverride,
  effective: informationSettings, catalog,
});
export const informationProposal = strictObject({ version, expectedRevision: revision, settings: informationSettings });
export const informationImpact = strictObject({
  version, digest, affected: Type.Array(strictObject({ connectionId: id, rebuild: Type.Boolean() })),
});
export const saveInformationDefaults = strictObject({
  ...informationProposal.properties, requestId: id, previewDigest: digest,
});
export const saveInformationConfiguration = strictObject({
  version, requestId: id, expectedRevision: revision, defaultsRevision: revision, binding: digest, override: informationOverride,
});
export type InformationDefaultsDto = Static<typeof informationDefaults>;
export type InformationConfigurationDto = Static<typeof informationConfiguration>;
export type InformationProposalDto = Static<typeof informationProposal>;
export type InformationImpactDto = Static<typeof informationImpact>;
export type SaveInformationDefaultsDto = Static<typeof saveInformationDefaults>;
export type SaveInformationConfigurationDto = Static<typeof saveInformationConfiguration>;
