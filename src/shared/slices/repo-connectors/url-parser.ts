import { MAX_URL_LENGTH } from '../../core/constants.js';
import {
  ADO_ORG_NAME_PATTERN,
  ADO_PROJECT_OR_REPO_PATTERN,
  AZURE_DEVOPS_HOSTNAME,
  AZURE_DEVOPS_LEGACY_HOSTNAME_PATTERN,
  GITHUB_DOTCOM_HOST,
  GITHUB_HOSTNAME_PATTERN,
  GITHUB_NAME_PATTERN,
} from './constants.js';
import type { RepositoryUrlInspection } from './schemas.js';

function invalidUrl(): never {
  throw new Error('Invalid repository URL.');
}

function decodeSegment(encoded: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch (error) {
    if (error instanceof URIError) return invalidUrl();
    throw error;
  }
  if (!decoded || decoded === '.' || decoded === '..' || /[/\\%\u0000-\u001f\u007f]/.test(decoded)) {
    return invalidUrl();
  }
  return decoded;
}

export function inspectRepositoryUrl(raw: string): RepositoryUrlInspection {
  if (raw.length > MAX_URL_LENGTH || /[\\\s?#\u0000-\u001f\u007f]/u.test(raw)) {
    return invalidUrl();
  }
  // Inspect the raw authority and segments before WHATWG URL normalization can hide unsafe input.
  const match = /^https:\/\/([^/]+)(\/.*)$/i.exec(raw);
  if (!match) return invalidUrl();
  const host = match[1]!.toLowerCase();
  const parts = match[2]!.replace(/\/$/, '').slice(1).split('/').map(decodeSegment);

  if (GITHUB_HOSTNAME_PATTERN.test(host)) {
    const [scope, cloneName] = parts;
    const name = cloneName?.replace(/\.git$/, '');
    if (
      parts.length !== 2 ||
      !scope ||
      !name ||
      !GITHUB_NAME_PATTERN.test(scope) ||
      !GITHUB_NAME_PATTERN.test(name) ||
      name === '.' ||
      name === '..'
    ) {
      return invalidUrl();
    }
    return {
      canonicalUrl: `https://${host}/${scope}/${name}`,
      provider: 'github',
      host,
      scope,
      project: null,
      name,
      candidateKinds: host === GITHUB_DOTCOM_HOST
        ? ['github', 'github_enterprise']
        : ['github_enterprise'],
    };
  }

  const legacyOrg = AZURE_DEVOPS_LEGACY_HOSTNAME_PATTERN.exec(host)?.[1];
  const legacyPath = parts.length === 4 && parts[0]?.toLowerCase() === 'defaultcollection'
    ? parts.slice(1)
    : parts;
  const target = legacyOrg ? [legacyOrg, ...legacyPath] : parts;
  const [scope, project, marker, name] = target;
  if (
    (host !== AZURE_DEVOPS_HOSTNAME && !legacyOrg) ||
    target.length !== 4 ||
    marker !== '_git' ||
    !scope ||
    !ADO_ORG_NAME_PATTERN.test(scope) ||
    !project ||
    !ADO_PROJECT_OR_REPO_PATTERN.test(project) ||
    !name ||
    !ADO_PROJECT_OR_REPO_PATTERN.test(name)
  ) {
    return invalidUrl();
  }
  const organization = scope.toLowerCase();
  const canonicalUrl = `https://${AZURE_DEVOPS_HOSTNAME}/${organization}/${encodeURIComponent(project)}/_git/${encodeURIComponent(name)}`;
  if (canonicalUrl.length > MAX_URL_LENGTH) return invalidUrl();
  return {
    canonicalUrl,
    provider: 'azure_devops',
    host: AZURE_DEVOPS_HOSTNAME,
    scope: organization,
    project,
    name,
    candidateKinds: ['azure_devops'],
  };
}
