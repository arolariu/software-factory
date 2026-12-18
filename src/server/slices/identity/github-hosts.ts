import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../shared/core/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import {
  ADO_ORG_NAME_PATTERN,
  ADO_PROJECT_OR_REPO_PATTERN,
  AZURE_DEVOPS_API_ORIGIN,
  AZURE_DEVOPS_DEFAULT_SCOPE,
  AZURE_DEVOPS_HOST_ID,
  AZURE_DEVOPS_HOSTNAME,
  AZURE_DEVOPS_PROFILE_URL,
  ENTRA_TENANT_UUID_PATTERN,
  GITHUB_DEFAULT_SCOPE,
  GITHUB_CLIENT_ID_PATTERN,
  GITHUB_DOTCOM_API_ORIGIN,
  GITHUB_DOTCOM_HOST,
  GITHUB_HOSTNAME_PATTERN,
  GITHUB_NAME_PATTERN,
} from './constants.js';
import type {
  AuthorizationProvider,
  IdentityProvider,
  GitHubAuthorizationProfile,
  ProfileRegistration,
  Purpose,
  Registration,
  RepoTarget,
} from './types.js';

export type { IdentityProvider, Purpose, Registration, RepoTarget };

const nonempty = Type.String({ minLength: 1 });
const app = strictObject({
  id: nonempty,
  clientId: nonempty,
  secret: nonempty,
  scope: Type.Optional(nonempty),
});
const profile = strictObject({
  hostname: nonempty,
  label: nonempty,
  registrations: strictObject({
    portal: app,
    repository: Type.Optional(app),
    copilot: Type.Optional(app),
  }),
});
const entra = strictObject({
  tenantId: Type.String({ pattern: ENTRA_TENANT_UUID_PATTERN }),
  registration: app,
});
const config = strictObject({
  publicOrigin: nonempty,
  github: Type.Array(profile),
  azureDevOps: Type.Optional(entra),
});

type App = Omit<Static<typeof app>, 'secret'> & { secret?: string; flow?: 'device' };
type RegistrationOptions = Omit<Registration, keyof App | 'binding'>;

function githubOptions(hostId: string, purpose: Purpose, spec: App): RegistrationOptions {
  const apiOrigin = hostId === GITHUB_DOTCOM_HOST ? GITHUB_DOTCOM_API_ORIGIN : `https://api.${hostId}`;
  return {
    hostId, issuer: hostId, provider: 'github', purpose, apiOrigin,
    authorizeUrl: `https://${hostId}/login/oauth/authorize`,
    tokenUrl: `https://${hostId}/login/oauth/access_token`,
    profileUrl: `${apiOrigin}/user`,
    requestedScope: spec.scope ?? GITHUB_DEFAULT_SCOPE,
  };
}

function makeRegistration(spec: App, options: RegistrationOptions): Registration {
  const binding = sha256Hex(
    JSON.stringify([options, spec.id, spec.clientId, ...(spec.flow ? [spec.flow] : [])]),
  );
  return { ...spec, ...options, binding };
}

function validLinkedProfile(profile: GitHubAuthorizationProfile): boolean {
  return GITHUB_HOSTNAME_PATTERN.test(profile.hostname) &&
    GITHUB_CLIENT_ID_PATTERN.test(profile.clientId) &&
    Number.isSafeInteger(profile.generation) && profile.generation > 0;
}

/** Hosted OAuth configuration profile for a `github.com` or `<tenant>.ghe.com` GitHub host. */
export type GitHubHostProfile = Static<typeof profile>;

/** Public GitHub App device-flow configuration profile used by self-hosted management setup. */
export interface GitHubDeviceProfile {
  hostname: 'github.com';
  label: string;
  deviceClientId: string;
  copilotEnabled?: boolean;
}

/** Checks whether `value` is a syntactically safe GitHub owner or repository name segment. */
export const isGitHubName = (value: string): boolean => GITHUB_NAME_PATTERN.test(value);

/** Converts a URL-path {@link AuthorizationProvider} (`azure-devops`) into its SQLite/DTO {@link IdentityProvider} (`azure_devops`). */
export const storedProvider = (provider: AuthorizationProvider): IdentityProvider =>
  provider === 'github' ? 'github' : 'azure_devops';

/** Converts a stored {@link IdentityProvider} (`azure_devops`) into its URL-path {@link AuthorizationProvider} (`azure-devops`). */
export const apiProvider = (provider: IdentityProvider): AuthorizationProvider =>
  provider === 'github' ? 'github' : 'azure-devops';

/**
 * Constructs an immutable host and purpose registration registry enforcing distinct app registrations
 * per purpose (unless using a shared public device-flow GitHub App) and canonical HTTPS repository URLs.
 */
export function createRegistry(
  hosts: readonly (GitHubHostProfile | GitHubDeviceProfile)[],
  azureDevOps?: Static<typeof entra>,
  linkedProfiles: () => readonly GitHubAuthorizationProfile[] = () => [],
) {
  const entries = new Map<string, Registration>();
  const labels = new Map<string, string>();
  const appIds = new Set<string>();

  function add(
    spec: App,
    options: RegistrationOptions,
    shareDeviceApp = false,
  ): void {
    const appKey = JSON.stringify([options.issuer, spec.clientId]);
    if (appIds.has(appKey) && !shareDeviceApp) {
      throw new Error('Authorization purposes require distinct app registrations.');
    }
    appIds.add(appKey);
    entries.set(`${options.hostId}:${options.purpose}`, makeRegistration(spec, options));
  }

  function linkedRegistration(profile: GitHubAuthorizationProfile, purpose: 'repository' | 'copilot'): ProfileRegistration {
    const spec = { id: profile.clientId, clientId: profile.clientId, flow: 'device' as const };
    return {
      profileId: profile.id, profileGeneration: profile.generation, ownerId: profile.ownerId,
      registration: makeRegistration(spec, githubOptions(profile.hostname, purpose, spec)),
    };
  }

  for (const host of hosts) {
    const id = host.hostname;
    if (!GITHUB_HOSTNAME_PATTERN.test(id) || labels.has(id)) {
      throw new Error(
        'GitHub hosts must be distinct, explicitly configured github.com or tenant.ghe.com names.',
      );
    }
    labels.set(id, host.label);
    const shareDeviceApp = 'deviceClientId' in host;
    let registrations: Partial<Record<Purpose, App>>;
    if (shareDeviceApp) {
      const device = {
        id: host.deviceClientId,
        clientId: host.deviceClientId,
        flow: 'device' as const,
      };
      registrations = {
        portal: device,
        repository: device,
        ...(host.copilotEnabled && { copilot: device }),
      };
    } else {
      registrations = host.registrations;
    }
    for (const purpose of ['portal', 'repository', 'copilot'] as const) {
      const spec = registrations[purpose];
      if (!spec) continue;
      add(
        spec,
        githubOptions(id, purpose, spec),
        shareDeviceApp,
      );
    }
  }

  if (azureDevOps) {
    const hostId = AZURE_DEVOPS_HOST_ID;
    const issuer = `login.microsoftonline.com/${azureDevOps.tenantId.toLowerCase()}`;
    add(azureDevOps.registration, {
      hostId,
      issuer,
      provider: 'azure-devops',
      purpose: 'repository',
      apiOrigin: AZURE_DEVOPS_API_ORIGIN,
      authorizeUrl: `https://${issuer}/oauth2/v2.0/authorize`,
      tokenUrl: `https://${issuer}/oauth2/v2.0/token`,
      profileUrl: AZURE_DEVOPS_PROFILE_URL,
      requestedScope: AZURE_DEVOPS_DEFAULT_SCOPE,
    });
  }

  return {
    githubHosts: () => [...labels].map(([hostname, label]) => ({ id: hostname, hostname, label })),
    registration(hostId: string, purpose: Purpose): Registration {
      const entry = entries.get(`${hostId}:${purpose}`);
      if (!entry) throw new ApiFailure('INVALID_REQUEST');
      return entry;
    },
    bound(hostId: string, purpose: Purpose, binding: string): Registration | undefined {
      const entry = entries.get(`${hostId}:${purpose}`);
      if (entry?.binding === binding) return entry;
      if (purpose === 'portal') return undefined;
      return linkedProfiles()
        .filter((profile) => profile.hostname === hostId && validLinkedProfile(profile))
        .map((profile) => linkedRegistration(profile, purpose).registration)
        .find((registration) => registration.binding === binding);
    },
    profile(requester: Requester, profileId: string, purpose: 'repository' | 'copilot'): ProfileRegistration {
      const profile = linkedProfiles().find((item) => item.id === profileId && item.ownerId === requester.id);
      if (!profile) throw new ApiFailure('NOT_FOUND');
      if (!validLinkedProfile(profile)) throw new ApiFailure('INVALID_REQUEST');
      return linkedRegistration(profile, purpose);
    },
    repository(raw: string, provider: AuthorizationProvider): { hostId: string; target: RepoTarget } {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        url.search ||
        url.hash ||
        raw.includes('\\')
      ) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const host = url.hostname;
      const hostId = provider === 'github' ? host : AZURE_DEVOPS_HOST_ID;
      const parts = url.pathname.replace(/\/$/, '').split('/').slice(1);
      if (
        !entries.has(`${hostId}:repository`) &&
        !linkedProfiles().some((profile) => profile.hostname === host && validLinkedProfile(profile))
      ) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (provider === 'github') {
        const [scope, name] = parts;
        if (parts.length !== 2 || !scope || !name || !isGitHubName(scope) || !isGitHubName(name)) {
          throw new ApiFailure('INVALID_REQUEST');
        }
        return { hostId, target: { host, scope, project: null, name } };
      }
      const [scope, encodedProject, marker, encodedName] = parts;
      if (
        host !== AZURE_DEVOPS_HOSTNAME ||
        parts.length !== 4 ||
        marker !== '_git' ||
        !scope ||
        !ADO_ORG_NAME_PATTERN.test(scope) ||
        !encodedProject ||
        !encodedName
      ) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      try {
        const project = decodeURIComponent(encodedProject);
        const name = decodeURIComponent(encodedName);
        if (
          !ADO_PROJECT_OR_REPO_PATTERN.test(project) ||
          !ADO_PROJECT_OR_REPO_PATTERN.test(name) ||
          project === '.' ||
          name === '.'
        ) {
          throw new Error('Unsupported repository path');
        }
        return { hostId, target: { host, scope, project, name } };
      } catch {
        throw new ApiFailure('INVALID_REQUEST');
      }
    },
  };
}

/** Parses and validates static JSON identity configuration, requiring a canonical `https:` `publicOrigin`. */
export function parseIdentityConfig(input: unknown) {
  if (!Value.Check(config, input)) throw new Error('Invalid identity configuration.');
  let origin: URL;
  try {
    origin = new URL(input.publicOrigin);
  } catch {
    throw new Error('Invalid public HTTPS origin.');
  }
  if (origin.protocol !== 'https:' || origin.origin !== input.publicOrigin) {
    throw new Error('Invalid public HTTPS origin.');
  }
  return { origin: origin.origin, registry: createRegistry(input.github, input.azureDevOps) };
}

/** Host and purpose registration registry returned by {@link createRegistry}. */
export type Registry = ReturnType<typeof createRegistry>;
