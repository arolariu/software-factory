import { context, type Context } from '@opentelemetry/api';
import type { McpServerDetail, ToolListing } from '../../shared/api/capability-schemas.js';
import type {
  AddPluginVersion, CreatePlugin, ImportPluginZip, PluginDetail, PluginFile, PluginPage, PluginSaved,
  PluginVersionFiles, PluginZipPreview,
} from '../../shared/api/plugin-schemas.js';
import { readStore, sendStore } from './capability-client.js';

export interface StarterOptions {
  agent: boolean;
  skill: boolean;
  mcp: boolean;
  doc: boolean;
}

const problemMessages: Record<string, string> = {
  AUTH_REQUIRED: 'Signed out. Use Settings to sign in.',
  ACCESS_DENIED: 'Only the instance owner can manage plugins.',
  INVALID_PLUGIN: 'The plugin could not be saved. Fix the reported problems and try again.',
  PLUGIN_NAME_TAKEN: 'A plugin with this name already exists. Choose another name or update the existing plugin.',
  PLUGIN_CHANGED: 'This plugin changed while you were editing. Reload or inspect the latest version before saving.',
  PLUGIN_IN_USE: 'One of this plugin\'s MCP servers is still in a default loadout. Remove it there before deleting.',
  SERVER_NAME_TAKEN: 'One of this plugin\'s MCP server names is already used by another server.',
  INVALID_SERVER: 'The MCP secret or server setting is invalid. Fix the problem and try again.',
  SECRET_NOT_READY: 'Set and confirm all required secrets before listing tools.',
};

const fieldCodes: Record<string, string> = {
  NAME_INVALID: 'Use lowercase letters, digits, and single hyphens (max 64 characters).',
  FILES_EMPTY: 'Add at least one file to the plugin.',
  TOO_MANY_FILES: 'Too many files in this plugin (maximum 500).',
  TOO_LARGE: 'Archive or unpacked files exceed size limits (10 MiB archive, 25 MiB unpacked, 5 MiB per file).',
  UNSAFE_PATH: 'File paths must be relative, valid UTF-8, without "..", backslashes, or leading slashes.',
  NAME_COLLISION: 'Two files share the same path when ignoring case or Unicode normalization.',
  LINK_NOT_ALLOWED: 'Symbolic links are not allowed inside plugin archives.',
  ENCRYPTED_NOT_ALLOWED: 'Encrypted ZIP entries are not supported.',
  COMPRESSION_UNSUPPORTED: 'Only standard Stored or Deflate ZIP compression is supported.',
  CRC_MISMATCH: 'Archive integrity check failed (CRC-32 mismatch).',
  ARCHIVE_INVALID: 'The uploaded file is not a valid .zip archive.',
  JSON_INVALID: 'JSON syntax is invalid.',
  NOT_UTF8: 'Text files must be valid UTF-8 without NUL bytes.',
};

export function pluginProblemMessage(code: string | undefined): string {
  return problemMessages[code ?? ''] ?? 'That action could not be completed. Check your session or try again.';
}

export function pluginFieldMessage(problem: { field: string; code: string }): string {
  const hint = fieldCodes[problem.code];
  return hint ? `${problem.field}: ${hint}` : `${problem.field}: ${problem.code}`;
}

export function formatByteCount(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}K` : `${bytes}B`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function exportPluginUrl(id: string, version?: number): string {
  const base = `/api/settings/plugins/${encodeURIComponent(id)}/export`;
  return version === undefined ? base : `${base}?version=${version}`;
}

export function starterPluginFiles(name: string, description: string, options: StarterOptions): PluginFile[] {
  const files: PluginFile[] = [
    {
      path: 'plugin.json',
      text: `${JSON.stringify({ name, description: description.trim() || 'Authored in Software Factory', schema: 'agent-plugins/1.0', runtimes: ['byoc', 'factory-managed'] }, null, 2)}\n`,
      mode: '100644',
    },
  ];
  if (options.agent) {
    files.push({
      path: 'com.github.copilot/agents/specialist.md',
      text: `---\nname: specialist\ndescription: Custom agent provided by ${name}\n---\n\n# Specialist Agent\n\nFollow the skills and rules bundled in ${name}.\n`,
      mode: '100644',
    });
  }
  if (options.skill) {
    files.push({
      path: 'skills/starter-check/SKILL.md',
      text: `---\nname: starter-check\ndescription: Reusable verification skill bundled with ${name}\n---\n\n# Starter Check\n\n1. Inspect changed files.\n2. Report findings with evidence.\n`,
      mode: '100644',
    });
  }
  if (options.mcp) {
    files.push({
      path: 'mcp.json',
      text: `${JSON.stringify({ mcpServers: { api: { type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${API_TOKEN}' } } } }, null, 2)}\n`,
      mode: '100644',
    });
  }
  if (options.doc) {
    files.push({
      path: 'com.github.copilot/rules/guidelines.md',
      text: `# ${name} Guidelines\n\nDocument domain invariants for coding sessions.\n`,
      mode: '100644',
    });
    files.push({
      path: 'scripts/verify.sh',
      text: `#!/usr/bin/env bash\nset -euo pipefail\necho "Verified ${name}"\n`,
      mode: '100755',
    });
  }
  return files;
}

export function starterFileStub(path: string): string {
  if (path === 'mcp.json') {
    return `${JSON.stringify({ mcpServers: { service: { type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${SERVICE_TOKEN}' } } } }, null, 2)}\n`;
  }
  if (path.endsWith('.sh')) {
    return '#!/usr/bin/env bash\nset -euo pipefail\necho "Running plugin helper"\n';
  }
  if (path.startsWith('skills/') && path.endsWith('/SKILL.md')) {
    const skillName = path.split('/')[1] || 'new-skill';
    return `---\nname: ${skillName}\ndescription: Describe when the session should load ${skillName}\n---\n\n# ${skillName}\n\n1. Inspect the relevant files.\n2. Verify your findings.\n`;
  }
  if (path.startsWith('com.github.copilot/agents/')) {
    const agentName = path.split('/').pop()!.replace(/\.md$/, '');
    return `---\nname: ${agentName}\ndescription: Custom agent role ${agentName}\n---\n\n# ${agentName}\n\nDescribe responsibilities and verification steps.\n`;
  }
  const stem = path.split('/').pop()!.replace(/\.[^.]+$/, '');
  return `# ${stem}\n\nReference guidance for Copilot SDK sessions.\n`;
}

export function listPlugins(
  options: { archived?: boolean; cursor?: string },
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginPage> {
  const parentCtx = traceContext ?? context.active();
  const query = new URLSearchParams({ archived: String(Boolean(options.archived)) });
  if (options.cursor) query.set('cursor', options.cursor);
  return readStore<PluginPage>(`/api/settings/plugins?${query}`, signal, parentCtx);
}

export function getPluginDetail(id: string, signal: AbortSignal, traceContext?: Context): Promise<PluginDetail> {
  return readStore<PluginDetail>(`/api/settings/plugins/${encodeURIComponent(id)}`, signal, traceContext ?? context.active());
}

export function getPluginVersion(
  id: string,
  version: number,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginVersionFiles> {
  return readStore<PluginVersionFiles>(
    `/api/settings/plugins/${encodeURIComponent(id)}/versions/${version}`,
    signal,
    traceContext ?? context.active(),
  );
}

export async function createPlugin(input: CreatePlugin, signal: AbortSignal, traceContext?: Context): Promise<PluginSaved> {
  return (await sendStore<PluginSaved>('/api/settings/plugins', 'POST', input, signal, traceContext ?? context.active()))!;
}

export async function addPluginVersion(
  id: string,
  input: AddPluginVersion,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginSaved> {
  return (await sendStore<PluginSaved>(
    `/api/settings/plugins/${encodeURIComponent(id)}/versions`,
    'POST',
    input,
    signal,
    traceContext ?? context.active(),
  ))!;
}

export async function importPluginZip(
  input: ImportPluginZip,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginZipPreview | PluginSaved> {
  return (await sendStore<PluginZipPreview | PluginSaved>(
    '/api/settings/plugins/import-zip',
    'POST',
    input,
    signal,
    traceContext ?? context.active(),
  ))!;
}

export async function archivePlugin(id: string, signal: AbortSignal, traceContext?: Context): Promise<PluginDetail> {
  return (await sendStore<PluginDetail>(
    `/api/settings/plugins/${encodeURIComponent(id)}/archive`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  ))!;
}

export async function restorePlugin(id: string, signal: AbortSignal, traceContext?: Context): Promise<PluginDetail> {
  return (await sendStore<PluginDetail>(
    `/api/settings/plugins/${encodeURIComponent(id)}/restore`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  ))!;
}

export async function deletePlugin(id: string, signal: AbortSignal, traceContext?: Context): Promise<void> {
  await sendStore(`/api/settings/plugins/${encodeURIComponent(id)}`, 'DELETE', undefined, signal, traceContext ?? context.active());
}

export async function setPluginServerSecret(
  serverId: string,
  name: string,
  value: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<void> {
  await sendStore(
    `/api/settings/mcp-servers/${encodeURIComponent(serverId)}/secrets/${encodeURIComponent(name)}`,
    'PUT',
    { value },
    signal,
    traceContext ?? context.active(),
  );
}

export async function deletePluginServerSecret(
  serverId: string,
  name: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<void> {
  await sendStore(
    `/api/settings/mcp-servers/${encodeURIComponent(serverId)}/secrets/${encodeURIComponent(name)}`,
    'DELETE',
    undefined,
    signal,
    traceContext ?? context.active(),
  );
}

export async function confirmPluginServerSecret(
  serverId: string,
  name: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<void> {
  await sendStore(
    `/api/settings/mcp-servers/${encodeURIComponent(serverId)}/secrets/${encodeURIComponent(name)}/confirm`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  );
}

export async function listPluginServerTools(
  serverId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ToolListing> {
  return (await sendStore<ToolListing>(
    `/api/settings/mcp-servers/${encodeURIComponent(serverId)}/tool-listing`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  ))!;
}

export async function acceptPluginServerListing(
  serverId: string,
  listingId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<McpServerDetail> {
  return (await sendStore<McpServerDetail>(
    `/api/settings/mcp-servers/${encodeURIComponent(serverId)}/tool-listings/${encodeURIComponent(listingId)}/accept`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  ))!;
}
