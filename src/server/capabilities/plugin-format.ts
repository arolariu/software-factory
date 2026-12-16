import { createHash } from 'node:crypto';
import type {
  PluginFile, PluginFileMode, PluginLoadoutPreview, PluginPartKind, PluginPartsSummary,
} from '../../shared/api/plugin-schemas.js';
import { countHiddenCharacters } from './hidden-characters.js';
import { parseImport, ServerInvalid, type ImportedServer } from './mcp-format.js';
import { parseSkill, SkillInvalid, skillNamePattern, type SkillFileInput } from './skill-format.js';

export const pluginLimits = {
  archiveBytes: 10_485_760,
  unpackedBytes: 26_214_400,
  files: 500,
  fileBytes: 5_242_880,
  pathBytes: 200,
} as const;

export interface StoredPluginFile {
  path: string;
  mode: PluginFileMode;
  encoding: 'text' | 'base64';
  bytes: Uint8Array;
  partKind: PluginPartKind;
}

export interface StrippedSecret {
  server: string;
  kind: 'env' | 'header';
  key: string;
  secretName: string;
}

export interface ParsedPlugin {
  name: string;
  description: string;
  files: StoredPluginFile[];
  treeHash: string;
  hiddenCharacters: number;
  parts: PluginPartsSummary;
  importedServers: ImportedServer[];
  strippedSecrets: StrippedSecret[];
}

export class PluginInvalid extends Error {
  readonly fields: { field: string; code: string }[];

  constructor(fields: { field: string; code: string }[]) {
    super(`Plugin is invalid: ${fields.map(({ field, code }) => `${field} ${code}`).join(', ')}.`);
    this.fields = fields;
  }
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const withoutBom = (text: string) => text.replace(/^\uFEFF/, '');
const base64Chars = /^[A-Za-z0-9+/]*={0,2}$/;
const isValidBase64 = (value: string): boolean => value.length % 4 === 0 && base64Chars.test(value);

function isValidPath(path: string): boolean {
  if (path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path) || /[\u0000-\u001F\u007F]/.test(path)) {
    return false;
  }
  if (!path.isWellFormed()) return false;
  const normalized = path.normalize('NFC');
  const segments = normalized.split('/');
  return segments.length <= 16 &&
    segments.every((s) => s !== '' && s !== '.' && s !== '..') &&
    utf8Encoder.encode(normalized).length <= pluginLimits.pathBytes;
}

export function classifyPluginPart(path: string, mode: PluginFileMode): PluginPartKind {
  if (path === 'mcp.json') return 'mcp_server';
  if (path === 'plugin.json') return 'manifest';
  if (path.startsWith('com.github.copilot/agents/')) return 'agent';
  if (path.startsWith('skills/')) return 'skill';
  if (path.startsWith('com.github.copilot/rules/')) return 'instructions';
  if (
    path.startsWith('com.github.copilot/hooks/') ||
    path.startsWith('com.github.copilot/commands/') ||
    path === 'com.github.copilot/lsp.json'
  ) {
    return 'unsupported';
  }
  if (path.startsWith('scripts/') || mode === '100755') return 'script';
  return 'doc';
}

export function computePluginTreeHash(
  files: readonly { path: string; mode: PluginFileMode; bytes: Uint8Array }[],
): string {
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  const lines = sorted.map((file) => {
    const fileHash = createHash('sha256').update(file.bytes).digest('hex');
    return `${file.mode} ${fileHash} ${file.path}\n`;
  }).join('');
  return createHash('sha256').update(lines, 'utf8').digest('hex');
}

function serializeNormalizedMcp(servers: readonly ImportedServer[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const { definition } of servers) {
    if ('url' in definition.settings) {
      mcpServers[definition.name] = {
        type: definition.transport,
        url: definition.settings.url,
        ...(Object.keys(definition.settings.headers).length > 0 && { headers: definition.settings.headers }),
        ...(definition.timeoutMs !== 60_000 && { timeout: definition.timeoutMs }),
        ...(definition.declaredTools.length > 0 && { tools: definition.declaredTools.map((t) => t.name) }),
      };
    } else {
      mcpServers[definition.name] = {
        type: 'stdio',
        command: definition.settings.command,
        ...(definition.settings.args.length > 0 && { args: definition.settings.args }),
        ...(Object.keys(definition.settings.env).length > 0 && { env: definition.settings.env }),
        ...(definition.timeoutMs !== 60_000 && { timeout: definition.timeoutMs }),
        ...(definition.declaredTools.length > 0 && { tools: definition.declaredTools.map((t) => t.name) }),
      };
    }
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

function decodeInputFile(
  file: PluginFile,
  index: number,
  report: (field: string, code: string) => void,
): { path: string; mode: PluginFileMode; encoding: 'text' | 'base64'; bytes: Uint8Array; text: string | null } | null {
  if (!isValidPath(file.path)) {
    report(`files[${index}].path`, 'UNSAFE_PATH');
    return null;
  }
  const path = file.path.normalize('NFC');
  const mode: PluginFileMode = file.mode ?? (path.endsWith('.sh') ? '100755' : '100644');
  if ('text' in file) {
    if (!file.text.isWellFormed() || file.text.includes('\u0000')) {
      report(`files[${index}].text`, 'NOT_UTF8');
      return null;
    }
    const clean = withoutBom(file.text);
    const bytes = utf8Encoder.encode(clean);
    if (bytes.length > pluginLimits.fileBytes) {
      report(`files[${index}]`, 'TOO_LARGE');
      return null;
    }
    return { path, mode, encoding: 'text', bytes, text: clean };
  }
  const compact = file.base64.replace(/\s+/g, '');
  if (!isValidBase64(compact)) {
    report(`files[${index}].base64`, 'INVALID_BASE64');
    return null;
  }
  const bytes = Uint8Array.from(Buffer.from(compact, 'base64'));
  if (bytes.length > pluginLimits.fileBytes) {
    report(`files[${index}]`, 'TOO_LARGE');
    return null;
  }
  // If a text-kind file was uploaded as base64 (e.g., from a ZIP), decode UTF-8 when valid.
  let text: string | null = null;
  if (!bytes.includes(0)) {
    try {
      const decoded = withoutBom(utf8Decoder.decode(bytes));
      text = decoded;
      return { path, mode, encoding: 'text', bytes: utf8Encoder.encode(decoded), text: decoded };
    } catch {
      // Binary file stays base64
    }
  }
  return { path, mode, encoding: 'base64', bytes, text };
}

export function parsePlugin(input: {
  name: string;
  description?: string;
  files: readonly PluginFile[];
}): ParsedPlugin {
  const fields: { field: string; code: string }[] = [];
  const report = (field: string, code: string) => fields.push({ field, code });

  const name = input.name.trim();
  if (name.length === 0 || name.length > 64 || !skillNamePattern.test(name)) {
    report('name', 'NAME_INVALID');
  }
  if (input.files.length === 0) {
    report('files', 'FILES_EMPTY');
  }
  if (input.files.length > pluginLimits.files) {
    report('files', 'TOO_MANY_FILES');
  }

  const decoded: NonNullable<ReturnType<typeof decodeInputFile>>[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const [index, file] of input.files.entries()) {
    const entry = decodeInputFile(file, index, report);
    if (!entry) continue;
    const key = entry.path.toLowerCase();
    if (seen.has(key)) {
      report(`files[${index}].path`, 'NAME_COLLISION');
      continue;
    }
    seen.add(key);
    totalBytes += entry.bytes.length;
    decoded.push(entry);
  }
  if (totalBytes > pluginLimits.unpackedBytes) {
    report('files', 'TOO_LARGE');
  }

  // Inspect plugin.json for legacy fallback description or inline mcpServers.
  let manifestDescription = '';
  const manifestEntry = decoded.find((f) => f.path === 'plugin.json');
  const existingMcpEntry = decoded.find((f) => f.path === 'mcp.json');
  let rawMcpJson: string | null = existingMcpEntry?.text ?? null;

  if (manifestEntry?.text !== null && manifestEntry !== undefined) {
    try {
      const parsedManifest = JSON.parse(manifestEntry.text) as Record<string, unknown>;
      if (typeof parsedManifest !== 'object' || parsedManifest === null || Array.isArray(parsedManifest)) {
        report('plugin.json', 'JSON_INVALID');
      } else {
        if (typeof parsedManifest['description'] === 'string') {
          manifestDescription = parsedManifest['description'].trim();
        }
        const inlineServers = parsedManifest['mcpServers'] ?? parsedManifest['servers'];
        if (inlineServers !== undefined && typeof inlineServers === 'object' && inlineServers !== null) {
          if (rawMcpJson === null) {
            rawMcpJson = JSON.stringify({ mcpServers: inlineServers });
          }
          // Never leave inline literal secrets inside stored plugin.json.
          const sanitized = { ...parsedManifest };
          delete sanitized['mcpServers'];
          delete sanitized['servers'];
          const cleaned = `${JSON.stringify(sanitized, null, 2)}\n`;
          manifestEntry.text = cleaned;
          manifestEntry.bytes = utf8Encoder.encode(cleaned);
        }
      }
    } catch {
      report('plugin.json', 'JSON_INVALID');
    }
  } else if (manifestEntry) {
    report('plugin.json', 'NOT_UTF8');
  }

  // Parse and strip literal secrets from mcp.json (or legacy inline mcpServers).
  let importedServers: ImportedServer[] = [];
  const strippedSecrets: StrippedSecret[] = [];
  if (rawMcpJson !== null) {
    try {
      importedServers = parseImport(rawMcpJson);
      const prefixedNames = new Set<string>();
      for (const server of importedServers) {
        const prefixed = server.definition.name.startsWith(`${name}-`)
          ? server.definition.name
          : `${name}-${server.definition.name}`;
        if (prefixed.length > 64) {
          report(`mcp.json:${server.definition.name}`, 'NAME_INVALID');
        } else if (prefixedNames.has(prefixed.toLowerCase())) {
          report(`mcp.json:${server.definition.name}`, 'NAME_COLLISION');
        } else {
          prefixedNames.add(prefixed.toLowerCase());
        }
        for (const lit of server.literalSecrets) {
          strippedSecrets.push({ server: server.definition.name, kind: lit.kind, key: lit.key, secretName: lit.secretName });
        }
      }
      const normalizedMcp = serializeNormalizedMcp(importedServers);
      const mcpBytes = utf8Encoder.encode(normalizedMcp);
      if (existingMcpEntry) {
        existingMcpEntry.text = normalizedMcp;
        existingMcpEntry.bytes = mcpBytes;
      } else {
        decoded.push({ path: 'mcp.json', mode: '100644', encoding: 'text', bytes: mcpBytes, text: normalizedMcp });
      }
    } catch (error) {
      if (error instanceof ServerInvalid) {
        for (const f of error.fields) report(`mcp.json:${f.field}`, f.code);
      } else {
        report('mcp.json', 'INVALID_SERVER');
      }
    }
  } else if (existingMcpEntry) {
    report('mcp.json', 'NOT_UTF8');
  }

  // Validate embedded skill directories (skills/<dir>/...) using skill-format rules.
  const skillGroups = new Map<string, SkillFileInput[]>();
  for (const entry of decoded) {
    if (!entry.path.startsWith('skills/')) continue;
    const rest = entry.path.slice('skills/'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) {
      report(entry.path, 'INVALID_SKILL');
      continue;
    }
    const dir = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);
    const group = skillGroups.get(dir) ?? [];
    group.push(entry.encoding === 'text'
      ? { path: rel, text: entry.text ?? '' }
      : { path: rel, base64: Buffer.from(entry.bytes).toString('base64') });
    skillGroups.set(dir, group);
  }
  for (const [dir, skillFiles] of skillGroups.entries()) {
    try {
      parseSkill(skillFiles);
    } catch (error) {
      if (error instanceof SkillInvalid) {
        for (const f of error.fields) report(`skills/${dir}/${f.field}`, f.code);
      } else {
        report(`skills/${dir}`, 'INVALID_SKILL');
      }
    }
  }

  if (fields.length > 0) throw new PluginInvalid(fields);

  const storedFiles: StoredPluginFile[] = decoded
    .map((entry) => ({
      path: entry.path,
      mode: entry.mode,
      encoding: entry.encoding,
      bytes: entry.bytes,
      partKind: classifyPluginPart(entry.path, entry.mode),
    }))
    .sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path));

  let hiddenCharacters = 0;
  for (const entry of decoded) {
    if (entry.text !== null) hiddenCharacters += countHiddenCharacters(entry.text);
  }

  const parts: PluginPartsSummary = {
    agents: storedFiles.filter((f) => f.partKind === 'agent').length,
    skills: skillGroups.size,
    mcpServers: importedServers.length,
    docs: storedFiles.filter((f) => f.partKind === 'doc' || f.partKind === 'instructions').length,
    scripts: storedFiles.filter((f) => f.partKind === 'script').length,
    unsupported: storedFiles.filter((f) => f.partKind === 'unsupported').length,
  };

  const description = (input.description ?? '').trim() || manifestDescription;
  const treeHash = computePluginTreeHash(storedFiles);
  return { name, description, files: storedFiles, treeHash, hiddenCharacters, parts, importedServers, strippedSecrets };
}

const pluginLoadoutPrefixMap: readonly [string, string][] = [
  ['skills/', 'plugin/skills/'],
  ['com.github.copilot/agents/', 'plugin/agents/'],
  ['agents/', 'plugin/agents/'],
  ['com.github.copilot/rules/', 'plugin/rules/'],
  ['rules/', 'plugin/rules/'],
];

export type PluginLoadoutFileMapping =
  | { delivered: true; relativePath: string }
  | { delivered: false; reason: string };

/**
 * Single source of truth for mapping plugin source files into the generated BYOC `/loadout/` tree
 * (shared by `buildLoadoutPreview()` in the Portal IDE and `RunLoadoutStore.pinForRun()`).
 */
export function mapPluginLoadoutFile(
  pluginName: string,
  filePath: string,
  partKind: PluginPartKind,
): PluginLoadoutFileMapping {
  if (partKind === 'mcp_server' || filePath === 'mcp.json' || filePath.endsWith('/mcp.json')) {
    return { delivered: false, reason: 'MCP server definitions are stored separately from the loadout tree' };
  }
  if (partKind === 'manifest') {
    return { delivered: false, reason: 'Kept for provenance only' };
  }
  if (
    partKind === 'unsupported'
    || filePath === '.lsp.json'
    || filePath.endsWith('/.lsp.json')
    || filePath === 'lsp.json'
    || filePath.endsWith('/lsp.json')
    || filePath.startsWith('hooks/')
    || filePath.startsWith('com.github.copilot/hooks/')
  ) {
    return { delivered: false, reason: 'Not delivered to BYOC sessions' };
  }
  for (const [prefix, target] of pluginLoadoutPrefixMap) {
    if (filePath.startsWith(prefix)) {
      return { delivered: true, relativePath: `${target}${pluginName}-${filePath.slice(prefix.length)}` };
    }
  }
  return {
    delivered: false,
    reason: 'Not mounted in BYOC session loadouts (only skills, agents, and rules are delivered)',
  };
}

export function buildLoadoutPreview(
  pluginName: string,
  version: number,
  treeHash: string,
  files: readonly { path: string; partKind: PluginPartKind }[],
  mcpServers: readonly { name: string; tools: readonly string[] }[],
): PluginLoadoutPreview {
  const deliveredFiles: PluginLoadoutPreview['deliveredFiles'] = [];
  const excludedFiles: PluginLoadoutPreview['excludedFiles'] = [];

  for (const file of [...files].sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path))) {
    const mapped = mapPluginLoadoutFile(pluginName, file.path, file.partKind);
    if (!mapped.delivered) {
      excludedFiles.push({ sourcePath: file.path, reason: mapped.reason });
    } else {
      deliveredFiles.push({
        sourcePath: file.path,
        deliveredPath: `/loadout/${mapped.relativePath}`,
        partKind: file.partKind,
      });
    }
  }

  const gatewayTools = mcpServers
    .flatMap((s) => s.tools.map((t) => `${s.name}__${t}`))
    .sort();

  return {
    manifestVersion: 1,
    plugin: pluginName,
    version,
    treeHash,
    targets: ['byoc', 'factory-managed'],
    deliveredFiles,
    excludedFiles,
    gatewayTools,
  };
}
