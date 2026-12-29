import Type, { type Static } from 'typebox';
import { id, names, nullable, reasonCodeSchema, strictObject, urlSchema } from '../../core/schemas.js';
import { IDENTITY_PROVIDERS } from '../identity/constants.js';
import {
  AZURE_DEVOPS_HOSTNAME,
  ENTRA_TENANT_UUID_PATTERN,
  GITHUB_CLIENT_ID_PATTERN,
  GITHUB_DOTCOM_HOST,
  GITHUB_HOSTNAME_PATTERN,
  HOSTED_CONNECTOR_KINDS,
} from './constants.js';

const nonempty = Type.String({ minLength: 1, pattern: '\\S' });
export const VerifiedSource = strictObject({
  branch: Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\s\\x00-\\x1f\\x7f]+$' }),
  sha: Type.String({ pattern: '^[a-f0-9]{40}$' }),
  verifiedAt: Type.Integer({ minimum: 0, maximum: 8_640_000_000_000_000 }),
});
export type VerifiedSourceDto = Static<typeof VerifiedSource>;

const uuid = Type.String({ pattern: ENTRA_TENANT_UUID_PATTERN });
const githubClientId = Type.String({ pattern: GITHUB_CLIENT_ID_PATTERN.source });
const profileProperties = {
  label: nonempty,
  expectedGeneration: nullable(Type.Integer({ minimum: 1 })),
};

export const ProfileInputSchema = Type.Union([
  strictObject({
    ...profileProperties,
    kind: Type.Literal('github'),
    hostname: Type.Literal(GITHUB_DOTCOM_HOST),
    clientId: githubClientId,
    tenantId: Type.Null(),
  }),
  strictObject({
    ...profileProperties,
    kind: Type.Literal('github_enterprise'),
    hostname: Type.String({ pattern: GITHUB_HOSTNAME_PATTERN.source }),
    clientId: githubClientId,
    tenantId: Type.Null(),
  }),
  strictObject({
    ...profileProperties,
    kind: Type.Literal('azure_devops'),
    hostname: Type.Literal(AZURE_DEVOPS_HOSTNAME),
    clientId: uuid,
    tenantId: uuid,
  }),
]);

export const RepositoryUrlInspectionSchema = strictObject({
  canonicalUrl: urlSchema,
  provider: names(...IDENTITY_PROVIDERS),
  host: nonempty,
  scope: nonempty,
  project: nullable(nonempty),
  name: nonempty,
  candidateKinds: Type.Array(names(...HOSTED_CONNECTOR_KINDS), { minItems: 1, uniqueItems: true }),
});

export const LinkedAuthorizationInputSchema = strictObject({
  profileId: id,
  purpose: Type.Union([Type.Literal('repository'), Type.Literal('copilot')]),
  connectionId: Type.Optional(id),
});

const LinkedFlowSchema = Type.Union([
  strictObject({
    state: Type.Literal('pending'), flowId: id, verificationUrl: urlSchema,
    userCode: Type.String({ pattern: '^[A-Z0-9-]{4,32}$' }),
    expiresAt: Type.Integer({ minimum: 1 }),
  }),
  strictObject({ state: Type.Literal('authorized'), flowId: id, grantId: id }),
  strictObject({ state: Type.Literal('failed'), flowId: id, reasonCode: reasonCodeSchema }),
]);

export type LinkedAuthorizationInput = Static<typeof LinkedAuthorizationInputSchema>;
export type LinkedFlowDto = Static<typeof LinkedFlowSchema>;
export type ProfileInput = Static<typeof ProfileInputSchema>;
export type RepositoryUrlInspection = Static<typeof RepositoryUrlInspectionSchema>;
