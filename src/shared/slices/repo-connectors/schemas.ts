import Type, { type Static } from 'typebox';
import { names, nullable, strictObject, urlSchema } from '../../core/schemas.js';
import { IDENTITY_PROVIDERS } from '../identity/constants.js';
import {
  AZURE_DEVOPS_HOSTNAME,
  CONNECTOR_KINDS,
  ENTRA_TENANT_UUID_PATTERN,
  GITHUB_CLIENT_ID_PATTERN,
  GITHUB_DOTCOM_HOST,
  GITHUB_HOSTNAME_PATTERN,
  HOSTED_CONNECTOR_KINDS,
} from './constants.js';

const nonempty = Type.String({ minLength: 1, pattern: '\\S' });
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

export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];
export type ProfileInput = Static<typeof ProfileInputSchema>;
export type RepositoryUrlInspection = Static<typeof RepositoryUrlInspectionSchema>;
