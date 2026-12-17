import { skillNameRegex as skillNamePattern } from '../../../shared/slices/skills/skill-name.js';
import {
  HEADER_NAME_PATTERN,
  HEADER_VALUE_PATTERN,
  MCP_SERVER_MAX_NAME_LENGTH,
  MCP_TIMEOUT_BOUNDS,
  SECRET_NAME_PATTERN,
  TOOL_NAME_PATTERN,
} from './constants.js';

/** BYOC agent role identifier (`planner`, `implementer`, `reviewer`). */
export type Role = 'planner' | 'implementer' | 'reviewer';

/** Supported MCP server transport kind (`local`, `http`, `sse`, or `builtin`). */
export type Transport = 'local' | 'http' | 'sse' | 'builtin';

/** Normalized stdio command, argument, and environment configuration for a `local` MCP server. */
export interface LocalSettings {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Normalized HTTPS URL and request header map for a remote (`http` or `sse`) MCP server. */
export interface RemoteSettings {
  url: string;
  headers: Record<string, string>;
}

/** Static tool declaration attached to an MCP server version (`roles` allowed on built-ins only). */
export interface DeclaredTool {
  name: string;
  description?: string;
  roles?: Role[];
}

/** Validated owner-authored MCP server definition ready for persistence. */
export interface ServerDefinition {
  name: string;
  transport: Exclude<Transport, 'builtin'>;
  settings: LocalSettings | RemoteSettings;
  timeoutMs: number;
  declaredTools: DeclaredTool[];
}

/** Parsed MCP server entry from Copilot CLI or VS Code JSON with literal secrets extracted into references. */
export interface ImportedServer {
  definition: ServerDefinition;
  secretValues: Record<string, string>;
  literalSecrets: { kind: 'env' | 'header'; key: string; secretName: string }[];
}

/** Structured validation error carrying field-level codes when an MCP server or tool definition is invalid. */
export class ServerInvalid extends Error {
  readonly fields: { field: string; code: string }[];

  constructor(fields: { field: string; code: string }[]) {
    super(
      `MCP server definition is invalid: ${fields.map(({ field, code }) => `${field} ${code}`).join(', ')}.`,
    );
    this.fields = fields;
  }
}

/** Kebab-case slug pattern enforced on MCP server names. */
export const serverNamePattern = skillNamePattern;

/** Uppercase identifier pattern enforced on MCP secret names (`${NAME}`). */
export const secretNamePattern = SECRET_NAME_PATTERN;

/** Minimum, maximum, and default request timeout bounds in milliseconds. */
export const timeoutBounds = MCP_TIMEOUT_BOUNDS;

/** Character and length pattern enforced on MCP tool names. */
export const toolNamePattern = TOOL_NAME_PATTERN;

/** Single-line Latin-1 character pattern enforced on HTTP header values. */
export const headerValuePattern = HEADER_VALUE_PATTERN;

/** Returns `true` when `text` is well-formed UTF-16/UTF-8 containing no NUL (`\u0000`) characters. */
export function isStorableText(text: string): boolean {
  return text.isWellFormed() && !text.includes('\u0000');
}

type Report = (field: string, code: string) => void;
interface KeptPlain {
  server: string;
  kind: 'env' | 'header';
  key: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const secretNameFor = (text: string) => text.toUpperCase().replace(/[-.]/g, '_');

function referenceNames(text: string): string[] | undefined {
  const names: string[] = [];
  for (const part of text.split('${').slice(1)) {
    const end = part.indexOf('}');
    const name = part.slice(0, end);
    if (end < 0 || !secretNamePattern.test(name)) return undefined;
    names.push(name);
  }
  return names;
}

function isHttpsUrl(text: string): boolean {
  if (text !== text.trim() || /[\u0000-\u001F\u007F\\]/.test(text) || text.includes('${')) return false;
  const url = URL.parse(text);
  return url?.protocol === 'https:' && url.username === '' && url.password === '';
}

function readText(
  field: string,
  value: unknown,
  code: string,
  report: Report,
  valid: (text: string) => boolean = () => true,
): string {
  if (typeof value === 'string' && !isStorableText(value)) report(field, 'TEXT_INVALID');
  else if (typeof value !== 'string' || !valid(value)) report(field, code);
  return typeof value === 'string' ? value : '';
}

function readSettingValue(field: string, value: unknown, header: boolean, report: Report): string | undefined {
  if (typeof value !== 'string' || !isStorableText(value)) report(field, 'TEXT_INVALID');
  else if (header && !headerValuePattern.test(value)) report(field, 'HEADER_INVALID');
  else if (referenceNames(value) === undefined) report(field, 'REFERENCE_UNSUPPORTED');
  else return value;
  return undefined;
}

function readArgs(args: unknown, report: Report): string[] {
  if (!Array.isArray(args)) {
    report('args', 'TEXT_INVALID');
    return [];
  }
  return args.map((arg: unknown, index) => readSettingValue(`args[${index}]`, arg, false, report) ?? '');
}

function readEntries(field: 'env' | 'headers', entries: unknown, report: Report): Record<string, string> {
  if (!isRecord(entries)) {
    report(field, 'TEXT_INVALID');
    return {};
  }
  const header = field === 'headers';
  const valid: [string, string][] = [];
  for (const [key, value] of Object.entries(entries)) {
    const location = `${field}.${key}`;
    if (!isStorableText(key)) report(location, 'TEXT_INVALID');
    else if (key.includes('${')) report(location, 'REFERENCE_UNSUPPORTED');
    else if (header && !HEADER_NAME_PATTERN.test(key)) report(location, 'HEADER_INVALID');
    else {
      const text = readSettingValue(location, value, header, report);
      if (text !== undefined) valid.push([key, text]);
    }
  }
  return Object.fromEntries(valid);
}

function readSettings(
  transport: ServerDefinition['transport'],
  settings: unknown,
  report: Report,
): LocalSettings | RemoteSettings {
  const { command, args = [], env = {}, url, headers = {} }: Record<string, unknown> = isRecord(settings)
    ? settings
    : {};
  if (transport === 'local') {
    return {
      command: readText(
        'command',
        command,
        'COMMAND_INVALID',
        report,
        (text) => text.trim() !== '' && !text.includes('${'),
      ),
      args: readArgs(args, report),
      env: readEntries('env', env, report),
    };
  }
  return {
    url: readText('url', url, 'URL_INVALID', report, isHttpsUrl),
    headers: readEntries('headers', headers, report),
  };
}

function readDeclaredTools(tools: unknown, report: Report): DeclaredTool[] {
  if (!Array.isArray(tools)) {
    report('declaredTools', 'TOOL_NAME_INVALID');
    return [];
  }
  const names = new Set<string>();
  const isNewName = (text: string) => toolNamePattern.test(text) && !names.has(text);
  return tools.map((tool: unknown, index): DeclaredTool => {
    const field = `declaredTools[${index}]`;
    const { name, description, roles }: Record<string, unknown> = isRecord(tool) ? tool : {};
    const validName = readText(field, name, 'TOOL_NAME_INVALID', report, isNewName);
    names.add(validName);
    if (roles !== undefined) report(field, 'ROLES_NOT_ALLOWED');
    if (description === undefined) return { name: validName };
    return { name: validName, description: readText(`${field}.description`, description, 'TEXT_INVALID', report) };
  });
}

function readDefinition(input: unknown, report: Report): ServerDefinition {
  const {
    name,
    transport,
    settings,
    timeoutMs = timeoutBounds.default,
    declaredTools = [],
  }: Record<string, unknown> = isRecord(input) ? input : {};
  const validName = readText(
    'name',
    name,
    'NAME_INVALID',
    report,
    (text) => text.length <= MCP_SERVER_MAX_NAME_LENGTH && serverNamePattern.test(text),
  );
  const validTransport =
    transport === 'local' || transport === 'http' || transport === 'sse' ? transport : undefined;
  if (validTransport === undefined) report('transport', 'TRANSPORT_INVALID');
  const validSettings =
    validTransport === undefined ? { command: '', args: [], env: {} } : readSettings(validTransport, settings, report);
  const timeout =
    typeof timeoutMs === 'number' &&
    Number.isInteger(timeoutMs) &&
    timeoutMs >= timeoutBounds.min &&
    timeoutMs <= timeoutBounds.max
      ? timeoutMs
      : undefined;
  if (timeout === undefined) report('timeoutMs', 'TIMEOUT_INVALID');
  return {
    name: validName,
    transport: validTransport ?? 'local',
    settings: validSettings,
    timeoutMs: timeout ?? timeoutBounds.default,
    declaredTools: readDeclaredTools(declaredTools, report),
  };
}

function collect<T>(read: (report: Report) => T): T {
  const fields: { field: string; code: string }[] = [];
  const result = read((field, code) => {
    fields.push({ field, code });
  });
  if (fields.length > 0) throw new ServerInvalid(fields);
  return result;
}

/** Validates an owner-supplied MCP server definition, throwing {@link ServerInvalid} with field codes on failure. */
export function validateServerDefinition(input: unknown): ServerDefinition {
  return collect((report) => readDefinition(input, report));
}

/** Computes the canonical target identifier for a server (`origin` for HTTPS URLs, JSON argv for `local`). */
export function serverTarget({ settings }: Pick<ServerDefinition, 'transport' | 'settings'>): string {
  return 'url' in settings ? new URL(settings.url).origin : JSON.stringify([settings.command, ...settings.args]);
}

/** Extracts sorted, deduplicated `${NAME}` secret placeholder identifiers from `settings`. */
export function secretReferences(settings: LocalSettings | RemoteSettings): string[] {
  const values = 'url' in settings ? Object.values(settings.headers) : [...settings.args, ...Object.values(settings.env)];
  return [...new Set(values.flatMap((value) => referenceNames(value) ?? []))].sort();
}

function withSecretReferences(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{(?:env|input):([^}]*)\}/g, (_, id: string) => `\${${secretNameFor(id)}}`);
}

const withSecretReferenceValues = (entries: unknown) =>
  isRecord(entries)
    ? Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, withSecretReferences(value)]))
    : entries;

function declaredToolNames(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.length === 1 && tools[0] === '*' ? [] : tools.map((tool: unknown) => ({ name: tool }));
}

function moveLiteralSecrets(
  definition: ServerDefinition,
  keepPlain: readonly KeptPlain[],
  report: Report,
): ImportedServer {
  const { settings } = definition;
  const remote = 'url' in settings;
  const kind = remote ? 'header' : 'env';
  const secretValues = new Map<string, string>();
  const literalSecrets: ImportedServer['literalSecrets'] = [];
  const written = remote ? settings.headers : settings.env;
  const entries = Object.fromEntries(
    Object.entries(written).map(([key, value]) => {
      if (value.includes('${') || keepPlain.some((kept) => kept.kind === kind && kept.key === key)) {
        return [key, value];
      }
      const location = `${remote ? 'headers' : 'env'}.${key}`;
      const secretName = secretNameFor(key);
      const taken = secretValues.get(secretName);
      if (!secretNamePattern.test(secretName)) report(location, 'SECRET_NAME_INVALID');
      else if (taken !== undefined && taken !== value) report(location, 'SECRET_NAME_CONFLICT');
      else {
        secretValues.set(secretName, value);
        literalSecrets.push({ kind, key, secretName });
        return [key, `\${${secretName}}`];
      }
      return [key, value];
    }),
  );
  return {
    definition: {
      ...definition,
      settings: remote ? { ...settings, headers: entries } : { ...settings, env: entries },
    },
    secretValues: Object.fromEntries(secretValues),
    literalSecrets,
  };
}

function importServer(
  key: string,
  entry: unknown,
  keepPlain: readonly KeptPlain[],
  report: Report,
): ImportedServer {
  const { type, command, args, env, url, headers, timeout, tools }: Record<string, unknown> = isRecord(entry)
    ? entry
    : {};
  const transport = type === 'stdio' ? 'local' : type ?? (url === undefined ? 'local' : 'http');
  const definition = readDefinition(
    {
      name: key,
      transport,
      settings:
        transport === 'local'
          ? {
              command,
              args: Array.isArray(args) ? args.map(withSecretReferences) : args,
              env: withSecretReferenceValues(env),
            }
          : { url, headers: withSecretReferenceValues(headers) },
      timeoutMs: timeout,
      declaredTools: declaredToolNames(tools),
    },
    report,
  );
  return moveLiteralSecrets(definition, keepPlain, report);
}

/**
 * Parses a Copilot CLI/SDK (`mcpServers`) or VS Code (`servers`) JSON configuration, rewriting
 * literal `env`/`headers` secrets into `${NAME}` placeholders unless listed in `keepPlain`.
 */
export function parseImport(json: string, keepPlain: readonly KeptPlain[] = []): ImportedServer[] {
  let config: unknown;
  try {
    config = JSON.parse(json);
  } catch {
    throw new ServerInvalid([{ field: 'json', code: 'JSON_INVALID' }]);
  }
  const servers = isRecord(config) ? config['mcpServers'] ?? config['servers'] : undefined;
  if (!isRecord(servers) || Object.keys(servers).length === 0) {
    throw new ServerInvalid([{ field: 'json', code: 'SERVERS_MISSING' }]);
  }
  return collect((report) =>
    Object.entries(servers).map(([key, entry]) =>
      importServer(
        key,
        entry,
        keepPlain.filter((kept) => kept.server === key),
        (field, code) => report(`servers.${key}.${field}`, code),
      ),
    ),
  );
}
