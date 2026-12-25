import { expect, it } from 'vitest';
import { repositoryLabel } from './repository-label.js';

it.each([
  ['https://github.com/contoso/catalog-api', 'catalog-api', 'contoso/catalog-api'],
  ['https://ghe.contoso.example/platform/catalog-api', 'catalog-api', 'platform/catalog-api'],
  ['https://dev.azure.com/org/project/_git/web', 'web', 'project/web'],
  ['https://dev.azure.com/org/One%20Project/_git/Repo%20Name', 'Repo Name', 'One Project/Repo Name'],
  ['https://example.com/catalog-api', 'catalog-api', 'catalog-api'],
  ['https://dev.azure.com/org/proj%zz/_git/web', 'web', 'web'],
  // Classic Git: the address is a portal page.
  ['/issues?repo=r1', 'catalog-api', 'catalog-api'],
  ['not a URL', 'catalog-api', 'catalog-api'],
] as const)('labels %s', (repositoryUrl, name, label) => {
  expect(repositoryLabel({ name, repositoryUrl })).toBe(label);
});
