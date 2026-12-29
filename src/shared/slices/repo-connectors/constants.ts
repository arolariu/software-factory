export const HOSTED_CONNECTOR_KINDS = ['github', 'github_enterprise', 'azure_devops'] as const;
export const CONNECTOR_KINDS = [...HOSTED_CONNECTOR_KINDS, 'local_git'] as const;

export const GITHUB_DOTCOM_HOST = 'github.com';
export const TRANSIENT_REFRESH_REASONS = ['NETWORK', 'PROVIDER_UNAVAILABLE', 'RATE_LIMITED'] as const;
export const CACHE_PROBLEMS = [...TRANSIENT_REFRESH_REASONS, 'CACHE_FULL', 'FETCH_FAILED', 'SOURCE_CHANGED'] as const;
export const GITHUB_HOSTNAME_PATTERN =
  /^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;
export const GITHUB_NAME_PATTERN = /^[\w.-]+$/;
export const GITHUB_CLIENT_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

export const AZURE_DEVOPS_HOSTNAME = 'dev.azure.com';
export const AZURE_DEVOPS_LEGACY_HOSTNAME_PATTERN =
  /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.visualstudio\.com$/;
export const ADO_ORG_NAME_PATTERN = /^[A-Za-z0-9-]+$/;
export const ADO_PROJECT_OR_REPO_PATTERN = /^[\p{L}\p{N} _.-]+$/u;
export const ENTRA_TENANT_UUID_PATTERN =
  '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$';
