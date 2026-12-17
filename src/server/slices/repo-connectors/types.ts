import type { ProfileInput } from '../../../shared/slices/repo-connectors/schemas.js';
import type { GrantBinding, Registration } from '../identity/types.js';

export type ConnectorProfile = Omit<ProfileInput, 'expectedGeneration'> & {
  id: string;
  generation: number;
};

export type AuthorizationBinding = GrantBinding & {
  connectionId: string;
  connectionGeneration: number;
  profileId: string;
  repositoryId: string;
};

export type ConnectorRegistration = Pick<
  Registration, 'binding' | 'clientId' | 'hostId' | 'issuer' | 'provider' | 'purpose' | 'flow'
>;

export interface ConnectionMetadata {
  projectId: string | null;
  areaPath: string | null;
  defaultWorkItemType: string | null;
}

export interface BindConnectionInput {
  connectionId: string;
  connectionGeneration: number;
  profileId: string;
  profileGeneration: number;
  metadata?: ConnectionMetadata;
}
