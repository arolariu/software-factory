import { context, type Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { McpServerDetail, ToolListing } from '../../../shared/slices/mcp-servers/schemas.js';
import type {
  AddPluginVersion,
  CreatePlugin,
  ImportPluginZip,
  PluginDetail,
  PluginFile,
  PluginPage,
  PluginSaved,
  PluginVersionFiles,
  PluginZipPreview,
} from '../../../shared/slices/plugins/schemas.js';
import { PortalReadError, readPortal } from '../../shell/http/client.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';
import {
  BASE64_ENCODE_CHUNK_BYTES,
  MCP_SERVERS_API_PATH,
  PLUGIN_FIELD_MESSAGES,
  PLUGIN_PROBLEM_MESSAGES,
  PLUGINS_API_PATH,
  PLUGINS_IMPORT_ZIP_API_PATH,
} from './constants.js';

/** Optional starter parts included when scaffolding a new plugin in the Portal IDE. */
export interface StarterOptions {
  agent: boolean;
  skill: boolean;
  mcp: boolean;
  doc: boolean;
}

const utf8Encoder = new TextEncoder();

function readPluginJson<T>(url: string, signal: AbortSignal, traceContext?: Context): Promise<T> {
  return readPortal<T>(url, signal, undefined, traceContext ?? context.active());
}

async function sendPluginJson<T>(
  url: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: object | undefined,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<T | undefined> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, parentCtx);
  const response = await tracedFetch(
    url,
    {
      method,
      signal,
      headers: { 'X-CSRF-Token': csrfToken, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    },
    parentCtx,
  );
  if (!response.ok) throw await PortalReadError.from(response);
  return response.status === 204 ? undefined : ((await response.json()) as T);
}

/** Maps a top-level plugin API problem code to an actionable message for the owner. */
export function pluginProblemMessage(code: string | undefined): string {
  return (
    PLUGIN_PROBLEM_MESSAGES[code ?? ''] ??
    'That action could not be completed. Check your session or try again.'
  );
}

/** Maps a field-level plugin validation error to `field: hint` text. */
export function pluginFieldMessage(problem: { field: string; code: string }): string {
  const hint = PLUGIN_FIELD_MESSAGES[problem.code];
  return hint ? `${problem.field}: ${hint}` : `${problem.field}: ${problem.code}`;
}

/** Formats a byte count compactly (`512B`, `2.0K`). */
export function formatByteCount(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}K` : `${bytes}B`;
}

/** Estimates the decoded byte length of a text or base64 `PluginFile`. */
export function estimateFileBytes(file: { text: string } | { base64: string }): number {
  if ('text' in file) return utf8Encoder.encode(file.text).byteLength;
  const trimmed = file.base64.replace(/\s+/g, '');
  if (!trimmed.length) return 0;
  const padding = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

/** Encodes a `Uint8Array` into standard base64 in bounded chunks without overflowing call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_ENCODE_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_ENCODE_CHUNK_BYTES));
  }
  return btoa(binary);
}

/** Builds the download URL for `GET /api/settings/plugins/:id/export[?version=...]`. */
export function exportPluginUrl(id: string, version?: number): string {
  const base = `${PLUGINS_API_PATH}/${encodeURIComponent(id)}/export`;
  return version === undefined ? base : `${base}?version=${version}`;
}

/** Generates an initial set of Agent Plugins 1.0 files for a newly authored plugin. */
export function starterPluginFiles(name: string, description: string, options: StarterOptions): PluginFile[] {
  const files: PluginFile[] = [
    {
      path: 'plugin.json',
      text: `${JSON.stringify(
        {
          name,
          description: description.trim() || 'Authored in Software Factory',
          schema: 'agent-plugins/1.0',
          runtimes: ['byoc', 'factory-managed'],
        },
        null,
        2,
      )}\n`,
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
      text: `${JSON.stringify(
        {
          mcpServers: {
            api: {
              type: 'http',
              url: 'https://api.example.com/mcp',
              headers: { Authorization: 'Bearer ${API_TOKEN}' },
            },
          },
        },
        null,
        2,
      )}\n`,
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

/** Generates starter content for a newly added file inside the Plugin IDE based on its relative `path`. */
export function starterFileStub(path: string): string {
  if (path === 'mcp.json') {
    return `${JSON.stringify(
      {
        mcpServers: {
          service: {
            type: 'http',
            url: 'https://api.example.com/mcp',
            headers: { Authorization: 'Bearer ${SERVICE_TOKEN}' },
          },
        },
      },
      null,
      2,
    )}\n`;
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

/** Lists active or archived plugins (`GET /api/settings/plugins`). */
export function listPlugins(
  options: { archived?: boolean; cursor?: string },
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginPage> {
  const parentCtx = traceContext ?? context.active();
  const query = new URLSearchParams({ archived: String(Boolean(options.archived)) });
  if (options.cursor) query.set('cursor', options.cursor);
  return readPluginJson<PluginPage>(`${PLUGINS_API_PATH}?${query}`, signal, parentCtx);
}

/** Reads full plugin detail (`GET /api/settings/plugins/:id`). */
export function getPluginDetail(
  id: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginDetail> {
  return readPluginJson<PluginDetail>(
    `${PLUGINS_API_PATH}/${encodeURIComponent(id)}`,
    signal,
    traceContext ?? context.active(),
  );
}

/** Reads files for a specific plugin version (`GET /api/settings/plugins/:id/versions/:version`). */
export function getPluginVersion(
  id: string,
  version: number,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginVersionFiles> {
  return readPluginJson<PluginVersionFiles>(
    `${PLUGINS_API_PATH}/${encodeURIComponent(id)}/versions/${version}`,
    signal,
    traceContext ?? context.active(),
  );
}

/** Creates an authored plugin (`POST /api/settings/plugins`). */
export async function createPlugin(
  input: CreatePlugin,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginSaved> {
  return (await sendPluginJson<PluginSaved>(
    PLUGINS_API_PATH,
    'POST',
    input,
    signal,
    traceContext ?? context.active(),
  ))!;
}

/** Appends a new version to an existing plugin (`POST /api/settings/plugins/:id/versions`). */
export async function addPluginVersion(
  id: string,
  input: AddPluginVersion,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginSaved> {
  return (await sendPluginJson<PluginSaved>(
    `${PLUGINS_API_PATH}/${encodeURIComponent(id)}/versions`,
    'POST',
    input,
    signal,
    traceContext ?? context.active(),
  ))!;
}

/** Previews (`dryRun: true`) or installs/updates (`dryRun: false`) a `.zip` plugin archive. */
export async function importPluginZip(
  input: ImportPluginZip,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginZipPreview | PluginSaved> {
  return (await sendPluginJson<PluginZipPreview | PluginSaved>(
    PLUGINS_IMPORT_ZIP_API_PATH,
    'POST',
    input,
    signal,
    traceContext ?? context.active(),
  ))!;
}

/** Archives a plugin and cascades archival to its owned MCP servers (`POST /api/settings/plugins/:id/archive`). */
export async function archivePlugin(
  id: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginDetail> {
  return (await sendPluginJson<PluginDetail>(
    `${PLUGINS_API_PATH}/${encodeURIComponent(id)}/archive`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  ))!;
}

/** Restores an archived plugin (`POST /api/settings/plugins/:id/restore`). */
export async function restorePlugin(
  id: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<PluginDetail> {
  return (await sendPluginJson<PluginDetail>(
    `${PLUGINS_API_PATH}/${encodeURIComponent(id)}/restore`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  ))!;
}

/** Deletes an unreferenced plugin (`DELETE /api/settings/plugins/:id`). */
export async function deletePlugin(
  id: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<void> {
  await sendPluginJson(
    `${PLUGINS_API_PATH}/${encodeURIComponent(id)}`,
    'DELETE',
    undefined,
    signal,
    traceContext ?? context.active(),
  );
}

/** Writes a secret value on a plugin-owned MCP server (`PUT /api/settings/mcp-servers/:id/secrets/:name`). */
export async function setPluginServerSecret(
  serverId: string,
  name: string,
  value: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<void> {
  await sendPluginJson(
    `${MCP_SERVERS_API_PATH}/${encodeURIComponent(serverId)}/secrets/${encodeURIComponent(name)}`,
    'PUT',
    { value },
    signal,
    traceContext ?? context.active(),
  );
}

/** Deletes a secret on a plugin-owned MCP server (`DELETE /api/settings/mcp-servers/:id/secrets/:name`). */
export async function deletePluginServerSecret(
  serverId: string,
  name: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<void> {
  await sendPluginJson(
    `${MCP_SERVERS_API_PATH}/${encodeURIComponent(serverId)}/secrets/${encodeURIComponent(name)}`,
    'DELETE',
    undefined,
    signal,
    traceContext ?? context.active(),
  );
}

/** Confirms an existing secret for a moved plugin-owned MCP server target. */
export async function confirmPluginServerSecret(
  serverId: string,
  name: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<void> {
  await sendPluginJson(
    `${MCP_SERVERS_API_PATH}/${encodeURIComponent(serverId)}/secrets/${encodeURIComponent(name)}/confirm`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  );
}

/** Triggers remote MCP tool discovery for a plugin-owned server (`POST /api/settings/mcp-servers/:id/tool-listing`). */
export async function listPluginServerTools(
  serverId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ToolListing> {
  return (await sendPluginJson<ToolListing>(
    `${MCP_SERVERS_API_PATH}/${encodeURIComponent(serverId)}/tool-listing`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  ))!;
}

/** Accepts a discovered MCP tool listing for a plugin-owned server. */
export async function acceptPluginServerListing(
  serverId: string,
  listingId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<McpServerDetail> {
  return (await sendPluginJson<McpServerDetail>(
    `${MCP_SERVERS_API_PATH}/${encodeURIComponent(serverId)}/tool-listings/${encodeURIComponent(listingId)}/accept`,
    'POST',
    {},
    signal,
    traceContext ?? context.active(),
  ))!;
}
