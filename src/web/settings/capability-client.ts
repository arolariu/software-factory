import { context, type Context } from '@opentelemetry/api';
import type { SkillFile } from '../../shared/api/capability-schemas.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import { PortalReadError, readPortal } from '../shell/http/client.js';
import { tracedFetch } from '../shell/telemetry/fetch.js';

export interface SelectedFile {
  path: string;
  bytes: Uint8Array;
}

// A file chosen for a skill, under the path it gets in the skill. It isn't read yet.
export interface PickedFile {
  path: string;
  file: File;
}

interface FieldProblem {
  field: string;
  code: string;
}

// The names of the entries a save of default loadouts sent, by role and in the order it sent them: each skill's name, each
// plugin's name, and each tool as server.tool. An entry the page couldn't name is undefined.
export type LoadoutNames = Readonly<Record<string, {
  skills: readonly (string | undefined)[];
  plugins?: readonly (string | undefined)[];
  tools: readonly (string | undefined)[];
}>>;

// What a write sent, for naming its field problems: the files a field such as files[2] points into, or the default loadouts' entries
// a field such as roles.reviewer.tools[2] points into.
interface Sent {
  readonly [index: number]: { path: string } | undefined;
  readonly roles?: LoadoutNames;
}

export function readStore<T>(url: string, signal: AbortSignal, traceContext?: Context): Promise<T> {
  return readPortal<T>(url, signal, undefined, traceContext ?? context.active());
}

// Every write carries the session's CSRF token. A 204 has no body, so it gives undefined.
export async function sendStore<T>(
  url: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: object | undefined,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<T | undefined> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal, undefined, parentCtx);
  const response = await tracedFetch(url, {
    method, signal,
    headers: { 'X-CSRF-Token': csrfToken, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  }, parentCtx);
  if (!response.ok) throw await PortalReadError.from(response);
  return response.status === 204 ? undefined : await response.json() as T;
}

export async function generateSkill(description: string, signal: AbortSignal, traceContext?: Context): Promise<string> {
  const parentCtx = traceContext ?? context.active();
  const result = await sendStore<unknown>('/api/settings/skills/generate', 'POST', { description }, signal, parentCtx);
  if (typeof result !== 'object' || result === null || Object.keys(result).length !== 1 || !('skillMd' in result) ||
    typeof result.skillMd !== 'string' || !result.skillMd.trim() || result.skillMd.length > 262_144) {
    throw new PortalReadError('GENERATION_RESPONSE_INVALID', 502);
  }
  return result.skillMd;
}

export async function generateAgent(description: string, signal: AbortSignal, traceContext?: Context): Promise<string> {
  const parentCtx = traceContext ?? context.active();
  const result = await sendStore<unknown>('/api/settings/agents/generate', 'POST', { description }, signal, parentCtx);
  if (typeof result !== 'object' || result === null || Object.keys(result).length !== 1 || !('agentMd' in result) ||
    typeof result.agentMd !== 'string' || !result.agentMd.trim() || result.agentMd.length > 262_144) {
    throw new PortalReadError('GENERATION_RESPONSE_INVALID', 502);
  }
  return result.agentMd;
}

export function downloadTextFile(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

// What operating systems and version control leave in a folder. None of it belongs to a skill.
const clutter = new Set(['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini', '__MACOSX']);
// The server's skill limits that the files' sizes can show before any is read.
const skillLimits = { files: 100, totalBytes: 5_242_880 } as const;
const decoder = new TextDecoder('utf-8', { fatal: true });

// A folder picked in the browser gives each file's path below the folder's parent; a single file gives only its name. The picked
// folder itself isn't part of the skill, so a top folder that every path shares is dropped, and so is clutter, before anything is
// read.
export function pickSkillFiles(files: Iterable<File>): PickedFile[] {
  const chosen = [...files].map((file) => ({ file, relativePath: file.webkitRelativePath || file.name }));
  const tops = new Set(chosen.map(({ relativePath }) => relativePath.split('/', 1)[0]));
  const shared = tops.size === 1 && chosen.every(({ relativePath }) => relativePath.includes('/'));
  return chosen.flatMap(({ file, relativePath }) => {
    const path = shared ? relativePath.slice(relativePath.indexOf('/') + 1) : relativePath;
    return path.split('/').some((segment) => clutter.has(segment)) ? [] : [{ path, file }];
  });
}

// The limit a selection exceeds, judged by the files' sizes, so files the server would refuse are never read.
export function selectionProblem(picked: readonly PickedFile[]): 'TOO_MANY_FILES' | 'TOTAL_TOO_LARGE' | undefined {
  if (picked.length > skillLimits.files) return 'TOO_MANY_FILES';
  return picked.reduce((total, { file }) => total + file.size, 0) > skillLimits.totalBytes ? 'TOTAL_TOO_LARGE' : undefined;
}

export function readSelection(picked: readonly PickedFile[]): Promise<SelectedFile[]> {
  return Promise.all(picked.map(async ({ path, file }) => ({ path, bytes: new Uint8Array(await file.arrayBuffer()) })));
}

// Text the server takes as text: UTF-8 without a C0 control other than tab, LF and CR.
function textOf(bytes: Uint8Array): string | undefined {
  try {
    const text = decoder.decode(bytes);
    return /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}

// Encodes in chunks: spreading a whole file into one call would overflow the stack.
function base64Of(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

// Files that decode as UTF-8 text the server takes go as text, which the server checks for hidden characters; anything else goes as
// base64.
export function toSkillFiles(selection: readonly SelectedFile[]): SkillFile[] {
  return selection.map(({ path, bytes }) => {
    const text = textOf(bytes);
    return text === undefined ? { path, base64: base64Of(bytes) } : { path, text };
  });
}

// Names a file problem's file by its path when the files that were sent are known, and by its position otherwise. A default loadouts
// problem names its role and entry the same way. An import checks every server at once, so its fields start with the server:
// servers.sentry.url reads "servers.sentry · url".
function subject(field: string, sent: Sent): string {
  const entry = /^roles\.([a-z]+)\.(skills|plugins|tools)\[(\d+)\]$/.exec(field);
  if (entry !== null) return entrySubject(entry[1]!, entry[2] as 'skills' | 'plugins' | 'tools', Number(entry[3]), sent.roles);
  const index = /^files\[(\d+)\]$/.exec(field)?.[1];
  if (index === undefined) return field.replace(/^(servers\.[^.]+)\./, '$1 · ');
  return sent[Number(index)]?.path ?? `File ${Number(index) + 1}`;
}

// roles.reviewer.tools[2] reads "Reviewer · sentry.get_issue", or "Reviewer · tool 3" when the entry's name isn't known.
function entrySubject(role: string, kind: 'skills' | 'plugins' | 'tools', index: number, names: LoadoutNames | undefined): string {
  const name = names?.[role]?.[kind]?.[index] ?? `${kind.slice(0, -1)} ${index + 1}`;
  return `${role.charAt(0).toUpperCase()}${role.slice(1)} · ${name}`;
}

const fieldMessages: Record<string, (subject: string) => string> = {
  MISSING_SKILL_MD: () => 'Add a SKILL.md file at the top of the skill.',
  FRONTMATTER_MISSING: () => 'Start with YAML frontmatter: a --- line, name and description, then another --- line.',
  FRONTMATTER_INVALID: () => 'Frontmatter YAML could not be parsed. Check syntax and avoid YAML anchors or aliases.',
  FRONTMATTER_UNSUPPORTED: () => 'SKILL.md has frontmatter the factory can\'t read. Quote values that contain ": " or start with a ' +
    'special character, such as [, {, &, * or !. Lists, anchors and tags aren\'t supported for name, description, license, ' +
    'compatibility, metadata or allowed-tools.',
  NAME_INVALID: () => 'The name must be 1 to 64 lowercase letters, digits and hyphens, with no hyphen at the start or end and none ' +
    'doubled.',
  NAME_MISMATCH: () => 'The name in frontmatter must stay unchanged. To use another name, create or duplicate an entry.',
  DESCRIPTION_INVALID: () => 'The description must be 1 to 1,024 characters.',
  PHASE_INVALID: () => 'Phase must be planning, implementation, review, merging, or general.',
  MODEL_INVALID: () => 'Model must be factory-default or a valid model identifier (up to 128 characters, no spaces).',
  SKILLS_INVALID: () => 'Skills must be a list of up to 50 valid skill slugs.',
  TOOLS_INVALID: () => 'Tools must be a list of up to 100 valid tool identifiers.',
  COMPATIBILITY_TOO_LONG: () => 'The compatibility note can be at most 500 characters.',
  METADATA_INVALID: () => 'The metadata must map each key, once, to a text value.',
  ALLOWED_TOOLS_INVALID: () => 'The allowed-tools value must be text, such as tool names separated by spaces.',
  PATH_INVALID: (file) => `${file} has a path the factory can't store. Use a relative path of at most 512 characters and 16 parts, ` +
    'with forward slashes and no empty, "." or ".." parts, colons, backslashes or control characters.',
  PATH_DUPLICATE: (file) => `${file} has the same path as another file, ignoring case.`,
  ENCODING_INVALID: (file) => `${file} must be UTF-8 text.`,
  TEXT_INVALID: (subject) => `${subject} isn't valid text: it holds control characters or broken Unicode.`,
  BASE64_INVALID: (file) => `${file} isn't valid base64.`,
  FILE_TOO_LARGE: (file) => `${file} is larger than 256 KiB, the most SKILL.md can hold.`,
  TOO_MANY_FILES: () => 'A skill can have at most 100 files.',
  TOTAL_TOO_LARGE: () => 'A skill version can hold at most 5 MiB of files.',
  JSON_INVALID: () => 'The JSON couldn\'t be parsed. Check it for a missing comma, quote or bracket.',
  SERVERS_MISSING: () => 'The JSON needs an mcpServers or servers object that holds at least one server.',
  URL_INVALID: (place) => `${place}: Use an https:// URL without spaces, a user name, a password or a \${NAME} reference.`,
  COMMAND_INVALID: (place) => `${place}: Enter the command that starts the server. It can't hold a \${NAME} reference.`,
  TIMEOUT_INVALID: (place) => `${place}: The timeout must be 1 to 600 seconds, which is 1,000 to 600,000 milliseconds.`,
  TRANSPORT_INVALID: (place) => `${place}: The transport must be local (or stdio), http or sse.`,
  TOOL_NAME_INVALID: (place) => `${place}: A tool name is 1 to 128 letters, digits, underscores, dots and hyphens, and no two tools ` +
    'share one.',
  ROLES_NOT_ALLOWED: (place) => `${place}: Only built-in tools are limited to roles. Remove the roles.`,
  REFERENCE_UNSUPPORTED: (place) => `${place}: Write a secret reference as \${NAME}, in capital letters, digits and underscores. ` +
    'A key can\'t hold one.',
  SECRET_NAME_INVALID: (place) => `${place}: This key can't name a secret, which takes capital letters, digits and underscores. ` +
    'Rename the key, or write its value as a ${NAME} reference.',
  SECRET_NAME_CONFLICT: (place) => `${place}: Another key with a different value becomes the same secret. Rename one of them, or ` +
    'write the value as a ${NAME} reference.',
  HEADER_INVALID: (place) => `${place}: A header needs a plain name, and a value without line breaks, control characters or ` +
    'characters outside Latin-1.',
  TOOL_TOO_LARGE: (place) => `${place}: The tool's description or input schema is too large.`,
  SECRET_NOT_REFERENCED: () => 'The latest version doesn\'t reference this secret. Add it to the settings as ${NAME} first.',
  LISTING_UNSUPPORTED: () => 'Only http servers can be listed. Declare this server\'s tools instead.',
  SKILL_UNKNOWN: () => 'This skill no longer exists.',
  SKILL_ARCHIVED: () => 'This skill is archived. Restore it in Skills, or untick it.',
  PLUGIN_MISSING: () => 'This plugin no longer exists.',
  PLUGIN_ARCHIVED: () => 'This plugin is archived. Restore it in Plugins, or untick it.',
  SERVER_UNKNOWN: () => 'Its server no longer exists.',
  SERVER_ARCHIVED: () => 'Its server is archived. Restore the server in MCP servers, or untick the tool.',
  TOOL_UNKNOWN: () => 'Its server no longer lists or declares this tool.',
  TOOL_ROLE_MISMATCH: () => 'This tool doesn\'t serve this role.',
  SERVER_INCOMPLETE: () => 'Set its server\'s secrets first.',
  TOOL_REVIEW_PENDING: () => 'This tool changed. Accept its server\'s new listing first.',
  LISTING_NEEDED: () => 'Its server moved to a new address. List the server\'s tools again and accept them first.',
};

// One plain sentence per field code. A code without a sentence is shown as it is. An import's problem always names its server, and a
// default loadouts problem its role and entry, even when the sentence names neither.
export function fieldMessage(problem: FieldProblem, sent: Sent = []): string {
  // A role that lacks a required tool is reported on its tools, with the tool's name in capitals as the code.
  const lacking = /^roles\.([a-z]+)\.tools$/.exec(problem.field);
  if (lacking !== null) return `${problem.code.toLowerCase()} is required for ${lacking[1]}.`;
  const place = subject(problem.field, sent);
  const message = fieldMessages[problem.code]?.(place) ?? problem.code;
  return /^(servers|roles)\./.test(problem.field) && !message.startsWith(place) ? `${place}: ${message}` : message;
}

const listingMessages: Record<string, string> = {
  PRIVATE_ADDRESS: 'This server is on a private or local address. The factory only lists public HTTPS servers, so declare its ' +
    'tools instead.',
  REDIRECT_REFUSED: 'The server answered with a redirect, which the factory doesn\'t follow. Use the address it redirects to.',
  AUTH_FAILED: 'The server refused the credentials. Check its secrets.',
  HTTP_ERROR: 'The server answered with an HTTP error. Check its URL, and that it serves MCP there.',
  TIMEOUT: 'The server didn\'t answer in time.',
  RESPONSE_TOO_LARGE: 'The server sent a reply larger than 1 MiB, the most the factory reads.',
  MALFORMED_RESPONSE: 'The server\'s reply wasn\'t one the factory could read as MCP. Check that the URL is its MCP endpoint.',
  UNSUPPORTED_PROTOCOL: 'The server speaks an MCP version the factory doesn\'t support yet. Declare its tools instead.',
  SERVER_ERROR: 'The server reported an error while listing its tools. Try again later, or declare its tools instead.',
  NETWORK_ERROR: 'The factory couldn\'t connect to the server. Check its URL, then try again.',
  TOO_MANY_TOOLS: 'The server lists more than 500 tools, more than the factory takes.',
  TOOL_NAME_DUPLICATE: 'The server lists two tools with the same name, so the factory refused the listing.',
  TOOL_NAME_INVALID: 'The server lists a tool whose name isn\'t 1 to 128 letters, digits, underscores, dots and hyphens, so the ' +
    'factory refused the listing.',
  TOOL_TOO_LARGE: 'The server lists a tool whose description or input schema is too large, so the factory refused the listing.',
  TEXT_INVALID: 'The server lists a tool whose name or description isn\'t valid text, so the factory refused the listing.',
};

// What a failed tool listing's reason means for the owner, in one or two sentences.
export function listingMessage(reason: string): string {
  return listingMessages[reason] ?? `The server's tools couldn't be listed (${reason}).`;
}

export function hiddenCharactersLabel(count: number): string {
  return count === 1 ? '1 hidden character' : `${count} hidden characters`;
}
