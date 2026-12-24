import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { ProfileInputSchema, RepositoryUrlInspectionSchema } from './schemas.js';
import { inspectRepositoryUrl } from './url-parser.js';

const github = {
  kind: 'github',
  label: 'GitHub',
  hostname: 'github.com',
  clientId: 'Iv1.example',
  tenantId: null,
  expectedGeneration: null,
};
const azureDevOps = {
  kind: 'azure_devops',
  label: 'Azure DevOps',
  hostname: 'dev.azure.com',
  clientId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  expectedGeneration: 1,
};

describe('connector profile input', () => {
  it('accepts public registrations and generation-checked updates', () => {
    for (const profile of [
      github,
      { ...github, expectedGeneration: 2 },
      { ...github, kind: 'github_enterprise' },
      { ...github, kind: 'github_enterprise', hostname: 'example.ghe.com' },
      azureDevOps,
    ]) {
      expect(Value.Check(ProfileInputSchema, profile)).toBe(true);
    }
  });

  it.each(['clientSecret', 'secret', 'certificate', 'privateKey', 'token', 'grantId', 'extra'])(
    'rejects secret-bearing and unsupported properties (%s)',
    (property) => {
      expect(Value.Check(ProfileInputSchema, { ...github, [property]: true })).toBe(false);
    },
  );

  it('rejects invalid registration kinds, hosts, tenants and generations', () => {
    for (const profile of [
      { ...github, kind: 'ghes' },
      { ...github, hostname: 'example.ghe.com' },
      { ...github, kind: 'github_enterprise', hostname: 'nested.example.ghe.com' },
      { ...github, hostname: 'github.com:443' },
      { ...github, clientId: '' },
      { ...github, label: '   ' },
      { ...github, tenantId: azureDevOps.tenantId },
      { ...github, expectedGeneration: 0 },
      { ...github, expectedGeneration: 1.5 },
      { ...github, expectedGeneration: '1' },
      { ...azureDevOps, hostname: 'example.visualstudio.com' },
      { ...azureDevOps, tenantId: null },
      { ...azureDevOps, tenantId: 'common' },
      { ...azureDevOps, clientId: 'not-a-client-uuid' },
    ]) {
      expect(Value.Check(ProfileInputSchema, profile)).toBe(false);
    }
    const { expectedGeneration: _generation, ...missingGeneration } = github;
    expect(Value.Check(ProfileInputSchema, missingGeneration)).toBe(false);
  });
});

describe('repository URL inspection schema', () => {
  it('validates provider-native inspection results without a selected profile', () => {
    for (const url of [
      'https://github.com/team/repository',
      'https://example.ghe.com/team/repository',
      'https://dev.azure.com/example/Project%20One/_git/Repository',
    ]) {
      expect(Value.Check(RepositoryUrlInspectionSchema, inspectRepositoryUrl(url))).toBe(true);
    }
  });

  it('rejects additional authority fields and invalid inspection shapes', () => {
    const inspection = {
      canonicalUrl: 'https://github.com/team/repository',
      provider: 'github',
      host: 'github.com',
      scope: 'team',
      project: null,
      name: 'repository',
      candidateKinds: ['github', 'github_enterprise'],
    };
    for (const invalid of [
      { ...inspection, profileId: 'profile-1' },
      { ...inspection, token: true },
      { ...inspection, provider: 'ghes' },
      { ...inspection, name: '' },
      { ...inspection, candidateKinds: [] },
      { ...inspection, candidateKinds: ['github', 'github'] },
      { ...inspection, candidateKinds: ['ghes'] },
      { ...inspection, project: 1 },
    ]) {
      expect(Value.Check(RepositoryUrlInspectionSchema, invalid)).toBe(false);
    }
  });
});
