import { skillNameRegex as skillNamePattern } from '../../shared/slices/skills/skill-name.js';

export type Role = 'planner' | 'implementer' | 'reviewer';
export type Transport = 'local' | 'http' | 'sse' | 'builtin';

export interface LocalSettings {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface RemoteSettings {
  url: string;
  headers: Record<string, string>;
}

// `roles` is allowed only on built-ins.
export interface DeclaredTool {
  name: string;
  description?: string;
  roles?: Role[];
}

export interface ServerDefinition {
  name: string;
  transport: Exclude<Transport, 'builtin'>;
  settings: LocalSettings | RemoteSettings;
  timeoutMs: number;
  declaredTools: DeclaredTool[];
}

export interface ImportedServer {
  definition: ServerDefinition;
  secretValues: Record<string, string>;
  literalSecrets: { kind: 'env' | 'header'; key: string; secretName: string }[];
}

export class ServerInvalid extends Error {
  readonly fields: { field: string; code: string }[];

  constructor(fields: { field: string; code: string }[]) {
    super(`MCP server definition is invalid: ${fields.map(({ field, code }) => `${field} ${code}`).join(', ')}.`);
    this.fields = fields;
  }
}

export const serverNamePattern = skillNamePattern;
export const secretNamePattern = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const timeoutBounds = { min: 1_000, max: 600_000, default: 60_000 } as const;
export const toolNamePattern = /^[A-Za-z0-9_.-]{1,128}$/;

// Stored text is UTF-8 without NUL.
export function isStorableText(text: string): boolean {
  return text.isWellFormed() && !text.includes('\u0000');
}

type Report = (field: string, code: string) => void;
interface KeptPlain { server: string; kind: 'env' | 'header'; key: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
// Literal values' keys and the ids in VS Code's `${env:…}` and `${input:…}` become secret names in upper case, with `-` and `.`
// turned into `_`.
const secretNameFor = (text: string) => text.toUpperCase().replace(/[-.]/g, '_');
const headerNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Node's https.request takes only tab, U+0020–U+007E and U+0080–U+00FF in a header value, so no CR, LF, other C0 control or DEL.
export const headerValuePattern = /^[\t\u0020-\u007E\u0080-\u00FF]*$/;

// The names of the `${NAME}` references in `text`, or undefined when a `${` opens anything else.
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

// The URL is stored as written, so refuse what the parser would quietly drop or rewrite: surrounding whitespace, C0 controls,
// DEL and `\`.
function isHttpsUrl(text: string): boolean {
  if (text !== text.trim() || /[\u0000-\u001F\u007F\\]/.test(text) || text.includes('${')) return false;
  const url = URL.parse(text);
  return url?.protocol === 'https:' && url.username === '' && url.password === '';
}

// Reports TEXT_INVALID for text that can't be stored, and `code` for a value that isn't text or that `valid` refuses.
// The result is meaningful only when nothing was reported.
function readText(field: string, value: unknown, code: string, report: Report, valid: (text: string) => boolean = () => true): string {
  if (typeof value === 'string' && !isStorableText(value)) report(field, 'TEXT_INVALID');
  else if (typeof value !== 'string' || !valid(value)) report(field, code);
  return typeof value === 'string' ? value : '';
}

// Arguments, environment values and header values may hold `${NAME}` references. Returns undefined when it reports.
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

// Leaves out the entries it reports, so an import never takes a literal secret from an invalid entry.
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
    else if (header && !headerNamePattern.test(key)) report(location, 'HEADER_INVALID');
    else {
      const text = readSettingValue(location, value, header, report);
      if (text !== undefined) valid.push([key, text]);
    }
  }
  return Object.fromEntries(valid);
}

function readSettings(transport: ServerDefinition['transport'], settings: unknown, report: Report): LocalSettings | RemoteSettings {
  const { command, args = [], env = {}, url, headers = {} }: Record<string, unknown> = isRecord(settings) ? settings : {};
  if (transport === 'local') {
    return {
      command: readText('command', command, 'COMMAND_INVALID', report, (text) => text.trim() !== '' && !text.includes('${')),
      args: readArgs(args, report),
      env: readEntries('env', env, report),
    };
  }
  return { url: readText('url', url, 'URL_INVALID', report, isHttpsUrl), headers: readEntries('headers', headers, report) };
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

// The result is meaningful only when nothing was reported.
function readDefinition(input: unknown, report: Report): ServerDefinition {
  const { name, transport, settings, timeoutMs = timeoutBounds.default, declaredTools = [] }: Record<string, unknown> =
    isRecord(input) ? input : {};
  const validName = readText('name', name, 'NAME_INVALID', report, (text) => text.length <= 64 && serverNamePattern.test(text));
  const validTransport = transport === 'local' || transport === 'http' || transport === 'sse' ? transport : undefined;
  if (validTransport === undefined) report('transport', 'TRANSPORT_INVALID');
  const validSettings = validTransport === undefined ? { command: '', args: [], env: {} } : readSettings(validTransport, settings, report);
  const timeout = typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs >= timeoutBounds.min &&
    timeoutMs <= timeoutBounds.max ? timeoutMs : undefined;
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

export function validateServerDefinition(input: unknown): ServerDefinition {
  return collect((report) => readDefinition(input, report));
}

// Valid settings follow their transport: only remote ones have a URL.
export function serverTarget({ settings }: Pick<ServerDefinition, 'transport' | 'settings'>): string {
  return 'url' in settings ? new URL(settings.url).origin : JSON.stringify([settings.command, ...settings.args]);
}

export function secretReferences(settings: LocalSettings | RemoteSettings): string[] {
  const values = 'url' in settings ? Object.values(settings.headers) : [...settings.args, ...Object.values(settings.env)];
  return [...new Set(values.flatMap((value) => referenceNames(value) ?? []))].sort();
}

// VS Code writes `${env:NAME}` and `${input:id}`; both become `${NAME}` references.
function withSecretReferences(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{(?:env|input):([^}]*)\}/g, (_, id: string) => `\${${secretNameFor(id)}}`);
}

const withSecretReferenceValues = (entries: unknown) => isRecord(entries)
  ? Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, withSecretReferences(value)]))
  : entries;

// A `tools` list other than ["*"] names the declared tools.
function declaredToolNames(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.length === 1 && tools[0] === '*' ? [] : tools.map((tool: unknown) => ({ name: tool }));
}

// Moves each literal environment or header value into a secret named after its key, and leaves a reference in its place.
// Equal values share a secret; the key itself stays as written.
function moveLiteralSecrets(definition: ServerDefinition, keepPlain: readonly KeptPlain[], report: Report): ImportedServer {
  const { settings } = definition;
  const remote = 'url' in settings;
  const kind = remote ? 'header' : 'env';
  const secretValues = new Map<string, string>();
  const literalSecrets: ImportedServer['literalSecrets'] = [];
  const written = remote ? settings.headers : settings.env;
  const entries = Object.fromEntries(Object.entries(written).map(([key, value]) => {
    if (value.includes('${') || keepPlain.some((kept) => kept.kind === kind && kept.key === key)) return [key, value];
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
  }));
  return {
    definition: { ...definition, settings: remote ? { ...settings, headers: entries } : { ...settings, env: entries } },
    secretValues: Object.fromEntries(secretValues),
    literalSecrets,
  };
}

// The result is meaningful only when nothing was reported.
function importServer(key: string, entry: unknown, keepPlain: readonly KeptPlain[], report: Report): ImportedServer {
  const { type, command, args, env, url, headers, timeout, tools }: Record<string, unknown> = isRecord(entry) ? entry : {};
  const transport = type === 'stdio' ? 'local' : type ?? (url === undefined ? 'local' : 'http');
  const definition = readDefinition({
    name: key,
    transport,
    settings: transport === 'local'
      ? { command, args: Array.isArray(args) ? args.map(withSecretReferences) : args, env: withSecretReferenceValues(env) }
      : { url, headers: withSecretReferenceValues(headers) },
    timeoutMs: timeout,
    declaredTools: declaredToolNames(tools),
  }, report);
  return moveLiteralSecrets(definition, keepPlain, report);
}

// Accepts the `mcpServers` shape of the Copilot CLI and SDK, and the `servers` shape of VS Code. Checks every server, and
// prefixes each server's fields with `servers.<key>.` whichever shape the input used.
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
  return collect((report) => Object.entries(servers).map(([key, entry]) => importServer(key, entry,
    keepPlain.filter((kept) => kept.server === key), (field, code) => report(`servers.${key}.${field}`, code))));
}
