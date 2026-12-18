import { describe, expect, it } from 'vitest';
import { inspectRepositoryUrl } from './url-parser.js';

describe('repository URL inspection', () => {
  it('keeps GitHub.com authorization ambiguous and normalizes clone URLs', () => {
    expect(inspectRepositoryUrl('https://GITHUB.COM/Example/repository.git/')).toEqual({
      canonicalUrl: 'https://github.com/Example/repository',
      provider: 'github',
      host: 'github.com',
      scope: 'Example',
      project: null,
      name: 'repository',
      candidateKinds: ['github', 'github_enterprise'],
    });
  });

  it('identifies a single-label GHE cloud host without authorizing it', () => {
    expect(inspectRepositoryUrl('https://example.ghe.com/team/repository')).toEqual({
      canonicalUrl: 'https://example.ghe.com/team/repository',
      provider: 'github',
      host: 'example.ghe.com',
      scope: 'team',
      project: null,
      name: 'repository',
      candidateKinds: ['github_enterprise'],
    });
  });

  it.each([
    'https://example.visualstudio.com/Project%20One/_git/Repository%20One',
    'https://example.visualstudio.com/DefaultCollection/Project%20One/_git/Repository%20One/',
  ])('normalizes legacy aliases without selecting a profile (%s)', (url) => {
    const alias = inspectRepositoryUrl(url);
    const canonical = inspectRepositoryUrl(
      'https://dev.azure.com/example/Project%20One/_git/Repository%20One',
    );
    expect(alias).toEqual({
      canonicalUrl: 'https://dev.azure.com/example/Project%20One/_git/Repository%20One',
      provider: 'azure_devops',
      host: 'dev.azure.com',
      scope: 'example',
      project: 'Project One',
      name: 'Repository One',
      candidateKinds: ['azure_devops'],
    });
    expect(alias).toEqual(canonical);
    expect(alias).not.toHaveProperty('profileId');
  });

  it('decodes supported Azure DevOps names once and emits canonical escaping', () => {
    expect(
      inspectRepositoryUrl('https://dev.azure.com/example/Proj%c3%a9ct/_git/Repo%20One'),
    ).toEqual({
      canonicalUrl: 'https://dev.azure.com/example/Proj%C3%A9ct/_git/Repo%20One',
      provider: 'azure_devops',
      host: 'dev.azure.com',
      scope: 'example',
      project: 'Proj\u00e9ct',
      name: 'Repo One',
      candidateKinds: ['azure_devops'],
    });
  });

  it('accepts a 4096-character URL and rejects a 4097-character input', () => {
    const url = `https://github.com/team/${'a'.repeat(4072)}`;
    expect(inspectRepositoryUrl(url).canonicalUrl).toBe(url);
    expect(() => inspectRepositoryUrl(`${url}a`)).toThrow('Invalid repository URL');
  });

  it('rejects names whose canonical encoding exceeds the URL limit', () => {
    const url = `https://dev.azure.com/example/${'\u00e9'.repeat(700)}/_git/Repository`;
    expect(() => inspectRepositoryUrl(url)).toThrow('Invalid repository URL');
  });

  it.each([
    'not a URL',
    'http://github.com/team/repository',
    'ssh://github.com/team/repository',
    'https://user@github.com/team/repository',
    'https://user:password@github.com/team/repository',
    'https://@github.com/team/repository',
    'https://github.com:443/team/repository',
    'https://github.com:8443/team/repository',
    'https://github.com/team/repository?',
    'https://github.com/team/repository?tab=readme',
    'https://github.com/team/repository#',
    'https://github.com/team/repository#readme',
    'https://github.com/team\\repository',
    'https://github.com/team/\nrepository',
    ' https://github.com/team/repository',
    'https://github.com/team/repository ',
    'https://%67ithub.com/team/repository',
    'https://github.com./team/repository',
    'https://github.com.evil.example/team/repository',
    'https://github.example.com/team/repository',
    'https://nested.example.ghe.com/team/repository',
    'https://-example.ghe.com/team/repository',
    'https://example-.ghe.com/team/repository',
    'https://github.com/team/../repository',
    'https://github.com/./team/repository',
    'https://github.com/team/%2e%2e/repository',
    'https://github.com/team/repository%2fother',
    'https://github.com/team%5Cother/repository',
    'https://github.com/team/..git',
    'https://github.com/team/...git',
    'https://github.com//repository',
    'https://github.com/team/repository//',
    'https://github.com/team/repository/tree/main',
    'https://dev.azure.com/example/../Project/_git/Repository',
    'https://dev.azure.com/example/%2E/_git/Repository',
    'https://dev.azure.com/example/%2e%2E/_git/Repository',
    'https://dev.azure.com/example/Pro%2Fject/_git/Repository',
    'https://dev.azure.com/example/Project/_git/Repo%5csitory',
    'https://dev.azure.com/example/Project%2520One/_git/Repository',
    'https://dev.azure.com/example/Project/_git/Repo%252fother',
    'https://dev.azure.com/example/Project/_git/%252e%252e',
    'https://dev.azure.com/example/Project/_git/Repo%00sitory',
    'https://dev.azure.com/example/Project/_git/Repo%zz',
    'https://dev.azure.com/example/Project/_git/Repo%C3',
    'https://dev.azure.com/example/Project/_git/Repository?version=GBmain',
    'https://user@dev.azure.com/example/Project/_git/Repository',
    'https://dev.azure.com/example/_git/Repository',
    'https://dev.azure.com/example/Project/Repository',
    'https://dev.azure.com/example/Project/_git/',
    'https://dev.azure.com/example/Project/_git/Repository/extra',
    'https://example.visualstudio.com/DefaultCollection/../Project/_git/Repository',
    'https://example.visualstudio.com/DefaultCollection/%2e%2e/Project/_git/Repository',
    'https://example.visualstudio.com/OtherCollection/Project/_git/Repository',
    'https://example.visualstudio.com/_git/Repository',
    'https://example.visualstudio.com.evil.example/Project/_git/Repository',
    'https://example.com/tfs/Project/_git/Repository',
  ])('rejects encoded separators traversal and credentials (%s)', (url) => {
    expect(() => inspectRepositoryUrl(url)).toThrow('Invalid repository URL');
  });
});
